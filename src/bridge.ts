/**
 * 小智 WebSocket  <----JSON-RPC---->  Magpie MCP Hub (Streamable HTTP)
 *
 * 小智侧协议（见官方 mcp_pipe.py）：
 *   - 一条 WebSocket 消息 = 一行 JSON-RPC 文本
 *   - 小智主动发 initialize / tools/list / tools/call / notifications/*
 *   - 桥接必须把 hub 的响应按消息帧逐条发回
 *
 * Magpie 侧协议：
 *   - POST {hubUrl}，Content-Type: application/json
 *   - Accept: application/json, text/event-stream
 *   - initialize 响应头 Mcp-Session-Id 需带回后续请求
 */

import type { BridgeConfig } from "./config.ts"
import { maskEndpoint } from "./config.ts"
import { parseHubResponse } from "./sse.ts"
import {
  blockedToolCall,
  compactToolsFrame,
  filterToolsFrame,
  frameBytes,
  SAFE_FRAME_BYTES,
  serverOfTool,
} from "./filter.ts"
import {
  catalogFromFrame,
  handleDescribeTool,
  handleSearchTools,
  isMetaTool,
  isToolsListFrame,
  metaToolsListFrame,
  rewriteCallTool,
  toolNameOf,
  type ToolDef,
} from "./meta.ts"

type JsonRpc = {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

export type BridgeStatus = {
  running: boolean
  connected: boolean
  attempt: number
  label: string
  endpoint: string
  hubUrl: string
  servers: string[]
  initialized: boolean
  sessionId: string | null
  forwarded: number
  lastError: string | null
  metaTools: boolean
  catalogSize: number
  /** 普通模式下 tools/list 原始帧是否超过小智上限（0 = 未超） */
  oversizeBytes: number
  /** 是否被小智以 1009（消息过大）关闭过 */
  error1009: boolean
}

type Logger = (level: "info" | "warn" | "error" | "debug", msg: string) => void

const defaultLogger: Logger = (level, msg) => {
  console.error(`[xiaozhi-bridge/${level}] ${msg}`)
}

export class Bridge {
  private ws: WebSocket | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = true
  private attempt = 0
  private sessionId: string | null = null
  private pendingInit: Promise<void> | null = null
  private forwarded = 0
  private lastError: string | null = null
  private initializing = false
  private connectedAt = 0
  private metaTools = false
  private toolCatalog: ToolDef[] = []
  private oversizeBytes = 0
  private error1009 = false

  constructor(
    private cfg: BridgeConfig,
    private log: Logger = defaultLogger,
  ) {
    this.metaTools = cfg.metaTools === true
  }

  start(): void {
    if (!this.cfg.endpoint) {
      throw new Error("缺少小智 MCP 端点：设置 MAGPIE_XIAOZHI_ENDPOINT 或插件 options.endpoint")
    }
    this.stopped = false
    this.attempt = 0
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
    this.sessionId = null
    this.pendingInit = null
    this.initializing = false
    this.connectedAt = 0
    this.toolCatalog = []
  }

  status(): BridgeStatus {
    return {
      running: !this.stopped,
      connected: this.ws?.readyState === WebSocket.OPEN,
      attempt: this.attempt,
      label: this.cfg.label || "default",
      endpoint: this.cfg.endpoint ? maskEndpoint(this.cfg.endpoint) : "(未配置)",
      hubUrl: this.cfg.hubUrl,
      servers: this.cfg.servers ?? [],
      initialized: this.sessionId !== null,
      sessionId: this.sessionId ? `${this.sessionId.slice(0, 6)}…` : null,
      forwarded: this.forwarded,
      lastError: this.lastError,
      metaTools: this.metaTools,
      catalogSize: this.toolCatalog.length,
      oversizeBytes: this.oversizeBytes,
      error1009: this.error1009,
    }
  }

  private connect(): void {
    if (this.stopped) return

    let ws: WebSocket
    try {
      ws = new WebSocket(this.cfg.endpoint)
    } catch (err) {
      this.scheduleReconnect(err)
      return
    }
    this.ws = ws

    ws.onopen = () => {
      // 不在这里清零重连次数：连上后立刻被断说明是持续性故障，
      // 退避必须继续增长，否则会每秒重连形成风暴。
      this.connectedAt = Date.now()
      this.lastError = null
      this.log("info", `已连接小智端点 ${maskEndpoint(this.cfg.endpoint)}`)
    }

    ws.onmessage = (event) => {
      const text = typeof event.data === "string" ? event.data : String(event.data)
      void this.onMessage(text)
    }

    ws.onerror = (event) => {
      this.lastError = "WebSocket 错误"
      this.log("warn", `WebSocket 错误: ${describeEvent(event)}`)
    }

    ws.onclose = (event) => {
      this.ws = null
      this.sessionId = null
      this.pendingInit = null
      this.initializing = false
      if (this.stopped) return
      // 连接稳定超过 20 秒才算恢复，此时才重置退避
      if (this.connectedAt && Date.now() - this.connectedAt >= 20_000) this.attempt = 0
      this.connectedAt = 0
      this.lastError = `连接关闭 (${event.code})`
      if (event.code === 1009) {
        this.error1009 = true
        this.log("warn", `连接关闭: 1009（消息过大，小智服务端主动断开）`)
      } else {
        this.log("warn", `连接关闭: ${event.code} ${event.reason || ""}`)
      }
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(reason?: unknown): void {
    if (this.stopped || this.timer) return
    const delay = Math.min(
      this.cfg.backoffMs * 2 ** Math.min(this.attempt, 16),
      this.cfg.maxBackoffMs,
    )
    this.attempt++
    if (reason) this.lastError = String(reason)
    this.log("info", `${Math.round(delay / 1000)}s 后重连（第 ${this.attempt} 次）`)
    this.timer = setTimeout(() => {
      this.timer = null
      this.connect()
    }, delay)
  }

  private async onMessage(text: string): Promise<void> {
    if (!text.trim()) return

    let payload: JsonRpc | JsonRpc[]
    try {
      payload = JSON.parse(text)
    } catch {
      this.log("warn", `忽略非 JSON 帧: ${text.slice(0, 120)}`)
      return
    }

    const isInit =
      !Array.isArray(payload) && payload.method === "initialize"

    if (isInit && !this.initializing) {
      this.initializing = true
      this.pendingInit = this.forward(text)
        .catch((err) => this.log("error", `initialize 失败: ${errMessage(err)}`))
        .finally(() => {
          this.initializing = false
        })
      await this.pendingInit
      return
    }

    // 等待 initialize 完成，保证 Mcp-Session-Id 已就位
    if (this.pendingInit && !this.initializing) {
      await this.pendingInit
    }

    // 元工具模式：search_tools / describe_tool 本地查目录，call_tool 还原后转发
    if (this.metaTools && !Array.isArray(payload) && payload.method === "tools/call") {
      const name = toolNameOf(text)
      // call_tool 必须先拦截：它本身也是元工具名，但作用是转发真实工具
      if (name === "call_tool") {
        const rewritten = rewriteCallTool(text)
        if (rewritten) {
          await this.forward(rewritten)
          return
        }
        this.sendError(text, "call_tool 需要 toolName 参数")
        return
      }
      if (isMetaTool(name)) {
        if (!this.toolCatalog.length) await this.refreshCatalog()
        this.send(
          name === "search_tools"
            ? handleSearchTools(payload, this.toolCatalog)
            : handleDescribeTool(payload, this.toolCatalog),
        )
        return
      }
    }

    await this.forward(text)
  }

  /** 小智未先发 tools/list 时，主动向 hub 拉一次工具目录兜底 */
  private async refreshCatalog(): Promise<void> {
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      }
      if (this.cfg.gatewayKey) headers.authorization = `Bearer ${this.cfg.gatewayKey}`
      if (this.sessionId) headers["mcp-session-id"] = this.sessionId
      const res = await fetch(this.cfg.hubUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 91001, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      })
      const raw = await res.text()
      if (!res.ok) return
      for (const frame of parseHubResponse(res.headers.get("content-type") ?? "", raw)) {
        if (isToolsListFrame(frame)) {
          this.toolCatalog = catalogFromFrame(frame, this.cfg.servers ?? [])
          return
        }
      }
    } catch (err) {
      this.log("warn", `刷新工具目录失败: ${errMessage(err)}`)
    }
  }

  private async forward(text: string): Promise<void> {
    // 白名单外工具：直接回 error，不打扰 Magpie hub
    const blocked = blockedToolCall(text, this.cfg.servers ?? [])
    if (blocked) {
      this.log("warn", `[${this.cfg.label || "default"}] ${blocked}`)
      this.sendError(text, blocked)
      return
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    }
    if (this.cfg.gatewayKey) {
      headers.authorization = `Bearer ${this.cfg.gatewayKey}`
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.cfg.timeoutMs)

    try {
      const res = await fetch(this.cfg.hubUrl, {
        method: "POST",
        headers,
        body: text,
        signal: controller.signal,
      })

      const sid = res.headers.get("mcp-session-id")
      if (sid) {
        this.sessionId = sid
        this.log("debug", `获得 session ${sid.slice(0, 6)}…`)
      }

      // 通知类消息：hub 返回 202/204 空体，不回发
      if (res.status === 202 || res.status === 204) return

      const raw = await res.text()
      if (!res.ok) {
        this.lastError = `hub ${res.status}: ${raw.slice(0, 200)}`
        this.log("error", this.lastError)
        // 对有 id 的请求回一个 JSON-RPC error，避免小智一直等
        this.sendError(text, `Magpie hub ${res.status}`)
        return
      }

      const frames = parseHubResponse(res.headers.get("content-type") ?? "", raw)
      for (const frame of frames) {
        const filtered = filterToolsFrame(frame, this.cfg.servers ?? [])
        if (this.metaTools && isToolsListFrame(filtered)) {
          // 缓存真实目录，只把 3 个元工具交给小智 —— 帧大小与工具总数无关
          this.toolCatalog = catalogFromFrame(filtered, this.cfg.servers ?? [])
          this.send(metaToolsListFrame(filtered))
          this.log("debug", `元工具模式：缓存 ${this.toolCatalog.length} 个工具，tools/list 仅返回 3 个元工具`)
        } else {
          // 普通模式：小智 WS 回帧约 64KB 上限，超限会被 1009 直接断连
          const rawBytes = frameBytes(filtered)
          if (rawBytes > SAFE_FRAME_BYTES) {
            this.oversizeBytes = Math.max(this.oversizeBytes, rawBytes)
          }
          const compacted = compactToolsFrame(filtered)
          if (rawBytes > SAFE_FRAME_BYTES || compacted.dropped > 0) {
            this.log(
              "warn",
              `tools/list 原始帧 ${rawBytes} 字节超过 ${SAFE_FRAME_BYTES} 字节上限，已裁剪 ${compacted.dropped} 个工具`,
            )
          }
          this.send(compacted.text)
        }
        this.forwarded++
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        this.lastError = `转发超时 ${this.cfg.timeoutMs}ms`
        this.log("error", this.lastError)
        this.sendError(text, this.lastError)
      } else {
        this.lastError = errMessage(err)
        this.log("error", `转发失败: ${this.lastError}`)
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private send(text: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    try {
      this.ws.send(text)
    } catch (err) {
      this.log("warn", `发送失败: ${errMessage(err)}`)
    }
  }

  /** 为有 id 的请求构造一个 JSON-RPC 错误响应 */
  private sendError(requestText: string, message: string): void {
    try {
      const req = JSON.parse(requestText) as JsonRpc | JsonRpc[]
      if (Array.isArray(req)) return
      if (req.id === undefined || req.method === undefined) return
      this.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32000, message },
        }),
      )
    } catch {
      // ignore
    }
  }
}

/** 主动探测 hub 是否可用，并列出资源库 MCP 暴露的工具 */
export async function probeHub(
  cfg: BridgeConfig,
): Promise<{ ok: boolean; tools: string[]; servers: string[]; error?: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  }
  if (cfg.gatewayKey) headers.authorization = `Bearer ${cfg.gatewayKey}`

  const post = async (body: string, sessionId?: string) => {
    const h = { ...headers }
    if (sessionId) h["mcp-session-id"] = sessionId
    const res = await fetch(cfg.hubUrl, {
      method: "POST",
      headers: h,
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    })
    const raw = await res.text()
    if (!res.ok) throw new Error(`hub ${res.status}: ${raw.slice(0, 200)}`)
    return { raw, sid: res.headers.get("mcp-session-id"), ct: res.headers.get("content-type") ?? "" }
  }

  try {
    const init = await post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "magpie-xiaozhi-bridge", version: "0.1.0" },
        },
      }),
    )
    if (init.sid) headers["mcp-session-id"] = init.sid

    await post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), init.sid ?? undefined)

    const list = await post(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      init.sid ?? undefined,
    )

    const tools: string[] = []
    for (const frame of parseHubResponse(list.ct, list.raw)) {
      try {
        const msg = JSON.parse(frame) as JsonRpc
        const result = msg.result as { tools?: { name?: string }[] } | undefined
        for (const tool of result?.tools ?? []) {
          if (tool.name) tools.push(tool.name)
        }
      } catch {
        // ignore
      }
    }
    const servers = [...new Set(tools.map(serverOfTool))].filter(Boolean).sort()
    return { ok: true, tools, servers }
  } catch (err) {
    return { ok: false, tools: [], servers: [], error: errMessage(err) }
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function describeEvent(event: unknown): string {
  if (event && typeof event === "object" && "message" in event) {
    return String((event as { message: unknown }).message)
  }
  return "unknown"
}
