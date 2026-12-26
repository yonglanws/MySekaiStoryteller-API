import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { loadHostConfig } from '../../out-host/host/config.js'
import { LlmClient, LlmError } from '../../out-host/host/ai/llm.js'

const hiddenLogger = () => new Logger({ type: 'hidden' })

function makeSettings(baseUrl, overrides = {}) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_RES_KEY',
    model: 'primary-model',
    fallbackModels: [],
    temperature: 0.8,
    maxTokens: 4000,
    timeoutMs: 5_000,
    retries: 0,
    repairRounds: 0,
    pipeline: 'single',
    jsonMode: 'off',
    translateForTts: false,
    polishDialogue: false,
    targetMinutes: 3,
    systemPrompt: '',
    extraBody: {},
    personaDirs: [],
    personas: [],
    ...overrides
  }
}

async function startMockLlm(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const outcome = (await handler({ model: body.model, body, index: requests.length - 1 })) ?? {
      choices: [{ message: { role: 'assistant', content: '{"ok":1}' }, finish_reason: 'stop' }]
    }
    res.statusCode = outcome.status ?? 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(outcome.body ?? outcome))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: async () => {
      server.close()
      server.closeAllConnections?.()
      await once(server, 'close')
    }
  }
}

test('LLM abort during retry backoff rejects promptly and never sends attempt 2', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const controller = new AbortController()
  let abortFiredAt = 0
  let mockCount = 0
  const server = http.createServer(async (req, res) => {
    for await (const _c of req) {
      // drain
    }
    mockCount++
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: { message: 'boom 500' } }), () => {
      if (mockCount === 1 && !controller.signal.aborted) {
        setTimeout(() => {
          abortFiredAt = performance.now()
          controller.abort(new Error('user abort during backoff'))
        }, 40)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    controller.abort()
    server.closeAllConnections?.()
    server.close()
    await once(server, 'close')
  })

  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  const client = new LlmClient(makeSettings(baseUrl, { retries: 2 }), hiddenLogger())
  await assert.rejects(
    client.chat([{ role: 'user', content: 'hi' }], { signal: controller.signal })
  )
  assert.equal(mockCount, 1, 'only initial request must reach server')
  // Even after original 800ms+ backoff window elapses, no delayed retry fires.
  await new Promise((r) => setTimeout(r, 950))
  assert.equal(mockCount, 1, 'no zombie retry after backoff abort')
  assert.ok(abortFiredAt > 0)
})

test('finish_reason=length with partial non-empty content retries with grown max_tokens and succeeds via chatJson', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const mock = await startMockLlm(({ body }) => {
    if (body.max_tokens < 1500) {
      return { choices: [{ message: { content: '{"title":"半截' }, finish_reason: 'length' }] }
    }
    return {
      choices: [
        {
          message: { content: '{"title":"完整标题","ok":true}' },
          finish_reason: 'stop'
        }
      ]
    }
  })
  t.after(() => mock.close())
  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      retries: 2,
      maxTokens: 8192,
      jsonMode: 'off',
      stageModels: {
        storyboard: { model: 'primary-model', fallbackModels: [], extraBody: {}, maxTokens: 1000 }
      }
    }),
    hiddenLogger()
  )
  const { data } = await client.chatJson([{ role: 'user', content: 'write story' }], {
    stage: 'storyboard'
  })
  assert.equal(data.title, '完整标题')
  assert.equal(data.ok, true)
  assert.equal(mock.requests.length, 2)
  assert.equal(mock.requests[0].max_tokens, 1000, 'stage override maxTokens used as base')
  assert.equal(mock.requests[1].max_tokens, 1500, 'attempt 1 max_tokens = round(1000 * 1.5)')
  assert.ok(mock.requests[1].max_tokens > mock.requests[0].max_tokens)
})

test('length max_tokens growth is capped at 131072 and explicit options.maxTokens takes priority as base', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const mock = await startMockLlm(({ index }) =>
    index < 2
      ? { choices: [{ message: { content: '' }, finish_reason: 'length' }] }
      : { choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }
  )
  t.after(() => mock.close())
  const client = new LlmClient(
    makeSettings(mock.baseUrl, { retries: 3, maxTokens: 9999 }),
    hiddenLogger()
  )
  const { data } = await client.chatJson([{ role: 'user', content: 'hi' }], {
    maxTokens: 120_000,
    json: true
  })
  assert.equal(data.ok, true)
  assert.deepEqual(
    mock.requests.map((r) => r.max_tokens),
    [120_000, 131_072, 131_072]
  )
})

test('stageOverride supports storyboard-repair -> storyboard, agent- prefix strip, string shorthand and safe constructor key', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const mock = await startMockLlm(({ model }) => ({
    choices: [{ message: { content: JSON.stringify({ model }) }, finish_reason: 'stop' }]
  }))
  t.after(() => mock.close())

  // 1. Object entry via -repair suffix normalization
  const objClient = new LlmClient(
    makeSettings(mock.baseUrl, {
      model: 'global-model',
      stageModels: { storyboard: { model: 'sb-obj-model', fallbackModels: [], extraBody: {} } }
    }),
    hiddenLogger()
  )
  await objClient.chat([{ role: 'user', content: 'a' }], { stage: 'storyboard-repair' })
  assert.equal(mock.requests.at(-1).model, 'sb-obj-model')

  // 2. String shorthand entry (direct plain config object) via storyboard-repair and agent-storyboard
  const strClient = new LlmClient(
    makeSettings(mock.baseUrl, {
      model: 'global-model',
      stageModels: { storyboard: 'sb-string-model' }
    }),
    hiddenLogger()
  )
  await strClient.chat([{ role: 'user', content: 'b' }], { stage: 'storyboard-repair' })
  assert.equal(mock.requests.at(-1).model, 'sb-string-model')
  await strClient.chat([{ role: 'user', content: 'c' }], { stage: 'agent-storyboard' })
  assert.equal(mock.requests.at(-1).model, 'sb-string-model')

  // Exact key wins over normalized key
  const exactClient = new LlmClient(
    makeSettings(mock.baseUrl, {
      model: 'global-model',
      stageModels: {
        storyboard: 'sb-base',
        'storyboard-repair': { model: 'sb-exact', fallbackModels: [], extraBody: {} }
      }
    }),
    hiddenLogger()
  )
  await exactClient.chat([{ role: 'user', content: 'd' }], { stage: 'storyboard-repair' })
  assert.equal(mock.requests.at(-1).model, 'sb-exact')

  // 3. stage: 'constructor' must NOT read Object.prototype.constructor and must use global model safely
  const before = mock.requests.length
  await objClient.chat([{ role: 'user', content: 'e' }], { stage: 'constructor' })
  assert.equal(mock.requests.length, before + 1)
  assert.equal(mock.requests.at(-1).model, 'global-model')
  assert.equal(objClient.maxTokensForStage('constructor'), 4000)
})

test('toolCallingUnsupported is preserved when entire model chain fails on later model 500s', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') {
      return { status: 400, body: { error: { message: 'tool calling is not supported by model' } } }
    }
    return { status: 500, body: { error: { message: 'backup exploded' } } }
  })
  t.after(() => mock.close())

  const client = new LlmClient(
    makeSettings(mock.baseUrl, { retries: 0, fallbackModels: ['backup-model'] }),
    hiddenLogger()
  )
  const tools = [{ type: 'function', function: { name: 'probe', parameters: { type: 'object' } } }]
  await assert.rejects(client.chat([{ role: 'user', content: 'hi' }], { tools }), (err) => {
    assert.ok(err instanceof LlmError)
    assert.equal(err.toolCallingUnsupported, true)
    assert.equal(err.status, 400)
    return true
  })

  // When the last model itself reports toolCallingUnsupported it naturally remains true too.
  const mock2 = await startMockLlm(() => ({
    status: 422,
    body: { error: { message: 'unrecognized tool_choice parameter' } }
  }))
  t.after(() => mock2.close())
  const client2 = new LlmClient(makeSettings(mock2.baseUrl, { retries: 0 }), hiddenLogger())
  await assert.rejects(
    client2.chat([{ role: 'user', content: 'hi' }], { tools }),
    (err) => err.toolCallingUnsupported === true
  )
})

test('pre-aborted external signal rejects with zero HTTP requests even with retries and fallback chain', async (t) => {
  process.env.MSS_TEST_LLM_RES_KEY = 'test-key'
  const mock = await startMockLlm(() => ({}))
  t.after(() => mock.close())
  const client = new LlmClient(
    makeSettings(mock.baseUrl, { retries: 2, fallbackModels: ['backup-1', 'backup-2'] }),
    hiddenLogger()
  )
  const controller = new AbortController()
  controller.abort(new Error('pre-aborted before call'))
  await assert.rejects(
    client.chat([{ role: 'user', content: 'hi' }], { signal: controller.signal })
  )
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(mock.requests.length, 0)
})

test('config LlmSchema maxTokens cap, stageModels string shorthand, and env JSON __proto__/constructor guards', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mss-llm-p18-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const managed = [
    'MSS_CONFIG_PATH',
    'MSS_LLM_STAGE_MODELS',
    'MSS_LLM_MODEL_EXTRA_BODY',
    'MSS_LLM_MAX_TOKENS'
  ]
  const prev = new Map(managed.map((k) => [k, process.env[k]]))
  t.after(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  for (const k of managed) delete process.env[k]

  const yamlPath = path.join(dir, 'config.yaml')
  process.env.MSS_CONFIG_PATH = yamlPath

  writeFileSync(yamlPath, 'llm:\n  model: global-yaml-model\n  maxTokens: 200000\n', 'utf8')
  assert.throws(() => loadHostConfig(), /maxTokens|131072|too_big|Too big/i)

  writeFileSync(
    yamlPath,
    'llm:\n  model: global-yaml-model\n  maxTokens: 131072\n  stageModels:\n    storyboard: yaml-short-model\n',
    'utf8'
  )
  const okCfg = loadHostConfig()
  assert.equal(okCfg.llm.maxTokens, 131072)
  assert.equal(okCfg.llm.stageModels.storyboard.model, 'yaml-short-model')

  writeFileSync(
    yamlPath,
    'llm:\n  model: global-yaml-model\n  stageModels:\n    storyboard:\n      model: sb-model\n      maxTokens: 200000\n',
    'utf8'
  )
  assert.throws(() => loadHostConfig(), /maxTokens|131072|too_big|Too big/i)

  writeFileSync(
    yamlPath,
    'llm:\n  model: global-yaml-model\n  stageModels:\n    storyboard:\n      model: sb-model\n      maxTokens: 131072\n',
    'utf8'
  )
  assert.equal(loadHostConfig().llm.stageModels.storyboard.maxTokens, 131072)

  // Env JSON with dangerous keys (JSON.parse creates own __proto__ key!)
  process.env.MSS_LLM_STAGE_MODELS =
    '{"__proto__":{"model":"evil"},"constructor":{"model":"evil2"},"prototype":{"model":"evil3"},"storyboard":"env-short"}'
  process.env.MSS_LLM_MODEL_EXTRA_BODY =
    '{"__proto__":{"evil":1},"good-model":{"__proto__":{"evilInner":1},"reasoning_effort":"low"},"constructor":{"x":1}}'
  const envCfg = loadHostConfig()
  const sm = envCfg.llm.stageModels
  assert.equal(Object.hasOwn(sm, '__proto__'), false)
  assert.equal(Object.hasOwn(sm, 'constructor'), false)
  assert.equal(Object.hasOwn(sm, 'prototype'), false)
  assert.equal(sm.storyboard.model, 'env-short')
  assert.equal({}.model, undefined, 'Object.prototype must not be polluted')

  const meb = envCfg.llm.modelExtraBody
  assert.equal(Object.hasOwn(meb, '__proto__'), false)
  assert.equal(Object.hasOwn(meb, 'constructor'), false)
  assert.equal(meb['good-model'].reasoning_effort, 'low')
  assert.equal(Object.hasOwn(meb['good-model'], '__proto__'), false)
  assert.equal({}.evilInner, undefined)
})
