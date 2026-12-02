import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  readPluginOptions,
  optionsFingerprint,
  resolveConfig,
  readMcpCatalog,
  saveCatalog,
  saveAlerts,
} from "../src/config.ts"

describe("plugins.json 配置读取", () => {
  test("读取本插件 options，忽略其它插件", () => {
    const dir = mkdtempSync(join(tmpdir(), "mzb-"))
    const path = join(dir, "plugins.json")
    try {
      writeFileSync(
        path,
        JSON.stringify({
          plugins: [
            { spec: "other-plugin", options: { endpoint: "wss://wrong" } },
            {
              spec: "/Users/x/magpie-xiaozhi-bridge",
              options: { endpoint: "wss://right", hubUrl: "http://hub", gatewayKey: "sk-1" },
            },
          ],
        }),
      )
      const opts = readPluginOptions(path)
      expect(opts.endpoint).toBe("wss://right")
      expect(opts.gatewayKey).toBe("sk-1")

      const cfg = resolveConfig(opts)
      expect(cfg.endpoint).toBe("wss://right")
      expect(cfg.hubUrl).toBe("http://hub")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("文件指纹随内容变化", () => {
    const dir = mkdtempSync(join(tmpdir(), "mzb-"))
    const path = join(dir, "plugins.json")
    try {
      writeFileSync(path, JSON.stringify({ plugins: [] }))
      const a = optionsFingerprint(path)
      Bun.sleepSync(5)
      writeFileSync(path, JSON.stringify({ plugins: [{ spec: "magpie-xiaozhi-bridge" }] }))
      const b = optionsFingerprint(path)
      expect(a).not.toBe(b)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("坏文件不抛错", () => {
    const dir = mkdtempSync(join(tmpdir(), "mzb-"))
    const path = join(dir, "plugins.json")
    try {
      writeFileSync(path, "not json")
      expect(readPluginOptions(path)).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("MCP 服务目录写入", () => {
  function fixture(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), "mzb-cat-"))
    const path = join(dir, "plugins.json")
    writeFileSync(path, JSON.stringify({
      plugins: [
        { spec: "other", options: { keep: 1 } },
        { spec: "/config/magpie-xiaozhi-bridge", options: { targets: [{ id: "a" }] } },
      ],
    }))
    return { dir, path }
  }

  test("saveCatalog 只写目录、不破坏 targets 与其它插件", () => {
    const { dir, path } = fixture()
    try {
      const catalog = [
        { name: "filesystem", toolCount: 3 },
        { name: "memory", title: "Memory", toolCount: 8 },
      ]
      expect(saveCatalog(catalog, path)).toBe(true)
      const data = JSON.parse(readFileSync(path, "utf8"))
      const mine = data.plugins.find((p: { spec: string }) => p.spec.includes("magpie-xiaozhi-bridge"))
      expect(mine.options.targets).toEqual([{ id: "a" }])
      expect(mine.options.catalog.servers).toEqual(catalog)
      expect(data.plugins[0].options).toEqual({ keep: 1 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("目录没变化时 saveCatalog 不再写（避免触发宿主重载）", () => {
    const { dir, path } = fixture()
    try {
      const catalog = [{ name: "memory", toolCount: 8 }]
      expect(saveCatalog(catalog, path)).toBe(true)
      const first = readFileSync(path, "utf8")
      expect(saveCatalog([{ name: "memory", toolCount: 8 }], path)).toBe(false)
      expect(readFileSync(path, "utf8")).toBe(first)
      // 工具数变化也算变化
      expect(saveCatalog([{ name: "memory", toolCount: 9 }], path)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("saveAlerts 追加告警，不破坏 targets/catalog 与其它插件", () => {
    const dir = mkdtempSync(join(tmpdir(), "mzb-alert-"))
    const path = join(dir, "plugins.json")
    try {
      writeFileSync(path, JSON.stringify({
        plugins: [
          { spec: "other", options: { keep: 1 } },
          {
            spec: "/config/magpie-xiaozhi-bridge",
            options: {
              targets: [{ id: "a", metaTools: false }],
              catalog: { servers: [{ name: "memory", toolCount: 8 }] },
            },
          },
        ],
      }))
      const added = [{ id: "a", name: "我的小智", kind: "oversize" }]
      expect(saveAlerts(added, path)).toBe(true)
      const data = JSON.parse(readFileSync(path, "utf8"))
      const mine = data.plugins.find((p: { spec: string }) => p.spec.includes("magpie-xiaozhi-bridge"))
      expect(mine.options.alerts.items).toEqual(added)
      expect(mine.options.targets).toEqual([{ id: "a", metaTools: false }])
      expect(mine.options.catalog.servers[0].name).toBe("memory")
      expect(data.plugins[0].options).toEqual({ keep: 1 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("同一目标的告警只写一次（避免写盘触发宿主重载循环）", () => {
    const dir = mkdtempSync(join(tmpdir(), "mzb-alert2-"))
    const path = join(dir, "plugins.json")
    try {
      writeFileSync(path, JSON.stringify({
        plugins: [{ spec: "/config/magpie-xiaozhi-bridge", options: { targets: [] } }],
      }))
      const alert = [{ id: "a", name: "A", kind: "1009" }]
      expect(saveAlerts(alert, path)).toBe(true)
      const first = readFileSync(path, "utf8")
      // 状态重现或被宿主重载后重新检测，都不应再写
      expect(saveAlerts(alert, path)).toBe(false)
      expect(readFileSync(path, "utf8")).toBe(first)
      // 新目标出现时才追加
      expect(saveAlerts([{ id: "b", name: "B", kind: "oversize" }], path)).toBe(true)
      const data = JSON.parse(readFileSync(path, "utf8"))
      expect(data.plugins[0].options.alerts.items.map((a: { id: string }) => a.id)).toEqual(["a", "b"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("readMcpCatalog 在文件缺失时返回空数组不抛错", () => {
    // 用一个不存在的配置目录，且不通 docker（测试环境无容器）
    const prev = process.env.MAGPIE_CONFIG_DIR
    process.env.MAGPIE_CONFIG_DIR = join(tmpdir(), "mzb-no-such-dir")
    try {
      expect(Array.isArray(readMcpCatalog())).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.MAGPIE_CONFIG_DIR
      else process.env.MAGPIE_CONFIG_DIR = prev
    }
  })
})
