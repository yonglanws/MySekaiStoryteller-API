import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import express from 'express'
import ts from 'typescript'
import { Logger } from 'tslog'
import { createBridgeRouter } from '../../out-host/host/bridge/bridgeRoutes.js'
import { createRendererLoader } from '../export/lib/renderer-loader.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const rendererRoot = path.join(root, 'src/renderer/src')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function createBridgeFixture(t, writeImpl) {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-p112-bridge-'))
  const app = express()
  const sessions = new Map()
  let pipeController = null

  app.use(
    '/bridge',
    createBridgeRouter({
      logger: new Logger({ type: 'hidden' }),
      config: {
        paths: { resources: outputDir, output: outputDir },
        video: {
          fps: 30,
          width: 4,
          height: 4,
          crf: 23,
          encoder: 'cpu',
          codec: 'h264',
          useRustExporter: false
        },
        render: { workers: 1 },
        tts: { apiBaseUrl: 'http://127.0.0.1:9880', timeoutMs: 10000 },
        llm: { enabled: false },
        bgm: {},
        assets: {}
      },
      createFramesPipe: async (opts) => {
        const record = {
          opts,
          writeCalls: [],
          abortCalls: [],
          session: null
        }
        const session = {
          outputPath: opts.outputPath,
          frameCount: 0,
          async write(buf, count) {
            record.writeCalls.push(buf[0])
            if (writeImpl) await writeImpl(record, buf, count)
            session.frameCount += count ?? 1
          },
          async finish() {
            return opts.outputPath
          },
          async abort(reason) {
            record.abortCalls.push(reason?.message || String(reason || 'abort'))
          }
        }
        record.session = session
        sessions.set(opts.outputPath, record)
        return session
      },
      onController: (ctrl) => {
        pipeController = ctrl
      }
    })
  )

  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/bridge`

  t.after(async () => {
    await pipeController?.disposeAll()
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
    fs.rmSync(outputDir, { recursive: true, force: true })
  })

  const invokeJson = async (channel, args) => {
    const res = await fetch(`${base}/invoke/${encodeURIComponent(channel)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(args)
    })
    return { status: res.status, body: await res.json() }
  }

  const startSession = async () => {
    const res = await invokeJson('electron:frames-stream-start', [
      { fps: 30, width: 4, height: 4, frameFormat: 'rawvideo' }
    ])
    assert.equal(res.status, 200)
    return res.body.result.id
  }

  const postChunk = (meta, bodyBytes) => {
    const metaParam = encodeURIComponent(JSON.stringify([meta]))
    return fetch(
      `${base}/bin/${encodeURIComponent('electron:frames-stream-chunk')}?args=${metaParam}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bodyBytes
      }
    ).then(async (res) => ({ status: res.status, body: await res.json() }))
  }

  const latestRecord = () => {
    const arr = Array.from(sessions.values())
    return arr[arr.length - 1]
  }

  return { base, invokeJson, startSession, postChunk, latestRecord }
}

test('P1-12 out-of-order HTTP seq:1 then seq:0 writes strictly [0,1] and resolves each HTTP after its write', async (t) => {
  const orderEvents = []
  const f = await createBridgeFixture(t, async (rec, buf) => {
    const tag = buf[0]
    orderEvents.push(`write-start:${tag}`)
    if (tag === 0) await sleep(30)
    orderEvents.push(`write-end:${tag}`)
  })
  const id = await f.startSession()
  const b0 = Buffer.alloc(24, 0)
  const b1 = Buffer.alloc(24, 1)

  const resolveOrder = []
  const p1 = f.postChunk({ id, seq: 1, frameCount: 1 }, b1).then((r) => {
    resolveOrder.push('http-seq1')
    return r
  })

  await sleep(5)
  assert.deepEqual(resolveOrder, [], 'seq:1 must not resolve before seq:0 even arrives')
  assert.deepEqual(f.latestRecord().writeCalls, [], 'seq:1 must not write before seq:0 arrives')

  const p0 = f.postChunk({ id, seq: 0, frameCount: 1 }, b0).then((r) => {
    resolveOrder.push('http-seq0')
    return r
  })

  const [r0, r1] = await Promise.all([p0, p1])
  assert.equal(r0.status, 200)
  assert.equal(r1.status, 200)
  assert.equal(r0.body.ok, true)
  assert.equal(r1.body.ok, true)
  assert.deepEqual(
    orderEvents,
    ['write-start:0', 'write-end:0', 'write-start:1', 'write-end:1'],
    'session.write calls strictly ordered 0 then 1 with no overlap'
  )
  assert.deepEqual(
    resolveOrder,
    ['http-seq0', 'http-seq1'],
    'HTTP resolves follow batch write order'
  )

  // lastRawFrame is chronological last written frame (seq 1 = 0x01): repeat must repeat 0x01, not 0x00.
  const rep = await f.invokeJson('electron:frames-stream-repeat', [{ id, count: 2 }])
  assert.equal(rep.status, 200)
  assert.deepEqual(f.latestRecord().writeCalls, [0, 1, 1, 1])
})

test('P1-12 duplicate/late seq rejected without rewriting; string seq accepted; legacy no-seq shares serial chain', async (t) => {
  const f = await createBridgeFixture(t)
  const id = await f.startSession()

  const r0 = await f.postChunk({ id, seq: 0, frameCount: 1 }, Buffer.alloc(24, 10))
  assert.equal(r0.status, 200)
  const writesAfter0 = f.latestRecord().writeCalls.length

  const dup = await f.postChunk({ id, seq: 0, frameCount: 1 }, Buffer.alloc(24, 99))
  assert.equal(dup.status, 400)
  assert.equal(dup.body.ok, false)
  assert.match(dup.body.error, /Duplicate or stale raw chunk seq/i)
  assert.equal(f.latestRecord().writeCalls.length, writesAfter0, 'duplicate seq never writes twice')
  assert.equal(
    f.latestRecord().abortCalls.length,
    0,
    'benign duplicate does not abort healthy session'
  )

  // String numeric seq works ('1' -> 1).
  const r1str = await f.postChunk({ id, seq: '1', frameCount: 1 }, Buffer.alloc(24, 11))
  assert.equal(r1str.status, 200)
  assert.deepEqual(f.latestRecord().writeCalls, [10, 11])

  // Legacy no-seq chunk works and goes through the same serial chain.
  const legacy = await f.postChunk({ id, frameCount: 1 }, Buffer.alloc(24, 12))
  assert.equal(legacy.status, 200)
  assert.deepEqual(f.latestRecord().writeCalls, [10, 11, 12])

  await f.invokeJson('electron:frames-stream-finish', [{ id }])
})

test('P1-12 seq gap >=32 rejects, cleans up session, and never leaves any HTTP request hanging', async (t) => {
  const f = await createBridgeFixture(t)
  const id = await f.startSession()

  // Single far-ahead seq=100 -> immediate gap rejection + cleanupPipeSession (session.abort called).
  const far = await f.postChunk({ id, seq: 100, frameCount: 1 }, Buffer.alloc(24, 1))
  assert.equal(far.status, 400)
  assert.match(far.body.error, /Raw chunk seq gap/)
  const recAfterFar = f.latestRecord()
  assert.equal(recAfterFar.abortCalls.length, 1, 'gap cleanup aborts the pipe session')
  const afterCleanup = await f.postChunk({ id, seq: 0, frameCount: 1 }, Buffer.alloc(24, 0))
  assert.notEqual(afterCleanup.status, 200, 'session entry removed from registry after gap cleanup')

  // Map-size cap path: queue seq 1..32 (32 pending requests, none can resolve yet), then seq 33 triggers cap.
  const id2 = await f.startSession()
  const pending = []
  for (let seq = 1; seq <= 32; seq++) {
    pending.push(f.postChunk({ id: id2, seq, frameCount: 1 }, Buffer.alloc(24, seq)))
  }
  await sleep(20)
  pending.push(f.postChunk({ id: id2, seq: 33, frameCount: 1 }, Buffer.alloc(24, 33)))

  const results = await Promise.race([
    Promise.all(pending),
    sleep(4000).then(() => {
      throw new Error('TIMEOUT: pending reorder requests hung after seq cap cleanup')
    })
  ])
  assert.equal(results.length, 33)
  for (const r of results) {
    assert.notEqual(r.status, 200, 'no unwritten batch reports success after gap cleanup')
  }
  const rec2 = f.latestRecord()
  assert.equal(rec2.writeCalls.length, 0, 'no out-of-order frames written to pipe')
})

test('P1-12 close/cancel with pending reorder rejects all queued requests; write failure settles all chained items', async (t) => {
  const f = await createBridgeFixture(t)
  const id = await f.startSession()
  const pending = f.postChunk({ id, seq: 5, frameCount: 1 }, Buffer.alloc(24, 5))
  await sleep(20)
  await f.invokeJson('electron:frames-stream-cancel', [{ id }])
  const settled = await Promise.race([
    pending,
    sleep(3000).then(() => {
      throw new Error('close left pending reorder HTTP request hanging')
    })
  ])
  assert.notEqual(settled.status, 200)
  assert.equal(settled.body.ok, false)

  // Write failure on batch 0 when batches 1 & 2 are already pulled onto rawWriteChain: none hang.
  const f2 = await createBridgeFixture(t, async (_rec, buf) => {
    if (buf[0] === 0) {
      await sleep(10)
      throw new Error('ffmpeg stdin broken')
    }
  })
  const idFail = await f2.startSession()
  const all = Promise.all([
    f2.postChunk({ id: idFail, seq: 1, frameCount: 1 }, Buffer.alloc(24, 1)),
    f2.postChunk({ id: idFail, seq: 2, frameCount: 1 }, Buffer.alloc(24, 2)),
    f2.postChunk({ id: idFail, seq: 0, frameCount: 1 }, Buffer.alloc(24, 0))
  ])
  const res = await Promise.race([
    all,
    sleep(4000).then(() => {
      throw new Error('chained write failure left sibling HTTP requests hanging')
    })
  ])
  for (const r of res) assert.notEqual(r.status, 200)
})

function loadBinaryWsClientWithFakedTimers() {
  const file = path.join(rendererRoot, 'managers/video-export/BinaryWsClient.ts')
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  // Evaluate in the main realm AFTER t.mock.timers.enable so module-level nativeSetTimeout/nativeClearTimeout
  // capture the faked global timers and Date.now() uses the faked clock.
  const mod = { exports: {} }
  new Function('exports', 'module', code)(mod.exports, mod)
  return mod.exports
}

const realSetImmediate = globalThis.setImmediate.bind(globalThis)
/** Advance fake timers in small steps while yielding real setImmediate so awaited sleep continuations schedule next timer. */
async function advanceTimersYielding(t, ms, stepMs) {
  let remaining = ms
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining)
    t.mock.timers.tick(step)
    remaining -= step
    await new Promise((resolve) => realSetImmediate(resolve))
  }
}

class TimedFakeWebSocket {
  static OPEN = 1
  static CLOSED = 3
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.bufferedAmount = 0
    this.closeCount = 0
    this._listeners = new Map()
    TimedFakeWebSocket.instances.push(this)
    setTimeout(() => {
      if (this.readyState === 0) {
        this.readyState = 1
        this._emit('open', {})
      }
    }, 1)
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set())
    this._listeners.get(type).add(fn)
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn)
  }
  _emit(type, ev) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(ev)
  }
  send() {}
  close() {
    this.closeCount++
    if (this.readyState !== 3) {
      this.readyState = 3
      this._emit('close', {})
    }
  }
}

async function connectTimedClient(clientExports, opts) {
  const p = clientExports.BinaryWsClient.connect('ws://127.0.0.1:19999/bridge/rs-stream', opts)
  // handshake timer at 1ms
  return { p, advanceHandshake: (t) => t.mock.timers.tick(5) }
}

test('P1-12 BinaryWsClient waitBufferReady default timeout is 30s and closes connection on timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => {
    t.mock.timers.reset()
    delete globalThis.WebSocket
  })
  globalThis.WebSocket = TimedFakeWebSocket

  const mod = loadBinaryWsClientWithFakedTimers()
  const { p } = await connectTimedClient(mod)
  t.mock.timers.tick(5)
  const client = await p
  const sock = TimedFakeWebSocket.instances.at(-1)
  sock.bufferedAmount = 64 * 1024 * 1024 // constant 64MB, never drains

  let settled = false
  const waitP = client
    .waitBufferReady({
      highWaterBytes: 32 * 1024 * 1024,
      lowWaterBytes: 16 * 1024 * 1024,
      pollMs: 100
    })
    .then(() => {
      settled = true
    })
  const rejectCheck = assert.rejects(waitP, (err) => {
    assert.equal(err.message, 'WebSocket send buffer backpressure timeout')
    return true
  })

  await advanceTimersYielding(t, 29_999, 50)
  assert.equal(settled, false, 'default 30s timeout must NOT fire before 30_000ms')
  await advanceTimersYielding(t, 1, 1) // reaches 30_000ms
  await rejectCheck
  assert.equal(sock.closeCount, 1, 'socket close() triggered on backpressure timeout')
  assert.equal(client.isOpen, false)
})

test('P1-12 BinaryWsClient waitBufferReady honors custom timeoutMs and timeoutMs:0 disables timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => {
    t.mock.timers.reset()
    delete globalThis.WebSocket
  })
  globalThis.WebSocket = TimedFakeWebSocket

  const mod = loadBinaryWsClientWithFakedTimers()
  // Explicit timeoutMs: 50
  {
    const { p } = await connectTimedClient(mod)
    t.mock.timers.tick(5)
    const client = await p
    const sock = TimedFakeWebSocket.instances.at(-1)
    sock.bufferedAmount = 64 * 1024 * 1024
    const w = client.waitBufferReady({ timeoutMs: 50, pollMs: 10 })
    const check = assert.rejects(w, /WebSocket send buffer backpressure timeout/)
    await advanceTimersYielding(t, 49, 10)
    assert.equal(sock.closeCount, 0, 'socket still open before custom timeoutMs=50')
    await advanceTimersYielding(t, 2, 2)
    await check
    assert.equal(sock.closeCount, 1)
  }

  // timeoutMs: 0 never times out even after 120s; resolves once low water restored.
  {
    const { p } = await connectTimedClient(mod)
    t.mock.timers.tick(5)
    const client = await p
    const sock = TimedFakeWebSocket.instances.at(-1)
    sock.bufferedAmount = 64 * 1024 * 1024
    let resolved = false
    const w = client.waitBufferReady({ timeoutMs: 0, pollMs: 100 }).then(() => {
      resolved = true
    })
    await advanceTimersYielding(t, 120_000, 500)
    assert.equal(resolved, false, 'timeoutMs: 0 must not time out after 120s')
    assert.equal(sock.closeCount, 0)
    sock.bufferedAmount = 1024 // below lowWater
    await advanceTimersYielding(t, 100, 50)
    await w
    assert.equal(resolved, true)
  }
})

test('P1-12 JpegFrameSink flushRawBatch sends seq + frameCount and resets seq on each new pipe session', async () => {
  const sentChunks = []
  let startCount = 0
  const fakeWindow = {
    electron: {
      ipcRenderer: {
        invoke: async (channel, payload) => {
          if (channel === 'electron:frames-stream-start') {
            startCount++
            return { id: `pipe-sess-${startCount}`, videoPath: `out-${startCount}.mp4` }
          }
          if (channel === 'electron:frames-stream-chunk') {
            sentChunks.push(payload)
            return null
          }
          return null
        }
      }
    }
  }
  const fakeConverter = {
    pixelFormat: 'yuv420p',
    frameByteLength: 24,
    isSharedContext: false,
    dispose() {}
  }

  const baseLoader = createRendererLoader()
  const realBinaryWs = baseLoader.load('managers/video-export/BinaryWsClient.ts')

  const loader = createRendererLoader(
    new Map([
      [
        path.join(rendererRoot, 'managers/video-export/ExportLogger.ts'),
        {
          ExportLogger: class {
            info() {}
            warn() {}
            error() {}
          }
        }
      ],
      [
        path.join(rendererRoot, 'managers/video-export/AsyncFrameCapturer.ts'),
        {
          AsyncFrameCapturer: class {
            async initialize() {}
            async dispose() {}
          }
        }
      ],
      [
        path.join(rendererRoot, 'managers/video-export/GpuYuv420Converter.ts'),
        { GpuYuv420Converter: { create: () => fakeConverter } }
      ],
      [
        path.join(rendererRoot, 'managers/video-export/WorkerPipeTransport.ts'),
        {
          WorkerPipeTransport: class {
            static isSupported() {
              return false
            }
          }
        }
      ],
      [
        path.join(rendererRoot, 'managers/video-export/BinaryWsClient.ts'),
        { ...realBinaryWs, fetchBinaryStreamEndpoint: async () => null }
      ]
    ]),
    { window: fakeWindow }
  )

  const { JpegFrameSink } = loader.load('managers/video-export/JpegFrameSink.ts')
  const sink = new JpegFrameSink({ width: 4, height: 4, quality: 0.9, fps: 30, crf: 23 })

  const started1 = await sink.tryStartRawVideoPipe(null)
  assert.equal(started1, true)
  assert.equal(sink.rawChunkSeq, 0, 'rawChunkSeq starts at 0 on first pipe session')

  for (let batch = 0; batch < 3; batch++) {
    sink.rawPendingFrames.push(new Uint8Array(24), new Uint8Array(24))
    await sink.flushRawBatch()
  }
  await Promise.all([...sink.rawInFlightSends])
  assert.deepEqual(
    sentChunks.map((c) => c.seq),
    [0, 1, 2]
  )
  assert.deepEqual(
    sentChunks.map((c) => c.frameCount),
    [2, 2, 2]
  )
  assert.ok(sentChunks.every((c) => c.id === 'pipe-sess-1'))

  // Second pipe session on same sink resets seq back to 0 (host entry.rawNextSeq also starts at 0).
  const started2 = await sink.tryStartRawVideoPipe(null)
  assert.equal(started2, true)
  assert.equal(sink.rawChunkSeq, 0, 'rawChunkSeq reset to 0 on new pipe session')
  sink.rawPendingFrames.push(new Uint8Array(24))
  await sink.flushRawBatch()
  await Promise.all([...sink.rawInFlightSends])
  assert.equal(sentChunks.at(-1).seq, 0)
  assert.equal(sentChunks.at(-1).frameCount, 1)
  assert.equal(sentChunks.at(-1).id, 'pipe-sess-2')

  await sink.dispose()
})
