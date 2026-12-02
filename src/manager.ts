/**
 * 多小智桥接管理器。
 *
 * 每个小智一条独立的 WebSocket ↔ Magpie Hub 链路，拥有自己的
 * endpoint / servers 白名单 / session。配置变更时只重建受影响的目标，
 * 其它小智不中断。
 */

import { Bridge, type BridgeStatus } from "./bridge.ts"
import { targetConfig, type BridgeConfig, type MultiConfig, type XiaoZhiTarget } from "./config.ts"

type Logger = (level: "info" | "warn" | "error" | "debug", msg: string) => void

const defaultLogger: Logger = (level, msg) => {
  console.error(`[xiaozhi-bridge/${level}] ${msg}`)
}

/** 决定某个目标是否需要重建的字段指纹 */
function targetFingerprint(t: XiaoZhiTarget, multi: MultiConfig): string {
  return JSON.stringify({
    endpoint: t.endpoint,
    enabled: t.enabled,
    servers: t.servers,
    metaTools: t.metaTools === true,
    hubUrl: t.hubUrl ?? multi.hubUrl,
    gatewayKey: t.gatewayKey ?? multi.gatewayKey,
    timeoutMs: multi.timeoutMs,
    backoffMs: multi.backoffMs,
    maxBackoffMs: multi.maxBackoffMs,
  })
}

export type ManagedBridgeStatus = BridgeStatus & { id: string; enabled: boolean }

export class BridgeManager {
  private bridges = new Map<string, { bridge: Bridge; fingerprint: string }>()
  private cfg: MultiConfig

  constructor(
    initial: MultiConfig,
    private log: Logger = defaultLogger,
  ) {
    this.cfg = initial
  }

  /** 应用新配置，返回变更摘要 */
  apply(next: MultiConfig): { added: string[]; removed: string[]; updated: string[]; unchanged: string[] } {
    this.cfg = next
    const wanted = new Map(next.targets.filter((t) => t.enabled).map((t) => [t.id, t]))
    const result = { added: [] as string[], removed: [] as string[], updated: [] as string[], unchanged: [] as string[] }

    // 移除已删除 / 已关闭 / 端点空的目标
    for (const [id, entry] of this.bridges) {
      if (!wanted.has(id)) {
        entry.bridge.stop()
        this.bridges.delete(id)
        result.removed.push(id)
        this.log("info", `已停止小智 [${id}]`)
      }
    }

    // 新增或按需重建
    for (const [id, target] of wanted) {
      const fp = targetFingerprint(target, next)
      const existing = this.bridges.get(id)
      if (!existing) {
        const bridge = new Bridge(this.makeConfig(target), this.log)
        bridge.start()
        this.bridges.set(id, { bridge, fingerprint: fp })
        result.added.push(id)
        this.log(
          "info",
          `已启动小智 [${id}] ${target.name} · ${target.servers.length ? target.servers.join(",") : "全部 MCP 服务"}${target.metaTools ? " · 元工具模式" : ""}`,
        )
      } else if (existing.fingerprint !== fp) {
        existing.bridge.stop()
        const bridge = new Bridge(this.makeConfig(target), this.log)
        bridge.start()
        this.bridges.set(id, { bridge, fingerprint: fp })
        result.updated.push(id)
        this.log("info", `已更新小智 [${id}] ${target.name}`)
      } else {
        result.unchanged.push(id)
      }
    }

    return result
  }

  start(): void {
    this.apply(this.cfg)
  }

  stopAll(): void {
    for (const entry of this.bridges.values()) entry.bridge.stop()
    this.bridges.clear()
  }

  status(): ManagedBridgeStatus[] {
    const targets = new Map(this.cfg.targets.map((t) => [t.id, t]))
    return [...this.bridges.entries()].map(([id, entry]) => ({
      id,
      enabled: targets.get(id)?.enabled ?? true,
      ...entry.bridge.status(),
    }))
  }

  /** 包含已配置但未启用（或端点为空）的目标，便于 UI 展示完整状态 */
  allStatus(): ManagedBridgeStatus[] {
    return this.cfg.targets.map((t) => {
      const entry = this.bridges.get(t.id)
      if (entry) return { id: t.id, enabled: t.enabled, ...entry.bridge.status() }
      return {
        id: t.id,
        enabled: t.enabled,
        running: false,
        connected: false,
        attempt: 0,
        label: t.name,
        endpoint: t.endpoint ? `${t.endpoint.slice(0, 12)}…` : "(未配置)",
        hubUrl: t.hubUrl ?? this.cfg.hubUrl,
        servers: t.servers,
        initialized: false,
        metaTools: t.metaTools === true,
        catalogSize: 0,
        oversizeBytes: 0,
        error1009: false,
        sessionId: null,
        forwarded: 0,
        lastError: t.enabled ? null : "已禁用",
      }
    })
  }

  private makeConfig(target: XiaoZhiTarget): BridgeConfig {
    return targetConfig(this.cfg, target)
  }
}
