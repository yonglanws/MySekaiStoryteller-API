/**
 * 浏览器端桥接层：在普通网页环境中实现与 Electron preload 相同形状的
 * window.electron.ipcRenderer / window.api 接口。
 *
 * - invoke  → POST /bridge/invoke/:channel        （JSON 请求/响应）
 * - invoke（二进制通道）→ POST /bridge/bin/:channel （裸二进制 body，其余参数走 query）
 * - tts/translation 代理 → POST /bridge/proxy/*    （JSON 请求，tts 为二进制响应）
 * - send/on → WebSocket /bridge/ws                （api:start-export 下行、export-result/on-error 上行）
 *
 * 通道语义与原 src/main/handlers/IpcHandler.ts 严格对齐（返回值形状、错误行为）。
 */

type IpcListener = (event: unknown, ...args: unknown[]) => void

const JSON_INVOKE_CHANNELS = new Set([
  'electron:frames-stream-start',
  'electron:frames-stream-repeat',
  'electron:frames-stream-finish',
  'electron:frames-stream-cancel',
  'electron:close-file-handle',
  'electron:get-temp-dir',
  'electron:get-temp-base-dir',
  'electron:delete-temp-file',
  'electron:api-remux-video-from-files',
  'electron:api-encode-frames-video'
])

const BINARY_INVOKE_CHANNELS = new Set([
  'electron:frames-stream-chunk',
  'electron:append-to-file',
  'electron:write-file-at',
  'electron:write-frame',
  'electron:write-frame-batch',
  'electron:write-temp-file'
])

let bridgeToken: string | null = null

function bridgeHeaders(base: Record<string, string>): Record<string, string> {
  return bridgeToken ? { ...base, 'x-mss-bridge-token': bridgeToken } : base
}

function encodeChannel(channel: string): string {
  return encodeURIComponent(channel)
}

async function invokeJson(channel: string, args: unknown[]): Promise<unknown> {
  const res = await fetch(`/bridge/invoke/${encodeChannel(channel)}`, {
    method: 'POST',
    headers: bridgeHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(args)
  })
  const data = (await res.json()) as { ok: boolean; result?: unknown; error?: string }
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Bridge invoke failed: ${channel} (HTTP ${res.status})`)
  }
  return data.result
}

function extractBinary(args: unknown[]): {
  meta: unknown[]
  binary: ArrayBuffer | Uint8Array | null
} {
  let binary: ArrayBuffer | Uint8Array | null = null
  const meta = args.map((arg) => {
    if (arg instanceof ArrayBuffer) {
      binary = arg
      return null
    }
    if (arg instanceof Uint8Array) {
      binary = arg
      return null
    }
    // 二进制也可能嵌在 payload 对象内（如 {filePath, data: ArrayBuffer}）
    if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
      const record = arg as Record<string, unknown>
      for (const key of Object.keys(record)) {
        const value = record[key]
        if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
          binary = value
          return { ...record, [key]: null }
        }
      }
    }
    return arg
  })
  return { meta, binary }
}

async function invokeBinary(channel: string, args: unknown[]): Promise<unknown> {
  const { meta, binary } = extractBinary(args)

  if (binary === null) {
    return invokeJson(channel, args)
  }

  const metaParam = encodeURIComponent(JSON.stringify(meta))
  const body: BodyInit =
    binary instanceof ArrayBuffer
      ? binary
      : binary.buffer instanceof ArrayBuffer
        ? (binary as Uint8Array<ArrayBuffer>)
        : binary.slice()
  const res = await fetch(`/bridge/bin/${encodeChannel(channel)}?args=${metaParam}`, {
    method: 'POST',
    headers: bridgeHeaders({ 'content-type': 'application/octet-stream' }),
    body
  })
  const data = (await res.json()) as { ok: boolean; result?: unknown; error?: string }
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Bridge binary invoke failed: ${channel} (HTTP ${res.status})`)
  }
  return data.result
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  if (channel === 'electron:tts-fetch') {
    return proxyFetch('/bridge/proxy/tts-fetch', args[0], 'arrayBuffer')
  }
  if (channel === 'electron:translation-fetch') {
    return proxyFetch('/bridge/proxy/translation-fetch', args[0], 'text')
  }
  if (BINARY_INVOKE_CHANNELS.has(channel) || JSON_INVOKE_CHANNELS.has(channel)) {
    return invokeBinaryOrJson(channel, args)
  }
  // 未知通道：明确报错，便于发现遗漏
  throw new Error(`Unsupported bridge channel: ${channel}`)
}

async function invokeBinaryOrJson(channel: string, args: unknown[]): Promise<unknown> {
  if (BINARY_INVOKE_CHANNELS.has(channel)) {
    return invokeBinary(channel, args)
  }
  return invokeJson(channel, args)
}

async function proxyFetch(
  path: string,
  payload: unknown,
  responseType: 'arrayBuffer' | 'text'
): Promise<{ status: number; body: ArrayBuffer | string; ok: boolean }> {
  try {
    const { url, method, headers, body } = payload as {
      url: string
      method: string
      headers: Record<string, string>
      body: string
    }
    const res = await fetch(path, {
      method: 'POST',
      headers: bridgeHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ url, method, headers, body })
    })
    const status = Number(res.headers.get('x-mss-status') ?? res.status)
    const ok = res.headers.get('x-mss-ok') === '1'
    if (responseType === 'arrayBuffer') {
      return { status, body: await res.arrayBuffer(), ok }
    }
    return { status, body: await res.text(), ok }
  } catch {
    return responseType === 'arrayBuffer'
      ? { status: 0, body: new ArrayBuffer(0), ok: false }
      : { status: 0, body: '{}', ok: false }
  }
}

// ---------------------------------------------------------------------------
// WebSocket 事件通道
// ---------------------------------------------------------------------------

const listeners = new Map<string, Set<IpcListener>>()
let ws: WebSocket | null = null
let wsClosed = false
let wsEverConnected = false
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let cachedWebglRenderer: string | null = null

function probeWebglRendererOnce(): string {
  if (cachedWebglRenderer !== null) return cachedWebglRenderer
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
    if (!gl) {
      cachedWebglRenderer = 'NO_WEBGL'
    } else {
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      cachedWebglRenderer = ext
        ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || 'UNKNOWN')
        : String(gl.getParameter(gl.RENDERER))
      canvas.width = 0
      canvas.height = 0
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch {
    cachedWebglRenderer = 'UNKNOWN'
  }
  return cachedWebglRenderer
}

function clearWsReconnectTimer(): void {
  if (wsReconnectTimer !== null) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }
}

function wsSend(message: { type: string; args: unknown[] }): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message))
  }
}

function connectWs(): Promise<void> {
  clearWsReconnectTimer()
  return new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    // 渲染池通过页面 URL 的 ?worker=<id>&token=<tok> 标识工作进程，需透传给 WS
    const search = new URLSearchParams(location.search)
    const workerParam = search.get('worker')
    const wsParams = new URLSearchParams()
    if (workerParam) wsParams.set('worker', workerParam)
    if (bridgeToken) wsParams.set('token', bridgeToken)
    const queryStr = wsParams.toString()
    const workerQuery = queryStr ? `?${queryStr}` : ''
    const socket = new WebSocket(`${proto}//${location.host}/bridge/ws${workerQuery}`)
    let opened = false
    let settled = false

    const failInitial = (err: Error): void => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }

    socket.onopen = () => {
      opened = true
      settled = true
      wsEverConnected = true
      ws = socket
      wsSend({ type: 'bridge:webgl-info', args: [probeWebglRendererOnce()] })
      resolve()
    }

    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data as string) as { type: string; args: unknown[] }
        const set = listeners.get(message.type)
        if (set) {
          for (const listener of set) {
            listener(null, ...message.args)
          }
        }
      } catch (err) {
        console.error('[bridge] Failed to parse ws message', err)
      }
    }

    socket.onclose = () => {
      if (ws === socket) {
        ws = null
      }
      if (!opened) {
        failInitial(new Error('Bridge WebSocket connection closed before opening'))
      }
      // 仅在曾成功连上过且未被显式关闭时退避重连，避免首次建连失败留下孤立重连循环
      if (!wsClosed && wsEverConnected) {
        clearWsReconnectTimer()
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null
          void connectWs().catch(() => undefined)
        }, 2000)
      }
    }

    socket.onerror = () => {
      if (!opened) {
        failInitial(new Error('Bridge WebSocket connection failed'))
      }
    }
  })
}

function on(channel: string, listener: IpcListener): void {
  let set = listeners.get(channel)
  if (!set) {
    set = new Set()
    listeners.set(channel, set)
  }
  set.add(listener)
}

function send(channel: string, ...args: unknown[]): void {
  wsSend({ type: channel, args })
}

// ---------------------------------------------------------------------------
// 接口安装
// ---------------------------------------------------------------------------

export function installBrowserBridge(): Promise<void> {
  bridgeToken = new URLSearchParams(location.search).get('token')
  ;(globalThis as unknown as Record<string, unknown>).__apiOnlyMode = true
  ;(globalThis as unknown as Record<string, unknown>).__hostMode = 'web'
  ;(window as unknown as Record<string, unknown>).electron = {
    ipcRenderer: {
      invoke,
      send,
      on,
      once: (channel: string, listener: IpcListener): void => {
        const wrapped: IpcListener = (event, ...args) => {
          listeners.get(channel)?.delete(wrapped)
          listener(event, ...args)
        }
        on(channel, wrapped)
      },
      removeAllListeners: (channel: string): void => {
        listeners.delete(channel)
      }
    },
    webFrame: {},
    process: { platform: navigator.platform, versions: {} }
  }
  ;(window as unknown as Record<string, unknown>).api = {
    getFolder: (filePath: string): string => {
      const normalized = filePath.replace(/\\/g, '/')
      const idx = normalized.lastIndexOf('/')
      return idx > 0 ? normalized.slice(0, idx) : normalized
    }
  }

  wsClosed = false
  wsEverConnected = false
  clearWsReconnectTimer()
  return connectWs()
}

export function closeBridge(): void {
  wsClosed = true
  wsEverConnected = false
  clearWsReconnectTimer()
  ws?.close()
  ws = null
}
