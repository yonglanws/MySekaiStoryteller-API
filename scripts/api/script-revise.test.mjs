/**
 * 按任务编号修改/润色已有剧本：StoryWriter.revise 只应用外科补丁，
 * 保留原有舞台调度，被修改的句子重新翻译日文 ttsText。
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { LlmClient } from '../../out-host/host/ai/llm.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import { resolveModel } from '../../out-host/host/ai/staged.js'
import { StoryWriter, normalizeRevisionPatch } from '../../out-host/host/ai/storyWriter.js'

const catalog = {
  get: () => ({
    models: [
      {
        id: 1014,
        name: '凤笑梦',
        shortName: '笑梦',
        unit: 'Wonderlands×Showtime',
        cloudId: '14emu_normal',
        path: 'cloud/14emu_normal/14emu_normal_3.0_f_t08/14emu_normal_3.0_f_t08.model3.json',
        motions: ['w-normal-glad01', 'w-normal-nod01'],
        facials: ['face_smile_01', 'face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_smile_01'
      },
      {
        id: 1018,
        name: '朝比奈真冬',
        shortName: '真冬',
        unit: '25时，Nightcord de.',
        cloudId: '18mafuyu_normal',
        path: 'cloud/18mafuyu_normal/18mafuyu_normal_3.0_f_t05/18mafuyu_normal_3.0_f_t05.model3.json',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01', 'face_smile_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 1026,
        name: 'KAITO',
        shortName: 'KAITO',
        unit: '虚拟歌手',
        cloudId: '26kaito_normal',
        path: 'cloud/26kaito_normal/26kaito_normal_3.0_f_t02/26kaito_normal_3.0_f_t02.model3.json',
        characterId: 26,
        isDefault: true,
        outfitLabel: '日常常服',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      },
      {
        id: 2398,
        name: 'KAITO',
        shortName: 'KAITO',
        unit: '虚拟歌手',
        cloudId: '26kaito_night',
        path: 'cloud/26kaito_night/26kaito_night_t04/26kaito_night_t04.model3.json',
        characterId: 26,
        isDefault: false,
        outfitLabel: '无人世界(25时风)',
        motions: ['w-normal-nod01'],
        facials: ['face_normal_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_normal_01'
      }
    ],
    images: ['cloud/bg_a000102', 'cloud/bg_a002202'],
    imageDetails: [
      {
        id: 'bg_a000102',
        file: 'cloud/bg_a000102',
        name: '神山高校 校门',
        aliases: ['神山高校 校门'],
        category: '校园',
        timeOfDay: '黄昏',
        indoor: '室外',
        source: 'cloud'
      },
      {
        id: 'bg_a002202',
        file: 'cloud/bg_a002202',
        name: '宫益坂女子学园 中庭',
        aliases: ['宫益坂女子学园 校门', '宫女学校门口'],
        category: '校园',
        timeOfDay: '黄昏',
        indoor: '室外',
        tags: ['校园', '室外', '黄昏', '宫益坂女子学园', '中庭', '校门'],
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
}

const baseStory = () => ({
  models: [
    {
      id: 1014,
      model: 'cloud/14emu_normal/14emu_normal_3.0_f_t08/14emu_normal_3.0_f_t08.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    },
    {
      id: 1018,
      model:
        'cloud/18mafuyu_normal/18mafuyu_normal_3.0_f_t05/18mafuyu_normal_3.0_f_t05.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    }
  ],
  images: [{ id: 1, image: 'cloud/bg_a000102' }],
  snippets: [
    {
      type: 'ChangeLayoutMode',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { mode: 'Normal' }
    },
    {
      type: 'ChangeBackgroundImage',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { imageId: 1 }
    },
    {
      type: 'LayoutAppear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: 1014,
        from: { side: 'Left', offset: -100 },
        to: { side: 'Left', offset: 0 },
        motion: 'w-normal-glad01',
        facial: 'face_smile_01',
        facialFirst: true,
        moveSpeed: 'Normal',
        hologram: false
      }
    },
    {
      type: 'LayoutAppear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: 1018,
        from: { side: 'Right', offset: 100 },
        to: { side: 'Right', offset: 0 },
        motion: 'w-normal-nod01',
        facial: 'face_normal_01',
        facialFirst: true,
        moveSpeed: 'Normal',
        hologram: false
      }
    },
    {
      type: 'Talk',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        speaker: '笑梦',
        content: '朝比奈前辈！',
        modelId: 1014,
        voice: '',
        ttsText: '朝比奈先輩！',
        emotion: '开心',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: []
      }
    },
    {
      type: 'Talk',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        speaker: '真冬',
        content: '……怎么了。',
        modelId: 1018,
        voice: '',
        ttsText: '……どうしたの。',
        emotion: '平静',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: []
      }
    },
    {
      type: 'LayoutClear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: 1014,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: -100 },
        moveSpeed: 'Normal',
        motion: 'w-normal-nod01',
        facial: 'face_smile_01'
      }
    },
    {
      type: 'LayoutClear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: 1018,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 100 },
        moveSpeed: 'Normal',
        motion: 'w-normal-nod01',
        facial: 'face_normal_01'
      }
    },
    {
      type: 'BlackOut',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { duration: 600 }
    }
  ]
})

function makeSettings(baseUrl) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_KEY',
    model: 'mock-model',
    temperature: 0.8,
    maxTokens: 4096,
    timeoutMs: 10_000,
    retries: 0,
    repairRounds: 1,
    pipeline: 'staged',
    jsonMode: 'off',
    translateForTts: false,
    targetMinutes: 3,
    systemPrompt: '',
    personaDirs: [],
    personas: []
  }
}

async function startMockLlm(patch) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    const messages = body.messages ?? []
    const system = messages.find((message) => message.role === 'system')?.content ?? ''
    const lastUser =
      [...messages].reverse().find((message) => message.role === 'user')?.content ?? ''
    let content
    if (system.includes('中日翻译')) {
      const jsonStart = lastUser.lastIndexOf('[')
      let count = 1
      try {
        const arr = JSON.parse(lastUser.slice(jsonStart))
        count = Array.isArray(arr) ? arr.length : 1
      } catch {
        count = 1
      }
      content = JSON.stringify(
        Array.from({ length: count }, (_, index) => `日本語のセリフ${index + 1}です。`)
      )
    } else {
      content = JSON.stringify(patch)
    }
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        model: 'mock-model',
        choices: [{ message: { content } }],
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

test('normalizeRevisionPatch drops out-of-range and empty operations', () => {
  const patch = normalizeRevisionPatch(
    {
      summary: '改结尾',
      replacements: [
        { index: 0, content: '第一句' },
        { index: 99, content: '越界' },
        { index: 1, content: '   ' }
      ],
      deletions: [1, 1, -1, 50],
      insertions: [
        { after: 0, speaker: '笑梦', content: '插入' },
        { after: 0, speaker: '', content: '没有说话人' },
        { after: 99, speaker: '笑梦', content: '越界' }
      ],
      background: '宫女学校门口'
    },
    2
  )
  assert.equal(patch?.summary, '改结尾')
  assert.deepEqual(patch?.replacements, [{ index: 0, content: '第一句' }])
  assert.deepEqual(patch?.deletions, [1])
  assert.deepEqual(patch?.insertions, [{ after: 0, speaker: '笑梦', content: '插入' }])
  assert.equal(patch?.background, '宫女学校门口')
  assert.equal(normalizeRevisionPatch({ replacements: [], deletions: [] }, 2), null)
})

test('StoryWriter.revise applies replacements/insertions/background and re-translates changed lines', async (t) => {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm({
    summary: '把第二句改得更克制，补一句真冬的回应，换到宫女校门',
    replacements: [{ index: 1, content: '……谢谢你。', emotion: '平静' }],
    insertions: [
      { after: 1, speaker: '真冬', content: '今天也辛苦了。', emotion: '平静' },
      { after: 0, speaker: '司', content: '司不在场，应该被忽略' }
    ],
    background: '宫女学校门口'
  })
  t.after(() => mock.close())
  const settings = makeSettings(mock.baseUrl)
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    catalog,
    new Logger({ type: 'hidden' })
  )
  const result = await writer.revise({
    story: baseStory(),
    instruction: '把第二句改得更克制，补一句真冬的回应，换到宫女校门',
    translateForTts: true
  })
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 3, '替换 1 句 + 插入 1 句，不在场的司插入被忽略')
  assert.equal(talks[0].data.content, '朝比奈前辈！')
  assert.equal(talks[1].data.content, '……谢谢你。')
  assert.equal(talks[1].data.speaker, '真冬')
  assert.equal(talks[2].data.content, '今天也辛苦了。')
  assert.equal(talks[2].data.speaker, '真冬')
  assert.equal(result.story.images[0].image, 'cloud/bg_a002202')
  assert.ok(talks[1].data.ttsText.includes('日本語'), '被修改的句子要重新翻译日文 ttsText')
  assert.ok(talks[2].data.ttsText.includes('日本語'), '新增的句子也要翻译日文 ttsText')
  assert.equal(result.meta.revisionSummary, '把第二句改得更克制，补一句真冬的回应，换到宫女校门')
  assert.ok(
    result.meta.warnings.some((warning) => warning.includes('司')),
    '忽略越权插入要有告警'
  )
  assert.ok(
    mock.requests.some((request) =>
      request.messages.some((message) => String(message.content).includes('当前剧本台词稿'))
    )
  )
})

test('revise passes user address/pronoun/reading rules into the TTS translation prompt', async (t) => {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm({
    summary: '改问候',
    replacements: [{ index: 0, content: '司君，早上好！' }]
  })
  t.after(() => mock.close())
  const settings = makeSettings(mock.baseUrl)
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    catalog,
    new Logger({ type: 'hidden' })
  )
  const result = await writer.revise({
    story: baseStory(),
    instruction: '把第一句改成对司的问候。设定上笑梦称呼司为司君（司くん），要求司自称我（おれ）',
    translateForTts: true
  })
  assert.equal(
    result.story.snippets.filter((snippet) => snippet.type === 'Talk')[0].data.content,
    '司君，早上好！'
  )
  const translationRequest = mock.requests.find((request) =>
    (request.messages ?? []).some((message) => String(message.content).includes('中日翻译'))
  )
  assert.ok(translationRequest, '应发起日文翻译请求')
  const system =
    translationRequest.messages.find((message) => message.role === 'system')?.content ?? ''
  assert.ok(system.includes('用户指定的称呼/自称/读音设定'))
  assert.ok(system.includes('司くん'))
  assert.ok(system.includes('おれ'))
})

test('resolveModel resolves lowercase unit-prefixed virtual singer outfit', () => {
  const view = new CatalogView(catalog.get())
  assert.equal(resolveModel(view, [], '25时kaito')?.id, 2398)
  assert.equal(resolveModel(view, [], '25时KAITO')?.id, 2398)
  assert.equal(resolveModel(view, [], 'KAITO')?.id, 1026)
})

test('StoryWriter.revise can add a user-requested new cast member and stage them', async (t) => {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm({
    summary: '加入25时KAITO',
    insertions: [
      { after: 0, speaker: 'KAITO', content: '……让我也听听。', emotion: '平静' },
      { after: 0, speaker: 'KAITO', content: '两个奏，确实值得看一眼。', emotion: '平静' }
    ]
  })
  t.after(() => mock.close())
  const settings = makeSettings(mock.baseUrl)
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    catalog,
    new Logger({ type: 'hidden' })
  )
  const result = await writer.revise({
    story: baseStory(),
    instruction: '加入25时kaito',
    translateForTts: true
  })
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 4, '原 2 句 + 新增 2 句 KAITO 台词')
  assert.equal(talks[1].data.speaker, 'KAITO')
  assert.equal(talks[1].data.modelId, 2398)
  assert.equal(talks[2].data.modelId, 2398)
  assert.ok(
    result.story.models.some((model) => model.id === 2398 && model.model.includes('26kaito_night')),
    '新角色应按 25时世界服装加入 models'
  )
  assert.equal(
    result.story.models.some((model) => model.id === 1026),
    false,
    '不应错误加入 KAITO 默认常服'
  )
  assert.ok(
    result.story.snippets.some(
      (snippet) => snippet.type === 'LayoutAppear' && snippet.data.modelId === 2398
    ),
    '新增角色需要有入场调度'
  )
  assert.ok(talks[1].data.ttsText.includes('日本語'))
  assert.ok(talks[2].data.ttsText.includes('日本語'))
  assert.equal(
    result.meta.warnings.some((warning) => warning.includes('忽略新增台词')),
    false
  )
})

test('StoryWriter.revise can change a line speaker to a new cast member', async (t) => {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm({
    summary: '第一句改由25时KAITO说',
    replacements: [{ index: 0, speaker: 'KAITO', content: '……我来说两句。' }]
  })
  t.after(() => mock.close())
  const settings = makeSettings(mock.baseUrl)
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    catalog,
    new Logger({ type: 'hidden' })
  )
  const result = await writer.revise({
    story: baseStory(),
    instruction: '把第一句改成25时KAITO说',
    translateForTts: false
  })
  const talks = result.story.snippets.filter((snippet) => snippet.type === 'Talk')
  assert.equal(talks.length, 2)
  assert.equal(talks[0].data.speaker, 'KAITO')
  assert.equal(talks[0].data.modelId, 2398)
  assert.equal(talks[0].data.content, '……我来说两句。')
  assert.equal(talks[1].data.speaker, '真冬')
  assert.ok(result.story.models.some((model) => model.id === 2398))
  assert.equal(
    result.meta.warnings.some((warning) => warning.includes('忽略改说话人')),
    false
  )
})
