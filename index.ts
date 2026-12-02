/**
 * Magpie 插件入口（OpenCode v1 插件格式）。
 *
 * 插件与 Magpie 跑在同一个 Bun 进程里，因此桥接随插件加载自动启动：
 * - Hub 走本机回环（127.0.0.1:3425），免网关密钥 —— 表单不用填 Hub 地址和密钥
 * - 页面保存配置后轮询 plugins.json 自动热更新，只重建变化的小智，其他不断线
 *
 * 独立常驻进程仍可用 cli.ts（适合脱离 Magpie 单独跑），那是唯一需要密钥的场景。
 */

import {
  resolveMultiConfig,
  redactedMultiConfig,
  readPluginOptions,
  readMcpCatalog,
  saveCatalog,
  saveAlerts,
  optionsFingerprint,
  type BridgeAlert,
  type MultiConfig,
} from "./src/config.ts"
import { BridgeManager } from "./src/manager.ts"
import { probeHub } from "./src/bridge.ts"

type Options = Record<string, unknown>

/** 插件宿主内的固定 Hub：本机回环，免鉴权 */
const LOCAL_HUB = "http://127.0.0.1:3425/mcp/magpie/hub"

/**
 * 覆盖配置里的 Hub / 密钥。
 * 插件宿主内永远是本机调用，用户表单里可能残留旧版的 hubUrl/gatewayKey，一律忽略。
 */
function localize(multi: MultiConfig): MultiConfig {
  return {
    ...multi,
    hubUrl: LOCAL_HUB,
    gatewayKey: undefined,
    targets: multi.targets.map((t) => ({
      ...t,
      hubUrl: undefined,
      gatewayKey: undefined,
    })),
  }
}

export const XiaoZhiBridge = async (_input: unknown, options?: Options) => {
  // 配置文件是 source of truth；传入的 options 仅作为文件读不到时的兜底
  const fileOptions = readPluginOptions()
  const initial = Object.keys(fileOptions).length ? fileOptions : options ?? {}
  let cfg = localize(resolveMultiConfig(initial))
  const manager = new BridgeManager(cfg)

  // 加载即启动（测试时可设 MAGPIE_XIAOZHI_NO_AUTOSTART=1 关闭）
  if (process.env.MAGPIE_XIAOZHI_NO_AUTOSTART !== "1") {
    manager.start()
  }

  /**
   * 把 Magpie 资源库里的 MCP 服务目录写进插件 options，供页面下拉勾选。
   * 服务名没变就不写，避免 Magpie 检测到 plugins.json 变化后重载宿主。
   */
  const syncCatalog = () => {
    if (process.env.MAGPIE_XIAOZHI_NO_AUTOSTART === "1") return
    const catalog = readMcpCatalog()
    if (catalog.length) saveCatalog(catalog)
  }
  syncCatalog()

  /**
   * 普通模式下检测到 tools/list 超限或 1009 断连时，把告警写进 options，
   * 配置页面读到后显示红色提示。saveAlerts 只追加不存在的目标，
   * 所以写一次后即使宿主重载、告警重现也不会反复写盘。
   * 告警的「清除」由页面按当前 metaTools 状态判断，不写盘，避免重载循环。
   */
  const syncedAlerts = new Set<string>()
  const syncAlerts = () => {
    if (process.env.MAGPIE_XIAOZHI_NO_AUTOSTART === "1") return
    const pending: BridgeAlert[] = []
    for (const s of manager.allStatus()) {
      if (!s.enabled || (!s.oversizeBytes && !s.error1009)) continue
      if (syncedAlerts.has(s.id)) continue
      pending.push({
        id: s.id,
        name: s.label || s.id,
        kind: s.error1009 ? "1009" : "oversize",
      })
    }
    if (!pending.length) return
    saveAlerts(pending)
    for (const a of pending) syncedAlerts.add(a.id)
  }

  // 页面保存配置后自动应用：轮询 plugins.json 指纹，变化才重建
  let lastFingerprint = optionsFingerprint()
  let ticks = 0
  const watcher = setInterval(() => {
    const fingerprint = optionsFingerprint()
    if (fingerprint && fingerprint !== lastFingerprint) {
      lastFingerprint = fingerprint
      cfg = localize(resolveMultiConfig(readPluginOptions()))
      manager.apply(cfg)
    }
    // 普通模式下的超长告警：只写一次，供页面显示红色提示
    syncAlerts()
    // 每 30 秒顺带更新一次服务目录（用户在 Magpie 里增删 MCP 服务后能刷新）
    if (++ticks % 15 === 0) syncCatalog()
  }, 2_000)
  // 不阻止宿主退出
  ;(watcher as { unref?: () => void } | number)?.unref?.()

  return {
    tool: {
      xiaozhi_bridge_status: {
        description:
          "查看所有小智 MCP 桥接状态：每个目标的连接、端点（遮盖）、开放的 MCP 服务、转发计数。",
        args: {},
        async execute(): Promise<Record<string, unknown>> {
          return {
            config: redactedMultiConfig(cfg),
            targets: manager.allStatus(),
          }
        },
      },

      xiaozhi_bridge_doctor: {
        description:
          "诊断 Magpie MCP hub：列出当前资源库暴露的工具名与 MCP 服务名，用于填写每个小智的服务白名单。",
        args: {},
        async execute(): Promise<Record<string, unknown>> {
          const catalog = readMcpCatalog()
          const result = await probeHub({
            endpoint: "",
            hubUrl: cfg.hubUrl,
            gatewayKey: cfg.gatewayKey,
            timeoutMs: cfg.timeoutMs,
            backoffMs: cfg.backoffMs,
            maxBackoffMs: cfg.maxBackoffMs,
            passthrough: false,
            servers: [],
            label: "doctor",
          })
          return {
            ok: result.ok,
            hubUrl: cfg.hubUrl,
            // 目录来自资源库配置，空工具的服务也能列出；probeHub 用来确认 hub 可用
            catalog,
            servers: catalog.length ? catalog.map((s) => s.name) : result.servers,
            toolCount: result.tools.length,
            tools: result.tools.slice(0, 100),
            error: result.error ?? null,
          }
        },
      },

      xiaozhi_bridge_apply: {
        description: "重新读取配置并立即应用到所有小智桥接（只重建变化的目标）。",
        args: {},
        async execute(): Promise<Record<string, unknown>> {
          cfg = localize(resolveMultiConfig(readPluginOptions()))
          const changes = manager.apply(cfg)
          return { changes, targets: manager.allStatus() }
        },
      },

      xiaozhi_bridge_stop: {
        description: "停止当前进程内的所有小智桥接。",
        args: {},
        async execute(): Promise<Record<string, unknown>> {
          manager.stopAll()
          return { stopped: true, targets: manager.allStatus() }
        },
      },
    },
  }
}
