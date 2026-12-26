import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { LlmClient } from '../../out-host/host/ai/llm.js'
import { loadHostConfig } from '../../out-host/host/config.js'

const silentLogger = new Logger({ type: 'hidden' })

function makeSettings(overrides = {}) {
  return {
    enabled: true,
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'MSS_TEST_LLM_CONC_KEY',
    model: 'model-a',
    fallbackModels: [],
    temperature: 0.5,
    maxTokens: 1024,
    timeoutMs: 60_000,
    retries: 0,
    repairRounds: 0,
    pipeline: 'single',
    jsonMode: 'off',
    extraBody: {},
    personaDirs: [],
    maxConcurrent: 0,
    ...overrides
  }
}

function okResponse() {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok reply' }, finish_reason: 'stop' }]
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

test('P2-1 llm.maxConcurrent config default is 0 and MSS_LLM_MAX_CONCURRENT env overrides within [0,64]', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-llm-conc-cfg-'))
  const saved = {
    MSS_CONFIG_PATH: process.env.MSS_CONFIG_PATH,
    MSS_LLM_MAX_CONCURRENT: process.env.MSS_LLM_MAX_CONCURRENT
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })
  process.env.MSS_CONFIG_PATH = path.join(tmpRoot, 'nonexistent-config.yaml')
  delete process.env.MSS_LLM_MAX_CONCURRENT
  assert.equal(loadHostConfig().llm.maxConcurrent, 0)

  process.env.MSS_LLM_MAX_CONCURRENT = '3'
  assert.equal(loadHostConfig().llm.maxConcurrent, 3)
  process.env.MSS_LLM_MAX_CONCURRENT = '999'
  assert.equal(loadHostConfig().llm.maxConcurrent, 64)
})

test('P2-1 LlmClient maxConcurrent=2 caps in-flight HTTP fetches across 5 concurrent chat calls and reports stats', async (t) => {
  process.env.MSS_TEST_LLM_CONC_KEY = 'test-key'
  t.after(() => delete process.env.MSS_TEST_LLM_CONC_KEY)

  let pending = 0
  let peakPending = 0
  let startedFetches = 0
  const resolvers = []
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    return new Promise((resolve, reject) => {
      pending++
      startedFetches++
      peakPending = Math.max(peakPending, pending)
      const onAbort = () => {
        pending--
        reject(init?.signal?.reason ?? new Error('aborted'))
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true })
      resolvers.push(() => {
        init?.signal?.removeEventListener('abort', onAbort)
        pending--
        resolve(okResponse())
      })
    })
  })

  const client = new LlmClient(makeSettings({ maxConcurrent: 2 }), silentLogger)
  const calls = Array.from({ length: 5 }, (_, i) =>
    client.chat([{ role: 'user', content: `request ${i}` }])
  )

  await new Promise((r) => setImmediate(r))
  assert.equal(startedFetches, 2, 'only 2 HTTP attempts in flight initially')
  assert.equal(pending, 2)
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 2, inFlight: 2, queued: 3 })

  // Drain all 5 requests in waves, checking peak never exceeds 2 and stats return to zero at end.
  while (resolvers.length > 0 || calls.length > 0) {
    while (resolvers.length > 0) {
      const r = resolvers.shift()
      r()
    }
    await new Promise((r) => setImmediate(r))
    assert.ok(pending <= 2, `pending HTTP fetches ${pending} must never exceed maxConcurrent=2`)
    if (startedFetches === 5 && pending === 0) break
  }

  const results = await Promise.all(calls)
  assert.equal(results.length, 5)
  assert.equal(
    peakPending,
    2,
    `peak in-flight HTTP attempts was ${peakPending}, expected exactly 2`
  )
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 2, inFlight: 0, queued: 0 })
})

test('P2-1 LlmClient semaphore abort while queued rejects immediately, removes waiter and never hands it a slot', async (t) => {
  process.env.MSS_TEST_LLM_CONC_KEY = 'test-key'
  t.after(() => delete process.env.MSS_TEST_LLM_CONC_KEY)

  let inFlightHttp = 0
  let peakHttp = 0
  let totalHttpStarted = 0
  const pendingHttp = []
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    return new Promise((resolve, reject) => {
      totalHttpStarted++
      inFlightHttp++
      peakHttp = Math.max(peakHttp, inFlightHttp)
      const onAbort = () => {
        inFlightHttp--
        reject(init.signal.reason ?? new Error('aborted'))
      }
      init.signal.addEventListener('abort', onAbort, { once: true })
      pendingHttp.push({
        resolve: () => {
          init.signal.removeEventListener('abort', onAbort)
          inFlightHttp--
          resolve(okResponse())
        }
      })
    })
  })

  const client = new LlmClient(makeSettings({ maxConcurrent: 1 }), silentLogger)
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const ac3 = new AbortController()

  // 3 chat calls with maxConcurrent=1: 1st runs HTTP, 2nd and 3rd wait in semaphore FIFO queue.
  const c1 = client.chat([{ role: 'user', content: 'first' }], { signal: ac1.signal })
  const c2 = client.chat([{ role: 'user', content: 'second' }], { signal: ac2.signal })
  const c3 = client.chat([{ role: 'user', content: 'third' }], { signal: ac3.signal })
  t.after(() => {
    ac1.abort()
    ac2.abort()
    ac3.abort()
  })

  await new Promise((r) => setImmediate(r))
  assert.equal(totalHttpStarted, 1)
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 1, inFlight: 1, queued: 2 })
  // Verify no lingering abort listeners on ac3 signal after removal (allow 1 caller-level listener from chatWithModel/llm only after acquire)
  const listenersBeforeAbort = getEventListeners(ac3.signal, 'abort').length

  // Abort the 3rd request while still queued -> must reject immediately without any release().
  ac3.abort()
  await assert.rejects(c3, /aborted/i)
  assert.equal(
    getEventListeners(ac3.signal, 'abort').length <= listenersBeforeAbort,
    true,
    'semaphore abort listener cleaned on abort'
  )
  assert.equal(totalHttpStarted, 1, 'aborted queued request never started an HTTP fetch')
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 1, inFlight: 1, queued: 1 })

  // Release 1st HTTP -> slot goes to surviving waiter #2 (not aborted #3).
  pendingHttp.shift().resolve()
  await c1
  await new Promise((r) => setImmediate(r))
  assert.equal(totalHttpStarted, 2, 'surviving waiter #2 acquired the freed token')

  pendingHttp.shift().resolve()
  await c2
  assert.equal(peakHttp, 1, 'in-flight HTTP attempts never exceeded maxConcurrent=1')
  assert.equal(totalHttpStarted, 2, 'aborted waiter #3 never later issued HTTP')
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 1, inFlight: 0, queued: 0 })
})

test('P2-1 LlmClient maxConcurrent=0 (default) is unlimited and all 5 fetches start concurrently', async (t) => {
  process.env.MSS_TEST_LLM_CONC_KEY = 'test-key'
  t.after(() => delete process.env.MSS_TEST_LLM_CONC_KEY)

  let pending = 0
  let peak = 0
  const resolvers = []
  t.mock.method(globalThis, 'fetch', () => {
    pending++
    peak = Math.max(peak, pending)
    return new Promise((resolve) => {
      resolvers.push(() => {
        pending--
        resolve(okResponse())
      })
    })
  })

  const client = new LlmClient(makeSettings({ maxConcurrent: 0 }), silentLogger)
  const calls = Array.from({ length: 5 }, (_, i) =>
    client.chat([{ role: 'user', content: `unlimited ${i}` }])
  )
  await new Promise((r) => setImmediate(r))
  assert.equal(pending, 5, 'with maxConcurrent=0 all 5 HTTP fetches are pending simultaneously')
  assert.equal(peak, 5)
  assert.deepEqual(client.getConcurrencyStats(), { maxConcurrent: 0, inFlight: 0, queued: 0 })

  for (const r of resolvers.splice(0)) r()
  await Promise.all(calls)
  assert.equal(pending, 0)
})
