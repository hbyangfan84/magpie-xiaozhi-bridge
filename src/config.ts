/**
 * 配置与凭据解析。
 *
 * 优先级：插件 options > 环境变量 > 默认值。
 * 小智 WebSocket 端点属于访问凭据，日志中一律遮盖。
 *
 * 可视化页面通过 magpie.options.set() 写入 plugins.json 的 options；
 * 常驻 CLI 轮询同一份文件，实现「页面改地址 → 桥接自动重连」。
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { homedir } from "node:os"

export type BridgeConfig = {
  /** 小智智能体控制台给出的 MCP WebSocket 接入点 */
  endpoint: string
  /** Magpie MCP 路由的 Streamable HTTP 地址 */
  hubUrl: string
  /** 网关密钥。本机调用可不填；Docker / 远程调用必填 */
  gatewayKey?: string
  /** 单次工具调用转发超时（毫秒） */
  timeoutMs: number
  /** 断线重连初始退避（毫秒） */
  backoffMs: number
  /** 断线重连最大退避（毫秒） */
  maxBackoffMs: number
  /** 是否把 hub 响应原样透传（关闭时仅转 JSON-RPC 消息） */
  passthrough: boolean
  /** 该小智可用的 MCP 服务器名（工具名前缀）；空数组 = 全部 */
  servers: string[]
  /** 该小智的显示名 */
  label: string
  /** 元工具模式：tools/list 只暴露 search_tools/describe_tool/call_tool，按需发现工具 */
  metaTools?: boolean
}

/** 一个小智接入目标 */
export type XiaoZhiTarget = {
  id: string
  name: string
  endpoint: string
  enabled: boolean
  /** 开放的 MCP 服务名；空数组 = 全部 */
  servers: string[]
  /** 元工具模式：tools/list 只暴露 3 个元工具，避免大工具列表触发 1009 */
  metaTools?: boolean
  /** 可选：覆盖全局 hub 地址 */
  hubUrl?: string
  /** 可选：覆盖全局网关密钥 */
  gatewayKey?: string
}

/** 多目标全局配置 */
export type MultiConfig = {
  targets: XiaoZhiTarget[]
  hubUrl: string
  gatewayKey?: string
  timeoutMs: number
  backoffMs: number
  maxBackoffMs: number
}

const DEFAULTS = {
  hubUrl: "http://127.0.0.1:3425/mcp/magpie/hub",
  timeoutMs: 120_000,
  backoffMs: 1_000,
  maxBackoffMs: 600_000,
}

function str(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  return undefined
}

function num(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  const parsed = Number(str(value))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function resolveConfig(options?: Record<string, unknown>): BridgeConfig {
  const opt = options ?? {}
  const env = typeof process !== "undefined" ? process.env : {}

  const endpoint =
    str(opt.endpoint) ??
    str(opt.mcpEndpoint) ??
    str(env.MAGPIE_XIAOZHI_ENDPOINT) ??
    str(env.MCP_ENDPOINT) ??
    ""

  const gatewayKey =
    str(opt.gatewayKey) ?? str(env.MAGPIE_GATEWAY_KEY) ?? undefined

  return {
    endpoint,
    hubUrl:
      str(opt.hubUrl) ?? str(env.MAGPIE_HUB_URL) ?? DEFAULTS.hubUrl,
    gatewayKey,
    timeoutMs: num(opt.timeoutMs ?? env.MAGPIE_TIMEOUT_MS, DEFAULTS.timeoutMs),
    backoffMs: num(opt.backoffMs ?? env.MAGPIE_BACKOFF_MS, DEFAULTS.backoffMs),
    maxBackoffMs: num(
      opt.maxBackoffMs ?? env.MAGPIE_MAX_BACKOFF_MS,
      DEFAULTS.maxBackoffMs,
    ),
    passthrough:
      typeof opt.passthrough === "boolean"
        ? opt.passthrough
        : env.MAGPIE_PASSTHROUGH === "true",
    servers: [],
    label: "",
    metaTools: opt.metaTools === true || env.MAGPIE_META_TOOLS === "true",
  }
}

function strList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((v) => str(v))
      .filter((v): v is string => Boolean(v))
  }
  return []
}

/**
 * 解析多目标配置。
 *
 * - options.targets 是数组时，每个元素一个小智（id/name/endpoint/enabled/servers）
 * - 没有 targets 时回退到单 endpoint（旧格式 / 环境变量），保持向后兼容
 */
export function resolveMultiConfig(options?: Record<string, unknown>): MultiConfig {
  const opt = options ?? {}
  const env = typeof process !== "undefined" ? process.env : {}
  const base = resolveConfig(opt)

  const rawTargets = Array.isArray(opt.targets) ? opt.targets : null
  let targets: XiaoZhiTarget[]

  if (rawTargets) {
    const seen = new Set<string>()
    targets = rawTargets.flatMap((raw, i) => {
      if (!raw || typeof raw !== "object") return []
      const t = raw as Record<string, unknown>
      const endpoint = str(t.endpoint) ?? ""
      if (!endpoint) return []
      let id = str(t.id) ?? `xiaozhi-${i + 1}`
      if (seen.has(id)) id = `${id}-${i + 1}`
      seen.add(id)
      return [
        {
          id,
          name: str(t.name) ?? `小智 ${i + 1}`,
          endpoint,
          enabled: t.enabled !== false,
          servers: strList(t.servers),
          metaTools: t.metaTools === true,
          hubUrl: str(t.hubUrl),
          gatewayKey: str(t.gatewayKey),
        },
      ]
    })
  } else {
    // 兼容旧的单端点格式
    const endpoint =
      str(opt.endpoint) ?? str(opt.mcpEndpoint) ??
      str(env.MAGPIE_XIAOZHI_ENDPOINT) ?? str(env.MCP_ENDPOINT) ?? ""
    targets = endpoint
      ? [
          {
            id: "default",
            name: "默认小智",
            endpoint,
            enabled: true,
            servers: strList(opt.servers),
            metaTools: base.metaTools,
          },
        ]
      : []
  }

  return {
    targets,
    hubUrl: base.hubUrl,
    gatewayKey: base.gatewayKey,
    timeoutMs: base.timeoutMs,
    backoffMs: base.backoffMs,
    maxBackoffMs: base.maxBackoffMs,
  }
}

/** 把一个目标 + 全局设置合成该目标专用的 BridgeConfig */
export function targetConfig(multi: MultiConfig, target: XiaoZhiTarget): BridgeConfig {
  return {
    endpoint: target.endpoint,
    hubUrl: target.hubUrl ?? multi.hubUrl,
    gatewayKey: target.gatewayKey ?? multi.gatewayKey,
    timeoutMs: multi.timeoutMs,
    backoffMs: multi.backoffMs,
    maxBackoffMs: multi.maxBackoffMs,
    passthrough: false,
    servers: target.servers,
    label: target.name,
    metaTools: target.metaTools === true,
  }
}

/**
 * Magpie 配置目录。
 *
 * 默认 ~/.config/magpie 或 $XDG_CONFIG_HOME/magpie。
 * 若 Magpie 跑在 Docker 里且配置目录挂载到别处，用 MAGPIE_CONFIG_DIR 指向它，
 * 确保常驻 CLI 读到的 plugins.json 与可视化页面写的是同一份。
 */
export function magpieConfigDir(): string {
  const override = process.env.MAGPIE_CONFIG_DIR
  if (override && override.trim()) return override.trim()
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg && xdg.trim()) return join(xdg.trim(), "magpie")
  return join(homedir(), ".config", "magpie")
}

export function pluginsJsonPath(): string {
  return join(magpieConfigDir(), "plugins.json")
}

/**
 * 读取 plugins.json 原文。
 *
 * 本地文件优先；不存在时用 `docker exec <container> cat <path>` 读取容器内配置。
 * Magpie 跑在 Docker 里时，可视化页面写的正是容器内的 /config/magpie/plugins.json，
 * 宿主机 CLI 通过这一层自动对齐，不再要求用户去找 volume 在宿主上的真实路径。
 */
function readPluginsJson(path: string): string | null {
  try {
    if (existsSync(path)) return readFileSync(path, "utf8")
  } catch {
    // 落到容器读取
  }
  const container = process.env.MAGPIE_DOCKER_CONTAINER || "magpie"
  const remote = process.env.MAGPIE_CONTAINER_CONFIG_PATH || "/config/magpie/plugins.json"
  try {
    return execFileSync("docker", ["exec", container, "cat", remote], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return null
  }
}

/** 把 plugins.json 写回本地路径；原子替换，避免读到半截文件 */
function writePluginsJson(path: string, text: string): boolean {
  try {
    const tmp = `${path}.xzb-${process.pid}.tmp`
    writeFileSync(tmp, text, "utf8")
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

/** 一个可供小智勾选的 MCP 服务 */
export type McpCatalogItem = {
  name: string
  title?: string
  toolCount: number
}

/**
 * 读取 Magpie 当前 MCP 服务目录（资源库 → MCP）。
 *
 * mcp-hub-servers.json 由 Magpie 维护，键是服务名，值里带 tools 列表。
 * 本地文件优先，缺失时用 docker exec 读容器配置（与 readPluginOptions 一致）。
 */
export function readMcpCatalog(): McpCatalogItem[] {
  const local = join(magpieConfigDir(), "mcp-hub-servers.json")
  let text: string | null = null
  try {
    if (existsSync(local)) text = readFileSync(local, "utf8")
  } catch {
    // 落到容器读取
  }
  if (text === null) {
    const container = process.env.MAGPIE_DOCKER_CONTAINER || "magpie"
    const remote = "/config/magpie/mcp-hub-servers.json"
    try {
      text = execFileSync("docker", ["exec", container, "cat", remote], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      })
    } catch {
      return []
    }
  }
  try {
    const data = JSON.parse(text) as Record<
      string,
      { title?: string; tools?: { name?: string }[] }
    >
    return Object.entries(data)
      .map(([name, v]) => ({
        name,
        title: typeof v?.title === "string" && v.title.trim() ? v.title.trim() : undefined,
        toolCount: Array.isArray(v?.tools) ? v.tools.length : 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

/**
 * 更新本插件 options 里的 catalog 字段。
 *
 * 直接在 plugins.json 上做读-改-写，不用 `magpie plugin options` CLI
 * （CLI 会触发宿主重载，断掉小智连接）。目录内容没变时不写，避免无谓重载。
 * 返回 true 表示确实写入了。
 */
export function saveCatalog(catalog: McpCatalogItem[], path: string = pluginsJsonPath()): boolean {
  const text = readPluginsJson(path)
  if (text === null) return false
  let data: {
    plugins?: { spec?: string; options?: Record<string, unknown> }[]
  }
  try {
    data = JSON.parse(text)
  } catch {
    return false
  }
  const plugins = Array.isArray(data?.plugins) ? data.plugins : []
  const entry = plugins.find(
    (p) => typeof p?.spec === "string" && p.spec.includes("magpie-xiaozhi-bridge"),
  )
  if (!entry) return false
  const options = entry.options && typeof entry.options === "object" ? entry.options : {}
  const prev = options.catalog
  const next = {
    updatedAt: Date.now(),
    servers: catalog,
  }
  // 只看 servers 是否变化：updatedAt 每次都变，用它比会无限写、无限重载
  const prevServers = (prev as { servers?: unknown } | undefined)?.servers
  if (JSON.stringify(prevServers) === JSON.stringify(catalog)) return false
  entry.options = { ...options, catalog: next }
  return writePluginsJson(path, JSON.stringify(data, null, 2))
}

/**
 * 桥接运行时检测到的告警，供配置页面显示红色提示。
 * id 用来和目标对应；kind=oversize 表示 tools/list 帧超限被裁剪，
 * kind=1009 表示小智服务端因消息过大直接断连。
 */
export type BridgeAlert = {
  id: string
  name: string
  kind: "oversize" | "1009"
}

/**
 * 把运行时告警追加到 options.alerts.items。
 *
 * 只追加不存在的目标，不清除也不覆盖：写 plugins.json 会触发 Magpie 重载插件宿主，
 * 若告警消失时回写清除，会形成「写入→重载→重建→告警重现→再写入」的无限循环。
 * 页面侧根据当前 targets 的 metaTools 自行隐藏已解决的告警，无需写盘清除。
 */
export function saveAlerts(alerts: BridgeAlert[], path: string = pluginsJsonPath()): boolean {
  if (!alerts.length) return false
  const text = readPluginsJson(path)
  if (text === null) return false
  let data: { plugins?: { spec?: string; options?: Record<string, unknown> }[] }
  try {
    data = JSON.parse(text)
  } catch {
    return false
  }
  const plugins = Array.isArray(data?.plugins) ? data.plugins : []
  const entry = plugins.find(
    (p) => typeof p?.spec === "string" && p.spec.includes("magpie-xiaozhi-bridge"),
  )
  if (!entry) return false
  const options = entry.options && typeof entry.options === "object" ? entry.options : {}
  const prevAlerts = options.alerts as { items?: BridgeAlert[] } | undefined
  const prev = Array.isArray(prevAlerts?.items) ? prevAlerts.items : []
  const known = new Set(prev.map((a) => String(a?.id ?? "")))
  const added = alerts.filter((a) => a?.id && !known.has(a.id))
  if (!added.length) return false
  entry.options = { ...options, alerts: { items: [...prev, ...added] } }
  return writePluginsJson(path, JSON.stringify(data, null, 2))
}

/**
 * 从 plugins.json 读取本插件的 options。
 *
 * spec 可能是路径、npm 名或仓库名；用包名片段匹配即可。
 * 文件不存在 / 格式异常时返回空对象，不抛错。
 */
export function readPluginOptions(
  path: string = pluginsJsonPath(),
  specHint = "magpie-xiaozhi-bridge",
): Record<string, unknown> {
  try {
    const text = readPluginsJson(path)
    if (text === null) return {}
    const data = JSON.parse(text) as {
      plugins?: { spec?: string; options?: Record<string, unknown> }[]
    }
    const plugins = Array.isArray(data?.plugins) ? data.plugins : []
    const entry = plugins.find(
      (p) => typeof p?.spec === "string" && p.spec.includes(specHint),
    )
    if (!entry?.options || typeof entry.options !== "object") return {}
    return entry.options as Record<string, unknown>
  } catch {
    return {}
  }
}

/** 配置指纹：轮询时用，内容变了才重建桥接（同时覆盖本地与容器两种来源） */
export function optionsFingerprint(path: string = pluginsJsonPath()): string {
  const text = readPluginsJson(path)
  if (text === null) return ""
  let h = 0
  for (let i = 0; i < text.length; i++) {
    h = (Math.imul(31, h) + text.charCodeAt(i)) | 0
  }
  return `${text.length}:${h}`
}

/** 输出配置摘要，端点与密钥一律遮盖 */
export function redactedConfig(cfg: BridgeConfig): Record<string, unknown> {
  return {
    endpoint: cfg.endpoint ? maskEndpoint(cfg.endpoint) : "(未配置)",
    hubUrl: cfg.hubUrl,
    gatewayKey: cfg.gatewayKey ? "sk-***(已配置)" : "(未配置)",
    timeoutMs: cfg.timeoutMs,
    backoffMs: cfg.backoffMs,
    maxBackoffMs: cfg.maxBackoffMs,
    servers: cfg.servers.length ? cfg.servers : ["(全部)"],
  }
}

/** 多目标摘要（不含端点明文与密钥） */
export function redactedMultiConfig(multi: MultiConfig): Record<string, unknown> {
  return {
    targets: multi.targets.map((t) => ({
      id: t.id,
      name: t.name,
      endpoint: maskEndpoint(t.endpoint),
      enabled: t.enabled,
      servers: t.servers.length ? t.servers : ["(全部)"],
    })),
    hubUrl: multi.hubUrl,
    gatewayKey: multi.gatewayKey ? "sk-***(已配置)" : "(未配置)",
    timeoutMs: multi.timeoutMs,
    backoffMs: multi.backoffMs,
    maxBackoffMs: multi.maxBackoffMs,
  }
}

/** 保留 host 与末尾 4 位，中间遮盖 */
export function maskEndpoint(url: string): string {
  try {
    const u = new URL(url)
    const tail = u.pathname.slice(-4)
    return `${u.protocol}//${u.host}/${"*".repeat(6)}${tail}`
  } catch {
    return "***"
  }
}
