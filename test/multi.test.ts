import { describe, expect, test } from "bun:test"
import { toolAllowed, filterToolsFrame, blockedToolCall, serverOfTool } from "../src/filter.ts"
import { resolveMultiConfig, targetConfig, redactedMultiConfig } from "../src/config.ts"
import { BridgeManager } from "../src/manager.ts"

describe("MCP 服务白名单过滤", () => {
  test("工具名前缀匹配：覆盖 __ 和 _ 两种格式，不误伤相似前缀", () => {
    expect(serverOfTool("filesystem__read_file")).toBe("filesystem")
    expect(toolAllowed("filesystem__read_file", ["filesystem"])).toBe(true)
    expect(toolAllowed("weather_now", ["weather"])).toBe(true)
    expect(toolAllowed("filesystem__read_file", ["weather"])).toBe(false)
    expect(toolAllowed("foobar__x", ["foo"])).toBe(false) // foo_ 前缀不误伤
    expect(toolAllowed("anything", [])).toBe(true) // 空白名单 = 全部
  })

  test("tools/list 响应只保留白名单工具", () => {
    const frame = JSON.stringify({
      jsonrpc: "2.0", id: 2,
      result: { tools: [
        { name: "filesystem__read" },
        { name: "weather_now" },
        { name: "filesystem__write" },
      ] },
    })
    const out = JSON.parse(filterToolsFrame(frame, ["filesystem"]))
    expect(out.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "filesystem__read", "filesystem__write",
    ])
  })

  test("非 tools/list 消息原样返回；白名单为空时不改帧", () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } })
    expect(filterToolsFrame(init, ["weather"])).toBe(init)
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "x_y" }] } })
    expect(filterToolsFrame(list, [])).toBe(list)
  })

  test("tools/call 命中非白名单工具时拦截，白名单内放行", () => {
    const call = (name: string) => JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: {} },
    })
    expect(blockedToolCall(call("weather_now"), ["filesystem"])).toContain("weather_now")
    expect(blockedToolCall(call("filesystem__read"), ["filesystem"])).toBeNull()
    expect(blockedToolCall(call("anything"), [])).toBeNull()
    expect(blockedToolCall(JSON.stringify({ jsonrpc: "2.0", method: "initialize" }), ["foo"])).toBeNull()
  })
})

describe("多目标配置", () => {
  test("解析 targets 数组，保留各自 servers 与开关", () => {
    const cfg = resolveMultiConfig({
      targets: [
        { id: "a", name: "客厅", endpoint: "wss://x/1", enabled: true, servers: ["filesystem", "weather"] },
        { id: "b", name: "卧室", endpoint: "wss://x/2", enabled: false, servers: [] },
        { id: "c", endpoint: "", servers: ["x"] }, // 无端点，跳过
      ],
      gatewayKey: "sk-test",
    })
    expect(cfg.targets.length).toBe(2)
    expect(cfg.targets[0].servers).toEqual(["filesystem", "weather"])
    expect(cfg.targets[1].enabled).toBe(false)
    expect(cfg.gatewayKey).toBe("sk-test")

    const bc = targetConfig(cfg, cfg.targets[0])
    expect(bc.servers).toEqual(["filesystem", "weather"])
    expect(bc.gatewayKey).toBe("sk-test")
  })

  test("旧单 endpoint 格式兼容为一个默认目标", () => {
    const cfg = resolveMultiConfig({ endpoint: "wss://old", servers: ["news"] })
    expect(cfg.targets.length).toBe(1)
    expect(cfg.targets[0].id).toBe("default")
    expect(cfg.targets[0].servers).toEqual(["news"])
  })

  test("摘要遮盖端点，不泄漏密钥", () => {
    const cfg = resolveMultiConfig({
      targets: [{ id: "a", endpoint: "wss://api.xiaozhi.me/mcp/SECRET123", name: "A" }],
      gatewayKey: "sk-super-secret",
    })
    const s = JSON.stringify(redactedMultiConfig(cfg))
    expect(s).not.toContain("SECRET123")
    expect(s).not.toContain("sk-super-secret")
    expect(s).toContain("已配置")
  })
})

describe("多实例管理器", () => {
  const mkTarget = (id: string, endpoint: string, servers: string[] = []) => ({
    id, name: id, endpoint, enabled: true, servers,
  })

  test("新增/更新/删除目标时只重建变化的目标", () => {
    const base = resolveMultiConfig({
      targets: [mkTarget("a", "wss://x/a"), mkTarget("b", "wss://x/b")],
    })
    const manager = new BridgeManager(base, () => {})
    // 用假端点，start 不会真的连上（DNS 失败会重连，但不影响 map 行为）
    const first = manager.apply(base)
    expect(first.added.sort()).toEqual(["a", "b"])

    // 只改 b 的 servers
    const next = resolveMultiConfig({
      targets: [mkTarget("a", "wss://x/a"), mkTarget("b", "wss://x/b", ["weather"])],
    })
    const second = manager.apply(next)
    expect(second.updated).toEqual(["b"])
    expect(second.unchanged).toEqual(["a"])
    expect(second.added).toEqual([])

    // 删掉 a
    const third = manager.apply(resolveMultiConfig({ targets: [mkTarget("b", "wss://x/b", ["weather"])] }))
    expect(third.removed).toEqual(["a"])

    manager.stopAll()
    expect(manager.status().length).toBe(0)
  })

  test("禁用的目标不启动，但 allStatus 仍列出", () => {
    const cfg = resolveMultiConfig({
      targets: [{ ...mkTarget("off", "wss://x/off"), enabled: false }],
    })
    const manager = new BridgeManager(cfg, () => {})
    manager.apply(cfg)
    expect(manager.status().length).toBe(0)
    const all = manager.allStatus()
    expect(all.length).toBe(1)
    expect(all[0].enabled).toBe(false)
    manager.stopAll()
  })
})
