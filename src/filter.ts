/**
 * 每个小智的 MCP 服务白名单过滤。
 *
 * Magpie MCP 路由里的工具名格式是 `<server>__<tool>`（如 filesystem__read_file）；
 * 插件工具是 `<plugin>_<tool>`。这里用「工具名以 `<server>_` 开头」做前缀匹配，
 * 两种格式都能覆盖，且 `foobar__x` 不会被 `foo` 误命中。
 *
 * 过滤两处：
 *   1. tools/list 响应：删掉不在白名单里的工具
 *   2. tools/call 请求：白名单外的工具直接回 JSON-RPC error，不转发到 hub
 */

type JsonRpc = {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: unknown
  result?: unknown
}

/** 工具名是否属于允许的 MCP 服务 */
export function toolAllowed(toolName: string, servers: string[]): boolean {
  const allowed = servers.map((s) => s.trim()).filter(Boolean)
  if (allowed.length === 0) return true
  return allowed.some((s) => toolName === s || toolName.startsWith(`${s}_`))
}

/** 从工具名推断它所属的 MCP 服务名（用于展示/诊断） */
export function serverOfTool(toolName: string): string {
  const i = toolName.indexOf("_")
  return i > 0 ? toolName.slice(0, i) : toolName
}

/**
 * 过滤一条 hub 响应帧。
 * 只改 tools/list 的 result.tools；其它消息原样返回。
 */
export function filterToolsFrame(text: string, servers: string[]): string {
  if (!servers.length) return text
  try {
    const msg = JSON.parse(text) as JsonRpc
    const result = msg.result as { tools?: { name?: string }[] } | undefined
    if (!Array.isArray(result?.tools)) return text
    const before = result.tools
    result.tools = before.filter((t) => toolAllowed(String(t?.name ?? ""), servers))
    if (result.tools.length === before.length) return text
    return JSON.stringify(msg)
  } catch {
    return text
  }
}

/**
 * 检查 tools/call 是否命中白名单外工具。
 * 返回错误信息表示应拦截；null 表示放行。
 */
export function blockedToolCall(requestText: string, servers: string[]): string | null {
  if (!servers.length) return null
  try {
    const req = JSON.parse(requestText) as JsonRpc
    if (Array.isArray(req) || req.method !== "tools/call") return null
    const params = req.params as { name?: unknown } | undefined
    const name = typeof params?.name === "string" ? params.name : ""
    if (!name || toolAllowed(name, servers)) return null
    return `工具 ${name} 不在该小智开放的 MCP 服务中（允许：${servers.join(", ")}）`
  } catch {
    return null
  }
}

/**
 * 小智 WS 回帧的大小上限。实测 40KB 正常、80KB 立即被服务端以 1009 关闭，
 * 取 48KB（按 UTF-8 字节算）留足余量。tools/list 超过这个预算就要压缩。
 */
export const SAFE_FRAME_BYTES = 48 * 1024

const DESCRIPTION_CAP = 400
const PROPERTY_DESCRIPTION_CAP = 120
const DROPPED_SCHEMA_KEYS = new Set([
  "examples",
  "default",
  "$defs",
  "definitions",
  "title",
  "additionalProperties",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
])

/** 按 UTF-8 计算帧字节数（小智的帧上限按字节算） */
export function frameBytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function utf8Bytes(text: string): number {
  return frameBytes(text)
}

function clip(text: unknown, cap: number): string {
  const value = typeof text === "string" ? text : text == null ? "" : String(text)
  return value.length > cap ? `${value.slice(0, cap)}…` : value
}

/** 递归精简 JSON Schema：保留类型/枚举/结构，去掉示例和冗长说明 */
function slimSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 12) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (DROPPED_SCHEMA_KEYS.has(key)) continue
    if (key === "description") {
      out[key] = clip(value, PROPERTY_DESCRIPTION_CAP)
    } else if ((key === "properties" || key === "patternProperties") && value && typeof value === "object") {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([name, sub]) => [name, slimSchema(sub, depth + 1)]),
      )
    } else if (key === "items" || key === "additionalItems" || key === "not" || key === "contains") {
      out[key] = slimSchema(value, depth + 1)
    } else if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
      out[key] = value.map((sub) => slimSchema(sub, depth + 1))
    } else {
      out[key] = value
    }
  }
  return out
}

/** 精简单个工具定义（供元工具模式的 search_tools 复用） */
export function slimTool(raw: unknown): Record<string, unknown> {
  const tool = raw as Record<string, unknown>
  if (!tool || typeof tool !== "object") return tool
  const out = { ...tool }
  if ("description" in out) out.description = clip(out.description, DESCRIPTION_CAP)
  if ("inputSchema" in out) out.inputSchema = slimSchema(out.inputSchema)
  return out
}

type CompactResult = { text: string; dropped: number; trimmed: boolean }

/**
 * 压缩 tools/list 回帧以适配小智的帧大小限制。
 *
 * 1. description 截到 400 字、属性说明截到 120 字，丢掉 examples/default 等元数据；
 * 2. 仍超预算时按服务轮询丢弃工具（每个服务轮流让出一个），避免某个服务被整体清空；
 * 3. 非 tools/list 帧原样返回。
 */
export function compactToolsFrame(text: string, maxBytes = SAFE_FRAME_BYTES): CompactResult {
  const unchanged = { text, dropped: 0, trimmed: false }
  try {
    const msg = JSON.parse(text) as JsonRpc
    const result = msg.result as { tools?: unknown[] } | undefined
    if (!Array.isArray(result?.tools)) return unchanged

    const originalBytes = utf8Bytes(text)
    const compacted = result.tools.map(slimTool)

    const makeText = (tools: unknown[]): string =>
      JSON.stringify({ ...msg, result: { ...result, tools } })

    let kept = compacted
    let next = makeText(kept)
    let dropped = 0

    if (utf8Bytes(next) > maxBytes) {
      // 按服务分组轮询，公平保留；先算每个工具的成本，避免反复 stringify 整个帧
      const baseBytes = utf8Bytes(makeText([]))
      const groups = new Map<string, { tool: unknown; bytes: number }[]>()
      for (const tool of compacted) {
        const name = String((tool as Record<string, unknown>)?.name ?? "")
        const server = serverOfTool(name)
        const bytes = utf8Bytes(JSON.stringify(tool)) + 1 // 加一个逗号
        const group = groups.get(server) ?? []
        group.push({ tool, bytes })
        groups.set(server, group)
      }
      const order = [...groups.keys()]
      const selected: unknown[] = []
      let used = baseBytes
      let round = 0
      let progress = true
      while (progress && round < compacted.length) {
        progress = false
        round++
        for (const server of order) {
          const group = groups.get(server)
          const item = group?.shift()
          if (!item) continue
          if (used + item.bytes <= maxBytes) {
            selected.push(item.tool)
            used += item.bytes
            progress = true
          } else {
            dropped++
          }
        }
      }
      dropped = compacted.length - selected.length
      kept = selected
      next = makeText(kept)
    }

    return {
      text: next,
      dropped,
      trimmed: utf8Bytes(next) < originalBytes,
    }
  } catch {
    return unchanged
  }
}
