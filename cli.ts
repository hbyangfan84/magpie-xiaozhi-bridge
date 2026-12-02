/**
 * 常驻桥接进程：bun run cli.ts
 *
 * 独立于 Magpie 插件宿主运行，避免插件重启导致小智侧断连。
 * 支持多个小智目标，每个目标独立链路 + 独立的 MCP 服务白名单。
 * 每 2 秒轮询 plugins.json：可视化页面保存新配置后，只重建受影响的目标。
 */

import {
  resolveMultiConfig,
  redactedMultiConfig,
  readPluginOptions,
  optionsFingerprint,
  pluginsJsonPath,
} from "./src/config.ts"
import { BridgeManager } from "./src/manager.ts"

const POLL_MS = 2_000

function buildConfig() {
  return resolveMultiConfig(readPluginOptions())
}

const cfg = buildConfig()

if (cfg.targets.length === 0) {
  console.error("没有配置任何小智目标。二选一：")
  console.error("  1) 在 Magpie 设置 → 插件 → 小智 MCP 桥接 面板里添加")
  console.error("  2) export MAGPIE_XIAOZHI_ENDPOINT='wss://…'")
  process.exit(1)
}

console.error("配置:", JSON.stringify(redactedMultiConfig(cfg)))
console.error("配置源:", pluginsJsonPath())

const manager = new BridgeManager(cfg)
manager.start()

let fingerprint = optionsFingerprint()

const timer = setInterval(() => {
  const next = optionsFingerprint()
  if (next === fingerprint) return
  fingerprint = next

  const newCfg = buildConfig()
  console.error("[watch] 检测到配置变更")
  const changes = manager.apply(newCfg)
  const summary = [
    changes.added.length && `新增 ${changes.added.join(",")}`,
    changes.updated.length && `更新 ${changes.updated.join(",")}`,
    changes.removed.length && `移除 ${changes.removed.join(",")}`,
  ].filter(Boolean)
  console.error(`[watch] ${summary.length ? summary.join(" · ") : "无变化"}`)
}, POLL_MS)

const shutdown = () => {
  console.error("正在停止所有桥接…")
  clearInterval(timer)
  manager.stopAll()
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
