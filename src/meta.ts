/**
 * 元工具模式（progressive disclosure / tool-on-demand）。
 *
 * 背景：小智 WS 回帧约 64KB 上限，Magpie 资源库工具一多，
 * tools/list 全量下发会被服务端以 1009 断连。
 *
 * 方案：tools/list 只返回 3 个元工具；桥接层缓存真实工具目录，
 * search_tools 按关键词检索，describe_tool 看完整 schema，call_tool 执行。
 * 因此 tools/list 帧恒定几 KB —— 工具再多也不会超限，也不用裁剪丢工具。
 */

import { filterToolsFrame, slimTool } from "./filter.ts"

export type ToolDef = {
  name: string
  description?: string
  inputSchema?: unknown
  [key: string]: unknown
}

type JsonRpc = {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

const SEARCH_NAME = "search_tools"
const DESCRIBE_NAME = "describe_tool"
const CALL_NAME = "call_tool"

export const META_TOOL_NAMES = new Set([SEARCH_NAME, DESCRIBE_NAME, CALL_NAME])

export const META_TOOL_DEFS: ToolDef[] = [
  {
    name: SEARCH_NAME,
    description:
      "STEP 1 of 3: Search the available MCP tools by keyword BEFORE using them. Returns matching tools with their parameter schemas. Then use describe_tool for full details or call_tool to execute.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords describing what you want to do, e.g. 'memory search' or 'weather forecast'.",
        },
        limit: {
          type: "integer",
          description: "Maximum tools to return (default 8, max 30).",
          default: 8,
        },
      },
      required: ["query"],
    },
  },
  {
    name: DESCRIBE_NAME,
    description:
      "STEP 2 of 3: Get the complete parameter schema of one tool found by search_tools before calling it.",
    inputSchema: {
      type: "object",
      properties: {
        toolName: { type: "string", description: "Exact tool name from search_tools results." },
      },
      required: ["toolName"],
    },
  },
  {
    name: CALL_NAME,
    description:
      "STEP 3 of 3: Execute an MCP tool discovered by search_tools. Pass the exact tool name and its arguments.",
    inputSchema: {
      type: "object",
      properties: {
        toolName: { type: "string", description: "Exact tool name from search_tools results." },
        arguments: {
          type: "object",
          additionalProperties: true,
          description: "Arguments matching the tool's inputSchema.",
        },
      },
      required: ["toolName"],
    },
  },
]

export function isMetaTool(name: unknown): name is string {
  return typeof name === "string" && META_TOOL_NAMES.has(name)
}

/** 判断一条 hub 响应帧是不是 tools/list 结果 */
export function isToolsListFrame(text: string): boolean {
  try {
    const msg = JSON.parse(text) as JsonRpc
    const result = msg.result as { tools?: unknown } | undefined
    return msg.id !== undefined && Array.isArray(result?.tools)
  } catch {
    return false
  }
}

/** 从 hub 的 tools/list 帧提取（按白名单过滤后的）工具目录 */
export function catalogFromFrame(text: string, servers: string[]): ToolDef[] {
  try {
    const msg = JSON.parse(filterToolsFrame(text, servers)) as JsonRpc
    const result = msg.result as { tools?: ToolDef[] } | undefined
    return Array.isArray(result?.tools)
      ? result.tools.filter((t) => t && typeof t.name === "string")
      : []
  } catch {
    return []
  }
}

/** 用元工具定义替换 tools/list 响应，保留原 id 与 _meta */
export function metaToolsListFrame(original: string): string {
  try {
    const msg = JSON.parse(original) as JsonRpc
    const result = (msg.result ?? {}) as Record<string, unknown>
    return JSON.stringify({ ...msg, result: { ...result, tools: META_TOOL_DEFS } })
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", result: { tools: META_TOOL_DEFS } })
  }
}

/** 关键词检索：工具名命中权重高于描述；支持中文子串 */
export function searchCatalog(catalog: ToolDef[], query: string, limit = 8): ToolDef[] {
  const terms = String(query ?? "")
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (!terms.length) return []

  const scored: { tool: ToolDef; score: number }[] = []
  for (const tool of catalog) {
    const name = tool.name.toLowerCase()
    const desc = typeof tool.description === "string" ? tool.description.toLowerCase() : ""
    let score = 0
    for (const term of terms) {
      if (name === term) score += 20
      else if (name.includes(term)) score += 10
      if (desc.includes(term)) score += 3
      for (const part of name.split(/[_/\-.]/)) {
        if (part && part.includes(term)) score += 2
      }
    }
    if (score > 0) scored.push({ tool, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, Math.max(1, Math.min(limit, 30))).map((x) => x.tool)
}

function resultFrame(id: string | number | undefined, text: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  })
}

function errorFrame(id: string | number | undefined, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message },
  })
}

/** 本地处理 search_tools，返回 top-N 工具的精简定义 */
export function handleSearchTools(msg: JsonRpc, catalog: ToolDef[]): string {
  const params = msg.params as { arguments?: Record<string, unknown> } | undefined
  const args = (params?.arguments ?? {}) as { query?: unknown; limit?: unknown }
  const query = typeof args.query === "string" ? args.query.trim() : ""
  if (!query) return errorFrame(msg.id, "search_tools 需要 query 参数")
  if (!catalog.length) return resultFrame(msg.id, "工具目录尚未加载，请先请求 tools/list。")

  const parsedLimit = Number(args.limit)
  const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 30)) : 8
  const hits = searchCatalog(catalog, query, limit)
  if (!hits.length) {
    return resultFrame(msg.id, `没有找到匹配「${query}」的工具，换个关键词试试。`)
  }
  const tools = hits.map(slimTool)
  return resultFrame(
    msg.id,
    `找到 ${tools.length} 个匹配工具。用 call_tool 执行，toolName 填 name，arguments 按 inputSchema 填写：\n${JSON.stringify(tools)}`,
  )
}

/** 本地处理 describe_tool，返回单个工具完整定义 */
export function handleDescribeTool(msg: JsonRpc, catalog: ToolDef[]): string {
  const params = msg.params as { arguments?: Record<string, unknown> } | undefined
  const args = (params?.arguments ?? {}) as { toolName?: unknown }
  const toolName = typeof args.toolName === "string" ? args.toolName : ""
  const tool = catalog.find((t) => t.name === toolName)
  if (!tool) return errorFrame(msg.id, `找不到工具 ${toolName || "(空)"}，请先用 search_tools 查找`)
  return resultFrame(msg.id, JSON.stringify(tool))
}

/** 把 call_tool 请求改写成真实 tools/call；null 表示参数非法 */
export function rewriteCallTool(text: string): string | null {
  try {
    const msg = JSON.parse(text) as JsonRpc
    if (msg.method !== "tools/call") return null
    const params = msg.params as { name?: unknown; arguments?: unknown } | undefined
    if (params?.name !== CALL_NAME) return null
    const args = (params.arguments ?? {}) as { toolName?: unknown; arguments?: unknown }
    const toolName = typeof args.toolName === "string" ? args.toolName.trim() : ""
    if (!toolName) return null
    return JSON.stringify({
      ...msg,
      params: {
        ...params,
        name: toolName,
        arguments: args.arguments && typeof args.arguments === "object" ? args.arguments : {},
      },
    })
  } catch {
    return null
  }
}

/** 从 tools/call 请求里取工具名 */
export function toolNameOf(text: string): string | null {
  try {
    const msg = JSON.parse(text) as JsonRpc
    if (msg.method !== "tools/call") return null
    const params = msg.params as { name?: unknown } | undefined
    return typeof params?.name === "string" ? params.name : null
  } catch {
    return null
  }
}
