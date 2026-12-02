/**
 * MCP Streamable HTTP 响应解析。
 *
 * hub 的 POST 响应有两种形态：
 *   1. application/json —— 单条 JSON-RPC 消息
 *   2. text/event-stream —— 每行 `data: {...}` 一条 JSON-RPC 消息
 *
 * 小智侧 WebSocket 一帧一条 JSON-RPC 文本，所以 SSE 要拆成多条分别发送。
 */

export function parseHubResponse(contentType: string, body: string): string[] {
  if (!body.trim()) return []

  if (contentType.includes("text/event-stream")) {
    return parseSSE(body)
  }

  // JSON / 其他：原样交给调用方解析，桥接只做帧边界转发
  return [body]
}

export function parseSSE(text: string): string[] {
  const out: string[] = []
  let data: string[] = []

  const flush = () => {
    if (data.length === 0) return
    const payload = data.join("\n").trim()
    data = []
    if (!payload || payload === "[DONE]") return
    // 只收 JSON-RPC 消息，忽略心跳注释等
    try {
      JSON.parse(payload)
      out.push(payload)
    } catch {
      // 非 JSON 的 data 事件丢弃
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === "") {
      flush()
      continue
    }
    if (rawLine.startsWith("data:")) {
      let value = rawLine.slice(5)
      if (value.startsWith(" ")) value = value.slice(1)
      data.push(value)
      continue
    }
    // event: / id: / retry: / 注释行 —— 忽略
  }
  flush()
  return out
}
