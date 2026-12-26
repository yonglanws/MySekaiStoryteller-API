import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { VideoApiServer } from '../../out-host/host/servers/VideoApiServer.js'
import { loadHostConfig } from '../../out-host/host/config.js'

const story = { models: [], images: [], snippets: [] }
const silentLogger = new Logger({ type: 'hidden' })

async function createServerFixture(t, options = {}) {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-queue-guard-'))
  const api = new VideoApiServer(silentLogger, {
    port: 0,
    host: '127.0.0.1',
    outputDir,
    video: { width: 1280, height: 720, fps: 30, ...(options.video ?? {}) },
    maxConcurrentExports: options.maxConcurrentExports ?? 1,
    ...(options.maxQueuedExports !== undefined
      ? { maxQueuedExports: options.maxQueuedExports }
      : {})
  })
  const dispatched = []
  const cancelCalls = []
  const workerDeferreds = new Map()
  let autoWireResults = options.autoWireResults === true

  const dispatcher = {
    dispatch(task) {
      dispatched.push(task)
      if (autoWireResults) {
        // Mirror main.ts wiring: pool.onExportResult -> api.resolveExport/rejectExport.
        const deferred = {}
        deferred.promise = new Promise((resolve) => {
          deferred.resolve = resolve
        })
        workerDeferreds.set(task.taskId, deferred)
        deferred.promise.then((result) => {
          if (result.success) {
            api.resolveExport(task.taskId, { success: true, videoPath: task.outputPath })
          } else {
            api.rejectExport(task.taskId, new Error(result.error || 'Export failed'))
          }
        })
      }
    },
    cancel(taskId) {
      cancelCalls.push(taskId)
    }
  }
  api.setDispatcher(dispatcher)
  await api.start()
  const server = api.getHttpServer()
  const port = server.address().port

  t.after(async () => {
    const closed = server.listening ? once(server, 'close') : Promise.resolve()
    api.stop()
    server.closeAllConnections()
    await closed
    const leftovers = fs.readdirSync(outputDir).filter((f) => f.endsWith('.partial'))
    assert.deepEqual(leftovers, [], 'no .partial leftovers after export queue tests')
    fs.rmSync(outputDir, { recursive: true, force: true })
  })

  function request(route, body) {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `/api/v1/${route}`,
      method: body === undefined ? 'GET' : 'POST',
      agent: false,
      headers: body === undefined ? {} : { 'content-type': 'application/json' }
    })
    const response = new Promise((resolve, reject) => {
      req.on('error', reject)
      req.on('response', (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (data += c))
        res.on('error', reject)
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) })
        )
      })
    })
    req.end(body === undefined ? undefined : JSON.stringify(body))
    return response
  }

  const getStatus = () => request('status').then((r) => r.body)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const flush = async (rounds = 5) => {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r))
  }

  return {
    api,
    outputDir,
    dispatched,
    cancelCalls,
    workerDeferreds,
    request,
    getStatus,
    sleep,
    flush
  }
}

test('P1-14 maxQueuedExports config default and MSS_VIDEO_MAX_QUEUED_EXPORTS env override', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-cfg-q-'))
  const saved = {
    MSS_CONFIG_PATH: process.env.MSS_CONFIG_PATH,
    MSS_VIDEO_MAX_QUEUED_EXPORTS: process.env.MSS_VIDEO_MAX_QUEUED_EXPORTS,
    MSS_MAX_QUEUED_EXPORTS: process.env.MSS_MAX_QUEUED_EXPORTS
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  // Point to a non-existent YAML inside our own temp dir so real config.yaml is never read.
  process.env.MSS_CONFIG_PATH = path.join(tmpRoot, 'nonexistent-config.yaml')
  delete process.env.MSS_VIDEO_MAX_QUEUED_EXPORTS
  delete process.env.MSS_MAX_QUEUED_EXPORTS
  assert.equal(loadHostConfig().video.maxQueuedExports, 32)

  process.env.MSS_VIDEO_MAX_QUEUED_EXPORTS = '5'
  assert.equal(loadHostConfig().video.maxQueuedExports, 5)

  process.env.MSS_VIDEO_MAX_QUEUED_EXPORTS = '0'
  assert.equal(loadHostConfig().video.maxQueuedExports, 0)
})

test('P1-14 HTTP export queue admits 1 running + 2 queued, then returns 429 queue_full; draining still returns 503', async (t) => {
  const f = await createServerFixture(t, {
    maxConcurrentExports: 1,
    maxQueuedExports: 2,
    video: { maxQueuedExports: 2 }
  })

  const r1 = await f.request('export', { story, wait: false })
  const r2 = await f.request('export', { story, wait: false })
  const r3 = await f.request('export', { story, wait: false })
  assert.deepEqual(
    [r1.status, r2.status, r3.status],
    [202, 202, 202],
    '1 active + 2 queued must all be admitted'
  )
  assert.equal(f.dispatched.length, 1)

  // 4th submission must be rejected immediately with 429 (both wait=false and wait=true paths).
  const r4async = await f.request('export', { story, wait: false })
  assert.equal(r4async.status, 429)
  assert.equal(r4async.body.success, false)
  assert.equal(r4async.body.error, 'queue_full')
  assert.equal(r4async.body.retryAfterSec, 30)
  assert.equal(r4async.headers['retry-after'], '30')

  const r4sync = await f.request('export', { story, wait: true })
  assert.equal(r4sync.status, 429)
  assert.equal(r4sync.body.error, 'queue_full')
  assert.equal(r4sync.headers['retry-after'], '30')
  assert.equal(f.dispatched.length, 1, '429 overflow tasks never dispatch')

  // Programmatic exportStory also enforces queue_full with code.
  await assert.rejects(f.api.exportStory(story, 60_000), (err) => {
    assert.equal(err.code, 'queue_full')
    assert.equal(err.retryAfterSec, 30)
    return true
  })

  // Draining takes precedence over queue_full even when queue is full -> 503, not 429.
  f.api.beginDraining()
  const rDraining = await f.request('export', { story, wait: false })
  assert.equal(rDraining.status, 503)
  assert.notEqual(rDraining.body.error, 'queue_full')
})

test('P1-14 cancel holds worker slot until worker settles, is idempotent, and releases exactly once', async (t) => {
  const f = await createServerFixture(t, {
    maxConcurrentExports: 1,
    maxQueuedExports: 8,
    autoWireResults: true
  })

  // Task A starts immediately (202 wait=false); Task B queues behind it.
  const subA = await f.request('export', { story, wait: false })
  const subB = await f.request('export', { story, wait: false })
  assert.equal(subA.status, 202)
  assert.equal(subB.status, 202)
  const taskA = subA.body.taskId
  const taskB = subB.body.taskId
  assert.equal(f.dispatched.length, 1)

  // Cancel A: external status flips to cancelled immediately, slot stays occupied.
  const cancel1 = await f.request(`export/${taskA}/cancel`, {})
  assert.equal(cancel1.status, 200)
  assert.equal(cancel1.body.cancelled, true)
  assert.deepEqual(f.cancelCalls, [taskA])

  const stA = await f.request(`export/${taskA}/status`)
  assert.equal(stA.body.status, 'cancelled')

  await f.sleep(50)
  let status = await f.getStatus()
  assert.equal(
    status.activeExports,
    1,
    'activeExports slot count must not drop before worker settles'
  )
  assert.equal(status.cancellingExports, 1)
  assert.equal(status.queuedExports, 1)
  assert.deepEqual(status.activeTaskIds, [taskA])
  assert.equal(
    f.dispatched.length,
    1,
    'queued task B must NOT be dispatched while cancelled A still holds worker'
  )

  // Idempotent repeat cancel: no duplicate dispatcher.cancel, no double release.
  const cancel2 = await f.request(`export/${taskA}/cancel`, {})
  assert.equal(cancel2.status, 200)
  assert.equal(cancel2.body.cancelled, true)
  assert.deepEqual(f.cancelCalls, [taskA], 'second cancel must not re-trigger dispatcher.cancel')
  assert.equal(
    status.activeExports - status.cancellingExports,
    0,
    'no non-cancelling active tasks consuming capacity; drain check also ignores cancelling tasks'
  )

  // Worker finally releases A after abort (via deferred promise -> rejectExport).
  f.workerDeferreds.get(taskA).resolve({ success: false, error: 'Export cancelled by user' })
  await f.flush(8)

  status = await f.getStatus()
  assert.equal(status.activeExports, 1)
  assert.equal(status.cancellingExports, 0)
  assert.equal(status.queuedExports, 0)
  assert.deepEqual(status.activeTaskIds, [taskB], 'slot now belongs to task B')
  assert.equal(f.dispatched.length, 2)
  assert.equal(f.dispatched[1].taskId, taskB)

  // Late duplicate callback from old worker for A must not disturb task B.
  f.api.resolveExport(taskA, { success: false, videoPath: f.dispatched[0].outputPath })
  status = await f.getStatus()
  assert.deepEqual(status.activeTaskIds, [taskB])
  assert.equal(f.dispatched.length, 2)

  // Complete B normally -> slot fully released.
  fs.writeFileSync(f.dispatched[1].outputPath, 'video-b')
  f.workerDeferreds.get(taskB).resolve({ success: true })
  await f.flush(8)
  status = await f.getStatus()
  assert.equal(status.activeExports, 0)
  assert.equal(status.cancellingExports, 0)
})

test('P1-14 HTTP timeout cancellation also keeps worker slot until worker release callback', async (t) => {
  const f = await createServerFixture(t, {
    maxConcurrentExports: 1,
    maxQueuedExports: 8
  })

  const longPending = f.request('export', { story, timeout: 80 })
  const queued = await f.request('export', { story, wait: false })
  assert.equal(queued.status, 202)
  assert.equal(f.dispatched.length, 1)

  await f.sleep(150)
  const timedOut = await longPending
  assert.equal(timedOut.status, 500)
  assert.match(timedOut.body.message, /timed out/i)
  assert.deepEqual(f.cancelCalls, [f.dispatched[0].taskId])

  let status = await f.getStatus()
  assert.equal(
    status.activeExports,
    1,
    'timed-out task still occupies worker until pool releases it'
  )
  assert.equal(status.cancellingExports, 1)
  assert.equal(status.queuedExports, 1)
  assert.equal(f.dispatched.length, 1, 'queued task not dispatched during timeout cancel grace')
  assert.equal(
    status.activeExports - status.cancellingExports,
    0,
    'only the cancelling task remains in activeExports (queued task still queued)'
  )

  // Worker abort acknowledged via rejectExport -> queued task now starts.
  f.api.rejectExport(f.dispatched[0].taskId, new Error('aborted after timeout'))
  await f.flush(8)
  status = await f.getStatus()
  assert.equal(f.dispatched.length, 2)
  assert.equal(status.queuedExports, 0)
  assert.deepEqual(status.activeTaskIds, [f.dispatched[1].taskId])

  // Clean up task 2 via rejectExport so teardown leaves zero timers.
  f.api.rejectExport(f.dispatched[1].taskId, new Error('cleanup'))
  await f.flush(4)
})
