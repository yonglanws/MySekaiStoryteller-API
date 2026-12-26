import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Logger } from 'tslog'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import { normalizeBackground } from '../../out-host/host/ai/staged/helpers.js'
import {
  applyDialoguePolish,
  applyDirectorReviewPatches,
  normalizeDialogue,
  normalizeStaging
} from '../../out-host/host/ai/staged.js'
import {
  lintDialogueFidelity,
  reduceEllipsisOverload,
  repairDialogueAddresses
} from '../../out-host/host/ai/dialogueLinter.js'
import { cleanTtsText, sanitizeMusicNotes } from '../../out-host/host/ai/ttsText.js'
import {
  normalizeIrodoriSpeechText,
  stripIrodoriMusicNotes
} from '../../out-host/common/tts/irodori.js'
import {
  SNIPPET_DELAY_MAX_SECONDS,
  WAIT_MAX_DURATION_MS,
  normalizeSnippetDelaySeconds,
  normalizeWaitDurationMs,
  validateAndFixStory,
  waitDelayToMs
} from '../../out-host/host/ai/validate.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')
const logger = new Logger({ type: 'hidden' })

function buildView() {
  const raw = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/background-names.json'), 'utf8')
  )
  const bgMeta = raw.backgrounds ?? raw
  const imageDetails = Object.entries(bgMeta)
    .filter(([id]) => !id.startsWith('_'))
    .map(([id, meta]) => ({
      id,
      file: `cloud/${id}.webp`,
      name: meta.name,
      description: meta.description ?? '',
      aliases: meta.aliases ?? [],
      tags: meta.tags ?? [],
      category: meta.category,
      timeOfDay: meta.timeOfDay,
      indoor: meta.indoor,
      source: 'cloud'
    }))
  const models = [
    {
      id: 1,
      name: '天马司',
      shortName: '司',
      path: 'cloud/v2_13tsukasa_school01/13tsukasa.model3.json',
      motions: ['w-normal-nod01', 'w-normal-glad01', 'w-normal-default01'],
      facials: ['face_normal_01', 'face_smile_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    },
    {
      id: 2,
      name: '东云彰人',
      shortName: '彰人',
      path: 'cloud/v2_11akito_school01/11akito.model3.json',
      motions: ['w-normal-nod01', 'w-normal-default01'],
      facials: ['face_normal_01', 'face_smile_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    },
    {
      id: 3,
      name: '晓山瑞希',
      shortName: '瑞希',
      path: 'cloud/v2_20mizuki_school01/20mizuki.model3.json',
      motions: ['w-normal-nod01', 'w-normal-glad01', 'w-normal-default01'],
      facials: ['face_normal_01', 'face_smile_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    },
    {
      id: 4,
      name: '东云绘名',
      shortName: '绘名',
      path: 'cloud/v2_19ena_school01/19ena.model3.json',
      motions: ['w-normal-nod01', 'w-normal-default01'],
      facials: ['face_normal_01', 'face_smile_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    }
  ]
  const bgmDetails = [
    {
      id: 'bgm00003',
      file: 'cloud/bgm00003.mp3',
      name: '日常轻快',
      mood: '轻松日常',
      category: '日常',
      description: '校园轻松日常配乐',
      source: 'cloud'
    }
  ]
  const view = new CatalogView({
    models,
    images: imageDetails.map((detail) => detail.file),
    imageDetails,
    bgm: bgmDetails.map((detail) => detail.file),
    bgmDetails,
    se: [],
    seDetails: []
  })
  return { view, models }
}

function makeStory(models, snippets) {
  return {
    models: models.map((model) => ({
      id: model.id,
      model: model.path,
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    })),
    images: [{ id: 1, image: 'cloud/bg_a000301.webp' }],
    snippets: [
      { type: 'ChangeLayoutMode', wait: false, delay: 0, data: { mode: 'Normal' } },
      { type: 'ChangeBackgroundImage', wait: false, delay: 0, data: { imageId: 1 } },
      {
        type: 'LayoutAppear',
        wait: true,
        delay: 0,
        data: {
          modelId: 3,
          from: { side: 'Center', offset: 0 },
          to: { side: 'Center', offset: 0 },
          motion: 'w-normal-nod01',
          facial: 'face_smile_01',
          facialFirst: true,
          moveSpeed: 'Normal'
        }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '第一句。',
          modelId: 3,
          actions: [{ at: 0, modelId: 3, motion: 'w-normal-nod01', facial: 'face_smile_01' }]
        }
      },
      ...snippets,
      { type: 'BlackOut', wait: true, delay: 0, data: { duration: 600 } }
    ]
  }
}

test('Wait/delay unit protection clamps millisecond mis-fills and zeroes Wait delay', () => {
  assert.equal(normalizeWaitDurationMs(600), 600)
  assert.equal(normalizeWaitDurationMs(6), 6000, '0<duration<=10 is treated as seconds')
  assert.equal(normalizeWaitDurationMs(30000), WAIT_MAX_DURATION_MS)
  assert.equal(waitDelayToMs(700), 700, '>=20 is treated as a millisecond mis-fill')
  assert.equal(waitDelayToMs(0.7), 700)
  assert.equal(normalizeSnippetDelaySeconds(700), 0.7)
  assert.equal(normalizeSnippetDelaySeconds(99999), SNIPPET_DELAY_MAX_SECONDS)

  // P0-13: 阈值两侧连续无断崖，且在 [15, 30] 与全局都满足小步长差值上界与各自上限
  for (let x = 15; x < 30; x += 0.5) {
    assert.ok(
      Math.abs(waitDelayToMs(x + 0.5) - waitDelayToMs(x)) < 2000,
      `waitDelayToMs cliff at ${x}: ${waitDelayToMs(x)} -> ${waitDelayToMs(x + 0.5)}`
    )
  }
  for (let x = 0; x < 20000; x += 0.5) {
    const a = waitDelayToMs(x)
    const b = waitDelayToMs(x + 0.5)
    assert.ok(a >= 0 && a <= SNIPPET_DELAY_MAX_SECONDS * 1000)
    assert.ok(Math.abs(b - a) < 2000, `waitDelayToMs global cliff at ${x}: ${a} -> ${b}`)

    const wa = normalizeWaitDurationMs(x)
    const wb = normalizeWaitDurationMs(x + 0.5)
    assert.ok(wa >= 0 && wa <= WAIT_MAX_DURATION_MS)
    assert.ok(Math.abs(wb - wa) < 2000, `normalizeWaitDurationMs cliff at ${x}: ${wa} -> ${wb}`)
  }
  assert.ok(waitDelayToMs(19.99) < 20000 && waitDelayToMs(19.99) >= 14800)
  assert.ok(Math.abs(waitDelayToMs(20) - waitDelayToMs(19.99)) <= 1)
  assert.equal(normalizeWaitDurationMs(600), 600)
  assert.equal(normalizeWaitDurationMs(1200), 1200)

  const patched = applyDirectorReviewPatches(
    {
      snippets: [
        { type: 'Wait', wait: true, delay: 700, data: { duration: 600 } },
        {
          type: 'Talk',
          wait: true,
          delay: 0,
          data: { speaker: '瑞希', content: '嗯', modelId: 3 }
        }
      ]
    },
    {
      dramaticArc: '',
      emotionalContinuityAndVoice: '',
      audioAndSeDesign: '',
      stageRhythm: '',
      actingNaturalness: '',
      concreteFixes: [],
      operations: [
        { op: 'update_acting', index: 0, delay: 600 },
        { op: 'update_talk', index: 1, delay: 700, content: '嗯' },
        { op: 'update_talk', index: 1, delay: 99999 }
      ]
    }
  )
  const wait = patched.story.snippets[0]
  assert.equal(wait.delay, 0)
  assert.equal(wait.data.duration, 1900, 'existing delay 700ms + op.delay 600ms + duration 600ms')
  assert.equal(
    patched.story.snippets[1].delay,
    10,
    'non-Wait delay clamps to 10s in director review'
  )

  const inserted = applyDirectorReviewPatches(
    {
      snippets: [
        {
          type: 'Talk',
          wait: true,
          delay: 0,
          data: { speaker: '瑞希', content: '嗯', modelId: 3 }
        }
      ]
    },
    {
      dramaticArc: '',
      emotionalContinuityAndVoice: '',
      audioAndSeDesign: '',
      stageRhythm: '',
      actingNaturalness: '',
      concreteFixes: [],
      operations: [
        {
          op: 'insert_before',
          index: 0,
          snippet: { type: 'Wait', wait: true, delay: 700, data: { duration: 600 } }
        },
        {
          op: 'insert_before',
          index: 0,
          snippet: {
            type: 'Motion',
            wait: false,
            delay: 700,
            data: { modelId: 3, motion: 'w-normal-nod01' }
          }
        }
      ]
    }
  )
  const insertedWait = inserted.story.snippets.find((snippet) => snippet.type === 'Wait')
  assert.equal(insertedWait.delay, 0)
  assert.equal(insertedWait.data.duration, 1300)
  const insertedMotion = inserted.story.snippets.find((snippet) => snippet.type === 'Motion')
  assert.equal(insertedMotion.delay, 0.7)

  const { view, models } = buildView()
  const { story, warnings } = validateAndFixStory(
    makeStory(models, [
      { type: 'Wait', wait: true, delay: 600, data: { duration: 600 } },
      {
        type: 'Motion',
        wait: false,
        delay: 700,
        data: { modelId: 3, motion: 'w-normal-nod01', facial: 'face_normal_01' }
      },
      { type: 'AmbientColor', wait: false, delay: 100000, data: { mode: 'evening' } },
      { type: 'Wait', wait: true, delay: 0, data: { duration: 30000 } }
    ]),
    view,
    logger
  )
  const waits = story.snippets.filter((snippet) => snippet.type === 'Wait')
  assert.ok(waits.every((snippet) => snippet.delay === 0))
  assert.deepEqual(
    waits.map((snippet) => snippet.data.duration),
    [1200, 8000]
  )
  assert.equal(story.snippets.find((snippet) => snippet.type === 'Motion').delay, 0.7)
  assert.equal(
    story.snippets.find((snippet) => snippet.type === 'AmbientColor').delay,
    SNIPPET_DELAY_MAX_SECONDS
  )
  assert.ok(warnings.some((line) => line.includes('Wait 携带 delay=600')))
  assert.ok(warnings.some((line) => line.includes('delay=700s')))
})

test('background aliases disambiguate generic warehouse/corridor and align ambient with Telop', () => {
  const { view, models } = buildView()
  assert.equal(view.canonicalImage('走廊', '天马司 东云彰人'), 'cloud/bg_a000501.webp')
  assert.equal(view.canonicalImage('走廊'), 'cloud/bg_a000501.webp')
  assert.equal(
    normalizeBackground(view, '学校旧仓库', '天马司 东云彰人 清晨 白天'),
    'cloud/bg_a000301.webp'
  )
  assert.equal(view.canonicalImage('电视台 走廊'), 'cloud/bg_a007001.webp')
  assert.equal(view.canonicalImage('日织古装剧村 仓库'), 'cloud/bg_d002901.webp')

  const plan = {
    title: '时段校验',
    event: '校内聊天',
    logline: '',
    outline: [],
    cast: models.map((model) => ({
      modelId: model.id,
      name: model.shortName,
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'cloud/bg_a000301.webp'
  }
  const dialogue = {
    title: '时段校验',
    lines: Array.from({ length: 10 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: plan.cast[index % plan.cast.length].name,
      content: `第${index + 1}句普通台词。`
    }))
  }
  const staging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'cloud/bg_a000301.webp',
          ambient: 'night',
          telop: '第二天早上',
          activeCast: ['司', '彰人']
        },
        {
          id: 's2',
          fromLineId: 'l6',
          background: 'cloud/bg_a000501.webp',
          ambient: 'normal',
          telop: '夜晚',
          activeCast: ['司', '彰人']
        }
      ],
      events: []
    },
    view,
    plan,
    dialogue
  )
  assert.equal(staging.scenes[0].ambient, 'normal', 'Telop 早上 overrides ambient night')
  assert.equal(staging.scenes[1].ambient, 'night', 'Telop 夜晚 overrides ambient normal')

  const validated = validateAndFixStory(
    makeStory(models, [
      { type: 'Telop', wait: false, delay: 0, data: { content: '第二天早上' } },
      { type: 'AmbientColor', wait: false, delay: 0, data: { mode: 'night' } },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: { speaker: '瑞希', content: '第二句。', modelId: 3 }
      }
    ]),
    view,
    logger
  )
  assert.equal(
    validated.story.snippets.find((snippet) => snippet.type === 'AmbientColor').data.mode,
    'normal'
  )
})

test('dialogue linter repairs address suffixes, detects non-cast calls and adjacent repeats', () => {
  const cast = [
    { modelId: 2, name: '杏', fullName: '白石杏', path: '', role: '' },
    { modelId: 1, name: '司', fullName: '天马司', path: '', role: '' }
  ]
  const planSameShort = {
    cast,
    pairwiseAddress: [{ from: '杏', to: '司', zh: '司' }]
  }
  const sameShort = {
    title: '称呼',
    lines: [{ id: 'l1', speaker: '杏', content: '司君，早啊。' }]
  }
  assert.ok(
    lintDialogueFidelity(sameShort, planSameShort).issues.some(
      (issue) => issue.code === 'address_mismatch' && issue.lineId === 'l1'
    )
  )
  assert.equal(repairDialogueAddresses(sameShort, planSameShort), 1)
  assert.equal(sameShort.lines[0].content, '司，早啊。')

  const planHonorific = {
    cast,
    pairwiseAddress: [{ from: '杏', to: '司', zh: '天马学长' }]
  }
  const mixed = {
    title: '称呼',
    lines: [{ id: 'l1', speaker: '杏', content: '天马学长，司君也来吗？' }]
  }
  assert.ok(
    lintDialogueFidelity(mixed, planHonorific).issues.some(
      (issue) => issue.code === 'address_mismatch' && issue.lineId === 'l1'
    ),
    'same line containing correct zh must still flag 司君'
  )
  assert.equal(repairDialogueAddresses(mixed, planHonorific), 1)
  assert.equal(mixed.lines[0].content.includes('司君'), false)

  const planNonCast = {
    cast: [
      { modelId: 2, name: '彰人', fullName: '东云彰人', path: '', role: '' },
      { modelId: 3, name: '杏', fullName: '白石杏', path: '', role: '' }
    ]
  }
  const nonCastReport = lintDialogueFidelity(
    {
      title: '串角',
      lines: [
        { id: 'l1', speaker: '彰人', content: '喂，绘名，你举着手机干嘛？别拍我。' },
        { id: 'l2', speaker: '杏', content: '我听说绘名最近很忙。' }
      ]
    },
    planNonCast
  )
  const nonCastIssues = nonCastReport.issues.filter((issue) => issue.code === 'non_cast_character')
  assert.equal(nonCastIssues.length, 1)
  assert.equal(nonCastIssues[0].lineId, 'l1')
  assert.equal(nonCastIssues[0].severity, 'high')

  const repeatReport = lintDialogueFidelity({
    title: '复读',
    lines: [
      { id: 'l1', speaker: '瑞希', content: '九个章。所以，你常来。而且还差一个。' },
      { id: 'l2', speaker: '瑞希', content: '所以，你常来。而且还差一个。' }
    ]
  })
  const repeat = repeatReport.issues.find((issue) => issue.code === 'adjacent_repeat')
  assert.ok(repeat)
  assert.equal(repeat.lineId, 'l2')
  assert.equal(repeat.severity, 'high')
})

test('ellipsis overload linter closes the loop via deterministic reduction', () => {
  const dialogue = {
    title: '省略号',
    lines: Array.from({ length: 10 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: index % 2 === 0 ? '瑞希' : '绘名',
      content: `……第${index + 1}句台词。`
    }))
  }
  const before = lintDialogueFidelity(dialogue)
  assert.ok(before.issues.some((issue) => issue.code === 'ellipsis_overload'))
  const reduced = reduceEllipsisOverload(dialogue)
  assert.ok(reduced > 0)
  const leading = dialogue.lines.filter((line) => /^[「『“"']?…/.test(line.content.trim()))
  const any = dialogue.lines.filter((line) => /…/.test(line.content))
  assert.ok(leading.length / dialogue.lines.length <= 0.2)
  assert.ok(any.length / dialogue.lines.length <= 0.4)
  assert.equal(
    lintDialogueFidelity(dialogue).issues.some((issue) => issue.code === 'ellipsis_overload'),
    false
  )
})

test('music note symbols are sanitized in dialogue, ttsText and Irodori payloads', () => {
  assert.equal(sanitizeMusicNotes('唱首歌吧♪', '瑞希'), '唱首歌吧🎵')
  assert.equal(sanitizeMusicNotes('唱首歌吧♪', '奏'), '唱首歌吧')
  assert.equal(sanitizeMusicNotes('好开心♪', '瑞希'), '好开心')
  assert.equal(cleanTtsText('♪'), '')
  assert.equal(stripIrodoriMusicNotes('♪歌うよ♪'), '歌うよ')
  assert.equal(normalizeIrodoriSpeechText('♪歌うよ♪').text, '歌うよ')

  const plan = {
    cast: [
      { modelId: 3, name: '瑞希', fullName: '晓山瑞希', path: '', role: '' },
      { modelId: 4, name: '绘名', fullName: '东云绘名', path: '', role: '' }
    ],
    pairwiseAddress: []
  }
  const dialogue = normalizeDialogue(
    {
      turns: [
        { speaker: '瑞希', lines: ['好开心♪'] },
        { speaker: '绘名', lines: ['嗯。'] }
      ]
    },
    plan
  )
  assert.equal(dialogue.lines[0].content, '好开心')
  const polished = applyDialoguePolish(
    dialogue,
    { replacements: [{ id: 'l1', content: '唱首歌吧♪' }] },
    new Set(['l1'])
  )
  assert.equal(polished.lines[0].content, '唱首歌吧🎵')
})

test('validate drops conflicting Now Motion after delayed Motion and Motion before immediate Talk action', () => {
  const { view, models } = buildView()
  const conflict = validateAndFixStory(
    makeStory(models, [
      {
        type: 'Motion',
        wait: true,
        delay: 0.25,
        data: { modelId: 3, motion: 'w-normal-nod01', facial: 'face_normal_01' }
      },
      {
        type: 'Motion',
        wait: false,
        delay: 0,
        data: { modelId: 3, motion: 'w-normal-glad01' }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: { speaker: '瑞希', content: '第二句。', modelId: 3 }
      }
    ]),
    view,
    logger
  )
  const conflictMotions = conflict.story.snippets.filter((snippet) => snippet.type === 'Motion')
  assert.equal(conflictMotions.length, 1)
  assert.equal(conflictMotions[0].data.motion, 'w-normal-nod01')
  assert.equal(conflictMotions[0].wait, true)

  const immediateTalk = validateAndFixStory(
    makeStory(models, [
      {
        type: 'Motion',
        wait: true,
        delay: 0.25,
        data: { modelId: 3, motion: 'w-normal-nod01' }
      },
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '马上接动作。',
          modelId: 3,
          actions: [{ at: 0, modelId: 3, motion: 'w-normal-glad01', facial: 'face_smile_01' }]
        }
      }
    ]),
    view,
    logger
  )
  assert.equal(
    immediateTalk.story.snippets.filter((snippet) => snippet.type === 'Motion').length,
    0,
    'wait-true Motion immediately overwritten by same-model Talk action is removed'
  )
})

test('staging limits multi-cast stageGroup churn and recovers after BGM stop gaps', () => {
  const { view, models } = buildView()
  const plan = {
    title: '群像',
    event: '四人在教室讨论演出',
    logline: '',
    outline: [],
    cast: models.map((model) => ({
      modelId: model.id,
      name: model.shortName,
      fullName: model.name,
      path: model.path,
      role: ''
    })),
    background: 'cloud/bg_a000301.webp'
  }
  const dialogue = {
    title: '群像',
    lines: Array.from({ length: 24 }, (_, index) => ({
      id: `l${index + 1}`,
      speaker: plan.cast[index % plan.cast.length].name,
      content: `第${index + 1}句群像对话。`,
      emotion: '平静'
    }))
  }
  const names = plan.cast.map((member) => member.name)
  const staging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'cloud/bg_a000301.webp',
          ambient: 'normal',
          activeCast: names.slice(0, 2),
          bgm: 'cloud/bgm00003.mp3'
        }
      ],
      events: [
        { lineId: 'l4', bgmCut: { action: 'stop', fadeMs: 600 } },
        ...dialogue.lines.map((line, index) => ({
          lineId: line.id,
          stageGroup: {
            activeCast: index % 2 === 0 ? [names[0], names[1]] : [names[2], names[3]]
          }
        }))
      ]
    },
    view,
    plan,
    dialogue
  )
  const groupEvents = staging.events.filter((event) => event.stageGroup)
  assert.ok(
    groupEvents.length <= 8,
    `stageGroup changes should be capped, got ${groupEvents.length}`
  )
  for (let i = 1; i < groupEvents.length; i++) {
    assert.ok(
      groupEvents[i].lineIndex - groupEvents[i - 1].lineIndex >= 3,
      'multi-cast stageGroup changes keep at least 3 lines of stickiness'
    )
  }
  const stopIndex = staging.events.find(
    (event) => event.bgmCut?.action === 'stop' && event.lineIndex === 3
  )?.lineIndex
  assert.equal(stopIndex, 3)
  const recovery = staging.events.find(
    (event) => event.bgmCut?.action === 'play' && event.lineIndex > stopIndex
  )
  assert.ok(recovery, 'BGM must resume within 2 dry lines after stop')
  assert.ok(recovery.lineIndex <= stopIndex + 3)
  assert.equal(recovery.bgmCut.file, 'cloud/bgm00003.mp3')
})
