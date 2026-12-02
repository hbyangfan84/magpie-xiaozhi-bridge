import { describe, expect, test } from "bun:test"
import { compactToolsFrame, SAFE_FRAME_BYTES } from "../src/filter.ts"

function toolsFrame(tools: unknown[]): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools } })
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

describe("compactToolsFrame", () => {
  test("非 tools/list 帧原样返回", () => {
    const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ text: "ok" }] } })
    const result = compactToolsFrame(frame)
    expect(result.text).toBe(frame)
    expect(result.dropped).toBe(0)
    expect(result.trimmed).toBe(false)
  })

  test("精简描述与 schema 元数据，保留工具名", () => {
    const frame = toolsFrame([
      {
        name: "openviking__add_resource",
        description: "说".repeat(500),
        inputSchema: {
          type: "object",
          properties: {
            uri: { type: "string", description: "参".repeat(200), examples: ["x"] },
          },
        },
      },
    ])
    const result = compactToolsFrame(frame)
    const tool = JSON.parse(result.text).result.tools[0]
    expect(tool.name).toBe("openviking__add_resource")
    expect(tool.description.length).toBe(401)
    expect(tool.inputSchema.properties.uri.description.length).toBe(121)
    expect(tool.inputSchema.properties.uri.examples).toBeUndefined()
    expect(result.dropped).toBe(0)
    expect(result.trimmed).toBe(true)
  })

  test("超预算时按服务轮询裁剪，各服务都保留工具且不超限", () => {
    const tools: unknown[] = []
    for (const server of ["amap", "memory", "openviking"]) {
      for (let i = 0; i < 20; i++) {
        tools.push({
          name: `${server}__tool_${i}`,
          description: "d".repeat(300),
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        })
      }
    }
    const budget = 4096
    const result = compactToolsFrame(toolsFrame(tools), budget)
    expect(bytes(result.text)).toBeLessThanOrEqual(budget)
    expect(result.dropped).toBeGreaterThan(0)
    const kept = JSON.parse(result.text).result.tools as { name: string }[]
    expect(kept.length).toBe(tools.length - result.dropped)
    expect(new Set(kept.map((t) => t.name.split("__")[0])).size).toBe(3)
  })

  test("默认预算低于小智 1009 阈值", () => {
    expect(SAFE_FRAME_BYTES).toBeLessThan(64 * 1024)
  })
})
