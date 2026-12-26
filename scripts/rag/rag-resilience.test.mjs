import assert from 'node:assert/strict'
import { getEventListeners, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { AdaptiveRagRetriever } from '../../out-host/host/rag/retriever.js'
import { computeChunkHash, l2Normalize } from '../../out-host/host/rag/vectorIndex.js'
import { parseRerankResponse } from '../../out-host/host/rag/rerankClient.js'
import { EmbeddingClient, resolveEmbeddingConfig } from '../../out-host/host/rag/embeddingClient.js'

const TEXTS = [
  '瑞希: 绘绘，天台的风好舒服，今天我有很重要的话想对你说。',
  '绘名: 瑞希，别逃跑，看着我。我们一直在这里等你。',
  '瑞希: 这是天台上的关键转折，我一直不敢坦白自己的心情。',
  '绘名: 25点NightCord见。作曲的间隙也要记得休息啊。',
  '瑞希: 香奈和真冬也在意你的状态，学园祭的准备工作交给我们吧。',
  '绘名: 美术部的课题虽然堆积如山，但和你一起看夜空就开心了。'
]

function makeChunks() {
  return TEXTS.map((text, i) => ({
    id: `c${i}`,
    domain: 'pjsk',
    chunkHash: computeChunkHash(text),
    sourceKind: 'canon_story',
    storyId: `ev_${i}`,
    story: '天台测试剧情',
    scenarioId: `ev_${i}_01`,
    type: 'event',
    chars: ['瑞希', '绘名'],
    lineStart: i * 4,
    lineEnd: i * 4 + 3,
    text: `[天台测试剧情 | 瑞希, 绘名]\n${text}`
  }))
}

const adaptive = {
  minScore: 0.25,
  highScore: 0.6,
  relativeDropRatio: 0.78,
  elbowDropDelta: 0.065,
  minChunks: 0,
  maxChunks: 8,
  softCharBudget: 1800,
  maxCharBudget: 4800,
  maxPerStory: 4,
  mergeAdjacentGap: 4,
  expandAdjacentContext: false
}

const unitVec = () => l2Normalize(Float32Array.from([1, 1, 1, 1]))

function makeFakeEmbeddingClient() {
  return {
    enabled: true,
    model: 'fake-embed',
    config: { model: 'fake-embed', dimensions: 4 },
    embedQueries: async (queries) => queries.map(() => unitVec()),
    embedDocuments: async (texts) => texts.map(() => unitVec())
  }
}

function makeRetriever(t, rerankImpl, logger) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-rag-resilience-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const rerankClient =
    rerankImpl === null
      ? null
      : {
          enabled: true,
          model: 'fake-rerank',
          config: { candidatePool: 32, topN: 32 },
          rerank: rerankImpl
        }
  return new AdaptiveRagRetriever({
    chunks: makeChunks(),
    settings: {
      enabled: true,
      model: 'fake-embed',
      cacheDir: tmpDir,
      fallbackLexical: true,
      adaptive
    },
    embeddingClient: makeFakeEmbeddingClient(),
    rerankClient,
    logger: logger ?? new Logger({ type: 'hidden' })
  })
}

function sectionCount(res) {
  return Object.values(res.sections).reduce(
    (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
    0
  )
}

const query = () => ({
  prompt: '瑞希和绘名在天台坦诚心情的关键转折',
  stage: 'dialogue',
  cast: [{ name: '瑞希' }, { name: '绘名' }]
})

test('AdaptiveRagRetriever degrades locally on rerank timeout/503 while keeping hybrid Stage-1 sections', async (t) => {
  for (const fail of [
    () => {
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      return e
    },
    () => {
      const e = new Error('Embedding/rerank HTTP 503 Service Unavailable')
      e.name = 'RerankError'
      return e
    }
  ]) {
    const warnings = []
    const logger = {
      info() {},
      debug() {},
      warn(msg) {
        warnings.push(msg)
      }
    }
    const retriever = makeRetriever(
      t,
      async () => {
        throw fail()
      },
      logger
    )
    const res = await retriever.retrieve(query())
    assert.equal(res.rerankMode, 'fallback')
    assert.ok(sectionCount(res) > 0, 'Stage-1 hybrid fusion sections must survive rerank failure')
    assert.ok(warnings.length > 0, 'local degradation must emit a warn log')
  }
})

test('AdaptiveRagRetriever strict validation rejects duplicate, OOB, NaN or wrong-count rerank items', async (t) => {
  const goodFull = (docs) =>
    docs.map((_, index) => ({ index, score: 0.9 - index * 0.01, rawScore: 0.9, latencyMs: 1 }))
  const badCases = [
    (docs) => ({
      items: [{ index: 0, score: 0.9 }, { index: 0, score: 0.8 }, ...goodFull(docs).slice(2)],
      latencyMs: 1
    }),
    (docs) => ({
      items: goodFull(docs).map((it, i) => (i === 0 ? { ...it, index: docs.length + 5 } : it)),
      latencyMs: 1
    }),
    (docs) => ({
      items: goodFull(docs).map((it, i) => (i === 0 ? { ...it, score: Number.NaN } : it)),
      latencyMs: 1
    }),
    (docs) => ({ items: goodFull(docs).slice(0, 1), latencyMs: 1 }),
    () => null,
    () => ({ items: [], latencyMs: 1 })
  ]

  for (const makeBad of badCases) {
    const retriever = makeRetriever(t, async (_q, docs) => makeBad(docs))
    const res = await retriever.retrieve(query())
    assert.equal(
      res.rerankMode,
      'fallback',
      `expected fallback for ${JSON.stringify(makeBad(makeChunks().map((c) => c.text)))?.items?.map((i) => i.score) ?? 'null'}`
    )
    assert.ok(sectionCount(res) > 0)
    for (const list of Object.values(res.sections)) {
      if (Array.isArray(list)) {
        for (const ex of list)
          assert.equal(ex.rerankScore, undefined, 'no tainted rerankScore attached')
      }
    }
  }
})

test('AdaptiveRagRetriever still rejects whole retrieve on external signal abort during rerank', async (t) => {
  const controller = new AbortController()
  const retriever = makeRetriever(t, async (_q, _docs, opts) => {
    // Simulate external caller cancelling while rerank HTTP request is in-flight.
    assert.equal(opts.signal, controller.signal)
    controller.abort(new Error('user cancelled retrieve'))
    const e = new Error('The operation was aborted')
    e.name = 'AbortError'
    throw e
  })
  await assert.rejects(
    retriever.retrieve({ ...query(), signal: controller.signal }),
    /aborted|cancelled/i
  )
})

test('parseRerankResponse docCount filters out-of-bounds and negative indices while keeping 1-arg behavior', () => {
  const json = {
    results: [
      { index: 0, relevance_score: 0.9 },
      { index: -1, relevance_score: 0.5 },
      { index: 5, relevance_score: 0.4 },
      { index: 2, relevance_score: 0.3 }
    ]
  }
  assert.deepEqual(
    parseRerankResponse(json, 3).map((r) => r.index),
    [0, 2]
  )
  // Old 1-arg behavior preserved (index >= 0 & finite score kept).
  assert.deepEqual(
    parseRerankResponse(json).map((r) => r.index),
    [0, 5, 2]
  )
})

async function startEmbeddingServer(handler) {
  let count = 0
  const server = http.createServer(async (req, res) => {
    count++
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    await handler(JSON.parse(raw), res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    count: () => count,
    close: async () => {
      server.close()
      server.closeAllConnections?.()
      await once(server, 'close')
    }
  }
}

function sendEmbedding(res, count = 1, vec = [3, 4, 0, 0]) {
  res.setHeader('content-type', 'application/json')
  res.end(
    JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({ index, embedding: vec }))
    })
  )
}

function makeEmbedClient(baseUrl, extra = {}) {
  return new EmbeddingClient({
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_P1_EMBED_KEY',
    model: 'test-embed',
    dimensions: 0,
    queryInstruct: '',
    timeoutMs: 5_000,
    batchSize: 32,
    ...extra
  })
}

test('EmbeddingClient config resolves maxRetries default/clamp and RagSchema retries default', () => {
  assert.equal(
    resolveEmbeddingConfig({ baseUrl: 'http://x/v1', apiKeyEnv: 'K', rag: {} }).maxRetries,
    1
  )
  assert.equal(
    resolveEmbeddingConfig({ baseUrl: 'http://x/v1', apiKeyEnv: 'K', rag: { retries: 2 } })
      .maxRetries,
    2
  )
  assert.equal(
    resolveEmbeddingConfig({ baseUrl: 'http://x/v1', apiKeyEnv: 'K', rag: { retries: 99 } })
      .maxRetries,
    3
  )
  assert.equal(
    resolveEmbeddingConfig({ baseUrl: 'http://x/v1', apiKeyEnv: 'K', rag: { retries: -4 } })
      .maxRetries,
    0
  )
})

test('EmbeddingClient retries 500 once then succeeds with l2-normalized vector and request count 2', async (t) => {
  let n = 0
  const srv = await startEmbeddingServer((_body, res) => {
    n++
    if (n === 1) {
      res.statusCode = 500
      res.end('internal error')
      return
    }
    sendEmbedding(res)
  })
  t.after(() => srv.close())
  const client = makeEmbedClient(srv.baseUrl, { maxRetries: 1 })
  const vecs = await client.embedDocuments(['hello'])
  assert.equal(srv.count(), 2)
  assert.equal(vecs.length, 1)
  const norm = Math.hypot(...vecs[0])
  assert.ok(Math.abs(norm - 1) < 1e-6)
  assert.ok(Math.abs(vecs[0][0] - 0.6) < 1e-6)
})

test('EmbeddingClient does not retry 400/401/403 and respects maxRetries: 0 on 500', async (t) => {
  for (const status of [400, 401, 403]) {
    const srv = await startEmbeddingServer((_body, res) => {
      res.statusCode = status
      res.end('bad')
    })
    try {
      const client = makeEmbedClient(srv.baseUrl, { maxRetries: 3 })
      await assert.rejects(client.embedDocuments(['x']), new RegExp(`HTTP ${status}`))
      assert.equal(srv.count(), 1, `HTTP ${status} must not retry`)
    } finally {
      await srv.close()
    }
  }
  const srv500 = await startEmbeddingServer((_body, res) => {
    res.statusCode = 500
    res.end('fail')
  })
  t.after(() => srv500.close())
  await assert.rejects(makeEmbedClient(srv500.baseUrl, { maxRetries: 0 }).embedDocuments(['x']))
  assert.equal(srv500.count(), 1, 'maxRetries: 0 means single attempt on 500')
})

test('EmbeddingClient abort during backoff rejects well under 300ms with request count still 1', async (t) => {
  const srv = await startEmbeddingServer((_body, res) => {
    res.statusCode = 503
    res.end('unavailable')
  })
  t.after(() => srv.close())
  const client = makeEmbedClient(srv.baseUrl, { maxRetries: 2 })
  const controller = new AbortController()
  const started = performance.now()
  const p = client.embedDocuments(['backoff'], controller.signal)
  setTimeout(() => controller.abort(new Error('abort backoff now')), 50)
  await assert.rejects(p, /abort backoff now/)
  const elapsed = performance.now() - started
  assert.ok(
    elapsed < 280,
    `abort must reject well before 300ms backoff, took ${elapsed.toFixed(1)}ms`
  )
  assert.equal(srv.count(), 1)
  await new Promise((r) => setTimeout(r, 380))
  assert.equal(srv.count(), 1, 'no zombie retry fired after abort')
})

test('EmbeddingClient pre-aborted signal fires 0 requests, internal timeout retries, and no listener leak', async (t) => {
  let requests = 0
  const srv = await startEmbeddingServer(async (_body, res) => {
    requests++
    if (requests <= 2) {
      await new Promise((r) => setTimeout(r, 120))
    }
    sendEmbedding(res)
  })
  t.after(() => srv.close())

  const pre = new AbortController()
  pre.abort(new Error('already aborted'))
  await assert.rejects(makeEmbedClient(srv.baseUrl).embedDocuments(['pre'], pre.signal))
  assert.equal(srv.count(), 0, 'pre-aborted signal must not call fetch')

  // Internal timeout (timeoutMs=40ms vs server 120ms) is retryable and must not be mistaken for user cancel.
  const extController = new AbortController()
  await assert.rejects(
    makeEmbedClient(srv.baseUrl, { timeoutMs: 40, maxRetries: 1 }).embedDocuments(
      ['timeout'],
      extController.signal
    )
  )
  assert.equal(srv.count(), 2, 'internal timeout retried once -> 2 HTTP requests')
  assert.equal(
    getEventListeners(extController.signal, 'abort').length,
    0,
    'no abort listeners leaked'
  )
  assert.equal(
    extController.signal.aborted,
    false,
    'external signal itself must not be aborted by internal timeout'
  )
})
