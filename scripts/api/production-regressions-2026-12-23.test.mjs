/**
 * 2026-12-23 线上回归：
 * - 明确点名的 6 人 / 「Leoneed 的各位」不能被 5 人上限截断；
 * - 同一角色多套服装去重，练习室场景统一选练习服；
 * - 多背景提示词不整场锁死，场景地点牌优先于模型乱填的背景；
 * - revise 改背景只改目标场景，不覆盖 images[0] 连累其他场景；
 * - 组合专属 BGM 不跨团串台，结尾 stop 不再留下干音。
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Logger } from 'tslog'
import { LlmClient } from '../../out-host/host/ai/llm.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import { normalizeCastPlan } from '../../out-host/host/ai/staged/cast.js'
import { repairAdjacentRepeatedLines } from '../../out-host/host/ai/dialogueLinter.js'
import { normalizeStaging } from '../../out-host/host/ai/staged/staging.js'
import { sanitizeStorySekaiBgms } from '../../out-host/host/ai/bgmGuard.js'
import { StoryWriter } from '../../out-host/host/ai/storyWriter.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

const MODEL_IDS = {
  '01ichika_normal': 1001,
  '02saki_normal': 1002,
  '03honami_normal': 1003,
  '04shiho_normal': 1004,
  '05minori_normal': 1005,
  '06haruka_normal': 1006,
  '07airi_normal': 1007,
  '08shizuku_normal': 1008,
  '11akito_normal': 1011,
  '12touya_normal': 1012,
  '13tsukasa_normal': 1013,
  '14emu_normal': 1014,
  '15nene_normal': 1015,
  '16rui_normal': 1016,
  '17kanade_normal': 1017,
  v2_17kanade_school: 2251,
  '18mafuyu_normal': 1018,
  '19ena_normal': 1019,
  '20mizuki_normal': 1020,
  '21miku_normal': 1021,
  '21miku_night': 2390,
  v2_21miku_night: 2391,
  '22rin_normal': 1022,
  '26kaito_night': 2398,
  v2_05minori_lesson: 2061,
  v2_06haruka_lesson: 2063,
  v2_07airi_lesson: 2102,
  v2_08shizuku_lesson: 2120,
  '05minori_sports': 2052,
  '06haruka_sports': 2083
}

function buildView() {
  const bgDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/background-names.json'), 'utf8')
  )
  const bgmDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/bgm-semantics.json'), 'utf8')
  )
  const modelMeta = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/model-metadata.json'), 'utf8')
  ).models
  const models = Object.entries(MODEL_IDS).map(([cloudId, id]) => {
    const meta = modelMeta[cloudId]
    assert.ok(meta, `model metadata missing ${cloudId}`)
    return {
      id,
      name: meta.name,
      shortName: meta.shortName,
      unit: meta.unit,
      cloudId,
      path: meta.cloudPath ?? `cloud/${cloudId}/${meta.model3Path}`,
      characterId: meta.characterId,
      isDefault: meta.isDefault,
      outfitCategory: meta.outfitCategory,
      outfitLabel: meta.outfitLabel,
      isSubCharacter: meta.isSubCharacter,
      motions: ['w-normal-nod01'],
      facials: ['face_normal_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    }
  })
  const imageDetails = Object.entries(bgDoc.backgrounds).map(([id, meta]) => ({
    id,
    file: `cloud/${id}`,
    name: meta.name,
    aliases: meta.aliases ?? [],
    description: meta.name,
    category: meta.category,
    timeOfDay: meta.timeOfDay,
    indoor: meta.indoor,
    tags: meta.tags ?? [],
    source: 'cloud'
  }))
  const bgmDetails = Object.entries(bgmDoc.tracks).map(([id, meta]) => ({
    id,
    file: `cloud/${id}.mp3`,
    name: meta.name,
    description: meta.description,
    mood: meta.mood,
    tempo: meta.tempo,
    category: meta.category,
    unit: meta.unit,
    tags: meta.tags ?? [],
    source: 'cloud'
  }))
  return new CatalogView({
    models,
    images: imageDetails.map((detail) => detail.file),
    imageDetails,
    bgm: bgmDetails.map((detail) => detail.file),
    bgmDetails,
    se: [],
    seDetails: []
  })
}

const view = buildView()

function castIds(plan) {
  return plan.cast.map((member) => member.modelId).sort((a, b) => a - b)
}

test('explicitly named 6 characters are all kept in cast (no 5-person truncation)', () => {
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1015 }, { modelId: 1013 }],
      scenes: []
    },
    view,
    {
      scene: '过年草薙宁宁和天马司出门约会 最后接吻的时候 却被出来玩的一歌 咲希 志步 穗波发现了',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.deepEqual(castIds(plan), [1001, 1002, 1003, 1004, 1013, 1015])
})

test('「Leoneed 的各位」expands to the whole unit instead of dropping the group', () => {
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1015 }, { modelId: 1013 }],
      scenes: []
    },
    view,
    {
      scene: '过年草薙宁宁和天马司出门约会 最后接吻的时候 却被出来玩的Leoneed的各位发现了',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.deepEqual(castIds(plan), [1001, 1002, 1003, 1004, 1013, 1015])
})

test('practice-room prompt dedupes outfits and picks lesson outfits consistently', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1008 },
        { modelId: 2102 },
        { modelId: 2083 },
        { modelId: 2052 },
        { modelId: 2120 }
      ],
      scenes: []
    },
    view,
    {
      scene:
        '后续，mmj线，几人原本是在练习室的时候爆发的末日，雫则是因为忘带手机回家一趟，这个时候变成伪人了',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.deepEqual(castIds(plan), [2061, 2063, 2102, 2120])
  assert.equal(new Set(plan.cast.map((member) => member.name)).size, 4)
})

test('intentional alternate-world outfits of the same character are preserved', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1017, role: '现实世界的奏' },
        { modelId: 2251, role: '另一个世界穿着校服的幸奏' }
      ],
      scenes: []
    },
    view,
    {
      scene: '另一个世界的幸奏穿着校服来到这边，和奏一起写歌',
      personas: [],
      targetMinutes: 3
    }
  )
  const ids = castIds(plan)
  assert.ok(ids.includes(1017), 'default Kanade should remain')
  assert.ok(ids.includes(2251), 'school-uniform alternate Kanade should remain')
})

test('adjacent repeated line is merged deterministically while preserving protected quotes', () => {
  const dialogue = {
    title: '测试',
    lines: [
      { id: 'l1', speaker: '冬弥', content: '今天用的深烘豆子，带一点黑巧克力的味道。' },
      {
        id: 'l2',
        speaker: '冬弥',
        content:
          '今天用的深烘豆子，带一点黑巧克力的味道。' +
          String.fromCharCode(10) +
          '水温压到九十度，闷蒸之后分两次注完。'
      },
      { id: 'l3', speaker: '司', content: '好喝。' },
      { id: 'l4', speaker: '司', content: '「明天也来吧」' },
      { id: 'l5', speaker: '司', content: '「明天也来吧」' }
    ]
  }
  const { dialogue: repaired, removed } = repairAdjacentRepeatedLines(dialogue, ['「明天也来吧」'])
  assert.equal(removed, 2)
  assert.deepEqual(
    repaired.lines.map((line) => line.id),
    ['l2', 'l3', 'l4']
  )
})

test('multi-background prompt is not locked and each scene uses its own placeInfo background', () => {
  const prompt =
    'mmj线四人原本是比赛的时候爆发的末日，所以现在去MoreMoreHouse住（背景是MoreMoreHouse），雫则是因为忘带手机回家一趟。在日野森家（背景也是日野森家）雫嫌太热就脱了皮了'
  assert.equal(view.explicitBackgroundLock(prompt), null)
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1005 }, { modelId: 1006 }, { modelId: 1007 }, { modelId: 1008 }],
      scenes: [
        {
          id: 's1',
          placeInfo: 'MORE MORE HOUSE 练习室',
          summary: '几人在练习室躲藏',
          background: 'cloud/bg_b000901',
          activeCast: ['实乃理', '遥']
        },
        {
          id: 's2',
          placeInfo: '日野森家',
          summary: '雫回家脱皮',
          background: 'cloud/bg_b003001',
          activeCast: ['雫']
        }
      ]
    },
    view,
    { scene: prompt, personas: [], targetMinutes: 3 }
  )
  assert.equal(plan.scenes?.[0]?.background, 'cloud/bg_b003301')
  assert.equal(plan.scenes?.[1]?.background, 'cloud/bg_b000901')
})

test('plot destination like 医院 does not lock the whole story; placeInfo per scene wins', () => {
  const prompt =
    '东云彰人抠脚，东云绘名闻到后臭晕进了医院，小豆泽心羽被熏的当场飞天，白石杏熏吐了，青柳冬弥被熏成傻子'
  assert.equal(view.explicitBackgroundLock(prompt), null)
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1011 }, { modelId: 1019 }],
      scenes: [
        {
          id: 's1',
          placeInfo: '东云家 客厅',
          summary: '彰人脱鞋抠脚',
          background: 'cloud/bg_e000701',
          activeCast: ['彰人', '绘名']
        },
        {
          id: 's2',
          placeInfo: '医院 病房',
          summary: '大家被送进医院',
          background: 'cloud/bg_e000701',
          activeCast: ['彰人', '绘名']
        }
      ]
    },
    view,
    { scene: prompt, personas: [], targetMinutes: 3 }
  )
  assert.equal(plan.scenes?.[0]?.background, 'cloud/bg_e001001')
  assert.equal(plan.scenes?.[1]?.background, 'cloud/bg_e000701')
})

test('WS stage placeInfo prefers the Wonderlands stage over MMJ stage', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1011 },
        { modelId: 1013 },
        { modelId: 1014 },
        { modelId: 1015 },
        { modelId: 1016 }
      ],
      scenes: [
        {
          id: 's1',
          placeInfo: '奇幻舞台',
          summary: '舞台演出',
          background: 'cloud/bg_b002401',
          activeCast: ['司', '笑梦']
        }
      ]
    },
    view,
    { scene: 'ws演出舞台下抠脚', personas: [], targetMinutes: 3 }
  )
  assert.equal(plan.scenes?.[0]?.background, 'cloud/bg_d000201')
})

test('unit-specific BGM from another unit is replaced in an MMJ story', () => {
  const story = {
    models: [
      { id: 1005, model: 'cloud/05minori_normal/x.model3.json' },
      { id: 1006, model: 'cloud/06haruka_normal/x.model3.json' },
      { id: 1007, model: 'cloud/07airi_normal/x.model3.json' },
      { id: 1008, model: 'cloud/08shizuku_normal/x.model3.json' }
    ],
    images: [{ id: 1, image: 'cloud/bg_b003001' }],
    snippets: [
      {
        type: 'ChangeBgm',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { file: 'cloud/bgm00065.mp3', stop: false, fadeMs: 600, volume: 1 }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '遥',
          content: '先别松懈，再听五秒。',
          modelId: 1006,
          voice: '',
          ttsText: '',
          emotion: '平静',
          ttsCaption: '',
          motion: '',
          facial: ''
        }
      }
    ]
  }
  const result = sanitizeStorySekaiBgms(story, view, { promptText: 'MMJ 深夜谈心' })
  assert.equal(result.replaced.length, 1)
  const replaced = story.snippets[0].data.file
  assert.notEqual(replaced, 'cloud/bgm00065.mp3')
  const detail = view.bgmDetailsList().find((item) => item.file === replaced)
  assert.ok(detail)
  assert.ok(
    ['通用', 'MORE MORE JUMP!'].includes(detail.unit ?? ''),
    `replacement ${replaced} (${detail.name}) unit=${detail.unit} should be generic or MMJ`
  )
})

test('trailing ChangeBgm(stop) without a following play is removed', () => {
  const dialogue = {
    title: '',
    lines: Array.from({ length: 10 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: '雫',
      content: `第${index + 1}句台词`,
      emotion: '平静'
    }))
  }
  const plan = {
    title: '',
    event: '测试结尾停曲',
    logline: '',
    outline: [],
    cast: [
      {
        modelId: 1008,
        name: '雫',
        fullName: '日野森雫',
        path: 'cloud/08shizuku_normal/x.model3.json',
        role: ''
      }
    ],
    background: 'cloud/bg_b003001',
    scenes: [
      {
        id: 's1',
        summary: '',
        background: 'cloud/bg_b003001',
        ambient: 'normal',
        transitionIn: 'black',
        activeCast: ['雫']
      }
    ]
  }
  const staging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'cloud/bg_b003001',
          activeCast: ['雫'],
          bgm: 'cloud/bgm00018.mp3'
        }
      ],
      events: [{ lineId: 'l10', bgmCut: { action: 'stop', fadeMs: 600 } }]
    },
    view,
    plan,
    dialogue
  )
  assert.ok(
    !staging.events.some((event) => event.bgmCut?.action === 'stop'),
    'ending stop should be removed so the final lines keep BGM'
  )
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
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        model: 'mock-model',
        choices: [{ message: { content: JSON.stringify(patch) } }],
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

const reviseStory = () => ({
  models: [
    {
      id: 1004,
      model: 'cloud/04shiho_normal/04shiho_normal_3.0_f_t03/04shiho_normal_3.0_f_t03.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    },
    {
      id: 1008,
      model:
        'cloud/08shizuku_normal/08shizuku_normal_3.0_f_t03/08shizuku_normal_3.0_f_t03.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    }
  ],
  images: [
    { id: 1, image: 'cloud/bg_b003001' },
    { id: 2, image: 'cloud/bg_f000601' }
  ],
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
      type: 'PlaceInfo',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { text: 'MORE MORE HOUSE' }
    },
    {
      type: 'LayoutAppear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: 1008,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
        motion: '',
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
        speaker: '雫',
        content: '我们先在这里等一等吧。',
        modelId: 1008,
        voice: '',
        ttsText: 'ここで少し待ちましょう。',
        emotion: '平静',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: []
      }
    },
    {
      type: 'ChangeBackgroundImage',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { imageId: 2 }
    },
    {
      type: 'LayoutAppear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: 1004,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 0 },
        motion: '',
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
        speaker: '志步',
        content: '姐姐，别把皮脱下来。',
        modelId: 1004,
        voice: '',
        ttsText: '姉さん、皮を脱がないで。',
        emotion: '生气',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: []
      }
    },
    {
      type: 'ChangeBackgroundImage',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { imageId: 1 }
    },
    {
      type: 'PlaceInfo',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { text: '日野森家' }
    },
    {
      type: 'Talk',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        speaker: '雫',
        content: '屋里好热，稍微透透气吧。',
        modelId: 1008,
        voice: '',
        ttsText: '部屋が暑いから、少し涼みましょう。',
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
        modelId: 1008,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
      }
    },
    {
      type: 'LayoutClear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: 1004,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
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

function sceneBackgrounds(story) {
  const imageById = new Map(story.images.map((image) => [image.id, image.image]))
  let current = ''
  const byPlace = {}
  for (const snippet of story.snippets) {
    if (snippet.type === 'ChangeBackgroundImage') {
      current = imageById.get(snippet.data.imageId) ?? ''
    } else if (snippet.type === 'PlaceInfo') {
      byPlace[snippet.data.text] = current
    }
  }
  return { byPlace, imageById }
}

async function reviseWithPatch(patch, instruction) {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm(patch)
  try {
    const settings = makeSettings(mock.baseUrl)
    const writer = new StoryWriter(
      new LlmClient(settings, new Logger({ type: 'hidden' })),
      settings,
      { get: () => view },
      new Logger({ type: 'hidden' })
    )
    const result = await writer.revise({
      story: reviseStory(),
      instruction,
      translateForTts: false
    })
    return { result, requests: mock.requests }
  } finally {
    await mock.close()
  }
}

test('revise backgroundChanges only changes the targeted scene and leaves shared image untouched', async () => {
  const { result, requests } = await reviseWithPatch(
    {
      summary: '把日野森家改成雫房间',
      backgroundChanges: [{ target: '日野森家', background: '雫的房间' }]
    },
    '日野森家改成雫房间的背景'
  )
  const { byPlace, imageById } = sceneBackgrounds(result.story)
  assert.equal(byPlace['MORE MORE HOUSE'], 'cloud/bg_b003001')
  assert.equal(byPlace['日野森家'], 'cloud/bg_b000901')
  assert.equal(imageById.get(2), 'cloud/bg_f000601')
  assert.equal(result.story.images[0].image, 'cloud/bg_b003001')
  assert.ok(
    requests.some((request) =>
      request.messages.some((message) => String(message.content).includes('当前场景与背景'))
    )
  )
})

test('legacy background patch infers target place from instruction', async () => {
  const { result } = await reviseWithPatch(
    { summary: '把日野森家改成雫房间', background: '雫的房间' },
    '日野森家改成雫房间的背景'
  )
  const { byPlace, imageById } = sceneBackgrounds(result.story)
  assert.equal(byPlace['MORE MORE HOUSE'], 'cloud/bg_b003001')
  assert.equal(byPlace['日野森家'], 'cloud/bg_b000901')
  assert.equal(imageById.get(2), 'cloud/bg_f000601')
})

const mikuStory = () => ({
  models: [
    {
      id: 1021,
      model: 'cloud/21miku_normal/21miku_normal_3.0_f_t06/21miku_normal_3.0_f_t06.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    },
    {
      id: 2398,
      model: 'cloud/26kaito_night/26kaito_night_t04/26kaito_night_t04.model3.json',
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    }
  ],
  images: [{ id: 1, image: 'cloud/bg_e000401' }],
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
        modelId: 1021,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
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
        speaker: '初音',
        content: '……欢迎，幸奏。',
        modelId: 1021,
        voice: '',
        ttsText: '……ようこそ、幸奏。',
        emotion: '平静',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: [
          {
            at: 0,
            modelId: 1021,
            motion: 'w-normal-nod01',
            facial: 'face_normal_01'
          }
        ]
      }
    },
    {
      type: 'LayoutClear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: 1021,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
      }
    },
    {
      type: 'LayoutAppear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: 2398,
        from: { side: 'Right', offset: 0 },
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
        speaker: 'KAITO',
        content: '大家都在等你。',
        modelId: 2398,
        voice: '',
        ttsText: 'みんな待ってるよ。',
        emotion: '平静',
        ttsCaption: '',
        motion: '',
        facial: '',
        actions: []
      }
    },
    {
      type: 'LayoutClear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: 2398,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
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

function collectModelIds(value, acc = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectModelIds(item, acc)
    return acc
  }
  if (!value || typeof value !== 'object') return acc
  for (const [key, item] of Object.entries(value)) {
    if (key === 'modelId' && typeof item === 'number') acc.push(item)
    else collectModelIds(item, acc)
  }
  return acc
}

async function reviseStoryWithPatch(story, patch, instruction) {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const mock = await startMockLlm(patch)
  try {
    const settings = makeSettings(mock.baseUrl)
    const writer = new StoryWriter(
      new LlmClient(settings, new Logger({ type: 'hidden' })),
      settings,
      { get: () => view },
      new Logger({ type: 'hidden' })
    )
    const result = await writer.revise({
      story,
      instruction,
      translateForTts: false
    })
    return { result, requests: mock.requests }
  } finally {
    await mock.close()
  }
}

test('revise swaps 初音未来 to 25时初音未来 across every model reference', async () => {
  const { result, requests } = await reviseStoryWithPatch(
    mikuStory(),
    { summary: '把初音未来换成25时初音未来' },
    '把初音未来换成25时初音未来'
  )
  const modelIds = result.story.models.map((entry) => entry.id)
  assert.ok(modelIds.includes(2390), 'story.models should include 21miku_night (2390)')
  assert.ok(!modelIds.includes(1021), 'old 21miku_normal should be removed')
  assert.ok(modelIds.includes(2398), 'KAITO night model should remain')
  const mikuModel = result.story.models.find((entry) => entry.id === 2390)
  assert.match(mikuModel.model, /21miku_night/)
  const refs = collectModelIds(result.story.snippets)
  assert.ok(!refs.includes(1021), 'no snippet may still reference old Miku modelId')
  assert.ok(refs.includes(2390), 'Talk/Appear/Clear/actions must reference night Miku')
  assert.ok(refs.includes(2398), 'KAITO references must be untouched')
  const mikuTalk = result.story.snippets.find(
    (snippet) => snippet.type === 'Talk' && snippet.data.speaker === '初音'
  )
  assert.equal(mikuTalk.data.modelId, 2390)
  assert.equal(mikuTalk.data.actions[0].modelId, 2390)
  assert.ok(
    result.meta.warnings.some((warning) => warning.includes('初音') && warning.includes('25时')),
    `warnings should mention the Miku outfit swap, got ${JSON.stringify(result.meta.warnings)}`
  )
  assert.ok(
    requests.some((request) =>
      request.messages.some((message) => String(message.content).includes('可选造型'))
    ),
    'revise prompt should expose available outfit variants'
  )
})

test('revise accepts explicit castChanges from the LLM patch', async () => {
  const { result } = await reviseStoryWithPatch(
    mikuStory(),
    {
      summary: '切换初音造型',
      castChanges: [{ from: '初音未来', to: '25时初音未来' }]
    },
    '把初音未来换成25时初音未来'
  )
  assert.ok(result.story.models.some((entry) => entry.id === 2390))
  assert.ok(!result.story.models.some((entry) => entry.id === 1021))
  assert.ok(collectModelIds(result.story.snippets).every((id) => id !== 1021))
})
