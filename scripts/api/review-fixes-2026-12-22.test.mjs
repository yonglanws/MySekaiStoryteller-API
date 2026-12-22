/**
 * 2026-12-22 线上剧本复盘修复：
 * - 复杂/群像提示词里用户点名的角色必须全部进 cast，不能被缩成单人独白；
 * - 「只需要这一句」按短句处理，不按目标时长扩写；
 * - 宫女学校门口选宫益坂背景，不选神山高校校门；
 * - 省略号过载阈值收紧到 30%，AI 大词/关系标签复读/缺失出场角色要报出来。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lintDialogueFidelity, reduceEllipsisOverload } from '../../out-host/host/ai/dialogueLinter.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import {
  buildCastPrompt,
  buildDialoguePrompt,
  extractPromptAddressRules,
  extractPromptStructure,
  extractRequiredSpokenLines,
  isSingleLineRequest,
  normalizeCastPlan,
  normalizeDialogue,
  resolveStoryMinutes
} from '../../out-host/host/ai/staged.js'

function makeView() {
  const model = (id, name, shortName, unit, characterId) => ({
    id,
    name,
    shortName,
    unit,
    cloudId: `model_${id}`,
    path: `cloud/model_${id}/model_${id}.model3.json`,
    source: 'cloud',
    characterId,
    motions: ['w-normal-nod01'],
    facials: ['face_smile_01', 'face_normal_01'],
    defaultMotion: 'w-normal-nod01',
    defaultFacial: 'face_normal_01'
  })
  return new CatalogView({
    models: [
      model(1013, '天马司', '司', 'Wonderlands×Showtime', 13),
      model(1014, '凤笑梦', '笑梦', 'Wonderlands×Showtime', 14),
      model(1015, '草薙宁宁', '宁宁', 'Wonderlands×Showtime', 15),
      model(1016, '神代类', '类', 'Wonderlands×Showtime', 16),
      model(1001, '星乃一歌', '一歌', 'Leo/need', 1),
      model(1002, '天马咲希', '咲希', 'Leo/need', 2),
      model(1003, '望月穗波', '穗波', 'Leo/need', 3),
      model(1004, '日野森志步', '志步', 'Leo/need', 4)
    ],
    images: [
      'cloud/bg_a000102',
      'cloud/bg_a002202',
      'cloud/bg_a000401',
      'cloud/bg_d000201'
    ],
    imageDetails: [
      {
        id: 'bg_a000102',
        file: 'cloud/bg_a000102',
        name: '神山高校 校门',
        aliases: ['神山高校 校门', '神山高校 校门口'],
        category: '校园',
        timeOfDay: '黄昏',
        indoor: '室外',
        source: 'cloud'
      },
      {
        id: 'bg_a002202',
        file: 'cloud/bg_a002202',
        name: '宫益坂女子学园 中庭',
        aliases: ['宫益坂女子学园 校门', '宫女学校门口', '宫女校门', '校门'],
        category: '校园',
        timeOfDay: '黄昏',
        indoor: '室外',
        tags: ['校园', '室外', '黄昏', '宫益坂女子学园', '中庭', '校门', '学校门口'],
        source: 'cloud'
      },
      {
        id: 'bg_a000401',
        file: 'cloud/bg_a000401',
        name: '宫益坂女子学园 教室',
        aliases: [],
        category: '校园',
        timeOfDay: '白天',
        indoor: '室内',
        source: 'cloud'
      },
      {
        id: 'bg_d000201',
        file: 'cloud/bg_d000201',
        name: '奇幻乐园·舞台',
        aliases: ['舞台'],
        category: '演出与排练',
        timeOfDay: '白天',
        indoor: '室外',
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
}

const WS_ISLAND_PROMPT =
  '写篇ws四人在无人岛寻宝的时候走散，天马司一个人醒来看到自己变成可怕的诡异了，回想起来原来是把司吃掉了，然后披上他的皮。司被伙伴们发现，询问后才意识到这个司不对劲。' +
  '要求称呼上笑梦是称呼司为司君（司くん）、类为类君（類くん）、宁宁为小宁宁（寧々ちゃん）。类称呼司为司君（司くん）、宁宁为宁宁（寧々）、笑梦为笑梦君（えむくん）。要求司自称我（おれ）'

const WS_ISLAND_FULL_PROMPT =
  '写篇ws四人在无人岛寻宝的时候走散，天马司一个人醒来看到自己变成可怕的诡异了，回想起来原来是把司吃掉了，然后披上他的皮，司才反应过来对哦我才是那个刚才遇到的怪物。' +
  '司被伙伴们发现，询问后才意识到这个司不对劲，被套出话的视角不对劲（是怪物的视角），因为队友的提醒司才反应过来视角不对（自己好像说错了应该演的更像司的），' +
  '他们认为现在的司已经不是司了（设定上司没有人类的认知了，就好像当自己本来就是怪物一样，总会说一些奇怪的词）' +
  '（虽然他本人不那么认为，他依旧认为自己还是司，所以当他意识到伙伴们因为什么回避自己时，也会说就把我当成司的话进行安慰。' +
  '要求称呼上司是直接称呼队友的名字的，宁宁是直接称呼队友的名字的，' +
  '笑梦是称呼司为司君（司くん）、类为类君（類くん）、宁宁为小宁宁（寧々ちゃん）。' +
  '类称呼司为司君（司くん）、宁宁为宁宁（寧々）、笑梦为笑梦君（えむくん）。' +
  '（设定上笑梦读作えむ，类会称呼为えむくん）。要求司自称我（おれ）'

test('complex WS group prompt keeps all four named characters even if the model collapses to 司 alone', () => {
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      title: '无人岛',
      event: '司被怪物取代',
      cast: [{ modelId: 1013, name: '司', role: '主角' }]
    },
    view,
    { scene: WS_ISLAND_PROMPT, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(
    plan.cast.map((member) => member.name).sort(),
    ['司', '宁宁', '笑梦', '类'].sort(),
    '用户点名的 WS 四人必须全部进 cast'
  )
  const prompt = buildCastPrompt(view, {
    scene: WS_ISLAND_PROMPT,
    personas: [],
    targetMinutes: 3
  })
  assert.ok(prompt.user.includes('必须全部入选'), 'cast 提示词要明确要求点名角色全部入选')
})

test('复杂称呼设定逐条落地：并列枚举继承主语、带日文读音、不把设定句当剧情', () => {
  const view = makeView()
  const cast = [
    { name: '司', fullName: '天马司' },
    { name: '笑梦', fullName: '凤笑梦' },
    { name: '宁宁', fullName: '草薙宁宁' },
    { name: '类', fullName: '神代类' }
  ]
  const structure = extractPromptStructure(WS_ISLAND_FULL_PROMPT)
  assert.ok(
    !structure.plotBeats.some((beat) => beat.includes('要求司自称我')),
    '要求自称类设定不能当成剧情事件'
  )
  assert.ok(
    !structure.plotBeats.some((beat) => beat.includes('设定上笑梦读作えむ')),
    '读音设定不能当成剧情事件'
  )
  assert.ok(structure.addressRules.some((rule) => rule.includes('要求司自称我（おれ）')))

  const rules = extractPromptAddressRules(WS_ISLAND_FULL_PROMPT, cast)
  const byKey = new Map(rules.map((rule) => [`${rule.from}>${rule.to}`, rule]))
  assert.equal(byKey.get('司>笑梦')?.zh, '笑梦')
  assert.equal(byKey.get('司>宁宁')?.zh, '宁宁')
  assert.equal(byKey.get('司>类')?.zh, '类')
  assert.equal(byKey.get('宁宁>司')?.zh, '司')
  assert.equal(byKey.get('宁宁>笑梦')?.zh, '笑梦')
  assert.equal(byKey.get('宁宁>类')?.zh, '类')
  assert.equal(byKey.get('笑梦>司')?.zh, '司君')
  assert.equal(byKey.get('笑梦>司')?.ja, '司くん')
  assert.equal(byKey.get('笑梦>类')?.zh, '类君')
  assert.equal(byKey.get('笑梦>类')?.ja, '類くん')
  assert.equal(byKey.get('笑梦>宁宁')?.zh, '小宁宁')
  assert.equal(byKey.get('笑梦>宁宁')?.ja, '寧々ちゃん')
  assert.equal(byKey.get('类>司')?.zh, '司君')
  assert.equal(byKey.get('类>司')?.ja, '司くん')
  assert.equal(byKey.get('类>宁宁')?.zh, '宁宁')
  assert.equal(byKey.get('类>宁宁')?.ja, '寧々')
  assert.equal(byKey.get('类>笑梦')?.zh, '笑梦君')
  assert.equal(byKey.get('类>笑梦')?.ja, 'えむくん')

  const plan = normalizeCastPlan(
    {
      title: '无人岛',
      event: '司被怪物取代',
      cast: [{ modelId: 1013, name: '司', role: '主角' }]
    },
    view,
    { scene: WS_ISLAND_FULL_PROMPT, personas: [], targetMinutes: 3 }
  )
  const planMap = new Map(
    (plan.pairwiseAddress ?? []).map((rule) => [`${rule.from}>${rule.to}`, rule])
  )
  assert.equal(planMap.get('笑梦>司')?.zh, '司君')
  assert.equal(planMap.get('笑梦>司')?.ja, '司くん')
  assert.equal(planMap.get('类>笑梦')?.zh, '笑梦君')
  assert.equal(planMap.get('类>笑梦')?.ja, 'えむくん')
  assert.ok(plan.understanding?.addressRules.includes('要求司自称我（おれ）'))
})

test('Ln 线群像提示词会把串到 WS 的选角纠回 Leo/need', () => {
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      title: 'Ln 伪人危机',
      event: '咲希不回家',
      cast: [
        { modelId: 1013, name: '司', role: '串角' },
        { modelId: 1014, name: '笑梦', role: '串角' }
      ]
    },
    view,
    {
      scene:
        '与此同时，Ln线，咲希之所以不回家，是因为要和大家一起睡在练习室里，没想到就在今天爆发伪人危机了。每次上厕所都惊心胆战的（回来都确定是不是本人）。搜索人设关系称呼',
      personas: [],
      targetMinutes: 3
    }
  )
  const names = plan.cast.map((member) => member.name)
  assert.ok(names.includes('咲希'))
  assert.ok(names.every((name) => ['一歌', '咲希', '穗波', '志步'].includes(name)), names.join(','))
})

test('「只需要这一句」保持短句：提取原句、不扩写、只保留点名角色', () => {
  const view = makeView()
  const prompt = '宁宁说了一句老子才是老大。只需要这一句'
  assert.equal(isSingleLineRequest(prompt), true)
  assert.deepEqual(extractRequiredSpokenLines(prompt), ['老子才是老大'])
  assert.equal(resolveStoryMinutes(3, prompt), 3, '单句请求不按复杂度上浮时长')

  const plan = normalizeCastPlan(
    {
      title: '宁宁',
      event: '宁宁说一句',
      cast: [
        { modelId: 1015, name: '宁宁', role: '主演' },
        { modelId: 1013, name: '司', role: '多余' }
      ]
    },
    view,
    { scene: prompt, personas: [], targetMinutes: 3 }
  )
  assert.equal(plan.understanding?.singleLineRequest, true)
  assert.deepEqual(plan.understanding?.quotedLines, ['老子才是老大'])
  assert.deepEqual(plan.cast.map((member) => member.name), ['宁宁'])

  const dialoguePrompt = buildDialoguePrompt(view, plan, {
    scene: prompt,
    personas: [],
    targetMinutes: 3
  })
  assert.ok(dialoguePrompt.user.includes('只演这一句/短句'))
  assert.ok(dialoguePrompt.user.includes('范围 1~3 句'))

  const single = normalizeDialogue(
    { turns: [{ speaker: '宁宁', lines: ['老子才是老大'] }] },
    plan
  )
  assert.ok(single, '单句请求允许 1 句台词')
  assert.equal(single.lines[0].content, '老子才是老大')

  const overlong = lintDialogueFidelity(
    {
      title: '宁宁',
      lines: [
        { id: 'l1', speaker: '宁宁', content: '老子才是老大' },
        { id: 'l2', speaker: '宁宁', content: '今天天气不错。' },
        { id: 'l3', speaker: '宁宁', content: '我们走吧。' },
        { id: 'l4', speaker: '宁宁', content: '明天见。' }
      ]
    },
    plan
  )
  assert.ok(
    overlong.issues.some((issue) => issue.code === 'prompt_length_violation'),
    '超过 3 句要报 prompt_length_violation'
  )
})

test('出场角色一句都没说要报 cast_silent', () => {
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1014, name: '笑梦', role: '搭档' }
      ],
      understanding: {
        explicitRequests: ['司和笑梦聊天'],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: '司和笑梦在天台聊天', personas: [], targetMinutes: 3 }
  )
  const report = lintDialogueFidelity(
    {
      title: '天台',
      lines: [
        { id: 'l1', speaker: '司', content: '今天风好大。' },
        { id: 'l2', speaker: '司', content: '我们回去吧。' }
      ]
    },
    plan
  )
  const silent = report.issues.filter((issue) => issue.code === 'cast_silent')
  assert.equal(silent.length, 1)
  assert.equal(silent[0].severity, 'high')
  assert.ok(silent[0].message.includes('笑梦'))
})

test('宫女学校门口优先宫益坂背景，不被神山高校校门抢走', () => {
  const view = makeView()
  const context = '在日落的宫女学校门口的场景（剧情设定上朝比奈真冬和凤笑梦已经交往了是恋人关系）'
  const matched = view.canonicalImageEntry('cloud/bg_a000102', context)
  assert.equal(matched?.id, 'bg_a002202', `expected 宫益坂校门, got ${matched?.name}`)
  const byName = view.canonicalImageEntry('宫女学校门口', context)
  assert.equal(byName?.id, 'bg_a002202')
})

test('AI 大词、端水劝和、关系标签复读与 30% 省略号过载都会被点名', () => {
  const slop = lintDialogueFidelity({
    title: 'AI 味',
    lines: [
      { id: 'l1', speaker: '笑梦', content: '你就像提线木偶一样。' },
      { id: 'l2', speaker: '真冬', content: '总而言之，我们应该换位思考。' },
      { id: 'l3', speaker: '笑梦', content: '我爱你！' },
      { id: 'l4', speaker: '真冬', content: '我也爱你。' },
      { id: 'l5', speaker: '笑梦', content: '我爱你，只属于你。' }
    ]
  })
  const codes = slop.issues.map((issue) => issue.code)
  assert.ok(codes.includes('therapy_cliche'), '提线木偶/换位思考要报 therapy_cliche')
  assert.ok(codes.includes('ai_slop_phrasing'), '总而言之要报 ai_slop_phrasing')
  assert.ok(codes.includes('phrase_repetition'), '我爱你反复出现要报 phrase_repetition')

  const lines = Array.from({ length: 10 }, (_, index) => ({
    id: `l${index + 1}`,
    speaker: index % 2 === 0 ? '司' : '咲希',
    content: index < 4 ? `第${index + 1}句……` : `第${index + 1}句正常台词。`
  }))
  const report = lintDialogueFidelity({ title: '省略号', lines })
  assert.ok(
    report.issues.some((issue) => issue.code === 'ellipsis_overload'),
    '含省略号句占 40% 时应超过 30% 阈值'
  )
  const changed = reduceEllipsisOverload({ title: '省略号', lines })
  assert.ok(changed > 0)
  const remaining = lines.filter((line) => /…/.test(line.content)).length / lines.length
  assert.ok(remaining <= 0.3, `含省略号句应压到 30% 以下，实际 ${remaining}`)
})
