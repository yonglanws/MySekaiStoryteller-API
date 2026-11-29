import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { loadHostConfig } from '../../out-host/host/config.js'
import { LlmClient } from '../../out-host/host/ai/llm.js'

/**
 * fallback 模型链：
 * - 主模型重试耗尽后依次落到 llm.fallbackModels
 * - 401/403 与用户中断不换模型
 * - ChatResult.model 如实反映实际命中的模型
 */

const hiddenLogger = () => new Logger({ type: 'hidden' })

function makeSettings(baseUrl, overrides = {}) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_KEY',
    model: 'primary-model',
    fallbackModels: [],
    temperature: 0.85,
    maxTokens: 8192,
    timeoutMs: 5_000,
    retries: 0,
    repairRounds: 0,
    pipeline: 'single',
    jsonMode: 'auto',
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

/**
 * handler({ model, body, index }) 返回 OpenAI 形状的响应体；
 * 抛错或返回 { status, body } 可模拟 HTTP 错误。
 */
async function startMockLlm(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const outcome = handler({
      model: body.model,
      body,
      index: requests.length - 1
    })
    res.setHeader('content-type', 'application/json')
    if (outcome && typeof outcome === 'object' && 'status' in outcome) {
      res.statusCode = outcome.status
      res.end(JSON.stringify(outcome.body ?? { error: { message: 'mock error' } }))
      return
    }
    if (outcome && typeof outcome === 'object' && Array.isArray(outcome.choices)) {
      // 原始 OpenAI 响应信封（如 tool_calls），原样返回
      res.end(JSON.stringify({ model: body.model, ...outcome }))
      return
    }
    res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { content: outcome }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    async close() {
      server.close()
      await once(server, 'close')
    }
  }
}

const messages = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: '写一句台词' }
]

test('主模型 429 重试耗尽后落到备用模型', async (t) => {
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') return { status: 429 }
    return JSON.stringify({ reply: 'fallback-ok' })
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      model: 'primary-model',
      fallbackModels: ['backup-model'],
      retries: 0
    }),
    hiddenLogger()
  )
  const result = await client.chat(messages)

  assert.equal(result.model, 'backup-model')
  assert.deepEqual(JSON.parse(result.content), { reply: 'fallback-ok' })
  // 主模型 1 次尝试 + 备用模型 1 次成功
  assert.equal(mock.requests.filter((r) => r.model === 'primary-model').length, 1)
  assert.equal(mock.requests.filter((r) => r.model === 'backup-model').length, 1)
})

test('主模型可用时不触发备用模型', async (t) => {
  const mock = await startMockLlm(() => 'ok')
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, { fallbackModels: ['backup-model'] }),
    hiddenLogger()
  )
  const result = await client.chat(messages)

  assert.equal(result.model, 'primary-model')
  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].model, 'primary-model')
})

test('备用链按配置顺序逐个尝试', async (t) => {
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') return { status: 503 }
    if (model === 'backup-a') return { status: 503 }
    return 'third-ok'
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-a', 'backup-b'],
      retries: 0
    }),
    hiddenLogger()
  )
  const result = await client.chat(messages)

  assert.equal(result.model, 'backup-b')
  assert.deepEqual(
    mock.requests.map((r) => r.model),
    ['primary-model', 'backup-a', 'backup-b']
  )
})

test('每个模型独立消耗重试次数', async (t) => {
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') return { status: 500 }
    return 'retry-ok'
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-model'],
      retries: 1
    }),
    hiddenLogger()
  )
  const result = await client.chat(messages)

  assert.equal(result.model, 'backup-model')
  // 主模型 retries=1 → 2 次尝试，备用 1 次成功
  assert.equal(mock.requests.filter((r) => r.model === 'primary-model').length, 2)
  assert.equal(mock.requests.filter((r) => r.model === 'backup-model').length, 1)
})

test('全链失败抛最后的错误', async (t) => {
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model')
      return { status: 429, body: { error: { message: 'primary quota' } } }
    return { status: 503, body: { error: { message: 'backup down' } } }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-model'],
      retries: 0
    }),
    hiddenLogger()
  )
  await assert.rejects(client.chat(messages), /backup down/)
  assert.equal(mock.requests.length, 2)
})

test('鉴权失败（401）不换模型直接抛', async (t) => {
  const mock = await startMockLlm(() => ({
    status: 401,
    body: { error: { message: 'invalid api key' } }
  }))
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-model'],
      retries: 2
    }),
    hiddenLogger()
  )
  await assert.rejects(client.chat(messages), /invalid api key/)
  assert.equal(mock.requests.length, 1)
})

test('用户中断后不再尝试备用模型', async (t) => {
  const controller = new AbortController()
  const mock = await startMockLlm(() => {
    controller.abort(new Error('user cancelled'))
    return 'should not matter'
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-model'],
      retries: 0
    }),
    hiddenLogger()
  )
  await assert.rejects(client.chat(messages, { signal: controller.signal }))
  assert.equal(mock.requests.filter((r) => r.model === 'backup-model').length, 0)
})

test('主模型不支持 tools 时落到支持的备用模型', async (t) => {
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') {
      return {
        status: 400,
        body: { error: { message: 'tool calling is not supported by this model' } }
      }
    }
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'probe', arguments: '{"q":"台词"}' }
              }
            ]
          },
          finish_reason: 'tool_calls'
        }
      ]
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      fallbackModels: ['backup-model'],
      retries: 0
    }),
    hiddenLogger()
  )
  const result = await client.chat(messages, {
    tools: [
      {
        type: 'function',
        function: { name: 'probe', description: '探针', parameters: { type: 'object' } }
      }
    ]
  })

  assert.equal(result.model, 'backup-model')
  assert.equal(result.toolCalls?.[0]?.function.name, 'probe')
})

test('modelChain 去重并跳过空白项', () => {
  const client = new LlmClient(
    makeSettings('http://127.0.0.1:1/v1', {
      model: '  primary-model  ',
      fallbackModels: ['backup-a', 'primary-model', '', 'backup-b', 'backup-a']
    }),
    hiddenLogger()
  )
  assert.deepEqual(client.modelChain, ['primary-model', 'backup-a', 'backup-b'])
})

test('modelExtraBody 按模型覆盖 extraBody，未配置的模型用全局值', async (t) => {
  // 主模型 429 逼链路走到备用，才能比对两个模型的请求体
  const mock = await startMockLlm(({ model }) => {
    if (model === 'primary-model') return { status: 429 }
    return 'ok'
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const client = new LlmClient(
    makeSettings(mock.baseUrl, {
      model: 'primary-model',
      fallbackModels: ['backup-model'],
      extraBody: { reasoning_effort: 'medium', top_p: 0.9 },
      modelExtraBody: { 'backup-model': { reasoning_effort: 'high' } }
    }),
    hiddenLogger()
  )
  await client.chat(messages)

  const primary = mock.requests.find((r) => r.model === 'primary-model')
  const backup = mock.requests.find((r) => r.model === 'backup-model')
  // 主模型用全局 extraBody，兜底模型 reasoning_effort 被覆盖为 high，其余键保留
  assert.equal(primary.reasoning_effort, 'medium')
  assert.equal(primary.top_p, 0.9)
  assert.equal(backup.reasoning_effort, 'high')
  assert.equal(backup.top_p, 0.9)
})

test('MSS_LLM_MODEL_EXTRA_BODY 支持 JSON 环境变量覆盖', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mss-llm-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const managed = ['MSS_CONFIG_PATH', 'MSS_LLM_MODEL_EXTRA_BODY']
  const prev = new Map(managed.map((k) => [k, process.env[k]]))
  t.after(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  for (const k of managed) delete process.env[k]

  writeFileSync(path.join(dir, 'config.yaml'), 'llm:\n  model: any\n', 'utf8')
  process.env.MSS_CONFIG_PATH = path.join(dir, 'config.yaml')
  assert.deepEqual(loadHostConfig().llm.modelExtraBody, {})

  process.env.MSS_LLM_MODEL_EXTRA_BODY = '{"mimo-v2.6-pro":{"reasoning_effort":"high"}}'
  assert.deepEqual(loadHostConfig().llm.modelExtraBody, {
    'mimo-v2.6-pro': { reasoning_effort: 'high' }
  })

  // 非法 JSON / 顶层值不是对象时保持配置里的值；内层字段类型不限制（与 extraBody 的 unknown 语义一致）
  process.env.MSS_LLM_MODEL_EXTRA_BODY = 'not-json'
  assert.deepEqual(loadHostConfig().llm.modelExtraBody, {})
  process.env.MSS_LLM_MODEL_EXTRA_BODY = '{"mimo":"high"}'
  assert.deepEqual(loadHostConfig().llm.modelExtraBody, {})
  process.env.MSS_LLM_MODEL_EXTRA_BODY = '{"mimo":{"reasoning_effort":1}}'
  assert.deepEqual(loadHostConfig().llm.modelExtraBody, { mimo: { reasoning_effort: 1 } })
})

test('fallbackModels 支持配置文件与 MSS_LLM_FALLBACK_MODELS 覆盖', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mss-llm-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const managed = ['MSS_CONFIG_PATH', 'MSS_LLM_MODEL', 'MSS_LLM_FALLBACK_MODELS']
  const prev = new Map(managed.map((k) => [k, process.env[k]]))
  t.after(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  for (const k of managed) delete process.env[k]

  writeFileSync(
    path.join(dir, 'config.yaml'),
    ['llm:', '  model: gemini-a', '  fallbackModels: [model-b, model-c]', ''].join('\n'),
    'utf8'
  )
  process.env.MSS_CONFIG_PATH = path.join(dir, 'config.yaml')

  const fromYaml = loadHostConfig()
  assert.deepEqual(fromYaml.llm.fallbackModels, ['model-b', 'model-c'])

  process.env.MSS_LLM_FALLBACK_MODELS = ' model-d , model-e ,, model-b '
  const fromEnv = loadHostConfig()
  assert.deepEqual(fromEnv.llm.fallbackModels, ['model-d', 'model-e', 'model-b'])
})
