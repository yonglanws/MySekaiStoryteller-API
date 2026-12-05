import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { LlmClient } from '../../out-host/host/ai/llm.js'
import {
  buildSharedContextPrefix,
  normalizeVoiceDirectionPlan
} from '../../out-host/host/ai/staged.js'

const hiddenLogger = () => new Logger({ type: 'hidden' })

function makeSettings(baseUrl, overrides = {}) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_KEY',
    model: 'primary-model',
    fallbackModels: [],
    modelExtraBody: {},
    stageModels: {},
    promptCache: { style: 'off' },
    responseCache: { enabled: false, ttlMs: 60_000, maxEntries: 8 },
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
    rag: {},
    ...overrides
  }
}

async function startServer(handler) {
  const requests = []
  const headers = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {}
      requests.push(parsed)
      headers.push(req.headers)
      const reply = handler(parsed, requests.length)
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  return { server, requests, headers, baseUrl: `http://127.0.0.1:${port}/v1` }
}

const okBody = (model, content = '{"ok":1}') => ({
  model,
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
})

test('stage override routes to its own model then global fallback', async () => {
  const { server, requests, baseUrl } = await startServer((body) => {
    if (body.model === 'fast-model') return { status: 500, body: { error: { message: 'boom' } } }
    return { body: okBody(body.model) }
  })
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, {
        model: 'primary-model',
        fallbackModels: ['backup-model'],
        stageModels: {
          'tts-translate': {
            model: 'fast-model',
            fallbackModels: [],
            extraBody: { reasoning_effort: 'low' },
            maxTokens: 1024,
            temperature: 0.1
          }
        }
      }),
      hiddenLogger()
    )
    assert.deepEqual(client.chainFor('tts-translate'), ['fast-model', 'backup-model'])
    assert.deepEqual(client.chainFor('direction'), ['primary-model', 'backup-model'])
    assert.deepEqual(client.stageNames, ['tts-translate'])

    const result = await client.chat([{ role: 'user', content: 'hi' }], {
      stage: 'tts-translate'
    })
    assert.equal(result.model, 'backup-model')
    assert.deepEqual(
      requests.map((r) => r.model),
      ['fast-model', 'backup-model']
    )
    assert.equal(requests[0].max_tokens, 1024)
    assert.equal(requests[0].temperature, 0.1)
    assert.equal(requests[0].reasoning_effort, 'low')
    // 阶段参数（档位/token/温度）属于阶段本身：兜底模型在同一阶段沿用同一套参数
    assert.equal(requests[1].reasoning_effort, 'low')
    assert.equal(requests[1].max_tokens, 1024)
  } finally {
    server.close()
  }
})

test('wildcard stage override applies to every stage, exact stage wins', async () => {
  const { server, requests, baseUrl } = await startServer((body) => ({ body: okBody(body.model) }))
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, {
        model: 'primary-model',
        extraBody: { reasoning_effort: 'medium', top_p: 0.9 },
        modelExtraBody: { 'primary-model': { reasoning_effort: 'high' } },
        stageModels: {
          '*': { fallbackModels: [], extraBody: { reasoning_effort: 'low' } },
          emotion: { fallbackModels: [], extraBody: { reasoning_effort: 'max' } }
        }
      }),
      hiddenLogger()
    )
    await client.chat([{ role: 'user', content: 'a' }], { stage: 'direction' })
    await client.chat([{ role: 'user', content: 'b' }], { stage: 'emotion' })
    // 阶段 > 按模型 > 全局
    assert.equal(requests[0].reasoning_effort, 'low')
    assert.equal(requests[0].top_p, 0.9)
    assert.equal(requests[1].reasoning_effort, 'max')
  } finally {
    server.close()
  }
})

test('modelHeaders are attached only to the configured model', async () => {
  const { server, requests, headers, baseUrl } = await startServer((body) => ({
    body: okBody(body.model)
  }))
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, {
        model: 'plain-model',
        modelHeaders: { 'muse-model': { 'x-opencode-session': 'msst-story' } },
        stageModels: {
          dialogue: { model: 'muse-model', fallbackModels: [], extraBody: {}, maxTokens: 1024 },
          direction: { model: 'plain-model', fallbackModels: [], extraBody: {}, maxTokens: 1024 }
        }
      }),
      hiddenLogger()
    )
    await client.chat([{ role: 'user', content: 'a' }], { stage: 'dialogue' })
    await client.chat([{ role: 'user', content: 'b' }], { stage: 'direction' })
    assert.equal(requests[0].model, 'muse-model')
    assert.equal(headers[0]['x-opencode-session'], 'msst-story')
    assert.equal(requests[1].model, 'plain-model')
    assert.equal(headers[1]['x-opencode-session'], undefined)
  } finally {
    server.close()
  }
})

test('promptCache openai sends a stable prompt_cache_key for identical prefixes', async () => {
  const { server, requests, baseUrl } = await startServer((body) => ({ body: okBody(body.model) }))
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, { promptCache: { style: 'openai' } }),
      hiddenLogger()
    )
    const prefix = 'SHARED PREFIX'
    await client.chat(
      [
        { role: 'system', content: `${prefix}\nstage-a` },
        { role: 'user', content: 'x' }
      ],
      { stage: 'a', cacheKey: prefix }
    )
    await client.chat(
      [
        { role: 'system', content: `${prefix}\nstage-b` },
        { role: 'user', content: 'y' }
      ],
      { stage: 'b', cacheKey: prefix }
    )
    await client.chat(
      [
        { role: 'system', content: `${prefix}\nstage-c` },
        { role: 'user', content: 'z' }
      ],
      { stage: 'c', cacheKey: 'OTHER PREFIX' }
    )
    assert.equal(typeof requests[0].prompt_cache_key, 'string')
    assert.equal(requests[0].prompt_cache_key, requests[1].prompt_cache_key)
    assert.notEqual(requests[0].prompt_cache_key, requests[2].prompt_cache_key)
  } finally {
    server.close()
  }
})

test('promptCache anthropic wraps the system message with cache_control', async () => {
  const { server, requests, baseUrl } = await startServer((body) => ({ body: okBody(body.model) }))
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, { promptCache: { style: 'anthropic' } }),
      hiddenLogger()
    )
    await client.chat(
      [
        { role: 'system', content: 'SYSTEM' },
        { role: 'user', content: 'x' }
      ],
      { stage: 'a' }
    )
    const system = requests[0].messages[0]
    assert.equal(system.role, 'system')
    assert.ok(Array.isArray(system.content))
    assert.equal(system.content[0].type, 'text')
    assert.deepEqual(system.content[0].cache_control, { type: 'ephemeral' })
    assert.equal(requests[0].messages[1].content, 'x')
  } finally {
    server.close()
  }
})

test('responseCache reuses an identical request within ttl', async () => {
  const { server, requests, baseUrl } = await startServer((body) => ({
    body: okBody(body.model, `{"n":${requests.length}}`)
  }))
  try {
    const client = new LlmClient(
      makeSettings(baseUrl, {
        responseCache: { enabled: true, ttlMs: 60_000, maxEntries: 4 }
      }),
      hiddenLogger()
    )
    const messages = [{ role: 'user', content: 'same' }]
    const first = await client.chat(messages, { stage: 'emotion' })
    const second = await client.chat(messages, { stage: 'emotion' })
    assert.equal(requests.length, 1)
    assert.equal(second.content, first.content)
    assert.equal(second.latencyMs, 0)
    // 换阶段不命中
    await client.chat(messages, { stage: 'direction' })
    assert.equal(requests.length, 2)
  } finally {
    server.close()
  }
})

const makeDialogue = (count) => ({
  lines: Array.from({ length: count }, (_, i) => ({
    id: `l${i + 1}`,
    speaker: i % 2 === 0 ? 'A' : 'B',
    content: `第${i + 1}句`,
    sceneId: 's1'
  }))
})

const LABELS = ['平静', '开心', '生气', '伤心', '害羞', '惊讶']

test('voice direction drops out-of-range line ids instead of throwing', () => {
  const dialogue = makeDialogue(5)
  const raw = {
    lines: [
      { id: 'l1', emotion: '开心', ttsCaption: '明るく話す。' },
      { id: 'l44', emotion: '伤心', ttsCaption: '涙ながらに訴える。' },
      { id: 'l99', emotion: '生气', ttsCaption: '語気を強める。' },
      { id: 'l0', emotion: '惊讶', ttsCaption: '息を呑む。' },
      { id: 'l3', emotion: '平静', ttsCaption: '落ち着いて話す。' }
    ]
  }
  let plan = null
  assert.doesNotThrow(() => {
    plan = normalizeVoiceDirectionPlan(raw, dialogue, LABELS)
  })
  assert.ok(plan, '越界 id 不应让整场标注作废')
  assert.deepEqual([...plan.keys()].sort(), ['l1', 'l3'])
})

test('voice direction keeps partial coverage and survives malformed items', () => {
  const dialogue = makeDialogue(10)
  const raw = {
    lines: [
      { id: 'l1', emotion: '开心', ttsCaption: '明るく話す。' },
      { id: 'l2', emotion: '伤心', ttsCaption: '涙ながらに訴える。' },
      { id: 'l3', emotion: '生气', ttsCaption: '語気を強める。' },
      // 形状异常：emotion 是对象、id 是数组
      { id: ['l4'], emotion: { nested: true }, ttsCaption: 42 },
      null,
      'l5',
      { from: 'l6', to: 'l999', emotion: '惊讶', ttsCaption: '息を呑む。' }
    ]
  }
  let plan = null
  assert.doesNotThrow(() => {
    plan = normalizeVoiceDirectionPlan(raw, dialogue, LABELS)
  })
  assert.ok(plan)
  // l1~l3 直接命中；from=l6 到越界 to=l999 的区间按「覆盖到最后一句」处理
  assert.ok(plan.has('l1') && plan.has('l2') && plan.has('l3'))
  assert.ok(plan.has('l6') && plan.has('l10'))
  assert.ok(plan.size >= 8)
})

test('voice direction still rejects a nearly empty plan', () => {
  const dialogue = makeDialogue(20)
  const raw = { lines: [{ id: 'l1', emotion: '开心', ttsCaption: '明るく話す。' }] }
  assert.equal(normalizeVoiceDirectionPlan(raw, dialogue, LABELS), null)
})

test('shared context prefix is deterministic and carries cast + anchors', () => {
  const plan = {
    cast: [
      { modelId: 11, name: '星乃一歌', fullName: '星乃一歌', path: '', role: '主唱' },
      { modelId: 12, name: '青柳冬弥', fullName: '青柳冬弥', path: '', role: '吉他' }
    ],
    event: '排练后的闲聊',
    logline: '两人聊起新曲',
    understanding: {
      turningPoint: '冬弥提到搬家',
      openingMotif: '调音',
      closingCallback: '再合一次',
      explicitRequests: ['多给冬弥动作'],
      emotionalArc: '平静→紧张→释然'
    }
  }
  const options = { scene: '排练室', personas: [], targetMinutes: 3 }
  const a = buildSharedContextPrefix(plan, options)
  const b = buildSharedContextPrefix(plan, options)
  assert.equal(a, b)
  assert.match(a, /modelId=11/)
  assert.match(a, /modelId=12/)
  assert.match(a, /中段转折点/)
  assert.match(a, /只输出 JSON 对象本身/)
  // 不含阶段名等易变内容
  assert.doesNotMatch(a, /emotion|direction|stage/)
})
