import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { WebSocket } from 'ws'
import {
  WsHub,
  MAX_PENDING_WS_FRAMES,
  RESUME_WS_FRAMES,
  WS_CLOSE_TERMINATE_GRACE_MS
} from '../../out-host/host/bridge/wsHub.js'
import { VideoApiServer, TEMP_SWEEP_PREFIXES } from '../../out-host/host/servers/VideoApiServer.js'
import { sweepStaleTempEntries } from '../../out-host/host/servers/tempSweep.js'
import {
  createBridgeLifecycle,
  getActiveBridgeTempPaths
} from '../../out-host/host/bridge/bridgeLifecycle.js'

const silentLogger = new Logger({ type: 'hidden' })
const noopEvents = { onWorkerReady() {}, onWorkerMessage() {}, onWorkerDisconnected() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeBinaryFrame(streamId, payload, offset) {
  const buf = Buffer.alloc(16 + payload.length)
  buf.writeUInt32LE(streamId, 0)
  buf.writeUInt8(1, 4) // KIND_WRITE_FILE_AT
  buf.writeUInt8(0, 5)
  buf.writeBigUInt64LE(BigInt(offset), 8)
  payload.copy(buf, 16)
  return buf
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

test('P1-15 wsHub /bridge/ws-bin bounded backpressure: pause at 8, resume at <=4, exact in-order file writes', async (t) => {
  const targetFile = path.join(os.tmpdir(), `mss-p115-fakews-${process.pid}-${Date.now()}.bin`)
  t.after(() => {
    try {
      fs.rmSync(targetFile, { force: true })
    } catch {
      // ignore cleanup errors
    }
  })

  // Slow down writes to our specific target file so in-flight window can build up.
  const origOpen = fs.promises.open
  t.mock.method(fs.promises, 'open', async (p, flags, ...rest) => {
    const handle = await origOpen(p, flags, ...rest)
    if (path.resolve(String(p)) !== path.resolve(targetFile)) return handle
    return new Proxy(handle, {
      get(target, prop, receiver) {
        if (prop === 'write') {
          return async (buf, offset, length, position) => {
            await sleep(8)
            return target.write(buf, offset, length, position)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  })

  // Deterministic fake ws modeling TCP pause(): stops delivering inbound frames while paused.
  class FakeBinaryWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = WebSocket.OPEN
      this.paused = false
      this.pauseCalls = 0
      this.resumeCalls = 0
      this.replies = []
      this.inbound = []
      this._pumpScheduled = false
    }
    pause() {
      this.pauseCalls++
      this.paused = true
    }
    resume() {
      this.resumeCalls++
      this.paused = false
      this._schedulePump()
    }
    send(text) {
      this.replies.push(JSON.parse(text))
    }
    close() {
      this.readyState = WebSocket.CLOSED
    }
    terminate() {
      this.readyState = WebSocket.CLOSED
      this.emit('close')
    }
    pushFrame(buf) {
      this.inbound.push({ isBinary: true, data: buf })
      this._schedulePump()
    }
    pushText(obj) {
      // Strict FIFO with binary frames: a later text frame (close) never overtakes unsent binary frames.
      this.inbound.push({ isBinary: false, data: Buffer.from(JSON.stringify(obj)) })
      this._schedulePump()
    }
    _schedulePump() {
      if (this._pumpScheduled) return
      this._pumpScheduled = true
      setImmediate(() => {
        this._pumpScheduled = false
        if (this.paused) return
        const next = this.inbound.shift()
        if (next) this.emit('message', next.data, next.isBinary)
        if (!this.paused && this.inbound.length > 0) this._schedulePump()
      })
    }
  }

  const hub = new WsHub(silentLogger, noopEvents)
  t.after(() => hub.closeAll())
  const fake = new FakeBinaryWs()
  hub.handleBinaryConnection(fake)
  assert.equal(MAX_PENDING_WS_FRAMES, 8)
  assert.equal(RESUME_WS_FRAMES, 4)
  assert.ok(RESUME_WS_FRAMES < MAX_PENDING_WS_FRAMES)

  fake.pushText({ op: 'open-file', streamId: 7, path: targetFile, truncate: true })
  await waitFor(() => fake.replies.some((m) => m.op === 'ack' && m.streamId === 7), 'open-file ack')

  const FRAME_COUNT = 50
  const CHUNK_BYTES = 64
  const expected = Buffer.alloc(FRAME_COUNT * CHUNK_BYTES)
  for (let i = 0; i < FRAME_COUNT; i++) {
    const payload = Buffer.alloc(CHUNK_BYTES, i + 1)
    payload.copy(expected, i * CHUNK_BYTES)
    // Explicit sequential offsets 0, 64, 128... exercise positional write order.
    fake.pushFrame(makeBinaryFrame(7, payload, i * CHUNK_BYTES))
  }

  // Wait for writes to drain to <=4 and at least one resume() to fire.
  await waitFor(() => fake.resumeCalls > 0, 'ws.resume after high-water pause', 10_000)
  const midStats = hub.getBinaryBackpressureStats()[0]
  assert.ok(midStats, 'backpressure stats recorded for connection')
  assert.ok(fake.pauseCalls > 0, 'ws.pause called when inFlight reached MAX_PENDING_WS_FRAMES')
  assert.ok(
    midStats.peakInFlightWrites <= MAX_PENDING_WS_FRAMES,
    `peakInFlightWrites ${midStats.peakInFlightWrites} must stay <= ${MAX_PENDING_WS_FRAMES}`
  )

  // Close stream -> closeStream awaits entry.tail so all 50 frames must land in order before closed ack.
  fake.pushText({ op: 'close', streamId: 7 })
  await waitFor(
    () => fake.replies.some((m) => m.op === 'closed' && m.streamId === 7),
    'close ack after draining 50 frames',
    15_000
  )
  const closeReply = fake.replies.find((m) => m.op === 'closed' && m.streamId === 7)
  assert.equal(closeReply.fileSize, expected.length, 'close ack reports full written byte size')
  assert.ok(
    !fake.replies.some((m) => m.op === 'async-error' || m.op === 'error'),
    'no write errors'
  )

  const onDisk = fs.readFileSync(targetFile)
  assert.equal(onDisk.length, expected.length)
  assert.ok(
    onDisk.equals(expected),
    'all 50 frames written in exact sequential order with no overwrites'
  )
  assert.equal(hub.getBinaryBackpressureStats()[0].inFlightWrites, 0)

  fake.emit('close')
  assert.equal(hub.getBinaryBackpressureStats().length, 0, 'stats cleaned on socket close')
})

test('P1-15 real ws client over TCP with slow disk writes: pause/resume throttles burst and file stays exact', async (t) => {
  const targetFile = path.join(os.tmpdir(), `mss-p115-realws-${process.pid}-${Date.now()}.bin`)
  const origOpen = fs.promises.open
  t.mock.method(fs.promises, 'open', async (p, flags, ...rest) => {
    const handle = await origOpen(p, flags, ...rest)
    if (path.resolve(String(p)) !== path.resolve(targetFile)) return handle
    return new Proxy(handle, {
      get(target, prop, receiver) {
        if (prop === 'write') {
          return async (buf, offset, length, position) => {
            await sleep(6)
            return target.write(buf, offset, length, position)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  })

  const server = http.createServer()
  const hub = new WsHub(silentLogger, noopEvents)
  hub.attach(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  t.after(async () => {
    hub.closeAll()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(targetFile, { force: true })
  })

  const client = new WebSocket(`ws://127.0.0.1:${port}/bridge/ws-bin`)
  await new Promise((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  await waitFor(() => hub.binarySockets.size === 1, 'server binary socket registered')
  const serverWs = Array.from(hub.binarySockets)[0]

  let pauseCalls = 0
  const origPause = serverWs.pause.bind(serverWs)
  serverWs.pause = () => {
    pauseCalls++
    origPause()
  }

  const closedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('closed ack timeout')), 15_000)
    client.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.op === 'closed') {
        clearTimeout(timer)
        resolve(msg)
      }
      if (msg.ok === false) {
        clearTimeout(timer)
        reject(new Error(`server error reply: ${msg.error}`))
      }
    })
  })

  await new Promise((resolve) => {
    const onMsg = (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.op === 'ack') {
        client.off('message', onMsg)
        resolve()
      }
    }
    client.on('message', onMsg)
    client.send(JSON.stringify({ op: 'open-file', streamId: 3, path: targetFile, truncate: true }))
  })

  const FRAME_COUNT = 50
  const CHUNK_BYTES = 128
  const expected = Buffer.alloc(FRAME_COUNT * CHUNK_BYTES)
  for (let i = 0; i < FRAME_COUNT; i++) {
    const payload = Buffer.alloc(CHUNK_BYTES, i + 3)
    payload.copy(expected, i * CHUNK_BYTES)
    client.send(makeBinaryFrame(3, payload, i * CHUNK_BYTES))
    // Micro-bursts of 4 frames per 1ms tick so TCP emits packets faster than 6ms disk writes.
    if (i % 4 === 3) await sleep(1)
  }

  client.send(JSON.stringify({ op: 'close', streamId: 3 }))
  const closed = await closedPromise
  assert.equal(closed.fileSize, expected.length)
  assert.ok(pauseCalls > 0, `server ws.pause() must be called under burst load (got ${pauseCalls})`)
  const onDisk = fs.readFileSync(targetFile)
  assert.equal(onDisk.length, expected.length)
  assert.ok(onDisk.equals(expected), 'real TCP stream frames all persisted in exact order')
  client.close()
})

test('P1-15 closeAll() force-terminates sockets that ignore close handshake after 3s (fake timers)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  assert.equal(WS_CLOSE_TERMINATE_GRACE_MS, 3000)
  const hub = new WsHub(silentLogger, noopEvents)

  class FakeSocket extends EventEmitter {
    constructor({ autoClose }) {
      super()
      this.readyState = WebSocket.OPEN
      this.closeCalls = 0
      this.terminateCalls = 0
      this.autoClose = autoClose
    }
    close() {
      this.closeCalls++
      if (this.autoClose) {
        setTimeout(() => {
          this.readyState = WebSocket.CLOSED
          this.emit('close')
        }, 50)
      }
      // When autoClose=false: peer never answers close frame and never emits close.
    }
    terminate() {
      this.terminateCalls++
      this.readyState = WebSocket.CLOSED
      this.emit('close')
    }
  }

  const stubbornBin = new FakeSocket({ autoClose: false })
  const stubbornWorker = new FakeSocket({ autoClose: false })
  const goodBin = new FakeSocket({ autoClose: true })
  hub.binarySockets.add(stubbornBin)
  hub.binarySockets.add(goodBin)
  hub.connections.set('w1', { workerId: 'w1', socket: stubbornWorker })

  const ret = hub.closeAll()
  assert.equal(ret, undefined, 'closeAll keeps synchronous void signature')
  assert.equal(stubbornBin.closeCalls, 1)
  assert.equal(stubbornWorker.closeCalls, 1)
  assert.equal(goodBin.closeCalls, 1)
  assert.equal(stubbornBin.terminateCalls, 0)

  t.mock.timers.tick(49)
  assert.equal(goodBin.terminateCalls, 0)
  t.mock.timers.tick(1) // t=50: goodBin emitted close -> its 3s terminate timer must be cleared
  assert.equal(goodBin.readyState, WebSocket.CLOSED)
  assert.equal(stubbornBin.terminateCalls, 0)

  t.mock.timers.tick(2949) // t=2999: still within 3s grace
  assert.equal(stubbornBin.terminateCalls, 0)
  assert.equal(stubbornWorker.terminateCalls, 0)

  t.mock.timers.tick(1) // t=3000: terminate fallback fires for sockets still not CLOSED
  assert.equal(stubbornBin.terminateCalls, 1)
  assert.equal(stubbornWorker.terminateCalls, 1)
  assert.equal(stubbornBin.readyState, WebSocket.CLOSED)

  t.mock.timers.tick(30_000) // no stray timers firing later
  assert.equal(goodBin.terminateCalls, 0)
  assert.equal(stubbornBin.terminateCalls, 1)
  assert.equal(hub.binarySockets.size, 0)
  assert.equal(hub.connections.size, 0)
})

test('P1-15 temp sweep protects fresh child content, active registry paths, and non-mss prefixes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-p115-sweep-fixture-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const ancient = new Date(Date.now() - 7 * 60 * 60 * 1000) // 7 hours ago (> 6h default)
  const now = new Date()

  const mkDirWithFile = (name, childName, childMtime, dirMtime) => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    const child = path.join(dir, childName)
    fs.writeFileSync(child, 'data')
    fs.utimesSync(child, childMtime, childMtime)
    fs.utimesSync(dir, dirMtime, dirMtime)
    return { dir, child }
  }

  // 1. Directory mtime 7h old, but inner file freshly written -> must NOT be deleted.
  const activeContent = mkDirWithFile('mss-export-fresh-child', 'chunk.bin', now, ancient)
  // 2. Dir and child both 7h old, mss- prefix, not in activePaths -> must be deleted.
  const staleDir = mkDirWithFile('mss-export-stale', 'chunk.bin', ancient, ancient)
  // 3. Both 7h old, mss- prefix, registered in activePaths (by child subpath) -> must NOT be deleted.
  const activeReg = mkDirWithFile('mss-hf-active-reg', 'frame.jpg', ancient, ancient)
  // 4. Generic prefixes 7h old -> must NOT be deleted (only S mss-* prefixes are swept).
  const pwDir = mkDirWithFile('playwright_chromiumdev_profile-xyz', 'lock', ancient, ancient)
  const chromiumDir = mkDirWithFile('.org.chromium.Chromium.old', 'tmp', ancient, ancient)

  // Also verify real bridgeLifecycle active path registry wiring end-to-end.
  const lifecycle = createBridgeLifecycle({ logger: silentLogger })
  try {
    lifecycle.registerTempPath(activeReg.dir, 'w1', 'task-reg-1')
    assert.equal(lifecycle.isTempPathActive(activeReg.dir), true)
    assert.equal(lifecycle.isTempPathActive(path.join(activeReg.dir, 'nested', 'file')), true)
    assert.ok(
      getActiveBridgeTempPaths().some((p) => path.resolve(p) === path.resolve(activeReg.dir))
    )

    const result = sweepStaleTempEntries({
      tmpDir: root,
      maxAgeMs: 6 * 60 * 60 * 1000,
      prefixes: TEMP_SWEEP_PREFIXES,
      activePaths: [
        ...getActiveBridgeTempPaths(),
        activeReg.child // child registration must also protect parent candidate dir
      ]
    })
    assert.equal(result.filesCleaned, 1, 'only the truly stale, unregistered mss-* dir is removed')
    assert.ok(result.skippedActive >= 1)

    assert.ok(fs.existsSync(activeContent.dir), 'dir with fresh child mtime preserved')
    assert.ok(!fs.existsSync(staleDir.dir), 'fully stale unregistered mss-* dir removed')
    assert.ok(fs.existsSync(activeReg.dir), 'registered active path dir preserved')
    assert.ok(fs.existsSync(pwDir.dir), 'playwright_* generic dir never touched')
    assert.ok(fs.existsSync(chromiumDir.dir), '.org.chromium.* generic dir never touched')
    assert.ok(!TEMP_SWEEP_PREFIXES.includes('playwright_'))
    assert.ok(!TEMP_SWEEP_PREFIXES.includes('.org.chromium.'))

    lifecycle.unregisterTempPath(activeReg.dir)
    assert.equal(lifecycle.isTempPathActive(activeReg.dir), false)
  } finally {
    await lifecycle.controller.disposeAll()
  }
})

test('P1-15 VideoApiServer.stop() flushes rejected HTTP 500 then calls closeAllConnections after server.close', async (t) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-p115-stop-'))
  const api = new VideoApiServer(silentLogger, {
    port: 0,
    host: '127.0.0.1',
    outputDir,
    video: { width: 1280, height: 720, fps: 30 }
  })
  api.setDispatcher({ dispatch() {}, cancel() {} })
  await api.start()
  const srv = api.getHttpServer()
  const port = srv.address().port

  t.after(async () => {
    if (srv.listening) {
      await new Promise((resolve) => srv.close(resolve))
    }
    fs.rmSync(outputDir, { recursive: true, force: true })
  })

  // 1. Open an idle raw TCP connection that server.close() alone will never close on its own.
  const rawSock = net.connect(port, '127.0.0.1')
  await once(rawSock, 'connect')
  const rawClosed = once(rawSock, 'close')
  rawSock.on('error', () => {})

  // 2. In-flight export request that stop() will reject via pending.reject -> HTTP 500 JSON.
  const pendingRes = new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/v1/export',
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json' }
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }))
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify({ story: { models: [], images: [], snippets: [] } }))
  })
  await waitFor(
    () => api.exportQueue.length === 1 || api.activeExports.size === 1,
    'export task enqueued/dispatched before stop'
  )

  const order = []
  const origClose = srv.close.bind(srv)
  const origCloseAllConnections = srv.closeAllConnections.bind(srv)
  srv.close = (cb) => {
    order.push('close')
    return origClose(cb)
  }
  srv.closeAllConnections = () => {
    order.push('closeAllConnections')
    return origCloseAllConnections()
  }

  api.beginDraining()
  assert.equal(api.isDraining(), true)
  const stopRet = api.stop()
  assert.equal(stopRet, undefined)
  assert.deepEqual(
    order,
    ['close'],
    'closeAllConnections is deferred to allow 500 responses to flush'
  )
  assert.equal(api.getHttpServer(), null)
  api.stop() // idempotent second call must not throw

  const body = await pendingRes
  assert.equal(body.status, 500)
  assert.match(body.body.message, /shutting down/)

  await rawClosed
  assert.deepEqual(
    order,
    ['close', 'closeAllConnections'],
    'raw lingering socket closed via closeAllConnections'
  )
  assert.equal(srv.listening, false)
})
