// 侧边栏页面：与设置面板共用同一份 magpie.options（targets 多目标 + catalog 服务目录）。
// 页面由 <script defer> 作为普通脚本加载，顶层 await 非法，必须包在 async IIFE 内。

;(async () => {
await magpie.ready

const $ = (id) => document.getElementById(id)
const msg = $("msg")
const list = $("targets")
const current = $("current")

function show(text, kind = "") {
  msg.textContent = text
  msg.className = `msg ${kind}`
}

let seq = 0
const newId = () => `xz-${Date.now().toString(36)}-${++seq}`

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c])
}

/** 普通模式下后端记录过超长/1009 告警时显示红色提示；已开元工具模式的目标自动隐藏 */
function renderAlerts(opts) {
  const box = $("alert")
  const items = Array.isArray(opts?.alerts?.items) ? opts.alerts.items : []
  const targets = Array.isArray(opts?.targets) ? opts.targets : []
  const byId = new Map(targets.map((t) => [t.id, t]))
  const active = items.filter((a) => {
    const t = byId.get(a.id)
    return t && t.metaTools !== true && (a.kind === "oversize" || a.kind === "1009")
  })
  if (!active.length) {
    box.hidden = true
    box.textContent = ""
    return
  }
  box.hidden = false
  box.innerHTML = `
    <strong>⚠ 工具列表过大告警</strong>
    <p>${active.map((a) => escapeHtml(a.name || a.id)).join("、")} 未开启「元工具模式」时，tools/list 会超过小智约 64KB 的帧上限：工具可能被裁剪，甚至触发 1009 断连。</p>
    <p>建议为这些小智勾选「元工具模式」（tools/list 只返回 3 个入口，工具再多也不会超限），或减少开放的 MCP 服务。</p>
  `
}

/** 把一个字符串按逗号拆成服务名数组 */
function splitServers(text) {
  return String(text || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean)
}

/**
 * MCP 服务多选下拉：
 * - 勾选框来自 options.catalog（Magpie 资源库里的 MCP 服务）
 * - 已保存但不在 catalog 里的服务名放进「自定义」输入框，避免丢失
 * - 不勾任何且不填自定义 = 全部开放
 */
function makeServerPicker(row, target) {
  const picked = new Set(Array.isArray(target.servers) ? target.servers : [])
  const known = new Set(catalog.map((s) => s.name))
  const custom = [...picked].filter((name) => !known.has(name))

  const items = catalog.length
    ? catalog.map((s) => {
        const title = s.title && s.title !== s.name ? s.title : s.name
        const count = Number.isFinite(s.toolCount) ? `${s.toolCount} 个工具` : ""
        return `
          <label class="srv-item">
            <input type="checkbox" class="srv-cb" value="${escapeHtml(s.name)}" ${picked.has(s.name) ? "checked" : ""}>
            <span class="srv-name">${escapeHtml(title)}</span>
            ${title !== s.name ? `<small class="srv-id">${escapeHtml(s.name)}</small>` : ""}
            ${count ? `<small class="srv-count">${count}</small>` : ""}
          </label>`
      }).join("")
    : `<p class="srv-empty">资源库里还没有 MCP 服务。可在下方手动填写服务名，或在 Magpie 资源库 → MCP 添加服务后刷新页面。</p>`

  const box = document.createElement("div")
  box.className = "srv-picker"
  box.innerHTML = `
    <button type="button" class="srv-trigger" data-act="srv-toggle" aria-expanded="false">
      <span class="srv-summary"></span>
      <span class="srv-caret" aria-hidden="true">▾</span>
    </button>
    <div class="srv-panel" hidden>
      <div class="srv-tools">
        <button type="button" class="link" data-act="srv-all">全选</button>
        <button type="button" class="link" data-act="srv-none">清空（= 全部开放）</button>
      </div>
      <div class="srv-list">${items}</div>
      <label class="srv-custom">
        <span>其它服务名（逗号分隔，可填 catalog 之外的）</span>
        <input name="serversCustom" type="text" placeholder="如 filesystem,weather"
               value="${escapeHtml(custom.join(","))}" autocomplete="off" spellcheck="false">
      </label>
    </div>
  `

  const trigger = box.querySelector('[data-act="srv-toggle"]')
  const panel = box.querySelector(".srv-panel")
  const summary = box.querySelector(".srv-summary")
  const customInput = box.querySelector('input[name="serversCustom"]')

  function chosen() {
    return [...box.querySelectorAll(".srv-cb:checked")].map((cb) => cb.value)
  }
  function refreshSummary() {
    const total = new Set([...chosen(), ...splitServers(customInput.value)]).size
    summary.textContent = total ? `已开放 ${total} 个服务` : "全部 MCP 服务（未限制）"
    trigger.classList.toggle("active", total > 0)
  }
  trigger.addEventListener("click", () => {
    const open = panel.hidden
    panel.hidden = !open
    trigger.setAttribute("aria-expanded", String(open))
  })
  box.querySelector('[data-act="srv-all"]').addEventListener("click", () => {
    box.querySelectorAll(".srv-cb").forEach((cb) => { cb.checked = true })
    refreshSummary()
  })
  box.querySelector('[data-act="srv-none"]').addEventListener("click", () => {
    box.querySelectorAll(".srv-cb").forEach((cb) => { cb.checked = false })
    customInput.value = ""
    refreshSummary()
  })
  customInput.addEventListener("input", refreshSummary)
  box.addEventListener("change", refreshSummary)
  refreshSummary()

  row.__servers = () => [...new Set([...chosen(), ...splitServers(customInput.value)])]
  return box
}

function addRow(target = {}) {
  const row = document.createElement("div")
  row.className = "target-row"
  row.dataset.id = target.id || newId()
  row.innerHTML = `
    <label class="grow">
      <span>名称</span>
      <input name="name" placeholder="如 客厅小智" value="${escapeHtml(target.name || "")}">
    </label>
    <label>
      <span>小智 WebSocket 端点 <em>必填</em> <button type="button" class="link" data-act="toggle" aria-label="显示或隐藏端点">显示</button></span>
      <input name="endpoint" type="password" placeholder="wss://api.xiaozhi.me/mcp/…"
             value="${escapeHtml(target.endpoint || "")}" autocomplete="off" spellcheck="false">
    </label>
    <div class="srv-field">
      <span>开放的 MCP 服务 <em>不选 = 全部</em></span>
    </div>
    <div class="row opts-row">
      <label class="check-inline">
        <input type="checkbox" name="enabled" ${target.enabled !== false ? "checked" : ""}>
        <span>启用</span>
      </label>
      <label class="check-inline" title="tools/list 只返回 3 个元工具，工具再多也不会超过小智帧大小限制">
        <input type="checkbox" name="metaTools" ${target.metaTools === true ? "checked" : ""}>
        <span>元工具模式</span>
      </label>
      <button type="button" class="ghost danger" data-act="del">删除</button>
    </div>
  `
  row.querySelector('[data-act="del"]').addEventListener("click", () => row.remove())
  const toggle = row.querySelector('[data-act="toggle"]')
  const epInput = row.querySelector('input[name="endpoint"]')
  toggle.addEventListener("click", () => {
    const show = epInput.type === "password"
    epInput.type = show ? "text" : "password"
    toggle.textContent = show ? "隐藏" : "显示"
  })
  row.insertBefore(makeServerPicker(row, target), row.querySelector(".srv-field").nextSibling)
  list.appendChild(row)
}

function collect() {
  const targets = [...list.children].map((row) => {
    const get = (n) => row.querySelector(`input[name="${n}"]`)
    return {
      id: row.dataset.id,
      name: get("name").value.trim() || "未命名小智",
      endpoint: get("endpoint").value.trim(),
      enabled: get("enabled").checked,
      metaTools: !!get("metaTools")?.checked,
      servers: row.__servers ? row.__servers() : [],
    }
  })
  // options.set 是整体替换：先带回原 options，保住后端写入的 catalog 等字段
  const next = { ...rawOpts, targets }
  const timeout = Number($("timeoutMs").value)
  const backoff = Number($("backoffMs").value)
  if (Number.isFinite(timeout) && timeout > 0) next.timeoutMs = timeout
  else delete next.timeoutMs
  if (Number.isFinite(backoff) && backoff > 0) next.backoffMs = backoff
  else delete next.backoffMs
  return next
}

let catalog = []
let rawOpts = {}
let lastSavedAt = 0
try {
  const opts = await magpie.options.get()
  rawOpts = opts && typeof opts === "object" ? opts : {}
  catalog = Array.isArray(opts.catalog?.servers) ? opts.catalog.servers : []
  const targets = Array.isArray(opts.targets) && opts.targets.length
    ? opts.targets
    : opts.endpoint
      ? [{ id: "default", name: "默认小智", endpoint: opts.endpoint, enabled: true, servers: opts.servers || [] }]
      : [{}]
  targets.forEach(addRow)
  $("timeoutMs").value = opts.timeoutMs || ""
  $("backoffMs").value = opts.backoffMs || ""
  const label = catalog.length ? ` · ${catalog.length} 个 MCP 服务可选` : ""
  current.textContent = `共 ${targets.length} 个小智${label}`
  renderAlerts(opts)
} catch (err) {
  addRow()
  show(`读取配置失败：${err?.message || err}`, "err")
}

$("add").addEventListener("click", () => addRow())

// 沙盒 iframe 无 allow-forms：<form> 提交会被浏览器拦截，改用按钮 click。
$("save").addEventListener("click", async () => {
  if (Date.now() - lastSavedAt < 1000) {
    show("保存太频繁，请稍后再试", "err")
    return
  }
  lastSavedAt = Date.now()

  const next = collect()
  if (!next.targets.length) { show("至少添加一个小智目标", "err"); return }
  for (const t of next.targets) {
    if (!t.endpoint) { show(`「${t.name}」缺少端点`, "err"); return }
    if (!/^wss?:\/\//i.test(t.endpoint)) { show(`「${t.name}」端点需以 ws:// 或 wss:// 开头`, "err"); return }
  }

  const save = $("save")
  save.disabled = true
  try {
    const saved = await magpie.options.set(next)
    current.textContent = `已保存 ${saved.targets?.length || 0} 个小智`
    renderAlerts(saved && saved.targets ? saved : { ...rawOpts, targets: next.targets })
    show("已保存。桥接约 2 秒后自动应用，未改动的小智不中断。", "ok")
  } catch (err) {
    show(`保存失败：${err?.message || err}`, "err")
  } finally {
    save.disabled = false
  }
})
})()
