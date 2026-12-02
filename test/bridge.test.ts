import { describe, expect, test } from "bun:test"
import { Bridge } from "../src/bridge.ts"
import type { BridgeConfig } from "../src/config.ts"
import { parseSSE } from "../src/sse.ts"

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {}, close() {}, error() {} } })
  const p = s.port
  s.stop()
  return p
}

describe("SSE 解析", () => {
  test("拆出多条 data 帧，忽略注释与心跳", () => {
    const raw = `: keepalive\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\n\ndata: [DONE]\n\n`
    expect(parseSSE(raw)).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","method":"notifications/x"}',
    ])
  })

  test("多行 data 合并", () => {
    expect(parseSSE("data: {\"a\":\ndata: 1}\n\n")).toEqual(['{"a":\n1}'])
  })
})

describe("桥接端到端", () => {
  test("initialize 拿到 session id 并透传 tools/list 结果", async () => {
    const hubPort = freePort()
    const wsPort = freePort()
    const seenHeaders: Record<string, string>[] = []

    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: hubPort,
      async fetch(req) {
        const body = await req.text()
        seenHeaders.push(Object.fromEntries(req.headers.entries()))
        const msg = JSON.parse(body) as { method?: string; id?: number }
        const baseHeaders: Record<string, string> = {
          "content-type": "text/event-stream",
        }
        if (msg.method === "initialize") {
          baseHeaders["mcp-session-id"] = "sess-abc123"
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
            { headers: baseHeaders },
          )
        }
        if (msg.method === "notifications/initialized") {
          return new Response(null, { status: 202 })
        }
        if (msg.method === "tools/list") {
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "magpie__echo" }] } })}\n\n`,
            { headers: baseHeaders },
          )
        }
        return new Response(null, { status: 202 })
      },
    })

    const received: string[] = []
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: wsPort,
      fetch(req, server) {
        if (server.upgrade(req)) return
        return new Response("upgrade failed", { status: 500 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }))
        },
        message(_ws, msg) {
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString()
          received.push(text)
          const parsed = JSON.parse(text) as { id?: number }
          if (parsed.id === 1) {
            _ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
            _ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))
          }
        },
      },
    })

    const cfg: BridgeConfig = {
      endpoint: `ws://127.0.0.1:${wsPort}`,
      hubUrl: `http://127.0.0.1:${hubPort}/mcp/magpie/hub`,
      timeoutMs: 5000,
      backoffMs: 50,
      maxBackoffMs: 100,
      passthrough: false,
    }

    const bridge = new Bridge(cfg, () => {})
    bridge.start()

    const deadline = Date.now() + 4000
    while (received.length < 2 && Date.now() < deadline) {
      await Bun.sleep(20)
    }

    bridge.stop()
    wsServer.stop(true)
    hub.stop(true)

    expect(received.length).toBe(2)
    const results = received.map((r) => JSON.parse(r))
    expect(results[0].result.protocolVersion).toBe("2025-06-18")
    expect(results[1].result.tools[0].name).toBe("magpie__echo")

    // 初始化之后的请求必须带 mcp-session-id
    const withSession = seenHeaders.filter((h) => h["mcp-session-id"] === "sess-abc123")
    expect(withSession.length).toBeGreaterThanOrEqual(1)
    expect(bridge.status().initialized).toBe(false) // stop() 会清空 session
  })

  test("hub 返回 500 时回 JSON-RPC error，避免小智悬挂", async () => {
    const hubPort = freePort()
    const wsPort = freePort()

    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: hubPort,
      fetch() {
        return new Response("boom", { status: 500 })
      },
    })

    const received: string[] = []
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: wsPort,
      fetch(req, server) {
        if (server.upgrade(req)) return
        return new Response("x", { status: 500 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} }))
        },
        message(_ws, msg) {
          received.push(typeof msg === "string" ? msg : Buffer.from(msg).toString())
        },
      },
    })

    const cfg: BridgeConfig = {
      endpoint: `ws://127.0.0.1:${wsPort}`,
      hubUrl: `http://127.0.0.1:${hubPort}/mcp/magpie/hub`,
      timeoutMs: 2000,
      backoffMs: 50,
      maxBackoffMs: 100,
      passthrough: false,
    }
    const bridge = new Bridge(cfg, () => {})
    bridge.start()

    const deadline = Date.now() + 3000
    while (received.length < 1 && Date.now() < deadline) await Bun.sleep(20)

    bridge.stop()
    wsServer.stop(true)
    hub.stop(true)

    expect(received.length).toBe(1)
    expect(JSON.parse(received[0]).error.code).toBe(-32000)
    expect(bridge.status().lastError).toContain("hub 500")
  })

  test("元工具模式：tools/list 只回 3 个元工具，search 本地处理，call 转发真实工具名", async () => {
    const hubPort = freePort()
    const wsPort = freePort()
    const hubCalls: { method: string; name?: string }[] = []

    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: hubPort,
      async fetch(req) {
        const msg = JSON.parse(await req.text()) as {
          method?: string
          id?: number
          params?: { name?: string }
        }
        hubCalls.push({ method: msg.method ?? "", name: msg.params?.name })
        const headers = { "content-type": "text/event-stream" }
        if (msg.method === "initialize") {
          headers["mcp-session-id"] = "sess-meta"
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
            { headers },
          )
        }
        if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (msg.method === "tools/list") {
          const tools = Array.from({ length: 30 }, (_, i) => ({
            name: i === 0 ? "magpie__echo" : `magpie__tool_${i}`,
            description: "d".repeat(500),
          }))
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } })}\n\n`,
            { headers },
          )
        }
        if (msg.method === "tools/call") {
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`,
            { headers },
          )
        }
        return new Response(null, { status: 202 })
      },
    })

    const received: string[] = []
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: wsPort,
      fetch(req, server) {
        if (server.upgrade(req)) return
        return new Response("upgrade failed", { status: 500 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }))
        },
        message(ws, msg) {
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString()
          received.push(text)
          const parsed = JSON.parse(text) as { id?: number }
          if (parsed.id === 1) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))
          } else if (parsed.id === 2) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "search_tools", arguments: { query: "echo" } },
              }),
            )
          } else if (parsed.id === 3) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                  name: "call_tool",
                  arguments: { toolName: "magpie__echo", arguments: { text: "hi" } },
                },
              }),
            )
          }
        },
      },
    })

    const cfg: BridgeConfig = {
      endpoint: `ws://127.0.0.1:${wsPort}`,
      hubUrl: `http://127.0.0.1:${hubPort}/hub`,
      timeoutMs: 5000,
      backoffMs: 50,
      maxBackoffMs: 100,
      passthrough: false,
      servers: [],
      label: "meta",
      metaTools: true,
    }

    const bridge = new Bridge(cfg, () => {})
    bridge.start()
    const deadline = Date.now() + 4000
    while (received.length < 4 && Date.now() < deadline) await Bun.sleep(20)

    const status = bridge.status()
    bridge.stop()
    wsServer.stop(true)
    hub.stop(true)

    expect(received.length).toBe(4)
    const results = received.map((r) => JSON.parse(r))
    expect(results[1].result.tools.map((t: { name: string }) => t.name)).toEqual([
      "search_tools",
      "describe_tool",
      "call_tool",
    ])
    expect(new TextEncoder().encode(received[1]).length).toBeLessThan(4 * 1024)
    expect(results[2].result.content[0].text).toContain("magpie__echo")
    expect(hubCalls.some((c) => c.name === "search_tools")).toBe(false)
    expect(hubCalls.some((c) => c.method === "tools/call" && c.name === "magpie__echo")).toBe(true)
    expect(results[3].result.content[0].text).toBe("ok")
    expect(status.metaTools).toBe(true)
    expect(status.catalogSize).toBe(30)
  })

  test("普通模式：tools/list 超限与 1009 断连都记录到 status", async () => {
    const hubPort = freePort()
    const wsPort = freePort()
    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: hubPort,
      async fetch(req) {
        const msg = JSON.parse(await req.text()) as { method?: string; id?: number }
        const headers = { "content-type": "text/event-stream" }
        if (msg.method === "initialize") {
          headers["mcp-session-id"] = "sess-big"
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n\n`,
            { headers },
          )
        }
        if (msg.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (msg.method === "tools/list") {
          // 远超小智 48KB 安全预算
          const tools = Array.from({ length: 200 }, (_, i) => ({
            name: `magpie__tool_${i}`,
            description: "d".repeat(1000),
          }))
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } })}\n\n`,
            { headers },
          )
        }
        return new Response(null, { status: 202 })
      },
    })

    const received: string[] = []
    const wsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: wsPort,
      fetch(req, server) {
        if (server.upgrade(req)) return
        return new Response("upgrade failed", { status: 500 })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }))
        },
        message(ws, msg) {
          const text = typeof msg === "string" ? msg : Buffer.from(msg).toString()
          received.push(text)
          const parsed = JSON.parse(text) as { id?: number }
          if (parsed.id === 1) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))
          } else if (parsed.id === 2) {
            // 模拟小智服务端判定消息过大，主动断开
            setTimeout(() => ws.close(1009, "message too big"), 30)
          }
        },
      },
    })

    const cfg: BridgeConfig = {
      endpoint: `ws://127.0.0.1:${wsPort}`,
      hubUrl: `http://127.0.0.1:${hubPort}/hub`,
      timeoutMs: 5000,
      backoffMs: 5000,
      maxBackoffMs: 5000,
      passthrough: false,
      servers: [],
      label: "oversize",
    }
    const bridge = new Bridge(cfg, () => {})
    bridge.start()
    const deadline = Date.now() + 5000
    while (received.length < 2 && Date.now() < deadline) await Bun.sleep(20)
    let status = bridge.status()
    while (!status.error1009 && Date.now() < deadline) {
      await Bun.sleep(20)
      status = bridge.status()
    }
    bridge.stop()
    wsServer.stop(true)
    hub.stop(true)

    expect(received.length).toBe(2)
    expect(status.oversizeBytes).toBeGreaterThan(48 * 1024)
    expect(status.error1009).toBe(true)
  })
})
