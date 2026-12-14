import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { LlmClient } from '../../out-host/host/ai/llm.js'
import { StoryWriter } from '../../out-host/host/ai/storyWriter.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import { ResourceCatalog } from '../../out-host/host/resources/resourceCatalog.js'
import { alignStoryTtsEmotionsAndCaptions } from '../../out-host/host/ai/ttsText.js'
import {
  normalizeDialogueLineBreaks,
  sanitizeDisplayText,
  validateAndFixStory
} from '../../out-host/host/ai/validate.js'
import {
  applyDialoguePolish,
  applyDirectorReviewPatches,
  buildCastPrompt,
  buildDialoguePolishPrompt,
  buildDialoguePrompt,
  buildDirectionPrompt,
  buildDirectorReviewPrompt,
  buildEmotionPrompt,
  buildPersonaCriticPrompt,
  buildStagingPrompt,
  composeStory,
  condenseDialogue,
  formatCanonGroundingBrief,
  normalizeCastPlan,
  normalizeDialogue,
  normalizeDirection,
  planPresence,
  stabilizeEmotions
} from '../../out-host/host/ai/staged.js'

const catalog = {
  get: () => ({
    models: [
      {
        id: 1,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: ['w-normal-default01', 'w-normal-nod01', 'w-normal-smile01'],
        facials: ['face_smile_01', 'face_normal_01'],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_smile_01'
      },
      {
        id: 2,
        name: '东云绘名',
        shortName: '绘名',
        path: '21ena_normal/21ena_normal.model3.json',
        motions: ['e-normal-default01', 'e-normal-sigh01'],
        facials: ['face_normal_01', 'face_sad_01'],
        defaultMotion: 'e-normal-default01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_room.jpg', 'bg_night.jpg'],
    imageDetails: [
      { file: 'bg_room.jpg', name: '房间', description: '放学后的教室' },
      { file: 'bg_night.jpg', name: '夜晚房间', description: '夜晚的教室' }
    ],
    voices: [],
    bgm: ['bgm00003.mp3', 'bgm00006.mp3'],
    bgmDetails: [
      { file: 'bgm00003.mp3', name: '日常', description: '轻松的日常场景' },
      { file: 'bgm00006.mp3', name: '安静', description: '安静的夜晚' }
    ]
  })
}

const castReply = {
  title: '放学后',
  logline: '两个人聊下一次练习',
  event: '放学后收拾东西时聊起下次练习',
  background: 'bg_room.jpg',
  cast: [
    { modelId: 1, name: '瑞希', role: '发起' },
    { modelId: 2, name: '绘名', role: '回应' }
  ],
  outline: ['瑞希先开口', '绘名回应', '聊到选曲', '收尾']
}

const dialogueReply = {
  title: '放学后',
  lines: [
    { id: 'l1', speaker: '瑞希', content: '今天也一起练吧。' },
    { id: 'l2', speaker: '绘名', content: '嗯。\n先从哪首开始？' },
    { id: 'l3', speaker: '瑞希', content: '……都可以。' }
  ]
}

const directionReply = {
  background: 'bg_room.jpg',
  bgm: 'bgm00003.mp3',
  bgmStop: true,
  lines: [
    {
      id: 'l1',
      motion: 'w-normal-nod01',
      facial: 'face_smile_01',
      listener: { modelId: 2, facial: 'face_normal_01' }
    },
    { id: 'l2', motion: 'e-normal-sigh01', facial: 'face_sad_01' },
    { id: 'l3', facial: 'face_smile_01' }
  ]
}

const stagingReply = {
  scenes: [
    {
      id: 's1',
      fromLineId: 'l1',
      background: 'bg_room.jpg',
      ambient: 'none',
      activeCast: ['瑞希', '绘名'],
      bgm: 'bgm00003.mp3'
    }
  ],
  events: []
}

async function startMockLlm(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = body.messages ?? []
    const system = messages.find((message) => message.role === 'system')?.content ?? ''
    const user = messages.find((message) => message.role === 'user')?.content ?? ''
    const content = handler({ system, user, messages, index: requests.length - 1 })

    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        model: 'mock-model',
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    server,
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    async close() {
      server.close()
      await once(server, 'close')
    }
  }
}

function makeSettings(baseUrl, overrides = {}) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_KEY',
    model: 'mock-model',
    temperature: 0.8,
    maxTokens: 2048,
    timeoutMs: 10_000,
    retries: 0,
    repairRounds: 1,
    pipeline: 'staged',
    jsonMode: 'off',
    translateForTts: true,
    targetMinutes: 3,
    systemPrompt: '',
    personaDirs: [],
    personas: [
      {
        name: '晓山瑞希',
        prompt: '瑞希是 Nightcord 的成员，说话轻快，喜欢逗人。',
        aliases: ['mizuki'],
        group: '25 时'
      },
      {
        name: '东云绘名',
        prompt: '绘名嘴硬心软，常用叹气掩饰关心。',
        aliases: ['ena'],
        group: '25 时'
      }
    ],
    ...overrides
  }
}

function makeWriter(baseUrl, overrides = {}, emotionLabels = []) {
  const settings = makeSettings(baseUrl, overrides)
  return {
    settings,
    writer: new StoryWriter(
      new LlmClient(settings, new Logger({ type: 'hidden' })),
      settings,
      catalog,
      new Logger({ type: 'hidden' }),
      emotionLabels
    )
  }
}

function stageOf(system) {
  if (system.includes('第一轮')) return 'cast'
  if (system.includes('第二轮')) return 'dialogue'
  if (system.includes('情绪标注员')) return 'emotion'
  if (system.includes('舞台监督') || system.includes('directStaging')) return 'staging'
  if (
    system.includes('精细演技导演') ||
    system.includes('directActing') ||
    system.includes('第三轮') ||
    // 动作密度窄补演：mock 按其 direction 回复即可（补演补丁只并回 motion）
    system.includes('补一个贴合语境的句首')
  )
    return 'direction'
  if (system.includes('中日翻译')) return 'translate'
  return 'unknown'
}

test('staged pipeline keeps dialogue verbatim and applies direction', async (t) => {
  const mock = await startMockLlm(({ system }) => {
    switch (stageOf(system)) {
      case 'cast':
        return castReply
      case 'dialogue':
        return dialogueReply
      case 'staging':
        return stagingReply
      case 'direction':
        return directionReply
      case 'translate':
        return ['今日も一緒に練習しよう。', 'うん。\nどの曲から始める？', '……どれでもいいよ。']
      default:
        throw new Error(`unexpected request: ${system.slice(0, 30)}`)
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl)
  const result = await writer.generate({ prompt: '放学后瑞希和绘名聊下次练习', targetMinutes: 0.3 })

  assert.equal(result.meta.pipeline, 'staged')
  assert.equal(result.meta.rounds, 4)
  assert.equal(result.meta.stages.length, 4)
  assert.deepEqual(
    result.meta.stages.map((stage) => stage.stage),
    ['cast', 'dialogue', 'staging', 'direction']
  )
  assert.ok(result.meta.stages.every((stage) => stage.ok))
  assert.equal(result.meta.title, '放学后')
  assert.deepEqual(
    result.story.models.map((model) => model.id),
    [1, 2]
  )
  assert.equal(result.story.images[0].image, 'bg_room.jpg')

  const bgms = result.story.snippets.filter((snippet) => snippet.type === 'ChangeBgm')
  assert.equal(bgms.length, 2)
  assert.equal(bgms[0].data.file, 'bgm00003.mp3')
  assert.equal(bgms[0].data.stop, false)
  assert.equal(bgms[1].data.file, '')
  assert.equal(bgms[1].data.stop, true)
  assert.equal(result.story.snippets[0].type, 'ChangeBgm')

  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 3)
  assert.deepEqual(
    talks.map((talk) => talk.data.content),
    ['今天也一起练吧。', '嗯。\n先从哪首开始？', '……都可以。']
  )
  assert.deepEqual(
    talks.map((talk) => talk.data.speaker),
    ['瑞希', '绘名', '瑞希']
  )
  // 双人戏整场两人同场：LayoutAppear 只负责淡入与表情，入场说话者的首句动作
  // 由紧随其后的 Talk 自己承担（at=0）；3 句短戏的听者反应预算为 0，listener 被裁掉。
  assert.equal(talks[0].data.actions.length, 1)
  assert.equal(talks[0].data.actions[0].modelId, 1)
  assert.equal(talks[0].data.actions[0].motion, 'w-normal-nod01')
  assert.equal(talks[0].data.actions[0].facial, 'face_smile_01')
  // 第二句保留说话者动作
  assert.equal(talks[1].data.actions.length, 1)
  assert.equal(talks[1].data.actions[0].modelId, 2)
  assert.equal(talks[1].data.actions[0].motion, 'e-normal-sigh01')
  // 第三句只有表情
  assert.equal(talks[2].data.actions.length, 1)
  assert.equal(talks[2].data.actions[0].facial, 'face_smile_01')
  // 官方动作在句首触发，不是台词时长的 10%。
  assert.ok(talks.every((talk) => talk.data.actions.every((action) => action.at === 0)))

  // 双人戏开场两人同时入场、结尾同时退场，整场不再切人。
  const appears = result.story.snippets.filter((snippet) => snippet.type === 'LayoutAppear')
  const clears = result.story.snippets.filter((snippet) => snippet.type === 'LayoutClear')
  assert.equal(appears.length, 2)
  assert.equal(clears.length, 2)
  assert.ok(
    appears.every((snippet) => !snippet.data.motion),
    '入场说话者的动作交给首句 Talk，LayoutAppear 不预启动 body motion'
  )
  assert.deepEqual(appears.map((snippet) => snippet.data.to.side).sort(), ['Left', 'Right'])

  assert.equal(result.meta.ttsTranslated, 3)
  assert.ok(talks.every((talk) => talk.data.ttsText.length > 0))

  // 台词段只带入选角色的完整人设；舞台调度带可用 BGM；表演段带动作清单与逐字台词
  const dialogueRequest = mock.requests.find(
    (request) => stageOf(request.messages[0].content) === 'dialogue'
  )
  assert.ok(dialogueRequest.messages[1].content.includes('瑞希是 Nightcord 的成员'))
  assert.ok(dialogueRequest.messages[1].content.includes('绘名嘴硬心软'))
  assert.ok(!dialogueRequest.messages[1].content.includes('w-normal-nod01'))
  const stagingRequest = mock.requests.find(
    (request) => stageOf(request.messages[0].content) === 'staging'
  )
  assert.ok(stagingRequest.messages[1].content.includes('可用 BGM'))
  assert.ok(stagingRequest.messages[1].content.includes('bgm00003.mp3'))
  const directionRequest = mock.requests.find(
    (request) => stageOf(request.messages[0].content) === 'direction'
  )
  assert.ok(directionRequest.messages[1].content.includes('w-normal-nod01'))
  assert.ok(directionRequest.messages[1].content.includes('今天也一起练吧。'))
  assert.ok(directionRequest.messages[1].content.includes('[s1]'))
})

test('staged pipeline translates dialogue while the direction stage is running', async () => {
  const events = []
  let releaseTranslation
  const translationGate = new Promise((resolve) => {
    releaseTranslation = resolve
  })
  const chatResult = (content) => ({
    content: JSON.stringify(content),
    model: 'fake-model',
    usage: null,
    latencyMs: 1
  })
  const llm = {
    model: 'fake-model',
    enabled: true,
    async chat(messages) {
      const stage = stageOf(messages[0].content)
      events.push(`start:${stage}`)
      if (stage === 'cast') return chatResult(castReply)
      if (stage === 'dialogue') return chatResult(dialogueReply)
      if (stage === 'staging') return chatResult(stagingReply)
      if (stage === 'direction') {
        events.push('end:direction')
        releaseTranslation()
        return chatResult(directionReply)
      }
      throw new Error(`unexpected stage: ${stage}`)
    },
    async chatJson(messages) {
      const stage = stageOf(messages[0].content)
      events.push(`start:${stage}`)
      if (stage === 'translate') {
        // 表演段结束前不应解锁：证明翻译与 direction 同时在进行
        await translationGate
        events.push('end:translate')
        return {
          data: ['今日も一緒に練習しよう。', 'うん。\nどの曲から始める？', '……どれでもいいよ。'],
          result: chatResult([])
        }
      }
      throw new Error(`unexpected json stage: ${stage}`)
    }
  }

  const writer = new StoryWriter(
    llm,
    makeSettings('http://127.0.0.1:1/v1'),
    catalog,
    new Logger({ type: 'hidden' })
  )
  const result = await writer.generate({ prompt: '放学后聊天', targetMinutes: 0.3 })

  assert.ok(events.includes('start:translate'))
  assert.ok(
    events.indexOf('start:translate') < events.indexOf('start:direction'),
    '翻译应在表演段之前启动'
  )
  assert.ok(
    events.indexOf('end:translate') > events.indexOf('start:direction'),
    '翻译应跨越整个表演段而不是先完成'
  )
  assert.ok(events.indexOf('end:translate') > events.indexOf('end:direction'))
  assert.equal(result.meta.ttsTranslated, 3)
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.deepEqual(
    talks.map((talk) => talk.data.ttsText),
    ['今日も一緒に練習しよう。', 'うん。\nどの曲から始める？', '……どれでもいいよ。']
  )
})

test('staged pipeline runs emotion and staging concurrently before passing full emotions to direction', async () => {
  const events = []
  let releaseStaging
  const stagingGate = new Promise((resolve) => {
    releaseStaging = resolve
  })
  let directionUserPrompt = ''
  const nineDialogue = {
    title: '放学后',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '今天也一起练吧。' },
      { id: 'l2', speaker: '绘名', content: '嗯，先从哪首开始？' },
      { id: 'l3', speaker: '瑞希', content: '我想先试前奏。' },
      { id: 'l4', speaker: '绘名', content: '这一段我很期待呢！' },
      { id: 'l5', speaker: '瑞希', content: '对吧，听起来很轻快。' },
      { id: 'l6', speaker: '绘名', content: '那就先试一遍副歌！' },
      { id: 'l7', speaker: '瑞希', content: '……好，稍微休息一下。' },
      { id: 'l8', speaker: '绘名', content: '呼吸调整好了吗？' },
      { id: 'l9', speaker: '瑞希', content: '嗯，继续吧。' }
    ]
  }
  const nineDirection = {
    ...directionReply,
    lines: nineDialogue.lines.map((line, i) => ({
      id: line.id,
      // 覆盖大多数句子，避免触发「动作密度偏低」的定向补演（本用例只验证并发顺序）
      ...(i % 3 === 2
        ? {}
        : { motion: line.speaker === '瑞希' ? 'w-normal-nod01' : 'e-normal-sigh01' }),
      facial: i % 2 === 0 ? 'face_smile_01' : 'face_normal_01'
    }))
  }
  const chatResult = (content) => ({
    content: JSON.stringify(content),
    model: 'fake-model',
    usage: null,
    latencyMs: 1
  })
  const llm = {
    model: 'fake-model',
    enabled: true,
    async chat(messages) {
      const stage = stageOf(messages[0].content)
      events.push(`start:${stage}`)
      if (stage === 'cast') return chatResult(castReply)
      if (stage === 'dialogue') return chatResult(nineDialogue)
      if (stage === 'staging') {
        await stagingGate
        events.push('end:staging')
        return chatResult(stagingReply)
      }
      if (stage === 'emotion') {
        releaseStaging()
        events.push('end:emotion')
        return chatResult({
          segments: [
            { from: 'l1', to: 'l4', emotion: '平静' },
            { from: 'l5', to: 'l7', emotion: '开心' },
            { from: 'l8', to: 'l9', emotion: '伤心' }
          ]
        })
      }
      if (stage === 'direction') {
        directionUserPrompt = messages[1].content
        events.push('end:direction')
        return chatResult(nineDirection)
      }
      throw new Error(`unexpected stage: ${stage}`)
    },
    async chatJson() {
      throw new Error('unexpected json request')
    }
  }

  const writer = new StoryWriter(
    llm,
    makeSettings('http://127.0.0.1:1/v1'),
    catalog,
    new Logger({ type: 'hidden' }),
    ['平静', '开心', '伤心']
  )
  const result = await writer.generate({
    prompt: '两个人聊天',
    translateForTts: false,
    targetMinutes: 0.3
  })

  assert.ok(events.indexOf('start:emotion') < events.indexOf('start:direction'))
  assert.ok(events.indexOf('start:staging') < events.indexOf('start:direction'))
  assert.ok(events.indexOf('end:emotion') < events.indexOf('start:direction'))
  assert.ok(events.indexOf('end:staging') < events.indexOf('start:direction'))
  assert.ok(directionUserPrompt.includes('〔开心〕'), 'direction 必须看到已回填的情绪标签')
  assert.ok(directionUserPrompt.includes('[s1'), 'direction 必须看到分幕上下文标签')
  const stageNames = result.meta.stages.map((stage) => stage.stage)
  assert.deepEqual(stageNames, ['cast', 'dialogue', 'emotion', 'staging', 'direction'])
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.deepEqual(
    talks.map((talk) => talk.data.emotion),
    ['平静', '平静', '平静', '平静', '开心', '开心', '开心', '伤心', '伤心']
  )
})

test('staged pipeline falls back to catalog order when casting fails', async (t) => {
  const mock = await startMockLlm(({ system }) => {
    switch (stageOf(system)) {
      case 'cast':
        return { cast: [{ modelId: 999, name: '不存在' }] }
      case 'dialogue':
        return dialogueReply
      case 'staging':
        return {}
      case 'direction':
        return { background: 'bg_room.jpg', lines: [] }
      case 'translate':
        return ['a', 'b', 'c']
      default:
        throw new Error('unexpected request')
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl)
  const result = await writer.generate({
    prompt: '两个人聊天',
    translateForTts: false,
    targetMinutes: 0.3
  })

  assert.deepEqual(
    result.story.models.map((model) => model.id),
    [1, 2]
  )
  assert.equal(result.meta.stages[0].stage, 'cast')
  assert.equal(result.meta.stages[0].ok, false)
  assert.ok(result.meta.warnings.some((warning) => warning.includes('按目录顺序回退')))
  // 表演设计为空 → 重写一次仍为空 → 无动作合成
  assert.ok(result.meta.stages.some((stage) => stage.stage === 'direction-repair'))
  assert.ok(result.meta.warnings.some((warning) => warning.includes('表演设计不可用')))
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 3)
  assert.ok(talks.every((talk) => !talk.data.actions || talk.data.actions.length === 0))
})

test('staged pipeline repairs an empty dialogue pass once', async (t) => {
  let dialogueCalls = 0
  const mock = await startMockLlm(({ system }) => {
    switch (stageOf(system)) {
      case 'cast':
        return castReply
      case 'dialogue':
        dialogueCalls += 1
        return dialogueCalls === 1 ? { lines: [] } : dialogueReply
      case 'staging':
        return stagingReply
      case 'direction':
        return directionReply
      case 'translate':
        return ['a', 'b', 'c']
      default:
        throw new Error('unexpected request')
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl)
  const result = await writer.generate({
    prompt: '两个人聊天',
    translateForTts: false,
    targetMinutes: 0.3
  })

  assert.deepEqual(
    result.meta.stages.map((stage) => stage.stage),
    ['cast', 'dialogue', 'dialogue-repair', 'staging', 'direction']
  )
  assert.equal(result.meta.stages[1].ok, false)
  assert.equal(result.story.snippets.filter((snippet) => snippet.type === 'Talk').length, 3)
})

test('staged pipeline labels emotions in a separate stable pass', async (t) => {
  const mock = await startMockLlm(({ system }) => {
    switch (stageOf(system)) {
      case 'cast':
        return castReply
      case 'dialogue':
        return {
          turns: [
            { speaker: '瑞希', lines: ['今天也一起练吧。', '我把副歌重新编了一下。'] },
            { speaker: '绘名', lines: ['……知道了。'] }
          ]
        }
      case 'staging':
        return stagingReply
      case 'emotion':
        return {
          segments: [
            { from: 'l1', to: 'l2', emotion: '开心' },
            { from: 'l3', to: 'l3', emotion: '开心' }
          ]
        }
      case 'direction':
        return directionReply
      case 'translate':
        return ['a', 'b', 'c']
      default:
        throw new Error('unexpected request')
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl, {}, ['平静', '开心'])
  const result = await writer.generate({
    prompt: '两个人聊天',
    translateForTts: false,
    targetMinutes: 0.3
  })

  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  // 情绪段整段继承，不按句抖动
  assert.deepEqual(
    talks.map((talk) => talk.data.emotion),
    ['开心', '开心', '开心']
  )
  const stageNames = result.meta.stages.map((stage) => stage.stage)
  assert.ok(stageNames.includes('emotion'))
  const emotionRequest = mock.requests.find(
    (request) => stageOf(request.messages[0].content) === 'emotion'
  )
  assert.ok(emotionRequest.messages[1].content.includes('平静、开心'))
  const dialogueRequest = mock.requests.find(
    (request) => stageOf(request.messages[0].content) === 'dialogue'
  )
  assert.ok(!dialogueRequest.messages[1].content.includes('每条台词增加 emotion'))
})

test('stabilizeEmotions merges short runs and drops unknown labels', () => {
  const dialogue = {
    title: '',
    lines: [
      { id: 'l1', speaker: 'A', content: '一' },
      { id: 'l2', speaker: 'A', content: '二' },
      { id: 'l3', speaker: 'B', content: '三' },
      { id: 'l4', speaker: 'B', content: '四' },
      { id: 'l5', speaker: 'A', content: '五' },
      { id: 'l6', speaker: 'A', content: '六' },
      { id: 'l7', speaker: 'A', content: '七' },
      { id: 'l8', speaker: 'A', content: '八' }
    ]
  }
  const plan = new Map([
    ['l1', '平静'],
    ['l2', '兴奋'],
    ['l3', '平静'],
    ['l4', '平静'],
    ['l5', '伤心'],
    ['l6', '伤心'],
    ['l7', '伤心'],
    ['l8', '伤心']
  ])
  const stable = stabilizeEmotions(dialogue, plan, ['平静', '开心', '伤心'])
  const values = dialogue.lines.map((line) => stable.get(line.id))
  // 未知标签「兴奋」被清掉，不产生新的情绪段
  assert.deepEqual(values, ['平静', '平静', '平静', '平静', '伤心', '伤心', '伤心', '伤心'])

  // 单独一行的「开心」夹在两段平静之间：并回前一段，避免一句一换音色
  const shortDialogue = {
    title: '',
    lines: Array.from({ length: 9 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: index % 2 === 0 ? 'A' : 'B',
      content: '句'
    }))
  }
  const shortPlan = new Map(shortDialogue.lines.map((line) => [line.id, '平静']))
  shortPlan.set('l7', '开心')
  const shortStable = stabilizeEmotions(shortDialogue, shortPlan, ['平静', '开心'])
  assert.deepEqual(
    shortDialogue.lines.map((line) => shortStable.get(line.id)),
    Array.from({ length: 9 }, () => '平静')
  )
})

test('staged direction drops an unregistered bgm and keeps the story', () => {
  const view = new CatalogView(catalog.get())
  const [first, second] = view.models
  const plan = {
    title: '测试',
    event: '两个人聊下次练习',
    logline: '',
    outline: [],
    cast: [first, second].map((model) => ({
      modelId: model.id,
      name: view.shortName(model),
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: plan.cast[0].name, content: '今天也一起练吧。' },
      { id: 'l2', speaker: plan.cast[1].name, content: '嗯。' }
    ]
  }
  const direction = normalizeDirection(
    { background: 'bg_room.jpg', bgm: 'not-registered.mp3', lines: [] },
    view,
    plan,
    dialogue
  )
  assert.equal(direction.bgm, '')
  const story = composeStory(view, plan, dialogue, direction)
  assert.equal(
    story.snippets.some((snippet) => snippet.type === 'ChangeBgm'),
    false
  )
})

test('staged direction swaps bgm once at the requested line', () => {
  const view = new CatalogView(catalog.get())
  const [first, second] = view.models
  const plan = {
    title: '测试',
    event: '从日常聊到夜里',
    logline: '',
    outline: [],
    cast: [first, second].map((model) => ({
      modelId: model.id,
      name: view.shortName(model),
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: plan.cast[0].name, content: '今天也一起练吧。' },
      { id: 'l2', speaker: plan.cast[1].name, content: '嗯。' },
      { id: 'l3', speaker: plan.cast[0].name, content: '……不过，已经这么晚了。' },
      { id: 'l4', speaker: plan.cast[1].name, content: '那就明天继续。' }
    ]
  }
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      bgm: 'bgm00003.mp3',
      bgm2: 'bgm00006.mp3',
      bgm2From: 'l3',
      lines: []
    },
    view,
    plan,
    dialogue
  )
  assert.equal(direction.bgm, 'bgm00003.mp3')
  assert.equal(direction.bgm2, 'bgm00006.mp3')
  assert.equal(direction.bgm2From, 2)

  const story = composeStory(view, plan, dialogue, direction)
  const bgmSnippets = story.snippets.filter((snippet) => snippet.type === 'ChangeBgm')
  assert.equal(bgmSnippets.length, 2)
  assert.equal(bgmSnippets[0].data.file, 'bgm00003.mp3')
  assert.equal(bgmSnippets[1].data.file, 'bgm00006.mp3')

  // 第二次换曲必须落在第 3 句之前的 Talk 之后，而不是开场或结尾。
  const talkBefore = story.snippets.filter(
    (snippet) => snippet.type === 'Talk' && snippet.data.content === dialogue.lines[2].content
  )
  assert.equal(talkBefore.length, 1)
  const secondBgmIndex = story.snippets.indexOf(bgmSnippets[1])
  const thirdTalkIndex = story.snippets.indexOf(talkBefore[0])
  assert.ok(
    secondBgmIndex < thirdTalkIndex,
    `第二首 BGM 应在第 3 句之前，实际 ${secondBgmIndex} > ${thirdTalkIndex}`
  )

  // 第一首之前没有第二首；第二首之后不再换回。
  assert.equal(story.snippets.indexOf(bgmSnippets[0]) < secondBgmIndex, true)
})

test('planPresence keeps both characters on stage for the whole duo scene', () => {
  const plan = {
    title: '',
    event: '',
    logline: '',
    outline: [],
    cast: [
      { modelId: 1, name: 'A', fullName: 'A', path: 'a.model3.json', role: '' },
      { modelId: 2, name: 'B', fullName: 'B', path: 'b.model3.json', role: '' }
    ],
    background: ''
  }
  const dialogue = {
    title: '',
    lines: [
      { id: 'l1', speaker: 'A', content: '1' },
      { id: 'l2', speaker: 'A', content: '2' },
      { id: 'l3', speaker: 'B', content: '3' },
      { id: 'l4', speaker: 'B', content: '4' },
      { id: 'l5', speaker: 'A', content: '5' },
      { id: 'l6', speaker: 'A', content: '6' },
      { id: 'l7', speaker: 'A', content: '7' },
      { id: 'l8', speaker: 'B', content: '8' }
    ]
  }
  const direction = {
    background: '',
    bgm: '',
    bgmStop: false,
    lines: [
      { id: 'l1' },
      { id: 'l2' },
      { id: 'l3', listener: { modelId: 1, facial: 'face_normal_01' } },
      { id: 'l4' },
      { id: 'l5' },
      { id: 'l6' },
      { id: 'l7' },
      { id: 'l8' }
    ]
  }
  assert.deepEqual(planPresence(plan, dialogue, direction), [
    { from: 0, to: 7, mode: 'duo', castIds: [1, 2] }
  ])

  // 听者反应不影响 presence：双人戏始终同场
  const noListener = { ...direction, lines: dialogue.lines.map((line) => ({ id: line.id })) }
  assert.deepEqual(planPresence(plan, dialogue, noListener), [
    { from: 0, to: 7, mode: 'duo', castIds: [1, 2] }
  ])

  // 单人戏保持 Center，不强行加第二个人
  const soloPlan = { ...plan, cast: [plan.cast[0]] }
  assert.deepEqual(planPresence(soloPlan, dialogue, direction), [
    { from: 0, to: 7, mode: 'solo', speaker: 'A', castIds: [1] }
  ])
})

test('condenseDialogue merges same-speaker short lines without changing text', () => {
  const dialogue = {
    title: '',
    lines: [
      { id: 'l1', speaker: 'A', content: '今天的练习，我想先停一下。' },
      { id: 'l2', speaker: 'A', content: '不是不想练，是脑子里一直有别的旋律。' },
      { id: 'l3', speaker: 'B', content: '……你每次这样说，都是要改曲子了。' },
      { id: 'l4', speaker: 'A', content: '嗯。' }
    ]
  }
  const condensed = condenseDialogue(dialogue, 3)
  assert.equal(condensed.lines.length, 3)
  assert.equal(
    condensed.lines[0].content,
    '今天的练习，我想先停一下。不是不想练，是脑子里一直有别的旋律。'
  )
  assert.equal(condensed.lines[1].content, '……你每次这样说，都是要改曲子了。')
  // 短反应不参与合并
  assert.equal(condensed.lines[2].content, '嗯。')
})

test('stabilizeEmotions preserves coherent dramatic arcs without calm quotas and smooths 1-line whiplash', () => {
  const dialogue = {
    title: '',
    lines: Array.from({ length: 12 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: index % 2 === 0 ? 'A' : 'B',
      content: index >= 10 ? '一起回去吧～♪' : '句'
    }))
  }
  // 2-beat 情绪弧（6 句开心 + 4 句生气 + 2 句欢快尾声）：不再机械注入 >=25% 平静配额，保留尾声情绪
  const plan = new Map(
    dialogue.lines.map((line, index) => [
      line.id,
      index < 6 ? '开心' : index < 10 ? '生气' : '开心'
    ])
  )
  const stable = stabilizeEmotions(dialogue, plan, ['平静', '开心', '生气'])
  const values = dialogue.lines.map((line) => stable.get(line.id))
  assert.deepEqual(
    values.slice(0, 6),
    Array.from({ length: 6 }, () => '开心')
  )
  assert.deepEqual(
    values.slice(6, 10),
    Array.from({ length: 4 }, () => '生气')
  )
  assert.deepEqual(values.slice(10, 12), ['开心', '开心'])

  // 连续高频 1 句锯齿跳变（A - B - C - A）中无强转折标记的单句毛刺会被温和抚平
  const zigzagDialogue = {
    title: '',
    lines: Array.from({ length: 6 }, (_, index) => ({
      id: `z${index + 1}`,
      speaker: index % 2 === 0 ? 'A' : 'B',
      content: '普通对话。'
    }))
  }
  const zigzagPlan = new Map([
    ['z1', '平静'],
    ['z2', '开心'],
    ['z3', '生气'],
    ['z4', '伤心'],
    ['z5', '平静'],
    ['z6', '平静']
  ])
  const zigzagStable = stabilizeEmotions(zigzagDialogue, zigzagPlan, [
    '平静',
    '开心',
    '生气',
    '伤心'
  ])
  const zigzagValues = zigzagDialogue.lines.map((l) => zigzagStable.get(l.id))
  let runs = 1
  for (let i = 1; i < zigzagValues.length; i++) {
    if (zigzagValues[i] !== zigzagValues[i - 1]) runs += 1
  }
  assert.ok(
    runs < 5,
    `expected anti-whiplash smoothing to reduce 5 runs, got ${runs}: ${zigzagValues.join(',')}`
  )
})

test('composed staging keeps ambient and second background through validation', () => {
  const view = new CatalogView(catalog.get())
  const [first, second] = view.models
  const plan = {
    title: '',
    event: '',
    logline: '',
    outline: [],
    cast: [first, second].map((model) => ({
      modelId: model.id,
      name: view.shortName(model),
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '',
    lines: Array.from({ length: 10 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker:
        index % 3 === 0
          ? plan.cast[0].name
          : index % 3 === 1
            ? plan.cast[1].name
            : plan.cast[0].name,
      content: '这是第几句台词。',
      emotion: '平静'
    }))
  }
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      background2: 'bg_night.jpg',
      background2From: 'l6',
      ambient: 'night',
      bgm: '',
      lines: dialogue.lines.map((line) => ({ id: line.id, facial: 'face_normal_01' }))
    },
    view,
    plan,
    dialogue
  )
  const story = composeStory(view, plan, dialogue, direction)
  assert.equal(story.images.length, 2)
  const validated = validateAndFixStory(story, view, new Logger({ type: 'hidden' }))
  const types = validated.story.snippets.map((snippet) => snippet.type)
  assert.ok(types.includes('AmbientColor'))
  assert.ok(
    validated.story.snippets.some(
      (snippet) => snippet.type === 'ChangeBackgroundImage' && snippet.data.imageId === 2
    )
  )
  const appears = validated.story.snippets.filter((snippet) => snippet.type === 'LayoutAppear')
  assert.equal(appears.length, 4, '两场戏每场双人同时入场一次（含切夜转场重新入场）')
  assert.ok(
    appears.every((snippet) => snippet.data.motion),
    '首句没有导演动作时，入场用克制的 fallback 姿态补足（官方约 27% 的入场带动作）'
  )
  assert.ok(
    appears.every(
      (snippet) =>
        (snippet.data.to.side === 'Left' && snippet.data.from.side === 'Left') ||
        (snippet.data.to.side === 'Right' && snippet.data.from.side === 'Right')
    ),
    'Left/Right 槽入场默认原地淡入（from == to）'
  )
  assert.ok(
    appears.every((snippet) => snippet.data.from.offset === 0 && snippet.data.to.offset === 0),
    '原地淡入起终点 offset 均为 0'
  )
  assert.ok(
    appears.every((snippet) => snippet.data.moveSpeed === 'Normal'),
    '原地淡入用官方 Normal 时长'
  )
  assert.deepEqual(
    appears
      .slice(0, 2)
      .map((snippet) => snippet.data.to.side)
      .sort(),
    ['Left', 'Right']
  )
  const clears = validated.story.snippets.filter((snippet) => snippet.type === 'LayoutClear')
  assert.equal(clears.length, 4, '两场戏转场与片尾各同时退场一次')
  assert.ok(
    clears.every(
      (snippet) =>
        snippet.data.from.side === snippet.data.to.side &&
        snippet.data.from.offset === snippet.data.to.offset
    ),
    '退场应原地淡出'
  )
  const talkSnippets = validated.story.snippets.filter((snippet) => snippet.type === 'Talk')
  const speakerActions = talkSnippets.flatMap((snippet) =>
    (snippet.data.actions ?? []).filter((action) => action.modelId === snippet.data.modelId)
  )
  const listenerActions = talkSnippets.flatMap((snippet) =>
    (snippet.data.actions ?? []).filter((action) => action.modelId !== snippet.data.modelId)
  )
  assert.ok(
    speakerActions.every((action) => action.at === 0),
    '说话者动作必须在句首触发'
  )
  assert.ok(
    listenerActions.every((action) => action.at === 0 && !action.motion),
    '听者反应动作应对齐官方节奏，采用句首(at: 0)纯微表情，不向句中塞入错峰身体动作'
  )
})

test('composed staging keeps solo Center entries in place', () => {
  const view = new CatalogView(catalog.get())
  const [first] = view.models
  const plan = {
    title: '',
    event: '',
    logline: '',
    outline: [],
    cast: [
      {
        modelId: first.id,
        name: view.shortName(first),
        fullName: first.name,
        path: first.path,
        role: ''
      }
    ],
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '',
    lines: Array.from({ length: 8 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: plan.cast[0].name,
      content: '独白的一句台词。',
      emotion: '平静'
    }))
  }
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      bgm: '',
      lines: dialogue.lines.map((line) => ({ id: line.id, facial: 'face_normal_01' }))
    },
    view,
    plan,
    dialogue
  )
  const story = composeStory(view, plan, dialogue, direction)
  const validated = validateAndFixStory(story, view, new Logger({ type: 'hidden' }))
  const appears = validated.story.snippets.filter((snippet) => snippet.type === 'LayoutAppear')
  assert.ok(appears.length >= 1, 'solo scene still enters once')
  assert.ok(
    appears.every(
      (snippet) =>
        snippet.data.from.side === 'Center' &&
        snippet.data.to.side === 'Center' &&
        snippet.data.from.offset === 0 &&
        snippet.data.to.offset === 0
    ),
    'Center 槽入场保持原地淡入（from == to, offset: 0）'
  )
})

test('keeps the silent scene cast on stage when no listener actions remain', () => {
  const view = new CatalogView(catalog.get())
  const [first, second] = view.models
  const plan = {
    title: '',
    event: '',
    logline: '',
    outline: [],
    cast: [first, second].map((model) => ({
      modelId: model.id,
      name: view.shortName(model),
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '',
    lines: Array.from({ length: 12 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: plan.cast[0].name,
      content: '独白的一句台词。',
      emotion: '平静'
    }))
  }
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      bgm: '',
      lines: dialogue.lines.map((line) => ({ id: line.id, facial: 'face_normal_01' }))
    },
    view,
    plan,
    dialogue
  )
  // 12 句独白的听者反应预算为 0；第二个人仍然按分幕 activeCast 留在台上。
  const staging = {
    scenes: [
      {
        id: 's1',
        fromLineId: 'l1',
        fromIndex: 0,
        background: 'bg_room.jpg',
        ambient: 'normal',
        transitionIn: 'black',
        activeCast: [first.id, second.id]
      }
    ],
    events: []
  }
  const story = composeStory(view, plan, dialogue, direction, staging)
  assert.deepEqual(
    story.models.map((model) => model.id).sort((a, b) => a - b),
    [first.id, second.id].sort((a, b) => a - b),
    'the planned scene cast keeps both models even without listener actions'
  )
  const validated = validateAndFixStory(story, view, new Logger({ type: 'hidden' }))
  const appeared = validated.story.snippets
    .filter((snippet) => snippet.type === 'LayoutAppear')
    .map((snippet) => snippet.data.modelId)
  assert.ok(
    appeared.includes(first.id) && appeared.includes(second.id),
    'both planned actors appear'
  )
})

test('staged pipeline expands a too-short dialogue once', async (t) => {
  let dialogueCalls = 0
  const mock = await startMockLlm(({ system }) => {
    switch (stageOf(system)) {
      case 'cast':
        return castReply
      case 'dialogue':
        dialogueCalls += 1
        if (dialogueCalls === 1) return dialogueReply
        return {
          turns: Array.from({ length: 20 }, (_, index) => ({
            speaker: index % 2 === 0 ? '瑞希' : '绘名',
            lines: [
              `第${index * 2 + 1}句，我们把下次要用的曲子再聊一遍吧。`,
              `第${index * 2 + 2}句，这次我想把节奏放慢一点，应该会更合适。`
            ]
          }))
        }
      case 'staging':
        return stagingReply
      case 'direction':
        return directionReply
      case 'translate':
        return ['a', 'b', 'c']
      default:
        throw new Error('unexpected request')
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl)
  const result = await writer.generate({
    prompt: '放学后瑞希和绘名聊下次练习',
    translateForTts: false,
    targetMinutes: 3
  })

  assert.ok(result.meta.stages.some((stage) => stage.stage === 'dialogue-expand'))
  assert.ok(result.meta.warnings.some((warning) => warning.includes('已请求补写')))
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.ok(talks.length >= 30, `expected >=30 talks, got ${talks.length}`)
})

const understandingReply = {
  explicitRequests: ['瑞希把伞借给绘名'],
  implicitSubtext: '绘名不想欠人情，嘴上嫌弃',
  relationshipDynamic: '互相打趣又暗暗照顾',
  emotionalArc: '轻快拌嘴到安静收尾',
  turningPoint: '看见绘名抱着淋湿的画稿，瑞希收起玩笑语气',
  openingMotif: '便利店门口的塑料伞架',
  closingCallback: '绘名把伞收好，说明天在天台还',
  characterGoals: [{ cast: '瑞希', wants: '把伞塞给对方', hides: '担心被说多管闲事' }],
  canonHooks: ['神山高校天台'],
  avoidList: ['禁止说教总结']
}

test('normalizeCastPlan parses turningPoint/motif/callback/characterGoals and stays backward compatible', () => {
  const view = new CatalogView(catalog.get())
  const options = { scene: '雨天放学后便利店门口', personas: [], targetMinutes: 3 }
  const plan = normalizeCastPlan({ ...castReply, understanding: understandingReply }, view, options)
  assert.ok(plan.understanding)
  assert.equal(plan.understanding.turningPoint, understandingReply.turningPoint)
  assert.equal(plan.understanding.openingMotif, understandingReply.openingMotif)
  assert.equal(plan.understanding.closingCallback, understandingReply.closingCallback)
  assert.deepEqual(plan.understanding.characterGoals, [
    { cast: '瑞希', wants: '把伞塞给对方', hides: '担心被说多管闲事' }
  ])

  const legacy = normalizeCastPlan(castReply, view, options)
  assert.equal(legacy.understanding, undefined, 'plans without understanding still parse')
})

test('formatCanonGroundingBrief keeps user prompt, drama anchors, canon facts and voice samples in clean sections', () => {
  const view = new CatalogView(catalog.get())
  const options = { scene: 'fill', personas: [], targetMinutes: 3 }
  const plan = normalizeCastPlan({ ...castReply, understanding: understandingReply }, view, options)
  const firstLine = '这是第一行完整摘录，用来确认长摘录只按整行保留，绝不在句子中间被切断。'
  const secondLine = '这是第二行完整摘录，预算不足时整行丢弃，而不是留下半句话。'
  const ragContext = {
    promptBlock: 'legacy-prompt-block',
    sections: {
      canonPlot: [{ text: `${firstLine}\n${secondLine}` }],
      worldviewLore: [],
      dialogueVoice: [{ text: '瑞希：诶——？\n你怎么淋成这样。' }]
    }
  }
  const scene = '雨天放学后，瑞希把伞塞给绘名。'
  const brief = formatCanonGroundingBrief({
    scene,
    plan,
    ragContext,
    stage: 'dialogue',
    maxChars: 40
  })
  assert.ok(brief.includes('## 用户原始需求'))
  assert.ok(brief.includes(scene))
  assert.ok(brief.includes('中段转折点'))
  assert.ok(brief.includes('便利店门口的塑料伞架'))
  assert.ok(brief.includes('### 相关官方剧情与事件参考'))
  assert.ok(brief.includes(firstLine))
  assert.ok(!brief.includes(secondLine), 'over-budget excerpt is dropped whole, never split')
  assert.ok(
    !brief.includes('legacy-prompt-block'),
    'sections take precedence over the legacy promptBlock'
  )
  for (const line of brief.split('\n')) {
    if (!line.startsWith('这是第')) continue
    assert.ok([firstLine, secondLine].includes(line), `partial line leaked: ${line}`)
  }

  const full = formatCanonGroundingBrief({
    scene,
    plan,
    ragContext,
    stage: 'dialogue',
    maxChars: 4000
  })
  assert.ok(full.includes('### 官方对白口吻样本'))
  assert.ok(full.includes('诶——？'))
  assert.ok(full.includes('严禁照抄原句'))
})

test('staged prompts carry the original user request, motif anchors, and the tightened turn-length rule', () => {
  const view = new CatalogView(catalog.get())
  const scene = '雨天放学后，瑞希和绘名在便利店门口等雨停，瑞希把伞塞给绘名'
  const options = { scene, personas: [], targetMinutes: 3, emotionLabels: ['平静', '开心', '伤心'] }
  const plan = normalizeCastPlan({ ...castReply, understanding: understandingReply }, view, options)
  const dialogue = normalizeDialogue(dialogueReply, plan, 120)
  assert.ok(dialogue)

  const dialoguePrompt = buildDialoguePrompt(view, plan, options)
  assert.ok(dialoguePrompt.user.includes(scene), 'user prompt must survive Stage 1 paraphrasing')
  assert.ok(dialoguePrompt.user.includes('中段转折点'))
  assert.ok(dialoguePrompt.user.includes('5~6 条'))
  assert.ok(!dialoguePrompt.user.includes('至少 2 个 turn 放 6 条以上'))
  assert.ok(dialoguePrompt.user.includes('便利店门口的塑料伞架'))
  assert.ok(dialoguePrompt.user.includes('欲言又止'))

  const downstream = [
    buildStagingPrompt(view, plan, dialogue, options),
    buildEmotionPrompt(plan, dialogue, options),
    buildDirectionPrompt(view, plan, dialogue, options)
  ]
  for (const prompt of downstream) {
    assert.ok(prompt.user.includes('导演锚点'), 'anchor block reaches every down-stream stage')
    assert.ok(prompt.user.includes('中段转折点'))
    assert.ok(
      prompt.user.includes('瑞希把伞借给绘名'),
      'explicit request reaches every down-stream stage'
    )
  }
})

test('composeStory backfills a facial when a speaker motion has none', () => {
  const view = new CatalogView(catalog.get())
  const [first, second] = view.models
  const plan = {
    title: '测试',
    event: '两个人聊下次练习',
    logline: '',
    outline: [],
    cast: [first, second].map((model) => ({
      modelId: model.id,
      name: view.shortName(model),
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '测试',
    lines: [
      {
        id: 'l1',
        speaker: plan.cast[0].name,
        content: '今天也一起练习吧，先从基础开始。',
        emotion: '开心'
      },
      {
        id: 'l2',
        speaker: plan.cast[0].name,
        content: '刚才那一段再来一次怎么样。',
        emotion: '平静'
      },
      {
        id: 'l3',
        speaker: plan.cast[1].name,
        content: '嗯，不过我想先休息一下。',
        emotion: '平静'
      }
    ]
  }
  // 直接构造 direction，绕过 normalizeDirection 的听者配额，专门验证 composeStory 的落盘规则。
  const direction = {
    background: 'bg_room.jpg',
    ambient: 'normal',
    bgm: '',
    bgmStop: false,
    lines: [
      { id: 'l1', facial: 'face_normal_01' },
      { id: 'l2', motion: 'w-normal-nod01' },
      {
        id: 'l3',
        motion: 'e-normal-sigh01',
        facial: 'face_sad_01',
        listener: { modelId: first.id, motion: 'w-normal-smile01' }
      }
    ]
  }
  const story = composeStory(view, plan, dialogue, direction)
  const talks = story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 3)

  // l1 显式表情，作为说话者「上一个 facial」。
  assert.equal(talks[0].data.actions[0].facial, 'face_normal_01')

  // l2 说话者只有 motion：补上该角色上一个 facial，motion 名不变。
  const filled = talks[1].data.actions.find((action) => action.modelId === first.id)
  assert.equal(filled.motion, 'w-normal-nod01')
  assert.equal(filled.facial, 'face_normal_01')

  // l3 说话者已有表情不改；听者只给了 motion 时保持为空。
  const explicit = talks[2].data.actions.find((action) => action.modelId === second.id)
  assert.equal(explicit.motion, 'e-normal-sigh01')
  assert.equal(explicit.facial, 'face_sad_01')
  const listener = talks[2].data.actions.find((action) => action.modelId === first.id)
  assert.equal(listener.motion, 'w-normal-smile01')
  assert.equal(listener.facial, undefined)
})

test('buildDirectionPrompt annotates motions and composeStory repairs/diversifies repeated or clashed acting', () => {
  const view = new CatalogView({
    models: [
      {
        id: 1,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: [
          'w-normal-default01',
          'w-normal-nod01',
          'w-normal-tilthead01',
          'w-normal-glad01',
          'w-normal-sigh01'
        ],
        facials: [
          'face_normal_01',
          'face_smile_01',
          'face_sad_01',
          'face_trouble_01',
          'face_serious_01'
        ],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_smile_01'
      },
      {
        id: 2,
        name: '东云绘名',
        shortName: '绘名',
        path: '21ena_normal/21ena_normal.model3.json',
        motions: ['e-normal-default01', 'e-normal-nod01', 'e-normal-sigh01'],
        facials: ['face_normal_01', 'face_serious_01', 'face_sad_01'],
        defaultMotion: 'e-normal-default01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_room.jpg'],
    imageDetails: [{ file: 'bg_room.jpg', name: '房间', description: '安静的房间' }],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
  const plan = {
    title: '测试',
    event: '深夜谈心',
    logline: '',
    outline: [],
    cast: [
      { modelId: 1, name: '瑞希', fullName: '晓山瑞希', path: view.models[0].path, role: '倾诉' },
      { modelId: 2, name: '绘名', fullName: '东云绘名', path: view.models[1].path, role: '倾听' }
    ],
    background: 'bg_room.jpg'
  }
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '对不起，我还是搞砸了……', emotion: '伤心' },
      { id: 'l2', speaker: '瑞希', content: '真的很抱歉，害大家担心了。', emotion: '伤心' },
      { id: 'l3', speaker: '绘名', content: '……别把错都往自己身上揽。', emotion: '平静' },
      { id: 'l4', speaker: '瑞希', content: '可是我真的不知道该怎么办。', emotion: '伤心' },
      { id: 'l5', speaker: '瑞希', content: '连自己想说什么都搞不清楚。', emotion: '伤心' },
      { id: 'l6', speaker: '绘名', content: '那就先坐下来喘口气吧。', emotion: '平静' }
    ]
  }
  const dirPrompt = buildDirectionPrompt(view, plan, dialogue, {
    scene: '深夜谈心',
    personas: [],
    targetMinutes: 1
  })
  assert.match(
    dirPrompt.user,
    /w-normal-nod01\([^)]+\)/,
    'direction prompt includes semantic motion annotations'
  )

  // 模型在 l2 误给了 glad01 + smile_01，且在 l4/l5 连续重复同一个 motion/facial
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      lines: [
        { id: 'l1', facial: 'face_sad_01' },
        { id: 'l2', motion: 'w-normal-glad01', facial: 'face_smile_01' },
        { id: 'l3', motion: 'e-normal-nod01', facial: 'face_serious_01' },
        { id: 'l4', motion: 'w-normal-sigh01', facial: 'face_sad_01' },
        { id: 'l5', motion: 'w-normal-sigh01', facial: 'face_sad_01' },
        { id: 'l6', motion: 'e-normal-nod01', facial: 'face_serious_01' }
      ]
    },
    view,
    plan,
    dialogue
  )
  const story = composeStory(view, plan, dialogue, direction)
  const talks = story.snippets.filter((s) => s.type === 'Talk')
  const l2Act = talks[1].data.actions[0]
  assert.notEqual(
    l2Act.motion,
    'w-normal-glad01',
    'joyful motion on sad apology line must be repaired'
  )
  assert.notEqual(
    l2Act.facial,
    'face_smile_01',
    'smile facial on sad apology line must be repaired'
  )
  const l4Motion = talks[3].data.actions[0]?.motion
  const l5Motion = talks[4].data.actions[0]?.motion
  assert.equal(
    l5Motion,
    l4Motion,
    '2 consecutive same-mood sad lines should hold posture naturally instead of hyperactive swapping'
  )
})

test('staged pipeline directorReview stage patches PlaySe/Wait/acting while preserving Irodori TTS emojis', async (t) => {
  const mock = await startMockLlm(({ system }) => {
    if (system.includes('总导演')) {
      return {
        dramaticArc: '起承转合清晰，结尾补短 Wait 留白。',
        emotionalContinuityAndVoice: '角色语气自然。',
        audioAndSeDesign: '开场补脚步 PlaySe 音效。',
        stageRhythm: '片尾黑屏前加入呼吸停顿。',
        actingNaturalness: '动作与表情贴合语境。',
        concreteFixes: ['补 PlaySe', '片尾加 Wait'],
        operations: [
          {
            op: 'insert_before',
            index: 5,
            snippet: {
              type: 'PlaySe',
              wait: false,
              delay: 0,
              data: { file: 'se_walk_women_001_1.mp3', volume: 0.9 }
            }
          },
          {
            op: 'insert_before',
            index: 9,
            snippet: {
              type: 'Wait',
              wait: true,
              delay: 0,
              data: { duration: 700 }
            }
          }
        ]
      }
    }
    switch (stageOf(system)) {
      case 'cast':
        return castReply
      case 'dialogue':
        return dialogueReply
      case 'staging':
        return stagingReply
      case 'direction':
        return directionReply
      case 'translate':
        return [
          '今日も一緒に練習しよう。😊',
          'うん……😮‍💨\nどの曲から始める？',
          '……🌬️どれでもいいよ。'
        ]
      default:
        throw new Error(`unexpected request: ${system.slice(0, 40)}`)
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'

  const { writer } = makeWriter(mock.baseUrl)
  const result = await writer.generate({
    prompt: '放学后瑞希和绘名聊下次练习',
    targetMinutes: 0.3,
    directorReview: true
  })

  assert.ok(result.meta.stages.some((s) => s.stage === 'director-review' && s.ok))
  assert.ok(result.meta.directorReview)
  assert.equal(result.meta.directorReview.appliedOperationsCount, 2)
  assert.equal(result.story.snippets.filter((s) => s.type === 'PlaySe').length, 1)
  assert.equal(result.story.snippets.filter((s) => s.type === 'Wait').length, 1)
  // Hard constraint: Irodori TTS emotion emojis (\u200D ZWJ + \uFE0F) remain 100% intact!
  const talks = result.story.snippets.filter((s) => s.type === 'Talk')
  assert.ok(talks[0].data.ttsText.includes('😊'))
  assert.ok(talks[1].data.ttsText.includes('😮‍💨'), 'ZWJ emoji 😮‍💨 must remain intact')
  assert.ok(talks[2].data.ttsText.includes('🌬️'), 'VS16 emoji 🌬️ must remain intact')
})

test('director-review receives prompt adherence gaps from the dialogue lint', async (t) => {
  const dialogueLines = [
    '今天也一起练习吧。',
    '嗯，先从哪首开始？',
    '……都可以。',
    '那就从副歌开始吧。',
    '我把谱子放在桌上了。',
    '我看看。',
    '这里改成了新的和弦。',
    '听起来不错。',
    '那就再来一次。',
    '好。',
    '这次从第二段开始。',
    '明白。'
  ]
  const reviewPrompts = []
  const mock = await startMockLlm(({ system, user }) => {
    if (system.includes('Director Review')) {
      reviewPrompts.push(user)
      return {
        dramaticArc: '节奏自然。',
        emotionalContinuityAndVoice: '口吻贴合。',
        audioAndSeDesign: '无需改动。',
        stageRhythm: '节奏合适。',
        actingNaturalness: '动作自然。',
        concreteFixes: [],
        operations: []
      }
    }
    switch (stageOf(system)) {
      case 'cast':
        return {
          ...castReply,
          cast: [
            { modelId: 1, name: '瑞希', role: '发起' },
            { modelId: 2, name: '绘名', role: '回应' }
          ]
        }
      case 'dialogue':
        return {
          title: '放学后',
          turns: dialogueLines.map((content, index) => ({
            speaker: index % 2 === 0 ? '瑞希' : '绘名',
            lines: [content]
          }))
        }
      case 'staging':
        return stagingReply
      case 'direction':
        return {
          background: 'bg_room.jpg',
          bgm: 'bgm00003.mp3',
          bgmStop: true,
          lines: dialogueLines.map((_, index) => {
            const speakerIndex = Math.floor(index / 2)
            const isRui = index % 2 === 0
            const motions = isRui
              ? ['w-normal-nod01', 'w-normal-tilthead01', 'w-normal-relief01']
              : ['e-normal-nod01', 'e-normal-tilthead01', 'e-normal-relief01']
            return {
              id: `l${index + 1}`,
              motion: motions[speakerIndex % motions.length],
              facial: speakerIndex % 2 === 0 ? 'face_smile_01' : 'face_normal_01'
            }
          })
        }
      default:
        throw new Error(`unexpected request: ${system.slice(0, 40)}`)
    }
  })
  t.after(() => mock.close())
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const baseCatalog = catalog.get()
  const reviewCatalog = {
    get: () => ({
      ...baseCatalog,
      models: baseCatalog.models.map((model) =>
        model.id === 1
          ? {
              ...model,
              motions: [...model.motions, 'w-normal-tilthead01', 'w-normal-relief01']
            }
          : {
              ...model,
              motions: [
                ...model.motions,
                'e-normal-nod01',
                'e-normal-tilthead01',
                'e-normal-relief01'
              ],
              facials: [...model.facials, 'face_smile_01']
            }
      )
    })
  }
  const settings = makeSettings(mock.baseUrl, {
    polishDialogue: true,
    targetMinutes: 0.2
  })
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    reviewCatalog,
    new Logger({ type: 'hidden' })
  )

  const gapResult = await writer.generate({
    prompt: '瑞希演女仆玛利亚，放学后和绘名在房间里练习。',
    translateForTts: false,
    targetMinutes: 0.2
  })
  assert.ok(
    gapResult.meta.stages.some((stage) => stage.stage === 'director-review' && stage.ok),
    'missing role assignment should reach director-review'
  )
  assert.ok(gapResult.meta.directorReview)
  assert.ok(
    reviewPrompts[0]?.includes('女仆玛利亚'),
    'director-review prompt should carry the prompt adherence gap'
  )
})

test('buildCastPrompt locks cast to explicitly named duo even when prompt mentions 活动风格', () => {
  const view = new CatalogView({
    models: [
      {
        id: 1,
        characterId: 1,
        name: '星乃一歌',
        shortName: '一歌',
        unit: 'Leo/need',
        path: '01ichika/01ichika.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 2,
        characterId: 2,
        name: '天马咲希',
        shortName: '咲希',
        unit: 'Leo/need',
        path: '02saki/02saki.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 3,
        characterId: 3,
        name: '望月穗波',
        shortName: '穗波',
        unit: 'Leo/need',
        path: '03honami/03honami.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_park.jpg'],
    imageDetails: [{ file: 'bg_park.jpg', name: '公园·夜晚', description: '夜色下的公园' }],
    voices: [],
    bgm: [],
    bgmDetails: []
  })

  const prompt = buildCastPrompt(view, {
    scene: '2026 年活动风格：夜色下的公园里，咲希和穗波仰望星空等待流星雨。',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(prompt.user.includes('严格只选这 2 名角色'))
  assert.ok(!prompt.user.includes('本场偏向团体/活动场景：建议选 **3~5 名角色**'))

  const groupPrompt = buildCastPrompt(view, {
    scene: '放学后咲希和穗波叫上大家一起在教室排练。',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(groupPrompt.user.includes('建议选 **3~5 名角色**'))
})

test('buildDialoguePrompt encourages internal monologues and 2-3 line natural turns', () => {
  const view = new CatalogView(catalog.get())
  const plan = normalizeCastPlan(castReply, view, { scene: '聊天', personas: [], targetMinutes: 3 })
  const built = buildDialoguePrompt(view, plan, {
    scene: '两人在天台聊起心事',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(built.user.includes('内心独白'))
  assert.ok(built.user.includes('2~3 句自然连说'))
  assert.ok(built.user.includes('（……'))
})

test('ResourceCatalog unlocks on-disk audio/bgm/cloud/*.mp3 and audio/se/cloud/*.mp3 with semantics even when cloudCatalog=false', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-local-audio-sem-'))
  try {
    fs.mkdirSync(path.join(root, 'models'), { recursive: true })
    fs.writeFileSync(path.join(root, 'models', 'models.yaml'), 'models: []\n', 'utf8')

    fs.mkdirSync(path.join(root, 'audio', 'bgm', 'cloud'), { recursive: true })
    fs.writeFileSync(path.join(root, 'audio', 'bgm', 'bg1.mp3'), 'x')
    fs.writeFileSync(
      path.join(root, 'audio', 'bgm', 'bgm.yaml'),
      'enabled: true\npath: audio/bgm/bg1.mp3\nvolume: 0.2\nbgm:\n  - file: bg1.mp3\n    name: 默认轻音乐\n    description: 轻缓居家\n',
      'utf8'
    )
    fs.writeFileSync(path.join(root, 'audio', 'bgm', 'cloud', 'bgm00016.mp3'), 'x')
    fs.writeFileSync(
      path.join(root, 'audio', 'bgm', 'cloud', 'bgm00016.mp3.loop.json'),
      JSON.stringify({ loopStartMs: 0, loopEndMs: 55389.388, durationMs: 55397.007 }),
      'utf8'
    )
    fs.writeFileSync(path.join(root, 'audio', 'bgm', 'cloud', 'bgm00045.mp3'), 'x')

    fs.mkdirSync(path.join(root, 'audio', 'se', 'cloud'), { recursive: true })
    fs.writeFileSync(path.join(root, 'audio', 'se', 'se00053_b.mp3'), 'x')
    fs.writeFileSync(path.join(root, 'audio', 'se', 'cloud', 'se00028_b.mp3'), 'x')
    fs.writeFileSync(path.join(root, 'audio', 'se', 'cloud', 'se00122_b.mp3'), 'x')

    const rc = new ResourceCatalog(
      new Logger({ type: 'hidden' }),
      { paths: { resources: root } },
      null
    )
    const data = rc.get()

    assert.ok(data.bgm.includes('cloud/bgm00016.mp3'))
    assert.ok(data.bgm.includes('cloud/bgm00045.mp3'))
    const bgm16 = data.bgmDetails.find((b) => b.file === 'cloud/bgm00016.mp3')
    assert.ok(bgm16)
    assert.equal(bgm16.name, '泪水顺心而下')
    assert.equal(bgm16.mood, '感伤忧郁')
    assert.equal(bgm16.source, 'local')
    assert.equal(bgm16.loopEndMs, 55389.388)
    assert.equal(bgm16.durationMs, 55397.007)

    const bgm45 = data.bgmDetails.find((b) => b.file === 'cloud/bgm00045.mp3')
    assert.ok(bgm45)
    assert.equal(bgm45.unit, 'Leo/need')

    const view = new CatalogView(data)
    assert.equal(view.canonicalBgm('bgm00016'), 'cloud/bgm00016.mp3')
    assert.equal(view.canonicalBgm('泪水顺心而下'), 'cloud/bgm00016.mp3')

    const sePrompt = view.seList('翻乐谱 震惊', 20)
    assert.ok(sePrompt.includes('cloud/se00028_b.mp3'))
    assert.ok(sePrompt.includes('cloud/se00122_b.mp3'))
    assert.ok(!sePrompt.includes('se00043_b.mp3'), 'non-existent curated SE must not be advertised')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('applyDirectorReviewPatches rewrites an inserted STOP ChangeBgm into a real stop cue', () => {
  const patched = applyDirectorReviewPatches(
    {
      snippets: [{ type: 'Talk', data: { speaker: '司', content: '……', modelId: 1013 } }]
    },
    {
      dramaticArc: 'ok',
      emotionalContinuityAndVoice: 'ok',
      audioAndSeDesign: 'ok',
      stageRhythm: 'ok',
      actingNaturalness: 'ok',
      concreteFixes: [],
      operations: [
        {
          op: 'insert_before',
          index: 0,
          snippet: {
            type: 'ChangeBgm',
            wait: false,
            delay: 0,
            data: { file: 'STOP', fadeMs: 600 }
          }
        }
      ]
    }
  )
  const bgm = patched.story.snippets[0]
  assert.equal(bgm.type, 'ChangeBgm')
  assert.equal(bgm.data.file, '')
  assert.equal(bgm.data.stop, true)
})

test('applyDirectorReviewPatches preserves ttsText when update_talk content is unchanged and resetCameraIfNeeded avoids spurious CameraMove', () => {
  const patched = applyDirectorReviewPatches(
    {
      snippets: [
        {
          type: 'Talk',
          data: {
            speaker: '瑞希',
            content: '今天也一起练吧。',
            ttsText: '今日も一緒に練習しよう。😊',
            emotion: '开心',
            ttsCaption: '明るく話す。',
            ttsSpeed: 1.02
          }
        }
      ]
    },
    {
      dramaticArc: 'ok',
      emotionalContinuityAndVoice: 'ok',
      audioAndSeDesign: 'ok',
      stageRhythm: 'ok',
      actingNaturalness: 'ok',
      concreteFixes: [],
      operations: [
        { op: 'update_talk', index: 0, content: '今天也一起练吧。', closeWindowOnFinish: true }
      ]
    }
  )
  assert.equal(patched.story.snippets[0].data.ttsText, '今日も一緒に練習しよう。😊')
  assert.equal(patched.story.snippets[0].data.emotion, '开心')
  assert.equal(patched.story.snippets[0].data.ttsCaption, '明るく話す。')

  const view = new CatalogView(catalog.get())
  const plan = normalizeCastPlan(castReply, view, { scene: '聊天', personas: [], targetMinutes: 1 })
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '第一句。' },
      { id: 'l2', speaker: '绘名', content: '第二句。' }
    ]
  }
  const direction = normalizeDirection(
    {
      background: 'bg_room.jpg',
      lines: [
        { id: 'l1', facial: 'face_smile_01' },
        { id: 'l2', facial: 'face_normal_01' }
      ]
    },
    view,
    plan,
    dialogue
  )
  const staging = {
    scenes: [
      {
        id: 's1',
        fromLineId: 'l1',
        fromIndex: 0,
        background: 'bg_room.jpg',
        ambient: 'normal',
        transitionIn: 'black',
        activeCast: [1, 2]
      }
    ],
    events: [
      { lineId: 'l1', lineIndex: 0, camera: { kind: 'zoomIn', scale: 1.1, durationMs: 400 } }
    ]
  }
  const story = composeStory(view, plan, dialogue, direction, staging)
  assert.ok(story.snippets.some((s) => s.type === 'CameraZoom' && s.data.scale === 1))
  assert.ok(
    !story.snippets.some((s) => s.type === 'CameraMove'),
    'zoom reset must not emit spurious CameraMove'
  )
})

test('buildCastPrompt recognizes 1-char PJSK shortNames in 02_wxs and 04_mmj prompts while rejecting Chinese compound false positives', () => {
  const mk = (id, characterId, name, shortName, unit) => ({
    id,
    characterId,
    name,
    shortName,
    unit,
    path: `${id}/${id}.model3.json`,
    motions: ['w-normal-nod01'],
    facials: ['face_normal_01'],
    defaultMotion: 'w-normal-nod01',
    defaultFacial: 'face_normal_01'
  })
  const view = new CatalogView({
    models: [
      mk(5, 5, '花里实乃理', '实乃理', 'MORE MORE JUMP!'),
      mk(6, 6, '桐谷遥', '遥', 'MORE MORE JUMP!'),
      mk(7, 7, '桃井爱莉', '爱莉', 'MORE MORE JUMP!'),
      mk(8, 8, '日野森雫', '雫', 'MORE MORE JUMP!'),
      mk(10, 10, '白石杏', '杏', 'Vivid BAD SQUAD'),
      mk(13, 13, '天马司', '司', 'Wonderlands×Showtime'),
      mk(14, 14, '凤笑梦', '笑梦', 'Wonderlands×Showtime'),
      mk(15, 15, '草薙宁宁', '宁宁', 'Wonderlands×Showtime'),
      mk(16, 16, '神代类', '类', 'Wonderlands×Showtime'),
      mk(17, 17, '宵崎奏', '奏', '25时，Nightcord de.'),
      mk(19, 19, '东云绘名', '绘名', '25时，Nightcord de.'),
      mk(20, 20, '晓山瑞希', '瑞希', '25时，Nightcord de.'),
      mk(22, 22, '镜音铃', '铃', 'Virtual Singer'),
      mk(23, 23, '镜音连', '连', 'Virtual Singer')
    ],
    images: ['bg_stage.jpg'],
    imageDetails: [{ file: 'bg_stage.jpg', name: '舞台', description: '奇幻舞台' }],
    voices: [],
    bgm: [],
    bgmDetails: []
  })

  const wxsPrompt = buildCastPrompt(view, {
    scene:
      '奇幻舞台的早间排练，笑梦元气满满地冲来和宁宁、类汇合，天马司又夸张地投入新剧目彩排。气氛热闹搞笑又充满冲劲，结尾笑梦却突然流露出一丝说不清的失落。',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(wxsPrompt.user.includes('严格只选这 4 名角色'))
  assert.ok(wxsPrompt.user.includes('类(modelId=16)'))
  assert.ok(wxsPrompt.user.includes('司(modelId=13)'))

  const mmjPrompt = buildCastPrompt(view, {
    scene:
      'MORE MORE JUMP! 接到越来越多工作邀约却被日程安排卡住，爱莉在房间发愁后与雫想出新方案，并在学校天台和实乃理、遥一起开会敲定计划、互相打气。',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(mmjPrompt.user.includes('严格只选这 4 名角色'))
  assert.ok(mmjPrompt.user.includes('雫(modelId=8)'))
  assert.ok(mmjPrompt.user.includes('遥(modelId=6)'))

  const falsePositivePrompt = buildCastPrompt(view, {
    scene:
      '瑞希和绘名在公司附近聊类似题材的作品，谈到遥远地方的银杏树、门外铃声和演奏节奏，连我都忘了时间。',
    personas: [],
    targetMinutes: 3
  })
  assert.ok(falsePositivePrompt.user.includes('严格只选这 2 名角色'))
  assert.ok(!falsePositivePrompt.user.includes('类(modelId=16)'))
  assert.ok(!falsePositivePrompt.user.includes('司(modelId=13)'))
  assert.ok(!falsePositivePrompt.user.includes('遥(modelId=6)'))
  assert.ok(!falsePositivePrompt.user.includes('杏(modelId=10)'))
  assert.ok(!falsePositivePrompt.user.includes('奏(modelId=17)'))
  assert.ok(!falsePositivePrompt.user.includes('铃(modelId=22)'))
  assert.ok(!falsePositivePrompt.user.includes('连(modelId=23)'))
})

test('sharp reprimand lines override stale 开心 emotion across stabilizeEmotions and alignStoryTtsEmotionsAndCaptions', () => {
  const dialogue = {
    title: '天台对峙',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '哎呀，今天风好大呀～♪' },
      { id: 'l2', speaker: '瑞希', content: '一起回去吃可丽饼嘛～' },
      { id: 'l3', speaker: '绘名', content: '别岔开话题！' },
      { id: 'l4', speaker: '瑞希', content: '哈哈，真的只是吹吹风啦。' },
      { id: 'l5', speaker: '瑞希', content: '别这么严肃嘛～' }
    ]
  }
  const stable = stabilizeEmotions(
    dialogue,
    new Map([
      ['l1', '开心'],
      ['l2', '开心'],
      ['l3', '生气'],
      ['l4', '开心'],
      ['l5', '开心']
    ]),
    ['平静', '开心', '生气', '伤心']
  )
  assert.equal(stable.get('l3'), '生气', '1-line sharp reprimand must not be smoothed back to 开心')

  const story = {
    models: [{ id: 1 }, { id: 2 }],
    images: [],
    snippets: [
      {
        type: 'Talk',
        data: {
          modelId: 1,
          speaker: '瑞希',
          content: '今天风好大呀～♪',
          ttsText: '今日は風が強いね～♪😊',
          emotion: '开心',
          ttsCaption: '明るく軽やかな口調で話す。',
          actions: [{ at: 0, modelId: 1, facial: 'face_smile_01' }]
        }
      },
      {
        type: 'Talk',
        data: {
          modelId: 2,
          speaker: '绘名',
          content: '别岔开话题！',
          ttsText: '話をそらさないで！😊',
          emotion: '开心',
          ttsCaption: '明るく軽やかな口調で話す。',
          actions: [{ at: 0, modelId: 2, facial: 'face_serious_01' }]
        }
      }
    ]
  }
  const aligned = alignStoryTtsEmotionsAndCaptions(story, {
    emotionLabels: ['平静', '开心', '生气', '伤心']
  })
  assert.equal(aligned.updatedEmotions, 1)
  assert.equal(story.snippets[1].data.emotion, '生气')
  assert.equal(
    story.snippets[1].data.ttsText.includes('😊'),
    false,
    'happy emoji stripped from reprimand'
  )
  assert.ok(
    !/明る|軽やか/.test(story.snippets[1].data.ttsCaption),
    'stale happy ttsCaption replaced'
  )
  assert.equal(story.snippets[0].data.emotion, '开心', 'genuine teasing line stays 开心')
})

test('buildStagingPrompt differentiates calm scenes (0/0) from dramatic climax scenes (camera + zoomReset)', () => {
  const view = new CatalogView({
    models: [
      {
        id: 1,
        characterId: 20,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 2,
        characterId: 19,
        name: '东云绘名',
        shortName: '绘名',
        path: '19ena_normal/19ena_normal.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['bg_rooftop.jpg'],
    imageDetails: [{ file: 'bg_rooftop.jpg', name: '天台', description: '夜晚天台' }],
    voices: [],
    bgm: ['bgm00297.mp3'],
    bgmDetails: [{ file: 'bgm00297.mp3', name: '夜色钢琴', mood: 'dramatic' }]
  })

  const calmPlan = {
    title: '甜品店闲聊',
    event: '午后一起分享新口味',
    logline: '轻松聊天',
    background: 'bg_rooftop.jpg',
    cast: [
      { modelId: 1, name: '瑞希', fullName: '晓山瑞希', path: view.models[0].path, role: '发起' },
      { modelId: 2, name: '绘名', fullName: '东云绘名', path: view.models[1].path, role: '回应' }
    ],
    outline: ['打招呼', '聊近况']
  }
  const calmDialogue = {
    title: '甜品店闲聊',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '今天的草莓圣代真不错呢。' },
      { id: 'l2', speaker: '绘名', content: '嗯，比上次那家甜度刚好。' },
      { id: 'l3', speaker: '瑞希', content: '下次再一起来吧。' }
    ]
  }
  const calmStagingPrompt = buildStagingPrompt(view, calmPlan, calmDialogue, {
    scene: '午后在甜品店闲聊',
    personas: [],
    targetMinutes: 2
  })
  assert.ok(calmStagingPrompt.user.includes('保持 0/0'))
  assert.ok(!calmStagingPrompt.user.includes('"kind": "zoomIn"'))

  const dramaticPlan = {
    title: '天台激烈对峙',
    event: '深夜天台追逐后的激烈对峙',
    logline: '绘名拦住想逃跑的瑞希',
    understanding: {
      explicitRequests: [],
      implicitSubtext: '',
      relationshipDynamic: '',
      emotionalArc: '',
      turningPoint: '瑞希情绪崩溃哭出来',
      canonHooks: [],
      avoidList: []
    },
    background: 'bg_rooftop.jpg',
    cast: calmPlan.cast,
    outline: ['追上', '爆发对峙']
  }
  const dramaticDialogue = {
    title: '天台激烈对峙',
    lines: [
      { id: 'l1', speaker: '绘名', content: '瑞希！！你到底想躲到什么时候！' },
      { id: 'l2', speaker: '瑞希', content: '别再追了……我受不了了！' },
      { id: 'l3', speaker: '绘名', content: '我不会让你一个人逃走的！！' }
    ]
  }
  const dramaticStagingPrompt = buildStagingPrompt(view, dramaticPlan, dramaticDialogue, {
    scene: '深夜天台激烈对峙',
    personas: [],
    targetMinutes: 2
  })
  assert.ok(dramaticStagingPrompt.user.includes('本场判定为冲突/动作高潮场'))
  assert.ok(dramaticStagingPrompt.user.includes('"kind": "zoomIn"'))
  assert.ok(dramaticStagingPrompt.user.includes('"kind": "zoomReset"'))
})

test('lighthearted teasing praise clears false carryover 伤心 while bitter N25 sigh stays 伤心', () => {
  const stable = stabilizeEmotions(
    {
      title: '排练打趣',
      lines: [
        { id: 'l1', speaker: '司', content: '『别难过，我的伙伴们！就算奔向更遥远的舞台——』' },
        { id: 'l2', speaker: '司', content: '『所以，笑着送我出发吧！！』' },
        { id: 'l3', speaker: '类', content: '呵呵呵，很有远行的气势嘛，司。' },
        { id: 'l4', speaker: '司', content: '哈哈，那是当然的！' }
      ]
    },
    new Map([
      ['l1', '伤心'],
      ['l2', '伤心'],
      ['l3', '开心'],
      ['l4', '开心']
    ]),
    ['平静', '开心', '生气', '伤心']
  )
  assert.equal(stable.get('l3'), '开心')

  const story = {
    models: [{ id: 9 }, { id: 18 }, { id: 1 }],
    images: [],
    snippets: [
      {
        type: 'Talk',
        data: {
          modelId: 9,
          speaker: '类',
          content: '呵呵呵，很有远行的气势嘛，司。',
          ttsText: '🥺 フフ、なかなか旅立ちの気迫があったじゃないか、司くん。',
          emotion: '伤心',
          ttsCaption: '感心した様子で柔らかく労う。',
          ttsSpeed: 0.88,
          ttsSpecialScene: true,
          actions: [{ at: 0, modelId: 9, facial: 'face_smile_02' }]
        }
      },
      {
        type: 'Talk',
        data: {
          modelId: 1,
          speaker: '瑞希',
          content: '呵呵……真是太好了呢，对不起。',
          ttsText: '……ふふ、よかったね……ごめん。',
          emotion: '伤心',
          ttsCaption: '自嘲気味に小さく息を漏らす。',
          actions: [{ at: 0, modelId: 1, facial: 'face_sad_01' }]
        }
      }
    ]
  }
  alignStoryTtsEmotionsAndCaptions(story, {
    emotionLabels: ['平静', '开心', '生气', '伤心']
  })
  assert.equal(story.snippets[0].data.emotion, '开心')
  assert.equal(story.snippets[0].data.ttsText.includes('🥺'), false)
  assert.equal(story.snippets[0].data.ttsSpecialScene, undefined)
  assert.ok(story.snippets[0].data.ttsSpeed >= 1.0)
  assert.equal(
    story.snippets[1].data.emotion,
    '伤心',
    'bitter apology in N25 context must stay 伤心'
  )
})

test('all 6 staged prompt builders serialize multiline dialogue with escaped \\n instead of " / "', () => {
  const view = new CatalogView(catalog.get())
  const promptOpts = {
    scene: '放学后瑞希和绘名在教室画画聊近况',
    personas: [],
    targetMinutes: 2,
    emotionLabels: ['平静', '开心', '伤心']
  }
  const plan = normalizeCastPlan(castReply, view, promptOpts)
  const multilineContent = '（……一聊起画画，\n绘名名的眼神果然跟以前不一样了呢。）'
  const dialogue = {
    title: '放学后',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '今天也一起练吧。\n别偷懒哦。' },
      { id: 'l2', speaker: '绘名', content: multilineContent },
      { id: 'l3', speaker: '瑞希', content: '……好啦，\n快开始吧。' }
    ]
  }

  const polishPrompt = buildDialoguePolishPrompt(
    plan,
    dialogue,
    [{ lineId: 'l2', code: 'test', message: '示例问题' }],
    promptOpts
  )
  const criticPrompt = buildPersonaCriticPrompt(plan, dialogue, promptOpts, [])
  const emotionPrompt = buildEmotionPrompt(plan, dialogue, promptOpts)
  const stagingPrompt = buildStagingPrompt(view, plan, dialogue, promptOpts)
  const actingPrompt = buildDirectionPrompt(view, plan, dialogue, promptOpts)
  const reviewStory = {
    models: [{ id: 1 }, { id: 2 }],
    images: [{ id: 1, image: 'bg_room.jpg' }],
    snippets: [
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: {
          modelId: 2,
          speaker: '绘名',
          content: multilineContent,
          emotion: '平静',
          actions: [{ at: 0, modelId: 2, facial: 'face_normal_01' }]
        }
      }
    ]
  }
  const directorReviewPrompt = buildDirectorReviewPrompt(view, plan, reviewStory, promptOpts)

  const allSix = [
    ['buildDialoguePolishPrompt', polishPrompt],
    ['buildPersonaCriticPrompt', criticPrompt],
    ['buildEmotionPrompt', emotionPrompt],
    ['buildStagingPrompt', stagingPrompt],
    ['buildDirectionPrompt', actingPrompt],
    ['buildDirectorReviewPrompt', directorReviewPrompt]
  ]

  for (const [name, messages] of allSix) {
    assert.ok(
      !messages.user.includes('一聊起画画， / 绘名名'),
      `${name} must never serialize newline as " / "`
    )
    assert.ok(
      messages.user.includes('一聊起画画，\\n绘名名'),
      `${name} should serialize multiline dialogue using escaped \\n`
    )
  }

  for (const [name, messages] of [
    ['buildDialoguePolishPrompt', polishPrompt],
    ['buildPersonaCriticPrompt', criticPrompt],
    ['buildDirectorReviewPrompt', directorReviewPrompt]
  ]) {
    const combined = `${messages.system}\n${messages.user}`
    assert.ok(
      combined.includes('\\n') && combined.includes('严禁用'),
      `${name} must explicitly instruct LLM to use \\n and never / for line breaks`
    )
  }
})

test('applyDialoguePolish and applyDirectorReviewPatches unescape \\n and clean CJK slash leaks while preserving legitimate slashes', () => {
  const baseDialogue = {
    title: '放学后',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '原句一' },
      { id: 'l2', speaker: '绘名', content: '原句二' },
      { id: 'l3', speaker: '瑞希', content: '原句三' }
    ]
  }
  const polished = applyDialoguePolish(
    baseDialogue,
    {
      replacements: [
        {
          id: 'l1',
          content: '（……一聊起画画， / 绘名名的眼神果然跟以前不一样了呢。）'
        },
        {
          id: 'l2',
          content: '今天听了 Leo/need 的新歌，\\n简直 24/7 循环！'
        },
        {
          id: 'l3',
          content: '嗯…… ／ 真的吗？ / 那太好了。'
        }
      ]
    },
    new Set(['l1', 'l2', 'l3'])
  )

  assert.equal(polished.lines[0].content, '（……一聊起画画，\n绘名名的眼神果然跟以前不一样了呢。）')
  assert.equal(polished.lines[1].content, '今天听了 Leo/need 的新歌，\n简直 24/7 循环！')
  assert.equal(polished.lines[2].content, '嗯……\n真的吗？\n那太好了。')

  const story = {
    models: [{ id: 1 }, { id: 2 }],
    images: [],
    snippets: [
      {
        type: 'Talk',
        data: {
          modelId: 1,
          speaker: '瑞希',
          content: '旧台词一',
          ttsText: '古い台詞一'
        }
      },
      {
        type: 'Talk',
        data: {
          modelId: 2,
          speaker: '绘名',
          content: '第一行\n第二行',
          ttsText: '一行目\n二行目'
        }
      }
    ]
  }
  const patched = applyDirectorReviewPatches(story, {
    dramaticArc: 'ok',
    emotionalContinuityAndVoice: 'ok',
    audioAndSeDesign: 'ok',
    stageRhythm: 'ok',
    actingNaturalness: 'ok',
    concreteFixes: ['fix talk'],
    operations: [
      {
        op: 'update_talk',
        index: 0,
        content: '（……一聊起画画， / 绘名名的眼神果然跟以前不一样了呢。）\\n真的太好了。'
      },
      {
        op: 'update_talk',
        index: 1,
        content: '第一行\\n第二行'
      }
    ]
  })
  assert.equal(
    patched.story.snippets[0].data.content,
    '（……一聊起画画，\n绘名名的眼神果然跟以前不一样了呢。）\n真的太好了。'
  )
  assert.equal(patched.story.snippets[0].data.ttsText, undefined)
  assert.equal(patched.story.snippets[1].data.content, '第一行\n第二行')
  assert.equal(
    patched.story.snippets[1].data.ttsText,
    '一行目\n二行目',
    'escaped \\n matching existing newline should preserve ttsText'
  )
})

test('sanitizeDisplayText and normalizeDialogueLineBreaks clean CJK slash leaks while preserving Leo/need, ratios, paths, and URLs', () => {
  assert.equal(
    sanitizeDisplayText('（……一聊起画画， / 绘名名的眼神果然跟以前不一样了呢。）'),
    '（……一聊起画画，\n绘名名的眼神果然跟以前不一样了呢。）'
  )
  assert.equal(sanitizeDisplayText('嗯，／原来如此！\\n明天见。'), '嗯，\n原来如此！\n明天见。')
  assert.equal(
    sanitizeDisplayText('今天去看 Leo/need 演出，24/7 循环，大概 1/2 票卖完了'),
    '今天去看 Leo/need 演出，24/7 循环，大概 1/2 票卖完了'
  )
  assert.equal(
    sanitizeDisplayText(
      '选 A/B 方案，链接 https://example.com/a/b 和 http://localhost/test',
      false
    ),
    '选 A/B 方案，链接 https://example.com/a/b 和 http://localhost/test'
  )
  assert.equal(
    normalizeDialogueLineBreaks('cloud/bg_rooftop.jpg 与 早/晚 选项'),
    'cloud/bg_rooftop.jpg 与 早/晚 选项'
  )
  assert.equal(normalizeDialogueLineBreaks('啊 / 嗯 / 好'), '啊\n嗯\n好')
})
