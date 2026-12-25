/**
 * 演出兜底守卫：表情 / 动作 / 背景三类「看起来怪」的问题必须由确定性规则拦住。
 *
 * - 笑场台词（哈哈哈 / 笑死 / 太好笑）不能挂哭脸、怒脸，也不能被当成负面语境丢掉笑脸；
 * - 轻喜剧里的玩笑式抱怨（气死人了 + 开心）与拌嘴生气（emotion=生气）要保留原表情；
 * - `face_ncsmile` 这类 Nightcord 阴间笑只在黑暗语境放行；
 * - 握拳打气（guts）与欢快/得意动作不许出现在阴沉、拆穿的台词上；
 * - 前倾/摇头/移开视线/开心/得意这些夸张动作整场占比超官方上限时换成平静动作；
 * - 剧情句里点名了谁的房间、什么餐厅时必须配对那张图，不能被泛词 + 白天优先带偏。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  hasComedicLaughterCue,
  isEerieFacialName,
  isFacialCompatibleWithLine,
  isMotionCompatibleWithLine
} from '../../out-host/host/ai/facialSemantics.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import {
  composeStory,
  normalizeDirection,
  normalizeStaging
} from '../../out-host/host/ai/staged.js'
import { validateAndFixStory } from '../../out-host/host/ai/validate.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const MODEL_PATH = 'cloud/19ena_normal/19ena_normal_3.0_f_t06/19ena_normal_3.0_f_t06.model3.json'

test('laughter lines reject crying/angry faces and keep smiles', () => {
  assert.equal(hasComedicLaughterCue('对、对不起嘛，谁让你啊呜那一下太好笑了。'), true)
  const smile = isFacialCompatibleWithLine({
    facial: 'face_smile_01',
    modelPath: MODEL_PATH,
    emotion: '伤心',
    content: '对、对不起嘛，谁让你啊呜那一下太好笑了。'
  })
  assert.equal(smile.ok, true, '笑场道歉必须允许笑脸')
  const cry = isFacialCompatibleWithLine({
    facial: 'face_cry_02',
    modelPath: MODEL_PATH,
    emotion: '伤心',
    content: '对、对不起嘛，谁让你啊呜那一下太好笑了。'
  })
  assert.equal(cry.ok, false, '笑场道歉不能挂哭脸')
  assert.equal(cry.reason, 'negative_facial_on_laughter')
})

test('mock complaints and bickering keep their own faces in a cheerful scene', () => {
  const mock = isFacialCompatibleWithLine({
    facial: 'face_smile_01',
    modelPath: MODEL_PATH,
    emotion: '开心',
    content: '气死人了，奖品橡皮一个都没拿到啦。',
    cheerfulScene: true
  })
  assert.equal(mock.ok, true, '轻喜剧里的玩笑式抱怨不算负面语境')

  const angry = isFacialCompatibleWithLine({
    facial: 'face_angry_01',
    modelPath: MODEL_PATH,
    emotion: '生气',
    content: '喂，怎么一发都没碰到啊，这枪是不是歪的。',
    cheerfulScene: true
  })
  assert.equal(angry.ok, true, '台词本身在生气时不能被换成惊讶脸')
})

test('Nightcord creepy smile is treated as an eerie face', () => {
  assert.equal(isEerieFacialName('face_ncsmile_01'), true)
  const plain = isFacialCompatibleWithLine({
    facial: 'face_ncsmile_01',
    modelPath: MODEL_PATH,
    emotion: '开心',
    content: '你看、下巴磕在肩上、正好呢☆'
  })
  assert.equal(plain.ok, false)
  assert.equal(plain.reason, 'eerie_facial_without_dark_context')
})

test('guts and cheerful motions are blocked on ominous lines', () => {
  const guts = isMotionCompatibleWithLine({
    motion: 'm-special15-guts',
    modelPath: MODEL_PATH,
    emotion: '开心',
    content: '呵呵呵。司，你安静得有点过头了呢。'
  })
  assert.equal(guts.ok, false)
  assert.equal(guts.reason, 'guts_motion_without_cheer_context')

  const cheer = isMotionCompatibleWithLine({
    motion: 'm-special15-guts',
    modelPath: MODEL_PATH,
    emotion: '开心',
    content: '一起加油！上吧！'
  })
  assert.equal(cheer.ok, true, '真正的加油句仍然可以握拳打气')

  const glad = isMotionCompatibleWithLine({
    motion: 'w-normal-glad01',
    modelPath: MODEL_PATH,
    emotion: '开心',
    content: '根本没有需要伤妆的演出。'
  })
  assert.equal(glad.ok, false)
  assert.equal(glad.reason, 'cheerful_motion_on_ominous_line')
})

function makeCapView() {
  return new CatalogView({
    models: [
      {
        id: 1,
        name: '东云绘名',
        shortName: '绘名',
        path: MODEL_PATH,
        motions: [
          'w-normal-nod01',
          'w-normal-nod02',
          'w-normal-tilthead01',
          'w-normal-tilthead02',
          'w-normal-pose01',
          'w-normal-forward01',
          'w-normal-shakehead01',
          'w-normal-lookaway01',
          'w-normal-glad01',
          'w-cute-smug01'
        ],
        facials: ['face_normal_01', 'face_smile_01'],
        defaultMotion: 'w-normal-nod01',
        defaultFacial: 'face_smile_01'
      }
    ],
    images: ['cloud/bg_a000401.webp'],
    imageDetails: [
      {
        id: 'bg_a000401',
        file: 'cloud/bg_a000401.webp',
        name: '宫益坂女子学园 教室',
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
}

test('validate caps theatrical body motions at the official share', () => {
  const view = makeCapView()
  const plan = {
    title: '占比收敛',
    event: '绘名在教室赶稿',
    logline: '一个人赶稿',
    outline: ['赶稿'],
    cast: [
      {
        modelId: 1,
        name: '绘名',
        fullName: '东云绘名',
        path: MODEL_PATH,
        role: '独白'
      }
    ],
    background: 'cloud/bg_a000401.webp',
    scenes: [
      {
        id: 's1',
        summary: '赶稿',
        background: 'cloud/bg_a000401.webp',
        activeCast: ['绘名']
      }
    ]
  }
  const lines = Array.from({ length: 20 }, (_, index) => ({
    id: `l${index + 1}`,
    speaker: '绘名',
    content: `第 ${index + 1} 句。`
  }))
  const dialogue = { title: '占比收敛', lines }
  const staging = normalizeStaging(
    {
      scenes: [
        { id: 's1', fromLineId: 'l1', background: 'cloud/bg_a000401.webp', activeCast: ['绘名'] }
      ]
    },
    view,
    plan,
    dialogue
  )
  const direction = normalizeDirection(
    {
      lines: lines.map((line) => ({
        id: line.id,
        motion: 'w-normal-forward01',
        facial: 'face_smile_01'
      }))
    },
    view,
    plan,
    dialogue
  )
  const raw = composeStory(view, plan, dialogue, direction, staging)
  const { story } = validateAndFixStory(raw, view)

  const motions = story.snippets
    .filter((snippet) => snippet.type === 'Talk')
    .flatMap((snippet) => (snippet.data.actions ?? []).map((action) => action.motion))
    .filter((motion) => typeof motion === 'string' && motion.length > 0)
  const forwardCount = motions.filter((motion) => /forward/i.test(motion)).length
  assert.ok(
    forwardCount <= Math.max(1, Math.round(0.05 * 20)),
    `前倾动作应被收敛到官方占比以内，实际 ${forwardCount}`
  )
  assert.ok(motions.length > 0, '收敛后仍应保留身体动作')
})

function makeBackgroundView() {
  const raw = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/background-names.json'), 'utf8')
  )
  const details = Object.entries(raw.backgrounds).map(([id, value]) => ({
    id,
    file: `cloud/${id}.webp`,
    name: value.name,
    description: value.description ?? '',
    aliases: value.aliases ?? [],
    tags: value.tags ?? [],
    category: value.category,
    timeOfDay: value.timeOfDay,
    indoor: value.indoor,
    source: 'cloud'
  }))
  return new CatalogView({
    models: [],
    images: details.map((detail) => detail.file),
    imageDetails: details,
    voices: [],
    bgm: [],
    bgmDetails: []
  })
}

test('named rooms and restaurants win over generic token scoring', () => {
  const view = makeBackgroundView()

  const enaRoom = view.canonicalImageEntry('绘名在房间里画画')
  assert.match(enaRoom?.name ?? '', /绘名的房间/)

  const tsukasaRoom = view.canonicalImageEntry('天马司在房间里写剧本')
  assert.match(tsukasaRoom?.name ?? '', /司的房间/)

  const kanadeRoom = view.canonicalImageEntry('奏的房间')
  assert.match(kanadeRoom?.name ?? '', /奏的房间/)

  const restaurant = view.canonicalImageEntry('快餐店吃薯条')
  assert.equal(restaurant?.name, '家庭餐厅')
})

test('school umbrella names still resolve to the classroom', () => {
  const view = makeBackgroundView()
  assert.equal(view.canonicalImage('考场'), 'cloud/bg_a000301.webp')
  assert.equal(view.canonicalImage('神山高校教室'), 'cloud/bg_a000301.webp')
})
