/**
 * 2026-12-25 线上「选错人 + 资源选不到」真实案例回归：
 * - 空无世界 / 空白世界 / 25 简称等 SEKAI 与团别名识别，团版歌姬不再拿原皮或路人 NPC sub_diva 凑数；
 * - 罗马缩写（mzk/mfy/knd/ena/tks）、错字译名（埃琳娜/蕾贝卡/斯雷德）、谦叔；
 * - 「新宿」的「新」不误判远野新；「聊到了/回想起流歌」只提及不拉上台；「歌姬」指虚拟歌手不指 NPC；
 * - 单句点单「宵崎奏说：…」只留奏 1 人；5 人点名不被「五人出道」扩进杏/心羽；10 人点名不被 8 人上限截断；
 * - 逐场景背景锁（WEEKEND GARAGE + 街头的sekai）、学校严格优先（神高天台不去宫女天台）、不锁到「自家世界」的房间；
 * - Live2D 练习服不被「放学」抢成校服、团服统一「团体队服」、团版歌姬按显式 SEKAI 而非队友团投票；
 * - BGM 用户点曲豁免跨团/SEKAI 守卫、「不要 BGM」真静音；
 * - revise「live那段的背景改成VBS的livehouse背景（就是我引用的这个）」确定性兜底只改目标段。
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
import { loadPersonas } from '../../out-host/host/ai/personas.js'
import { fallbackCastPlan, normalizeCastPlan } from '../../out-host/host/ai/staged/cast.js'
import { isSingleLineRequest } from '../../out-host/host/ai/staged/helpers.js'
import { normalizeStaging } from '../../out-host/host/ai/staged/staging.js'
import { composeStory } from '../../out-host/host/ai/staged/composer.js'
import { fallbackDirection } from '../../out-host/host/ai/staged/direction.js'
import { findUserRequestedBgm, sanitizeStorySekaiBgms } from '../../out-host/host/ai/bgmGuard.js'
import { StoryWriter } from '../../out-host/host/ai/storyWriter.js'
import { parseBackgroundRevisionInstruction } from '../../out-host/host/ai/storyWriter.js'
import { vsUnitKeyOf, modelUnitKey } from '../../out-host/host/ai/castIntent.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

function buildFullView() {
  const bgDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/background-names.json'), 'utf8')
  ).backgrounds
  const bgmDoc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/bgm-semantics.json'), 'utf8')
  ).tracks
  const modelMeta = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src/host/assets/model-metadata.json'), 'utf8')
  ).models

  const models = []
  let seq = 2000
  const sortedMeta = Object.entries(modelMeta).sort((a, b) => {
    const ca = a[1].characterId ?? 999
    const cb = b[1].characterId ?? 999
    return ca - cb || a[0].localeCompare(b[0])
  })
  for (const [cloudId, meta] of sortedMeta) {
    seq += 1
    const numericId =
      typeof meta.characterId === 'number' && meta.isDefault ? 1000 + meta.characterId : seq
    models.push({
      id: numericId,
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
      aliases: meta.aliases ?? [],
      motions: ['w-normal-nod01'],
      facials: ['face_normal_01'],
      defaultMotion: 'w-normal-nod01',
      defaultFacial: 'face_normal_01'
    })
  }
  const imageDetails = Object.entries(bgDoc).map(([id, m]) => ({
    id,
    file: `cloud/${id}`,
    name: m.name,
    aliases: m.aliases ?? [],
    description: m.name,
    category: m.category,
    timeOfDay: m.timeOfDay,
    indoor: m.indoor,
    tags: m.tags ?? [],
    source: 'cloud'
  }))
  const bgmDetails = Object.entries(bgmDoc).map(([id, m]) => ({
    id,
    file: `cloud/${id}.mp3`,
    name: m.name,
    description: m.description ?? '',
    mood: m.mood,
    tempo: m.tempo,
    category: m.category,
    unit: m.unit,
    tags: m.tags ?? [],
    source: 'cloud'
  }))
  return new CatalogView({
    models,
    images: imageDetails.map((d) => d.file),
    imageDetails,
    bgm: bgmDetails.map((d) => d.file),
    bgmDetails,
    voices: []
  })
}

const view = buildFullView()
const personas = loadPersonas({
  personaDirs: [path.join(REPO_ROOT, 'personas')],
  personas: []
})

// 故意跑偏的 LLM 输出：含路人 NPC「歌姬」、跨团角色，scenes 只给 1 幕且背景乱填
function driftRaw() {
  const byCloud = (c) => view.models.find((m) => m.cloudId === c)?.id
  return {
    title: '跑偏稿',
    event: '跑偏事件',
    logline: '跑偏梗概',
    cast: [
      { modelId: byCloud('sub_diva'), name: '歌姬' },
      { modelId: byCloud('05minori_normal'), name: '实乃理' },
      { modelId: byCloud('11akito_normal'), name: '彰人' },
      { modelId: byCloud('15nene_normal'), name: '宁宁' }
    ],
    background: 'cloud/bg_a000301',
    scenes: [
      {
        id: 's1',
        summary: '模型乱写的一幕',
        placeInfo: '神山高校 三年一班',
        background: 'cloud/bg_a000301',
        activeCast: ['实乃理', '彰人']
      }
    ]
  }
}

function castCloudIds(plan) {
  return plan.cast.map((m) => view.modelById(m.modelId)?.cloudId)
}
function castNames(plan) {
  return plan.cast.map((m) => m.name)
}
function opts(scene, targetMinutes = 2.5) {
  return { scene, personas, targetMinutes }
}

test('「空无世界」稳定选出 25 时四人 + 团版虚拟歌姬，零路人歌姬 NPC、零原皮 VS，且锁定无人世界背景', () => {
  const plan = normalizeCastPlan(driftRaw(), view, opts('空无世界'))
  const clouds = castCloudIds(plan)
  for (const c of ['17kanade_normal', '18mafuyu_normal', '19ena_normal', '20mizuki_normal']) {
    assert.ok(clouds.includes(c), `25 时成员 ${c} 必须在场，实际：${clouds.join(',')}`)
  }
  assert.ok(clouds.includes('21miku_night'), '25 时 Miku 应是无人世界团版 21miku_night')
  assert.ok(!clouds.includes('sub_diva'), '不能把路人 NPC sub_diva 当虚拟歌姬')
  assert.ok(
    !clouds.some((c) => /^\d{2}(miku|rin|len|luka|meiko|kaito)_normal$/.test(c)),
    'SEKAI 群像歌姬不穿原皮 _normal'
  )
  const bgName = view.canonicalImageEntry(plan.background)?.name
  assert.equal(
    plan.scenes[0].background && view.canonicalImageEntry(plan.scenes[0].background)?.category,
    'SEKAI世界'
  )
  assert.ok(bgName?.includes('无人'), `背景应是无人世界，实际 ${bgName}`)

  const fb = fallbackCastPlan(view, opts('空无世界'))
  assert.deepEqual(castCloudIds(fb), clouds, 'fallbackCastPlan 与正常路径选角一致')
})

test('「空白世界 + mzk mfy knd ena KAITO 初音未来」六个角色全到、队服/团版正确，不删人', () => {
  const prompt =
    '背景是在空白世界，出场角色mzk mfy knd ena KAITO 初音未来（这个初音未来是空白世界的初音未来）瑞希想最近冬天了，穿队服会不会很冷啊'
  const plan = normalizeCastPlan({ cast: [{ modelId: 1005 }] }, view, opts(prompt))
  const names = castNames(plan).sort()
  assert.deepEqual(names, ['KAITO', '初音', '奏', '真冬', '瑞希', '绘名'].sort())
  const clouds = castCloudIds(plan)
  assert.ok(clouds.includes('21miku_night') && clouds.includes('26kaito_night'))
  for (const humanUnit of ['17kanade_unit', '18mafuyu_unit', '19ena_unit', '20mizuki_unit']) {
    assert.ok(clouds.includes(humanUnit), `${humanUnit} 应被选中，实际 ${clouds.join(',')}`)
  }
  assert.equal(view.canonicalImageEntry(plan.scenes[0].background)?.category, 'SEKAI世界')
})

test('「新宿」不误拉远野新；25 时群像只来 25 时成员', () => {
  const prompt =
    '今天是12月24日，瑞希带着25时的大家看《咒术回战》，并且对大家说：时间很快来到12月24日\n茈发动前的41秒内，新宿再次响起了五条悟的吟唱'
  const plan = normalizeCastPlan(driftRaw(), view, opts(prompt))
  const names = castNames(plan).sort()
  assert.deepEqual(names, ['奏', '绘名', '瑞希', '真冬'].sort())
  assert.ok(!cloudsHasSub(plan, 'sub_arata'))
})

function cloudsHasSub(plan, cloudPrefix) {
  return plan.cast.some((m) => (view.modelById(m.modelId)?.cloudId ?? '').startsWith(cloudPrefix))
}

test('五人名单 + 「五人一起出道」不混入杏/心羽；罗马缩写 ena 和 mzk 精确识别', () => {
  const p1 =
    '青柳冬弥说自己是喜羊羊，桃井爱莉说自己是美羊羊，天马司说自己是懒羊羊，东云彰人说自己是沸羊羊，望月穗波说自己是暖羊羊，然后五人一起出道成为sheep sheep jump'
  const plan1 = normalizeCastPlan(driftRaw(), view, opts(p1))
  assert.deepEqual(castNames(plan1).sort(), ['司', '冬弥', '爱莉', '彰人', '穗波'].sort())

  const plan2 = normalizeCastPlan(driftRaw(), view, opts('ena和mzk吃薯条'))
  assert.deepEqual(castNames(plan2), ['绘名', '瑞希'])
})

test('单句点单「宵崎奏说：…」与独白只保留 1 人', () => {
  const p = '宵崎奏说：没关系，我在这里'
  assert.equal(isSingleLineRequest(p), true)
  const plan = normalizeCastPlan(driftRaw(), view, opts(p))
  assert.deepEqual(castNames(plan), ['奏'])
  assert.equal(plan.understanding?.singleLineRequest, true)

  const mono = normalizeCastPlan(
    driftRaw(),
    view,
    opts('阴向天马司独白，背景神高天台，眼睛无高光，主要以孤独为主')
  )
  assert.deepEqual(castNames(mono), ['司'])
  assert.equal(view.canonicalImageEntry(mono.scenes[0].background)?.name, '神山高校 天台')
})

test('放学后天台点名 2 人：严格 2 人且锁神山高校天台（不去宫益坂天台/校舍外景）', () => {
  const plan = normalizeCastPlan(
    driftRaw(),
    view,
    opts('放学后的天台白石杏和小豆泽心羽聊起喜欢的食物')
  )
  assert.deepEqual(castNames(plan), ['杏', '心羽'])
  const bgEntry = view.canonicalImageEntry(plan.scenes[0].background)
  assert.equal(bgEntry?.name, '神山高校 天台')
})

test('只被聊起/回想起的流歌不进演员表；涩谷街头购物不被「自家世界」锁进穗波房间', () => {
  const p =
    '涩谷街头，心羽和雫还有望月穗波在买东西的时候碰到了真冬和类。在聊天的时候，顺便聊到了自家世界里的流歌。几人回想起了自家流歌'
  const plan = normalizeCastPlan(driftRaw(), view, opts(p))
  assert.deepEqual(castNames(plan).sort(), ['心羽', '雫', '穗波', '类', '真冬'].sort())
  const bgEntry = view.canonicalImageEntry(plan.scenes[0].background)
  assert.notEqual(bgEntry?.name, '穗波的房间')
  assert.ok(
    bgEntry?.category === '涩谷街景' || /十字路口|涩谷|街头/.test(bgEntry?.name ?? ''),
    `应落在涩谷街头街景，实际 ${bgEntry?.name}`
  )
})

test('「歌姬」理解为虚拟歌手而非 sub_diva NPC，团版歌姬穿对应团 SEKAI 造型', () => {
  const plan = normalizeCastPlan(driftRaw(), view, opts('写篇Ln所有成员包括歌姬说圣诞快乐'))
  const clouds = castCloudIds(plan)
  assert.ok(!clouds.includes('sub_diva'))
  for (const h of ['01ichika_normal', '02saki_normal', '03honami_normal', '04shiho_normal']) {
    assert.ok(clouds.includes(h))
  }
  for (const m of plan.cast) {
    const cm = view.modelById(m.modelId)
    if (cm.characterId >= 21) {
      assert.equal(vsUnitKeyOf(cm), 'Leo/need', `${cm.cloudId} 应为 LN 教室世界团版`)
    }
  }
})

test('五团接力圣诞提示词不被 8 人/4 幕上限截断，按团序补齐五幕各自背景', () => {
  const prompt =
    '写篇先是雷欧尼所有成员包括歌姬说圣诞快乐，然后 MMJ所有成员包括歌姬说圣诞快乐，还有 VBS所有成员包括歌姬说圣诞快乐，WS所有成员包括歌姬说圣诞快乐，25所有成员包括歌姬说圣诞快乐'
  // 模拟截断 JSON 回收后只剩残缺 scenes 的情况：LLM cast 里混进路人歌姬
  const raw = driftRaw()
  raw.scenes = []
  const plan = normalizeCastPlan(raw, view, opts(prompt, 3))
  assert.ok(!castCloudIds(plan).includes('sub_diva'))
  // 5 团 × 4 人类 = 20 人类全齐
  const humans = plan.cast.filter((m) => (view.modelById(m.modelId)?.characterId ?? 99) <= 20)
  assert.equal(humans.length, 20, `应有 20 名人类成员，实际 ${humans.length}`)
  assert.equal(plan.scenes.length, 5)
  const bgNames = plan.scenes.map((s) => view.canonicalImageEntry(s.background)?.name)
  assert.deepEqual(bgNames, [
    '教室「世界」',
    '舞台「世界」',
    '街头「世界」',
    '奇幻乐园「世界」',
    '无人「世界」'
  ])
})

test('「25时全部成员包括虚拟歌姬穿的是后期队服 + 十人点名」10 人全保留，服装统一标准队服', () => {
  const prompt =
    '圣诞节的祝福，25时全部成员包括虚拟歌姬穿的是后期队服，空白世界的衣服（角色都要出现：晓山瑞希 东云绘名 宵崎奏 朝比奈真冬 KAITO MEIKO 镜音连 镜音铃 初音未来 巡音流歌），给屏幕前的观众们祝福啊，祝福是出现在最后的，前面全是小日常∥不能太暧昧'
  const plan = normalizeCastPlan(driftRaw(), view, opts(prompt, 3))
  assert.equal(plan.cast.length, 10)
  const clouds = castCloudIds(plan)
  for (const c of [
    '17kanade_unit',
    '18mafuyu_unit',
    '19ena_unit',
    '20mizuki_unit',
    '21miku_night',
    '22rin_night',
    '23len_night',
    '24luka_night',
    '25meiko_night',
    '26kaito_night'
  ]) {
    assert.ok(clouds.includes(c), `缺少 ${c}，实际 ${clouds.join(',')}`)
  }
  assert.ok(!clouds.includes('sub_diva'))
})

test('跨团职业互换（ws和mmj）与 vbs四人+配角提示词选对人', () => {
  const swap = normalizeCastPlan(driftRaw(), view, opts('假如ws和mmj职业身份互换？'))
  const units = new Set(swap.cast.map((m) => modelUnitKey(view.modelById(m.modelId))))
  assert.deepEqual([...units].sort(), ['MORE MORE JUMP!', 'Wonderlands x Showtime'].sort())
  assert.equal(swap.cast.length, 8)

  const vbsPrompt =
    'vbs四人现在已经在日本了，通过illys两姐妹（埃琳娜和蕾贝卡）得知美国也有伪人，就连在美国认识的双胞胎Embers（塞德里克和斯雷德）都变成伪人。谦叔的咖啡店（要求背景是WEEKEND GARAGE）'
  const vbs = normalizeCastPlan(driftRaw(), view, opts(vbsPrompt))
  const names = castNames(vbs)
  for (const expected of [
    '心羽',
    '杏',
    '彰人',
    '冬弥',
    '艾琳娜',
    '丽贝卡',
    '塞德里克',
    '斯莱德',
    '谦'
  ]) {
    assert.ok(names.includes(expected), `缺少 ${expected}，实际 ${names.join('、')}`)
  }
})

test('逐场景背景指令锁：WEEKEND GARAGE 与街头「世界」各归其幕，staging/composer 不改写用户背景', () => {
  const prompt =
    'vbs四人商量完，当天晚上所有人睡在谦叔的咖啡店（要求背景是WEEKEND GARAGE）里，后来不想让人知道就去sekai（要求背景是街头的sekai）'
  assert.equal(view.explicitBackgroundLock(prompt), null, '两个不同背景不应整场硬锁成一张图')
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: view.models.find((m) => m.cloudId === '09kohane_normal').id, name: '心羽' },
        { modelId: view.models.find((m) => m.cloudId === '10an_normal').id, name: '杏' }
      ],
      scenes: [
        {
          id: 's1',
          summary: '在咖啡店过夜',
          placeInfo: '谦叔的咖啡店',
          background: 'cloud/bg_a000301',
          activeCast: ['心羽', '杏']
        },
        {
          id: 's2',
          summary: '去 SEKAI 说悄悄话',
          placeInfo: '秘密地点',
          background: 'cloud/bg_a000301',
          activeCast: ['心羽', '杏']
        }
      ]
    },
    view,
    opts(prompt)
  )
  const bgNames = plan.scenes.map((s) => view.canonicalImageEntry(s.background)?.name)
  assert.ok(
    bgNames.some((n) => n?.includes('WEEKEND GARAGE')),
    `应有 WEEKEND GARAGE 场景：${bgNames}`
  )
  assert.ok(
    bgNames.includes('街头「世界」'),
    `街头 SEKAI 幕应精确落到「街头「世界」」而非 crase cafe：${bgNames}`
  )

  // staging LLM 故意全部填别的背景：锁定背景仍必须原样保留
  const lines = plan.cast.flatMap((c, i) => [
    { id: `l${i * 2 + 1}`, speaker: c.name, content: '第一句' },
    { id: `l${i * 2 + 2}`, speaker: c.name, content: '第二句' }
  ])
  const staging = normalizeStaging(
    {
      scenes: [
        {
          id: 's1',
          fromLineId: 'l1',
          background: 'cloud/bg_a000301',
          activeCast: [plan.cast[0].name],
          bgm: 'keep'
        },
        {
          id: 's2',
          fromLineId: 'l3',
          background: 'cloud/bg_a000301',
          activeCast: [plan.cast[0].name],
          bgm: 'keep'
        }
      ],
      events: []
    },
    view,
    plan,
    { title: '测试', lines }
  )
  const lockedValues = Object.values(plan.sceneBackgroundLocks ?? {})
  for (const bg of lockedValues) {
    assert.ok(
      staging.scenes.some((s) => s.background === bg),
      `staging 后丢失锁定背景 ${bg}`
    )
  }
  const direction = fallbackDirection(view, plan)
  const composed = composeStory(view, plan, { title: '测试', lines }, direction, staging)
  const usedBgPaths = new Set(
    composed.snippets
      .filter((s) => s.type === 'ChangeBackgroundImage')
      .map((s) => composed.images.find((i) => i.id === s.data.imageId)?.image)
  )
  for (const bg of lockedValues) {
    assert.ok(usedBgPaths.has(bg), `成稿 ChangeBackgroundImage 缺少锁定背景 ${bg}`)
  }
})

test('Live2D 服装解析：练习服不被「放学」抢成校服；团服统一团体队服；歌姬不被队友团名带偏', () => {
  const an = view.models.find((m) => m.cloudId === '10an_normal')
  const miku = view.models.find((m) => m.cloudId === '21miku_normal')
  const kanade = view.models.find((m) => m.cloudId === '17kanade_normal')

  const lesson = view.resolveOutfitVariant(an, '放学后，白石杏和小豆泽心羽在练习室练歌')
  // 白石杏目录无 lesson 专属立绘时应退到运动服，而不是被「放学」带成校服或乱穿队服
  assert.equal(
    lesson?.outfitCategory,
    '运动服',
    `练习室场景应选练习服/运动服，实际 ${lesson?.cloudId}`
  )
  const minori = view.models.find((m) => m.cloudId === '05minori_normal')
  const lessonReal = view.resolveOutfitVariant(minori, '放学后实乃理在练习室排练')
  assert.ok(
    lessonReal && /lesson/i.test(`${lessonReal.cloudId} ${lessonReal.outfitLabel}`),
    `实乃理应选练习服，实际 ${lessonReal?.cloudId}`
  )

  const team = view.resolveOutfitVariant(kanade, '25时队服')
  assert.equal(team?.cloudId, '17kanade_unit')

  // 只写了队友是 VBS 角色，没有写 VBS/街头世界：初音不应因此穿 VBS 团服
  const mikuOutfit = view.resolveOutfitVariant(miku, '白石杏和小豆泽心羽约初音去公园散步')
  assert.ok(!mikuOutfit || mikuOutfit.cloudId !== '21miku_street')
})

test('用户点曲 BGM 豁免跨团/SEKAI 守卫；「不要 BGM」真静音；纯情绪词不误锁曲名', () => {
  assert.equal(
    findUserRequestedBgm(view.bgmDetailsList(), 'BGM放《Slapstick!!》'),
    'cloud/bgm00003.mp3'
  )
  assert.equal(findUserRequestedBgm(view.bgmDetailsList(), '真冬不要背景音乐'), 'silence')
  assert.equal(findUserRequestedBgm(view.bgmDetailsList(), 'BGM 想要欢快一点的'), null)

  // 找一首 SEKAI 专属曲在现实背景里会被守卫替换的曲目做豁免对照
  const locked = findUserRequestedBgm(view.bgmDetailsList(), '开场 BGM 用 bgm_area00005')
  if (locked) {
    const story = {
      models: [
        {
          id: view.models.find((m) => m.cloudId === '10an_normal').id,
          model: 'cloud/10an_normal/x.model3.json'
        }
      ],
      images: [{ id: 1, image: 'cloud/bg_a000301' }],
      snippets: [
        { type: 'ChangeBackgroundImage', data: { imageId: 1 } },
        { type: 'ChangeBgm', data: { file: locked, stop: false, fadeMs: 600 } }
      ]
    }
    const res = sanitizeStorySekaiBgms(story, view, {
      promptText: '现实教室对话，开场 BGM 用 bgm_area00005'
    })
    assert.equal(story.snippets[1].data.file, locked, '用户明确点名的 BGM 不应被守卫替换')
    assert.equal(res.replaced.length, 0)
  }
})

test('parseBackgroundRevisionInstruction 支持「live那段…（就是我引用的这个）」', () => {
  const parsed = parseBackgroundRevisionInstruction(
    '剧本修改 #ea16b64e live那段的背景改成VBS的livehouse背景（就是我引用的这个）'
  )
  assert.equal(parsed.target, 'live那段')
  assert.equal(parsed.background, 'VBS的livehouse')
})

function makeSettings(baseUrl) {
  return {
    enabled: true,
    baseUrl,
    apiKeyEnv: 'MSS_TEST_LLM_KEY',
    model: 'mock-model',
    temperature: 0.4,
    maxTokens: 4096,
    timeoutMs: 10_000,
    retries: 0,
    repairRounds: 1,
    pipeline: 'staged',
    jsonMode: 'off',
    translateForTts: false,
    targetMinutes: 2,
    systemPrompt: '',
    personaDirs: [],
    personas: []
  }
}

test('StoryWriter.revise：LLM 漏写 backgroundChanges 时用户「live那段改 livehouse」仍只改 Live 段', async (t) => {
  process.env.MSS_TEST_LLM_KEY = 'test-key'
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    // LLM 完全漏写 backgroundChanges，只敷衍一个无关 emotion 占位（测试确定性兜底合并）
    const patch = {
      summary: '敷衍回复',
      replacements: [],
      backgroundChanges: [{ target: '根本不存在的场景xyz', background: 'bg_a000301' }]
    }
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        model: 'mock-model',
        choices: [{ message: { content: JSON.stringify(patch) } }]
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const settings = makeSettings(`http://127.0.0.1:${server.address().port}/v1`)
  const catalogAdapter = {
    get: () => ({
      ...view,
      models: view.models,
      images: view.images,
      imageDetails: view.imageDetails,
      bgm: view.bgmDetails.map((b) => b.file),
      bgmDetails: view.bgmDetails
    })
  }
  const writer = new StoryWriter(
    new LlmClient(settings, new Logger({ type: 'hidden' })),
    settings,
    catalogAdapter,
    new Logger({ type: 'hidden' })
  )

  const an = view.models.find((m) => m.cloudId === '10an_normal')
  const kohane = view.models.find((m) => m.cloudId === '09kohane_normal')
  const bgIds = ['bg_c000101', 'bg_a000301', 'bg_c000201']
  const story = {
    models: [
      { id: an.id, model: an.path, normal_scale: 2.1, small_scale: 1.8, anchor: 0.5 },
      { id: kohane.id, model: kohane.path, normal_scale: 2.1, small_scale: 1.8, anchor: 0.5 }
    ],
    images: bgIds.map((id, idx) => ({ id: idx + 1, image: `cloud/${id}` })),
    snippets: [
      {
        type: 'ChangeBackgroundImage',
        wait: true,
        progressBehavior: 'Now',
        delay: 0,
        data: { imageId: 1 }
      },
      {
        type: 'LayoutAppear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: an.id,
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
        type: 'LayoutAppear',
        wait: false,
        progressBehavior: 'Now',
        delay: 0,
        data: {
          modelId: kohane.id,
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
          speaker: '杏',
          modelId: an.id,
          content: '今天店里好安静。',
          ttsText: '店は静かだね。'
        }
      },
      {
        type: 'ChangeBackgroundImage',
        wait: true,
        progressBehavior: 'Now',
        delay: 0,
        data: { imageId: 2 }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '心羽',
          modelId: kohane.id,
          content: '刚才的 Live 演出太开心了，还想再唱一首！',
          ttsText: 'ライブ楽しかった！'
        }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: '杏',
          modelId: an.id,
          content: '嗯，下次 Live 一起上台吧！',
          ttsText: 'うん！'
        }
      },
      {
        type: 'ChangeBackgroundImage',
        wait: true,
        progressBehavior: 'Now',
        delay: 0,
        data: { imageId: 3 }
      },
      {
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: { speaker: '杏', modelId: an.id, content: '回家路上买点喝的。', ttsText: '帰ろう。' }
      }
    ]
  }
  const result = await writer.revise({
    story,
    instruction: 'live那段的背景改成VBS的livehouse背景（就是我引用的这个）',
    translateForTts: false
  })
  const after = result.story
  const bgChanges = after.snippets
    .filter((s) => s.type === 'ChangeBackgroundImage')
    .map((s) => after.images.find((i) => i.id === s.data.imageId)?.image)
  assert.equal(bgChanges.length, 3)
  assert.ok(bgChanges[0]?.includes('bg_c000101'), `第 1 段咖啡店背景不应变：${bgChanges}`)
  assert.ok(
    bgChanges[1]?.includes('bg_c001201'),
    `Live 段应改成小型LiveHouse(bg_c001201)，实际 ${bgChanges}`
  )
  assert.ok(bgChanges[2]?.includes('bg_c000201'), `第 3 段背景不应变：${bgChanges}`)
})
