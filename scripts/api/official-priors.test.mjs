/**
 * 官方剧情统计先验：动作/表情候选清单要按官方最新剧情的真实占比排序。
 *
 * 语料统计（pjsk.moe 全量剧本，事件 190+ 加权）显示：歪头/倾听约占身体动作的
 * 一半，点头与摆姿各约七分之一；微笑约占表情的三分之一，惊讶约八分之一。
 * 生成端的候选清单必须让模型看得到这些主力词族的足够变体，而不是只给两个
 * 点头、两个歪头，还把 pose 挤出 34 个名额。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import {
  OFFICIAL_EPISODE_AVERAGES,
  OFFICIAL_FACIAL_FAMILY_SHARE,
  OFFICIAL_FACIAL_PROMPT_KINDS,
  OFFICIAL_MOTION_FAMILY_SHARE,
  OFFICIAL_MOTION_PROMPT_KINDS,
  officialFacialWeight,
  officialMotionWeight
} from '../../out-host/host/ai/officialPriors.js'

function makeModel(motions, facials) {
  return {
    id: 1,
    name: '天马司',
    shortName: '司',
    path: 'cloud/v2_13tsukasa_casual/v2_13_tsukasa_casual_t11/v2_13_tsukasa_casual_t11.model3.json',
    motions,
    facials,
    defaultMotion: 'm-normal-default01',
    defaultFacial: 'face_normal_01'
  }
}

function makeView(model) {
  return new CatalogView({
    models: [model],
    images: [],
    imageDetails: [],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
}

const NEW_STYLE_MOTIONS = [
  'm-normal13-tilthead',
  'm-normal14-tilthead',
  'm-proud07-tilthead',
  'm-cool08-tilthead',
  'm-adult05-tilthead',
  'm-proud11-tilthead',
  'm-adult06-tilthead',
  'm-proud12-tilthead',
  'm-adult18-tilthead',
  'm-normal-tilthead01',
  'm-normal-tilthead02',
  'm-normal13-nod',
  'm-normal14-nod',
  'm-adult06-nod',
  'm-normal-nod01',
  'm-normal-nod02',
  'm-normal-nod03',
  'm-normal13-pose',
  'm-normal14-pose',
  'm-normal-pose01',
  'm-normal-pose02',
  'm-normal13-sigh',
  'm-normal14-sigh',
  'm-normal-forward01',
  'm-normal-lookdown01',
  'm-cool-trouble01',
  'm-normal-shakehead01',
  'm-cool-think01',
  'm-cool-blushed01',
  'm-cute-glad05',
  'm-proud11-surprise',
  'm-normal-angry01',
  'm-cool-posenod01',
  'm-normal-smug01',
  'm-adult06-wink',
  'm-normal-relief01',
  'm-normal-lookaway01',
  'm-normal-greeting01',
  'm-normal-default01'
]

const FACIALS = [
  'face_smile_01',
  'face_smile_02',
  'face_smile_03',
  'face_smile_04',
  'face_smile_05',
  'face_smile_06',
  'face_smallmouth_01',
  'face_surprise_01',
  'face_surprise_02',
  'face_serious_01',
  'face_serious_02',
  'face_sad_01',
  'face_sad_02',
  'face_cry_01',
  'face_cry_02',
  'face_closeeye_01',
  'face_closeeye_02',
  'face_angry_01',
  'face_normal_01',
  'face_trouble_01',
  'face_trouble_02',
  'face_notice_01',
  'face_sharp_01'
]

test('official priors cover the dominant motion/facial families', () => {
  assert.ok(OFFICIAL_MOTION_FAMILY_SHARE.tilthead > 40)
  assert.ok(OFFICIAL_MOTION_FAMILY_SHARE.nod > 10)
  assert.ok(OFFICIAL_MOTION_FAMILY_SHARE.pose > 10)
  assert.ok(OFFICIAL_FACIAL_FAMILY_SHARE.face_smile > 30)
  assert.ok(OFFICIAL_FACIAL_FAMILY_SHARE.face_surprise > 10)
  assert.ok(officialMotionWeight('m-proud11-tilthead') > 0)
  assert.equal(officialMotionWeight('m-normal-tilthead01'), 0)
  assert.ok(officialFacialWeight('face_smile_01') > officialFacialWeight('face_smile_09'))
})

test('promptMotions gives the official workhorse families enough variants', () => {
  const view = makeView(makeModel(NEW_STYLE_MOTIONS, FACIALS))
  const motions = view.promptMotions(view.modelById(1))

  assert.ok(motions.length <= 34)
  assert.ok(motions.includes('m-proud11-tilthead'))
  assert.ok(motions.includes('m-normal13-tilthead'))
  assert.ok(motions.includes('m-normal13-pose') || motions.includes('m-normal-pose01'))
  assert.ok(motions.includes('m-normal13-nod') || motions.includes('m-normal-nod01'))

  const tilthead = motions.filter(
    (name) => name.endsWith('-tilthead') || name.includes('-tilthead')
  )
  const pose = motions.filter((name) => name.endsWith('-pose'))
  assert.ok(tilthead.length >= 6, `expected >=6 tilthead candidates, got ${tilthead.length}`)
  assert.ok(pose.length >= 2, `expected >=2 pose candidates, got ${pose.length}`)
  assert.ok(tilthead.length > pose.length, 'tilthead must outnumber pose candidates')
})

test('promptFacials keeps smile workhorses, smallmouth and two cry variants', () => {
  const view = makeView(makeModel(NEW_STYLE_MOTIONS, FACIALS))
  const facials = view.promptFacials(view.modelById(1))

  assert.ok(facials.length <= 32)
  assert.equal(facials[0], 'face_smile_01')
  assert.ok(facials.includes('face_smallmouth_01'))
  assert.ok(facials.includes('face_cry_01') && facials.includes('face_cry_02'))
  assert.ok(facials.includes('face_surprise_01'))
  assert.ok(facials.filter((name) => name.startsWith('face_smile_')).length >= 5)
})

test('official priors keep talk-level motion coverage near three quarters', () => {
  // 这是生成端动作密度的核心校准：TalkData.Motions 覆盖 75.3% 的台词，
  // 不是旧版误读的「只有三成」；入场动作只占 LayoutAppear 的 26.6%。
  assert.ok(OFFICIAL_EPISODE_AVERAGES.talkMotionShare >= 70)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.talkMotionShare <= 85)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.talkFacialShare >= 70)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.talkFacialShare <= 85)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.appearMotionShare >= 20)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.appearMotionShare <= 35)
  assert.ok(OFFICIAL_EPISODE_AVERAGES.standaloneMotionCues > OFFICIAL_EPISODE_AVERAGES.talks * 0.4)
})

test('official slot tables cover every curated family with a positive count', () => {
  const motionKinds = new Set(OFFICIAL_MOTION_PROMPT_KINDS.map(([kind]) => kind))
  for (const kind of [
    'tilthead',
    'nod',
    'pose',
    'relief',
    'forward',
    'lookdown',
    'trouble',
    'sad',
    'sigh',
    'shakehead',
    'think',
    'lookaway',
    'blushed',
    'shy',
    'glad',
    'surprise',
    'angry',
    'posenod',
    'posetilthead',
    'greeting',
    'smug',
    'wink'
  ]) {
    assert.ok(motionKinds.has(kind), `missing motion family ${kind}`)
  }
  const facialKinds = new Set(OFFICIAL_FACIAL_PROMPT_KINDS.map(([kind]) => kind))
  for (const kind of [
    'face_smile',
    'face_surprise',
    'face_smallmouth',
    'face_serious',
    'face_sad',
    'face_trouble',
    'face_closeeye',
    'face_angry',
    'face_normal',
    'face_cry',
    'face_worry',
    'face_shy'
  ]) {
    assert.ok(facialKinds.has(kind), `missing facial family ${kind}`)
  }
})
