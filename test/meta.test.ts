import { describe, expect, test } from "bun:test"
import {
  META_TOOL_DEFS,
  catalogFromFrame,
  handleDescribeTool,
  handleSearchTools,
  metaToolsListFrame,
  rewriteCallTool,
  searchCatalog,
  toolNameOf,
  type ToolDef,
} from "../src/meta.ts"

const catalog: ToolDef[] = [
  {
    name: "memory__search_nodes",
    description: "Search the knowledge graph",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "x".repeat(300) } },
    },
  },
  { name: "amap__maps_weather", description: "查询天气", inputSchema: { type: "object" } },
  { name: "openviking__search", description: "向量检索知识库", inputSchema: { type: "object" } },
  { name: "blinko__searchBlinko", description: "搜索笔记", inputSchema: { type: "object" } },
]

describe("元工具模式", () => {
  test("tools/list 固定 3 个元工具且回帧很小", () => {
    expect(META_TOOL_DEFS.map((t) => t.name)).toEqual(["search_tools", "describe_tool", "call_tool"])
    const huge = Array.from({ length: 200 }, (_, i) => ({ name: `x__tool_${i}`, description: "a".repeat(500) }))
    const frame = metaToolsListFrame(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: huge } }),
    )
    expect(new TextEncoder().encode(frame).length).toBeLessThan(4 * 1024)
    expect(JSON.parse(frame).result.tools).toHaveLength(3)
  })

  test("关键词检索命中工具名与中文描述", () => {
    expect(searchCatalog(catalog, "weather").map((t) => t.name)).toContain("amap__maps_weather")
    expect(searchCatalog(catalog, "笔记").map((t) => t.name)).toContain("blinko__searchBlinko")
    expect(searchCatalog(catalog, "knowledge").map((t) => t.name)).toContain("memory__search_nodes")
    expect(searchCatalog(catalog, "完全不相干的词")).toEqual([])
  })

  test("search_tools 本地返回命中工具且定义已精简", () => {
    const frame = handleSearchTools(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "search_tools", arguments: { query: "search" } },
      },
      catalog,
    )
    const msg = JSON.parse(frame)
    expect(msg.id).toBe(2)
    const text = msg.result.content[0].text as string
    expect(text).toContain("memory__search_nodes")
    expect(text).not.toContain("x".repeat(121))
  })

  test("describe_tool 返回完整工具定义", () => {
    const frame = handleDescribeTool(
      {
        jsonrpc: "2.0",
        id: 3,
        params: { arguments: { toolName: "amap__maps_weather" } },
      },
      catalog,
    )
    const text = JSON.parse(frame).result.content[0].text as string
    expect(JSON.parse(text).name).toBe("amap__maps_weather")
    const missing = handleDescribeTool(
      { jsonrpc: "2.0", id: 4, params: { arguments: { toolName: "nope" } } },
      catalog,
    )
    expect(JSON.parse(missing).error.code).toBe(-32000)
  })

  test("call_tool 还原成真实 tools/call", () => {
    const raw = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { toolName: "amap__maps_weather", arguments: { city: "北京" } },
      },
    })
    const rewritten = rewriteCallTool(raw)
    expect(rewritten).not.toBeNull()
    const msg = JSON.parse(rewritten!)
    expect(msg.params.name).toBe("amap__maps_weather")
    expect(msg.params.arguments).toEqual({ city: "北京" })
    expect(toolNameOf(rewritten!)).toBe("amap__maps_weather")

    const bad = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "call_tool", arguments: {} },
    })
    expect(rewriteCallTool(bad)).toBeNull()
  })

  test("工具目录按白名单过滤", () => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      result: { tools: [...catalog, { name: "secret__do_it" }] },
    })
    expect(catalogFromFrame(frame, ["memory", "amap"]).map((t) => t.name)).toEqual([
      "memory__search_nodes",
      "amap__maps_weather",
    ])
  })
})
