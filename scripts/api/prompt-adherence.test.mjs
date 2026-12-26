/**
 * 台词只留说出口的话 + 提示词贴合。
 *
 * - 每句 content 都会被角色语音念出来：括号里的内心独白、动作与旁白不能留在台词里，
 *   心理活动改存进 inner（只给声演 / 表演阶段当潜台词），整句独白改成无声的「……」；
 * - 省略号单调（所有人都以「……」开口）与丢失的用户指定台词要被 Linter 点名；
 * - 复杂提示词（分镜式）按复杂度上浮成片时长，并把情节点 / 必用台词 / 风格基调带进台词阶段。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  findSpokenInnerMonologue,
  lintDialogueFidelity,
  repairDialogueAddresses,
  splitSpokenContent,
  stripStorySpokenParentheticals
} from '../../out-host/host/ai/dialogueLinter.js'
import { loadPersonas } from '../../out-host/host/ai/personas.js'
import { CatalogView } from '../../out-host/host/ai/prompt.js'
import {
  buildDialoguePolishPrompt,
  buildDialoguePrompt,
  buildDirectionPrompt,
  buildDirectorReviewPrompt,
  buildPersonaCriticPrompt,
  buildSharedContextPrefix,
  buildStagingPrompt,
  extractPromptAddressRules,
  extractPromptStructure,
  extractQuotedLines,
  extractRoleAssignments,
  fallbackCastPlan,
  formatPromptAdherenceBlock,
  normalizeCastPlan,
  normalizeDialogue,
  resolveStoryMinutes,
  splitPromptBeats,
  stripSpokenInnerMonologue
} from '../../out-host/host/ai/staged.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// 用户给出的复杂提示词：分镜式剧情，带两段引号台词
const DETAILED_PROMPT =
  '天马司和WxS众人在奇幻舞台排演剧本，剧本讲述一个哥哥非常爱自己妹妹，却因为家里都围着妹妹转而讨厌上妹妹。司在扮演哥哥的时候过分入戏，想起小时候家里都去带咲希看病，一直到半夜都没回来，只有司自己一个人的事情。不自觉就把主角哥哥带入自己，妹妹的名字带入了咲希。在说"讨厌妹妹，想让妹妹消失"的台词时说成了"我讨厌咲希，如果咲希消失就好了"，正好被咲希听到，随后咲希内心受到巨大打击情绪崩溃跑向了奇幻乐园的人群，司去追却被人群阻挡没法追上。随后司的内心也因为这件事产生了巨大打击陷入严重的自我怀疑。于是WxS众人决定分为两批，宁宁去寻找咲希，类和笑梦留下来陪司。在宁宁找到咲希后却发现咲希不是因为司的话难过，而是因为发现原来是因为自己经常生病害得所有人都忽视了司，而且在这段时间她和leo/need的其他人的关系也越来越远了。觉得一切都是自己的错，从而产生了想要消失的念头'

const line = (id, speaker, content, extra = {}) => ({ id, speaker, content, ...extra })

function makeView() {
  const motions = ['m-tsukasa-nod01', 'm-tsukasa-angry01']
  const facials = ['face_smile_01', 'face_sad_01']
  const model = (id, name, shortName, cloudId, characterId, isDefault) => ({
    id,
    name,
    shortName,
    cloudId,
    path: `cloud/${cloudId}/${cloudId}.model3.json`,
    source: 'cloud',
    characterId,
    unit: 'Wonderlands×Showtime',
    outfitCategory: '常服',
    outfitLabel: '常服',
    isDefault,
    motions,
    facials,
    defaultMotion: 'm-tsukasa-nod01',
    defaultFacial: 'face_smile_01'
  })
  return new CatalogView({
    models: [
      model(1013, '天马司', '司', '13tsukasa_unit', 13, true),
      model(1002, '天马咲希', '咲希', '02saki_unit', 2, true),
      model(1015, '草薙宁宁', '宁宁', '15nene_unit', 15, true)
    ],
    images: ['cloud/bg_d000201.webp'],
    imageDetails: [
      {
        id: 'bg_d000201',
        file: 'cloud/bg_d000201.webp',
        name: '奇幻乐园·舞台',
        description: '排练用的舞台',
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: ['cloud/bgm00053.mp3'],
    bgmDetails: [{ file: 'cloud/bgm00053.mp3', name: '轻快日常', description: '日常' }]
  })
}

test('splitSpokenContent keeps only the spoken words and collects inner monologue', () => {
  assert.deepEqual(splitSpokenContent('我只是抓到感觉了，接着来！（……那天也是这么安静。）'), {
    spoken: '我只是抓到感觉了，接着来！',
    inner: ['……那天也是这么安静。']
  })
  assert.deepEqual(splitSpokenContent('（微笑）早上好啊。'), { spoken: '早上好啊。', inner: [] })
  assert.deepEqual(splitSpokenContent('*叹气*算了吧。'), { spoken: '算了吧。', inner: [] })
  assert.deepEqual(splitSpokenContent('……我不回去。'), { spoken: '……我不回去。', inner: [] })
  assert.deepEqual(splitSpokenContent('（……刚才那句……是在说我吗？）'), {
    spoken: '',
    inner: ['……刚才那句……是在说我吗？']
  })
  assert.deepEqual(findSpokenInnerMonologue('（果然还是不行啊）怎么会。'), ['果然还是不行啊'])
  assert.deepEqual(findSpokenInnerMonologue('（小声）怎么会。'), [], '音量提示是舞台动作，不算独白')
  assert.deepEqual(
    findSpokenInnerMonologue('（心里一紧）怎么会。'),
    [],
    '神态提示同样不算独白（照样会被剥离）'
  )
})

test('stripSpokenInnerMonologue moves inner thoughts out of spoken lines and silences whole-monologue lines', () => {
  // 取自线上剧本的真实形态：夹在句尾的独白、整句独白、连续两句整句独白
  const dialogue = {
    title: '排演',
    lines: [
      line('l1', '司', '我只是抓到感觉了，接着来！（……那天也是这么安静。）'),
      line(
        'l2',
        '司',
        '（大家都带咲希去看病了，只剩我一个人。）（我弹着《小星星》，一直等到半夜。）',
        {
          emotion: '伤心',
          closeWindowAfter: true
        }
      ),
      line('l3', '咲希', '（……刚才那句……是在说我吗？）'),
      line('l4', '咲希', '（……不能让哥哥再担心了。）', { inner: '强撑' }),
      line('l5', '司', '我讨厌咲希，如果咲希消失就好了。'),
      line('l6', '司', '……'),
      line('l7', '宁宁', '（挠头）我去找她。')
    ]
  }
  const stripped = stripSpokenInnerMonologue(dialogue)
  assert.equal(stripped.lines.length, 6, '同一角色连续两句无声反应并成一句')
  assert.deepEqual(
    stripped.lines.map((l) => l.id),
    ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'],
    '行号重新连续'
  )
  assert.equal(stripped.lines[0].content, '我只是抓到感觉了，接着来！')
  assert.equal(stripped.lines[0].inner, '……那天也是这么安静。')
  assert.equal(stripped.lines[1].content, '……', '整句内心独白改成无声反应')
  assert.equal(
    stripped.lines[1].inner,
    '大家都带咲希去看病了，只剩我一个人。；我弹着《小星星》，一直等到半夜。'
  )
  assert.equal(stripped.lines[1].emotion, '伤心')
  assert.equal(stripped.lines[1].closeWindowAfter, true)
  assert.equal(stripped.lines[2].speaker, '咲希')
  assert.equal(stripped.lines[2].content, '……')
  assert.equal(
    stripped.lines[2].inner,
    '……刚才那句……是在说我吗？；强撑；……不能让哥哥再担心了。',
    '并入的无声句把潜台词一起带过来'
  )
  assert.equal(stripped.lines[3].content, '我讨厌咲希，如果咲希消失就好了。')
  assert.equal(stripped.lines[4].content, '……', '原本就是无声句的原样保留')
  assert.equal(stripped.lines[5].content, '我去找她。', '括号里的舞台动作直接丢弃')
  for (const out of stripped.lines) {
    assert.equal(findSpokenInnerMonologue(out.content).length, 0, out.content)
  }
})

test('single-shot stories get the same treatment at the story level', () => {
  const talk = (content) => ({
    type: 'Talk',
    wait: true,
    delay: 0,
    data: { speaker: '司', content, modelId: 1013 }
  })
  const story = {
    models: [],
    images: [],
    snippets: [
      { type: 'ChangeBgm', wait: false, delay: 0, data: { file: 'cloud/bgm00053.mp3' } },
      talk('好！开始排练吧！（微笑）'),
      talk('（……她其实也很在意吧。）'),
      talk('我讨厌咲希，如果咲希消失就好了。'),
      talk('……')
    ]
  }
  assert.equal(stripStorySpokenParentheticals(story), 2)
  assert.deepEqual(
    story.snippets
      .filter((snippet) => snippet.type === 'Talk')
      .map((snippet) => snippet.data.content),
    ['好！开始排练吧！', '……', '我讨厌咲希，如果咲希消失就好了。', '……']
  )
})

test('normalizeCastPlan enforces explicitly named characters over model drift', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1015, name: '宁宁', role: '对手' },
        { modelId: 1013, name: '司', role: '主演' }
      ]
    },
    makeView(),
    { scene: '司和咲希在后台对台词', personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(
    plan.cast.map((member) => member.modelId).sort(),
    [1002, 1013],
    '点名司和咲希时，宁宁这类未点名角色必须让位'
  )
  assert.equal(
    plan.cast.find((member) => member.modelId === 1013)?.role,
    '主演',
    '模型已给点名角色写的 role 要保留'
  )
})

function makeBackgroundView() {
  const base = makeView()
  return new CatalogView({
    models: base.models,
    images: [
      'cloud/bg_a000401.webp',
      'cloud/bg_a000701.webp',
      'cloud/bg_d000201.webp',
      'cloud/bg_e000902.webp'
    ],
    imageDetails: [
      {
        id: 'bg_a000401',
        file: 'cloud/bg_a000401.webp',
        name: '宫益坂女子学园 教室',
        aliases: ['教室'],
        category: '校园',
        timeOfDay: '白天',
        indoor: '室内',
        source: 'cloud'
      },
      {
        id: 'bg_a000701',
        file: 'cloud/bg_a000701.webp',
        name: '神山高校 天台',
        aliases: ['天台'],
        category: '校园',
        timeOfDay: '白天',
        indoor: '室外',
        source: 'cloud'
      },
      {
        id: 'bg_d000201',
        file: 'cloud/bg_d000201.webp',
        name: '奇幻乐园·舞台',
        aliases: ['舞台'],
        category: '演出与排练',
        timeOfDay: '白天',
        indoor: '室外',
        source: 'cloud'
      },
      {
        id: 'bg_e000902',
        file: 'cloud/bg_e000902.webp',
        name: '宵崎家 厨房',
        aliases: ['厨房'],
        category: '住宅与房间',
        timeOfDay: '黄昏',
        indoor: '室内',
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: base.bgm,
    bgmDetails: base.bgmDetails
  })
}

test('normalizeCastPlan locks an explicitly named background over the model choice', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ],
      background: 'cloud/bg_a000701.webp',
      scenes: [
        {
          id: 's1',
          summary: '两人在舞台排练',
          background: 'cloud/bg_a000701.webp',
          activeCast: ['司', '咲希']
        }
      ]
    },
    makeBackgroundView(),
    {
      scene: '司和咲希在奇幻乐园的舞台排练，背景：奇幻乐园·舞台',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.equal(plan.backgroundLock, 'cloud/bg_d000201.webp')
  assert.equal(plan.background, 'cloud/bg_d000201.webp')
  assert.equal(plan.scenes?.[0]?.background, 'cloud/bg_d000201.webp')
})

test('multi-location prompts are not locked to one background', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ],
      background: 'cloud/bg_a000401.webp'
    },
    makeBackgroundView(),
    {
      scene: '司先在教室和咲希说话，然后两个人一起走去天台',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.equal(plan.backgroundLock, undefined)
})

test('repairDialogueAddresses fixes honorific variants without touching ordinary nouns', () => {
  const dialogue = {
    title: '称呼',
    lines: [
      { id: 'l1', speaker: '咲希', content: '类桑，你看见哥哥了吗？' },
      { id: 'l2', speaker: '咲希', content: '绘名的画真好看。' },
      { id: 'l3', speaker: '咲希', content: '类先生也快来！' }
    ]
  }
  const fixed = repairDialogueAddresses(dialogue, {
    cast: [
      { name: '咲希', fullName: '天马咲希' },
      { name: '类', fullName: '神代类' },
      { name: '绘名', fullName: '东云绘名' }
    ],
    pairwiseAddress: [{ from: '咲希', to: '类', zh: '类先生' }]
  })
  assert.equal(fixed, 1)
  assert.equal(dialogue.lines[0].content, '类先生，你看见哥哥了吗？')
  assert.equal(dialogue.lines[1].content, '绘名的画真好看。')
  assert.equal(dialogue.lines[2].content, '类先生也快来！')
})

test('normalizeDialogue parses the inner subtext channel from object and string lines', () => {
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ]
    },
    makeView(),
    { scene: '司和咲希排练', personas: [], targetMinutes: 3 }
  )
  const dialogue = normalizeDialogue(
    {
      turns: [
        {
          speaker: '司',
          lines: [
            {
              content: '咲希，今天也一起练吧！',
              inner: '其实昨晚没睡好，怕被听出来\n想掩饰',
              closeWindowAfter: true
            },
            '……嗯。',
            { content: '（……好安静。）', inner: '心里发慌' }
          ]
        },
        { speaker: '咲希', lines: [{ content: '好呀，哥哥。', thought: '其实有点担心' }] }
      ]
    },
    plan,
    120,
    []
  )
  assert.equal(dialogue.lines[0].inner, '其实昨晚没睡好，怕被听出来 想掩饰')
  assert.equal(dialogue.lines[0].closeWindowAfter, true)
  assert.equal(dialogue.lines[1].inner, undefined)
  assert.equal(dialogue.lines[2].inner, '心里发慌')
  assert.equal(dialogue.lines[3].inner, '其实有点担心')
})

test('linter flags spoken inner monologue, ellipsis monotone and a missing user-specified quote', () => {
  const monologue = lintDialogueFidelity({
    title: 'x',
    lines: [line('l1', '咲希', '……啊哈哈。'), line('l2', '咲希', '（……刚才那句……是在说我吗？）')]
  })
  const spoken = monologue.issues.filter((issue) => issue.code === 'inner_monologue_spoken')
  assert.equal(spoken.length, 1)
  assert.equal(spoken[0].lineId, 'l2')
  assert.equal(spoken[0].severity, 'high')

  // 线上实际比例：39% 的台词以省略号开头。超过三成时把超出常量的那部分逐条点名。
  const weary = {
    title: 'x',
    lines: Array.from({ length: 10 }, (_, index) =>
      line(`l${index + 1}`, '司', index < 4 ? '……等一下。' : `第${index}句台词。`)
    )
  }
  const ellipsis = lintDialogueFidelity(weary).issues.filter(
    (issue) => issue.code === 'ellipsis_overload'
  )
  assert.deepEqual(
    ellipsis.map((issue) => issue.lineId),
    ['l3', 'l4'],
    '容忍两成，多余的逐条点名'
  )
  const balanced = {
    title: 'x',
    lines: [
      line('l1', '司', '哈——哈哈哈！这听起来太有意思了！'),
      line('l2', '咲希', '哥哥，小声一点啦。'),
      line('l3', '司', '不愧是我！'),
      line('l4', '咲希', '……真是的。'),
      line('l5', '司', '走吧走吧！'),
      line('l6', '咲希', '好～')
    ]
  }
  assert.equal(
    lintDialogueFidelity(balanced).issues.filter((issue) => issue.code === 'ellipsis_overload')
      .length,
    0
  )

  const plan = {
    pairwiseAddress: undefined,
    understanding: {
      quotedLines: ['我讨厌咲希，如果咲希消失就好了'],
      explicitRequests: [],
      canonHooks: []
    }
  }
  const missing = lintDialogueFidelity(
    { title: 'x', lines: [line('l1', '司', '我们重新排一遍吧。'), line('l2', '咲希', '好的。')] },
    plan
  )
  assert.ok(missing.issues.some((issue) => issue.code === 'prompt_quote_missing'))
  const present = lintDialogueFidelity(
    {
      title: 'x',
      lines: [line('l1', '司', '我讨厌咲希，如果咲希消失就好了。'), line('l2', '咲希', '……')]
    },
    plan
  )
  assert.equal(present.issues.filter((issue) => issue.code === 'prompt_quote_missing').length, 0)
})

test('linter requires user-required quoted lines verbatim, including punctuation', () => {
  const quote = '我讨厌咲希，如果咲希消失就好了'
  const lintQuotes = (lines, quotedLines = [quote]) =>
    lintDialogueFidelity(
      { title: 'x', lines },
      {
        pairwiseAddress: undefined,
        understanding: { quotedLines, explicitRequests: [], canonHooks: [] }
      }
    ).issues.filter((issue) => issue.code === 'prompt_quote_missing')

  assert.equal(
    lintQuotes([line('l1', '司', '我讨厌咲希，如果咲希消失就好了。'), line('l2', '咲希', '……')])
      .length,
    0,
    '原句逐字逐标点连续出现时通过'
  )
  assert.equal(
    lintQuotes([line('l1', '司', '我们重新排一遍吧。'), line('l2', '咲希', '好的。')]).length,
    1,
    '漏句要报告 prompt_quote_missing'
  )
  const partial = lintQuotes(
    [line('l1', '司', '我讨厌咲希，如果咲希消失就好了。'), line('l2', '咲希', '……')],
    [quote, '明天也一起加油吧']
  )
  assert.equal(partial.length, 1, '多条必引台词漏掉其中一条也要报告')
  assert.ok(partial[0].message.includes('明天也一起加油吧'))
  assert.equal(
    lintQuotes([line('l1', '司', '我讨厌咲希……如果咲希消失就好了。'), line('l2', '咲希', '……')])
      .length,
    1,
    '标点被改写（全角逗号变省略号）必须报告'
  )
  assert.equal(
    lintQuotes([line('l1', '司', '我讨厌咲希,如果咲希消失就好了。'), line('l2', '咲希', '……')])
      .length,
    1,
    '标点被改写（全角逗号变半角逗号）必须报告'
  )
  assert.equal(
    lintQuotes([line('l1', '司', '我讨厌咲希，如果咲希不见就好了。'), line('l2', '咲希', '……')])
      .length,
    1,
    '非标点字符被改写必须报告'
  )
  assert.equal(
    lintQuotes([line('l1', '司', '我讨厌咲希，'), line('l2', '司', '如果咲希消失就好了。')]).length,
    1,
    '原句被拆到两句里、不再连续时必须报告'
  )
})

test('complex prompts lift the runtime budget and carry their beats, quotes and tone into the plan', () => {
  assert.equal(resolveStoryMinutes(3, '写个咲希和司的日常'), 3)
  assert.equal(resolveStoryMinutes(3, ''), 3)
  assert.equal(resolveStoryMinutes(0.2, DETAILED_PROMPT), 0.2, '测试用的极短时长不上浮')
  assert.equal(resolveStoryMinutes(3, DETAILED_PROMPT), 4.5, '分镜式提示词上浮到 1.5 倍封顶')
  assert.equal(
    resolveStoryMinutes(
      3,
      '写篇天马司的狂父ws同人，宁宁演女仆玛利亚，笑梦演女儿阿雅，类演黑衣人奥格，司演父亲阿尔弗雷德，司一开始真的以为是连亲生女儿不都不放过的变态，想要把女儿做成人偶，所以觉得自己演的怪怪的。'
    ),
    3.8,
    '带角色分配的前提型提示词适度上浮'
  )

  assert.deepEqual(extractQuotedLines(DETAILED_PROMPT), [
    '讨厌妹妹，想让妹妹消失',
    '我讨厌咲希，如果咲希消失就好了'
  ])
  assert.deepEqual(extractQuotedLines('写个咲希和司的日常'), [])
  assert.deepEqual(
    extractRoleAssignments(
      '写篇天马司的狂父ws同人，宁宁演女仆玛利亚，笑梦演女儿阿雅，类演黑衣人奥格，司演父亲阿尔弗雷德，司一开始真的以为是变态。',
      ['司', '宁宁', '笑梦', '类']
    ),
    ['宁宁→女仆玛利亚', '笑梦→女儿阿雅', '类→黑衣人奥格', '司→父亲阿尔弗雷德'],
    '用户点名的扮演分配（含黑衣人这类小角色）逐条提取'
  )
  assert.deepEqual(
    extractRoleAssignments('司演得太入戏了，他演完这一段还没缓过来。', ['司']),
    [],
    '「演得太入戏」「演完」这类动词补语不是角色分配'
  )
  const beats = splitPromptBeats('写个天马司双重人格文。搜索人设关系称呼')
  assert.deepEqual(beats, ['写个天马司双重人格文'], '对 AI 说的元指令不算情节点')

  // 模型漏抄 plotBeats / quotedLines 时用原文兜底
  const plan = normalizeCastPlan(
    {
      title: '排演',
      event: '司把哥哥代入了自己',
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ],
      understanding: {
        explicitRequests: ['咲希听到那句话'],
        styleAnchor: '亲情催泪，从日常急转直下',
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    makeView(),
    { scene: DETAILED_PROMPT, personas: [], targetMinutes: 3 }
  )
  assert.equal(plan.understanding.styleAnchor, '亲情催泪，从日常急转直下')
  assert.equal(plan.understanding.plotBeats.length, 8, '按原文句子切分，一条不漏')
  assert.ok(plan.understanding.plotBeats.some((beat) => beat.includes('宁宁去寻找咲希')))
  assert.deepEqual(plan.understanding.quotedLines, [
    '讨厌妹妹，想让妹妹消失',
    '我讨厌咲希，如果咲希消失就好了'
  ])

  const shortPlan = normalizeCastPlan(
    {
      cast: [{ modelId: 1013, name: '司', role: '主演' }],
      understanding: {
        explicitRequests: ['日常'],
        implicitSubtext: 'x',
        canonHooks: [],
        avoidList: []
      }
    },
    makeView(),
    { scene: '写个咲希和司的日常', personas: [], targetMinutes: 3 }
  )
  assert.equal((shortPlan.understanding.plotBeats ?? []).length, 0, '一句话愿望不硬切成情节点')
})

test('prompt quoted lines survive partial cast output, long quotes, missing understanding, and cast fallback', () => {
  const view = makeView()
  const required = '我讨厌咲希，如果咲希消失就好了'
  const partial = normalizeCastPlan(
    {
      cast: [{ modelId: 1013, name: '司', role: '主演' }],
      understanding: {
        quotedLines: [required],
        explicitRequests: [],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: DETAILED_PROMPT, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(
    partial.understanding.quotedLines,
    [required, '讨厌妹妹，想让妹妹消失'],
    '模型只抄回一部分时必须用提示词原文补齐漏掉的必引台词'
  )

  const longQuote =
    '这一句台词故意写得远远超过六十个字符，用来确认较长的必引台词不会在提取阶段被静默截断，因为用户明确用引号给出的台词无论多长都必须在台词稿里逐字逐标点原样出现。'
  assert.ok(Array.from(longQuote).length > 60)
  assert.deepEqual(extractQuotedLines(`司说「${longQuote}」然后转身。`), [longQuote])

  const manyQuotes = Array.from({ length: 8 }, (_, index) => `第${index + 1}句必引台词`)
  assert.deepEqual(
    extractQuotedLines(manyQuotes.map((quote) => `「${quote}」`).join('，')),
    manyQuotes,
    '超过六条必引台词也不能被截断'
  )

  const noUnderstanding = normalizeCastPlan(
    { cast: [{ modelId: 1013, name: '司', role: '主演' }] },
    view,
    { scene: `司在舞台上说「${longQuote}」。`, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(noUnderstanding.understanding.quotedLines, [longQuote])

  const fallback = fallbackCastPlan(view, {
    scene: `司在舞台上说「${required}」，咲希听见了。`,
    personas: [],
    targetMinutes: 3
  })
  assert.deepEqual(fallback.understanding?.quotedLines, [required])
  const missing = lintDialogueFidelity(
    { title: 'x', lines: [line('l1', '司', '我们重新排一遍吧。'), line('l2', '咲希', '好的。')] },
    fallback
  )
  assert.ok(
    missing.issues.some((issue) => issue.code === 'prompt_quote_missing'),
    '选角回退路径也必须校验必引台词'
  )
})

test('quoted titles, terms and song names are not treated as required spoken lines', () => {
  const view = makeView()
  const required = '我讨厌咲希，如果咲希消失就好了'
  const prompt =
    '写一个标题为「雨夜天台」的短剧，主题是「不要放弃」，背景音乐用「夜に駆ける」，' +
    `司说"${required}"，宁宁说「宁宁机器人来了」。`
  assert.deepEqual(extractQuotedLines(prompt), [required, '宁宁机器人来了'])
  assert.deepEqual(
    extractQuotedLines('写一篇「夜に駆ける」风格的短剧，再写一个以「雨夜天台」为题的故事。'),
    [],
    '「…风格」「以…为题」等后置语境同样不是必引台词'
  )
  assert.deepEqual(
    extractQuotedLines(`司唱完歌后说"${required}"。`),
    [required],
    '普通叙述里的「歌」字不能把后面的台词引用误排除'
  )

  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1013, name: '司', role: '主演' }],
      understanding: {
        quotedLines: ['雨夜天台', '夜に駆ける', required, '宁宁机器人来了'],
        explicitRequests: [],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: prompt, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(
    plan.understanding.quotedLines,
    [required, '宁宁机器人来了'],
    '模型把标题/曲名抄进 quotedLines 时也必须过滤，只保留真正的台词引用'
  )
})

test('model-reported quotedLines cannot invent or rewrite required quotes, and duplicates are dropped', () => {
  const view = makeView()
  const required = '我讨厌咲希，如果咲希消失就好了'
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1013, name: '司', role: '主演' }],
      understanding: {
        quotedLines: [required, required, '我讨厌咲希……如果咲希消失就好了', '用户根本没写过的台词'],
        explicitRequests: [],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: DETAILED_PROMPT, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(
    plan.understanding.quotedLines,
    [required, '讨厌妹妹，想让妹妹消失'],
    '只保留提示词原文中逐字出现的引用，并去重'
  )
  const lint = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '我讨厌咲希，如果咲希消失就好了。'),
        line('l2', '司', '讨厌妹妹，想让妹妹消失。')
      ]
    },
    plan
  )
  assert.equal(
    lint.issues.filter((issue) => issue.code === 'prompt_quote_missing').length,
    0,
    '台词稿原样写出用户引用时不应因模型改写版本而报缺失'
  )
})

test('required quotes survive terminology normalization, inner-monologue stripping, and address repair', () => {
  const view = makeView()
  const termQuote = '宁宁机器人来了'
  const plan = normalizeCastPlan(
    {
      cast: [{ modelId: 1015, name: '宁宁', role: '主演' }],
      understanding: { quotedLines: [termQuote], explicitRequests: [], canonHooks: [] }
    },
    view,
    { scene: `宁宁说"${termQuote}"。`, personas: [], targetMinutes: 3 }
  )
  const normalized = normalizeDialogue(
    { turns: [{ speaker: '宁宁', lines: [`${termQuote}！`, '今天也加油。'] }] },
    plan
  )
  assert.equal(normalized.lines[0].content, `${termQuote}！`, '术语归一化不能改坏必引原句')

  const stripped = stripSpokenInnerMonologue(
    {
      title: 'x',
      lines: [line('l1', '宁宁', '（笑）早上好！'), line('l2', '宁宁', '走吧。')]
    },
    ['（笑）早上好']
  )
  assert.equal(stripped.lines[0].content, '（笑）早上好！', '剥离内心独白不能删掉必引原句里的括号')

  const mixed = stripSpokenInnerMonologue(
    {
      title: 'x',
      lines: [line('l1', '宁宁', `${termQuote}！（其实有点紧张）`), line('l2', '宁宁', '走吧。')]
    },
    [termQuote]
  )
  assert.equal(mixed.lines[0].content, `${termQuote}！`, '必引原句之外的括号内容仍应被清理')

  const addressPlan = {
    cast: [
      { id: 1013, name: '司', fullName: '天马司', role: '' },
      { id: 1002, name: '咲希', fullName: '天马咲希', role: '' }
    ],
    pairwiseAddress: [{ from: '司', to: '咲希', zh: '咲希' }],
    understanding: { quotedLines: ['天马咲希酱，早上好'], explicitRequests: [], canonHooks: [] }
  }
  const addressDialogue = {
    title: 'x',
    lines: [line('l1', '司', '天马咲希酱，早上好！'), line('l2', '咲希', '哥哥早上好。')]
  }
  assert.equal(
    repairDialogueAddresses(addressDialogue, addressPlan),
    0,
    '必引原句所在行不做称呼兜底'
  )
  assert.equal(addressDialogue.lines[0].content, '天马咲希酱，早上好！')
})

test('linter flags missing or out-of-order plot beats and avoid-list violations', () => {
  const cast = [
    { modelId: 1013, name: '司', fullName: '天马司', path: '', role: '' },
    { modelId: 1002, name: '咲希', fullName: '天马咲希', path: '', role: '' }
  ]
  const baseUnderstanding = {
    explicitRequests: [],
    implicitSubtext: '',
    relationshipDynamic: '',
    emotionalArc: '',
    canonHooks: [],
    avoidList: []
  }
  const beats = ['司邀请咲希去排练', '咲希拒绝邀请', '司独自失落']
  const missing = lintDialogueFidelity(
    { title: 'x', lines: [line('l1', '司', '今天天气真好。'), line('l2', '咲希', '是啊。')] },
    { cast, understanding: { ...baseUnderstanding, plotBeats: beats } }
  )
  assert.equal(
    missing.issues.filter((issue) => issue.code === 'prompt_plot_order').length,
    3,
    '三个情节点都没演到时逐个点名'
  )

  const outOfOrder = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '我一个人留在这里，有点失落。'),
        line('l2', '司', '咲希，一起去排练吧。'),
        line('l3', '咲希', '不要，我拒绝邀请。')
      ]
    },
    { cast, understanding: { ...baseUnderstanding, plotBeats: beats } }
  )
  const orderIssues = outOfOrder.issues.filter((issue) => issue.code === 'prompt_plot_order')
  assert.equal(orderIssues.length, 1, '只有明显倒序的最后一个情节点被点名')
  assert.ok(orderIssues[0].message.includes('司独自失落'))
  assert.ok(orderIssues[0].message.includes('更早'))

  const inOrder = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '咲希，一起去排练吧。'),
        line('l2', '咲希', '不要，我拒绝邀请。'),
        line('l3', '司', '我一个人留在这里，有点失落。')
      ]
    },
    { cast, understanding: { ...baseUnderstanding, plotBeats: beats } }
  )
  assert.equal(
    inOrder.issues.filter((issue) => issue.code === 'prompt_plot_order').length,
    0,
    '按顺序演到情节点时不报错'
  )

  const avoid = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '今天也一起练吧。'),
        line('l2', '咲希', '今天真是难忘的一天，只要大家在一起一定会越来越好。')
      ]
    },
    { understanding: { ...baseUnderstanding, avoidList: ['禁止说教总结'] } }
  )
  assert.ok(
    avoid.issues.some((issue) => issue.code === 'prompt_avoid_violation'),
    '用户避坑清单里的禁写项被台词命中时要单独点名'
  )
})

test('role assignments survive planning and are checked in the dialogue', () => {
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1015, name: '宁宁', role: '对手' }
      ],
      understanding: {
        explicitRequests: ['类演黑衣人奥格'],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    {
      scene: '司演父亲阿尔弗雷德，宁宁演女仆玛利亚，类演黑衣人奥格。',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.deepEqual(
    plan.understanding.roleAssignments,
    ['司→父亲阿尔弗雷德', '宁宁→女仆玛利亚'],
    '模型漏填时按已入选角色从原文兜底'
  )
  const block = formatPromptAdherenceBlock(plan, 30)
  assert.ok(block.includes('扮演/剧中剧分配'))
  assert.ok(block.includes('司→父亲阿尔弗雷德'))
  assert.ok(block.includes('用户明确要求'))

  const missing = lintDialogueFidelity(
    {
      title: 'x',
      lines: [line('l1', '司', '我们开始排练吧。'), line('l2', '宁宁', '好。')]
    },
    { understanding: { ...plan.understanding } }
  )
  assert.ok(
    missing.issues.some(
      (issue) => issue.code === 'prompt_coverage_gap' && issue.message.includes('玛利亚')
    ),
    '台词里没说出的扮演分配要被点名'
  )
  const present = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '我演阿尔弗雷德，宁宁演女仆玛利亚，类演黑衣人奥格。'),
        line('l2', '宁宁', '嗯。')
      ]
    },
    { understanding: { ...plan.understanding } }
  )
  assert.equal(
    present.issues.filter((issue) => issue.code === 'prompt_coverage_gap').length,
    0,
    '分配被说出来后不再点名'
  )
})

test('linter flags a repeated "不是A，是B" explanatory tick', () => {
  const one = lintDialogueFidelity({
    title: 'x',
    lines: [
      line('l1', '类', '你演的不是色欲，是舍不得。'),
      line('l2', '司', '我才没有！'),
      line('l3', '类', '……')
    ]
  })
  assert.equal(one.issues.filter((issue) => issue.code === 'antithesis_tick').length, 0)
  const twice = lintDialogueFidelity({
    title: 'x',
    lines: [
      line('l1', '类', '你演的不是色欲，是舍不得。'),
      line('l2', '类', '阿尔弗雷德不是想占有，是怕失去。'),
      line('l3', '司', '……')
    ]
  })
  const ticks = twice.issues.filter((issue) => issue.code === 'antithesis_tick')
  assert.deepEqual(
    ticks.map((issue) => issue.lineId),
    ['l2'],
    '保留第一处，多出来的逐条点名'
  )
})

test('dialogue and critic prompts carry the adherence checklist and forbid spoken inner monologue', () => {
  const personas = loadPersonas({
    personaDirs: [path.join(REPO_ROOT, 'personas', 'pjsk')],
    personas: []
  })
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      title: '排演',
      event: '司把哥哥代入了自己',
      logline: '一句台词伤了妹妹',
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ],
      outline: ['日常', '入戏', '说错话', '追不上'],
      understanding: {
        explicitRequests: ['咲希听到那句话'],
        styleAnchor: '亲情催泪，从日常急转直下',
        sceneTexture: '司蹲在舞台边用胶带补道具，侧幕被风吹得沙沙响',
        characterHabits: [{ cast: '司', habit: '紧张时会转笔' }],
        emotionalTell: '笑到一半收住，手指停在半空',
        plotBeats: ['排练开始，司入戏', '司把哥哥代入自己', '司说错了台词', '咲希跑走，司追不上'],
        quotedLines: ['我讨厌咲希，如果咲希消失就好了'],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: DETAILED_PROMPT, personas, targetMinutes: 4.5 }
  )

  const prompt = buildDialoguePrompt(view, plan, {
    scene: DETAILED_PROMPT,
    personas,
    targetMinutes: 4.5
  })
  assert.ok(prompt.user.includes('台词只写说出口的话'))
  assert.ok(prompt.user.includes('不要动不动就以「……」开口'))
  assert.ok(prompt.user.includes('每个人听起来都必须是不同的真人'))
  assert.ok(!prompt.user.includes('内心独白用全角括号'), '不再要求写括号内心独白')
  assert.ok(!prompt.user.includes('（……其实昨晚改完后'), '示例里不再出现括号独白')
  assert.ok(prompt.user.includes('## 提示词贴合清单'))
  assert.ok(prompt.user.includes('风格基调：亲情催泪，从日常急转直下'))
  assert.ok(prompt.user.includes('3. 司说错了台词'))
  assert.ok(prompt.user.includes('必须原样出现的台词：「我讨厌咲希，如果咲希消失就好了」'))
  assert.ok(prompt.user.includes('目标约 45 句'), '句数预算随时长上浮')
  assert.ok(prompt.user.includes('像真人对话，不是轮流汇报心情'))
  assert.ok(prompt.user.includes('按真实场景写'))
  assert.ok(prompt.user.includes('情绪三拍'))
  assert.ok(prompt.user.includes('场景质感：司蹲在舞台边用胶带补道具'))
  assert.ok(prompt.user.includes('紧张时会转笔'))
  assert.ok(prompt.user.includes('情绪身体先行：笑到一半收住'))

  const block = formatPromptAdherenceBlock(plan, 45)
  assert.ok(block.includes('平均每个约 11 句'))
  assert.equal(formatPromptAdherenceBlock({ ...plan, understanding: undefined }, 45), '')

  const dialogue = {
    title: '排演',
    lines: [
      line('l1', '司', '咲希，今天也一起练吧！'),
      line('l2', '咲希', '好呀，哥哥。', { inner: '其实有点担心哥哥的状态' })
    ]
  }
  const direction = buildDirectionPrompt(view, plan, dialogue, {
    scene: DETAILED_PROMPT,
    personas,
    targetMinutes: 4.5
  })
  assert.ok(direction.user.includes('动作挑选：先读身体冲动'))
  assert.ok(direction.user.includes('表情挑选：先读潜台词'))
  assert.ok(direction.user.includes('本场物理质感'))
  assert.ok(direction.user.includes('紧张时会转笔'), '私人小习惯进入表演提示词')
  assert.ok(direction.user.includes('情绪最重的一拍'))
  const staging = buildStagingPrompt(view, plan, dialogue, {
    scene: DETAILED_PROMPT,
    personas,
    targetMinutes: 4.5
  })
  assert.ok(staging.user.includes('BGM 挑选：先定音乐功能'))
  assert.ok(staging.user.includes('场景质感：司蹲在舞台边用胶带补道具'))
  const critic = buildPersonaCriticPrompt(
    plan,
    dialogue,
    { scene: DETAILED_PROMPT, view, personas },
    [
      {
        lineId: 'l2',
        code: 'inner_monologue_spoken',
        severity: 'high',
        message: '台词里夹了内心独白'
      }
    ]
  )
  assert.ok(critic.user.includes('## 用户原始需求'))
  assert.ok(critic.user.includes(DETAILED_PROMPT.slice(0, 60)))
  assert.ok(critic.user.includes('（潜台词：其实有点担心哥哥的状态）'))
  assert.ok(critic.user.includes('台词只留说出口的话'))
  assert.ok(critic.user.includes('贴合用户原始需求'))
  assert.ok(critic.system.includes('"inner"'), 'Critic 可以顺带补潜台词')
})

test('prompt structure separates on-stage beats, backstory, knowledge boundaries and address rules', () => {
  const prompt =
    '后续，冬弥得知司在学校旧仓库里，带着彰人过来，结果司发现有冬弥就委婉的拒绝了，毕竟冬弥真的不能过来，不能被冬弥发现自己被触手寄生了，也不能被发现自己已经不是人类不是原来那个司了。被问为什么就转移话题，结果被彰人发现司前辈在转移话题。司把自己反锁在里面房间，冬弥和彰人根本不知道司前辈是怎么了。其实在那之前冬弥彰人两人在之前其实问过神代前辈，冬弥直觉感觉到神代前辈在说谎。搜索人设关系称呼，设定上冬弥彰人两人称呼司为司前辈，司则是直接称呼两人名字，冬弥彰人两人称呼类为神代前辈'
  const structure = extractPromptStructure(prompt)
  assert.deepEqual(structure.plotBeats, [
    '冬弥得知司在学校旧仓库里，带着彰人过来，结果司发现有冬弥就委婉的拒绝了，毕竟冬弥真的不能过来',
    '被问为什么就转移话题，结果被彰人发现司前辈在转移话题',
    '司把自己反锁在里面房间'
  ])
  assert.equal(structure.backstory.length, 1)
  assert.ok(structure.backstory[0].includes('问过神代前辈'))
  assert.ok(structure.knowledgeBoundaries.some((item) => item.includes('不能被冬弥发现')))
  assert.ok(structure.knowledgeBoundaries.some((item) => item.includes('不知道司前辈是怎么了')))
  assert.ok(structure.knowledgeBoundaries.some((item) => item.includes('在说谎')))
  assert.deepEqual(structure.addressRules, [
    '设定上冬弥彰人两人称呼司为司前辈',
    '司则是直接称呼两人名字',
    '冬弥彰人两人称呼类为神代前辈'
  ])
  assert.deepEqual(structure.metaInstructions, ['搜索人设关系称呼'])
  assert.deepEqual(splitPromptBeats(prompt), structure.plotBeats)
  assert.ok(!structure.plotBeats.some((beat) => beat.includes('触手')), '秘密边界不能混进情节点')

  const cast = [
    { name: '冬弥', fullName: '青柳冬弥' },
    { name: '彰人', fullName: '东云彰人' },
    { name: '司', fullName: '天马司' },
    { name: '类', fullName: '神代类' }
  ]
  const rules = extractPromptAddressRules(prompt, cast)
  const ruleMap = new Map(rules.map((rule) => [`${rule.from}>${rule.to}`, rule.zh]))
  assert.equal(ruleMap.get('冬弥>司'), '司前辈')
  assert.equal(ruleMap.get('彰人>司'), '司前辈')
  assert.equal(ruleMap.get('冬弥>类'), '神代前辈')
  assert.equal(ruleMap.get('彰人>类'), '神代前辈')
  assert.equal(ruleMap.get('司>冬弥'), '冬弥')
  assert.equal(ruleMap.get('司>彰人'), '彰人')
  assert.equal(ruleMap.has('司>类'), false, '「两人」应指前文提到的冬弥和彰人，不把类也算进去')
})

test('explicit prompt address rules override model and persona defaults', () => {
  const view = makeView()
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '前辈' },
        { modelId: 1002, name: '咲希', role: '妹妹' },
        { modelId: 1015, name: '宁宁', role: '朋友' }
      ],
      pairwiseAddress: [{ from: '司', to: '咲希', zh: '咲希' }],
      understanding: { explicitRequests: [], canonHooks: [], avoidList: [] }
    },
    view,
    {
      scene: '设定上天马司和宁宁都称呼咲希为「咲希酱」，咲希则是直接称呼两人名字',
      personas: [],
      targetMinutes: 3
    }
  )
  const map = new Map(plan.pairwiseAddress.map((rule) => [`${rule.from}>${rule.to}`, rule.zh]))
  assert.equal(map.get('司>咲希'), '咲希酱', '用户明确称呼覆盖模型输出')
  assert.equal(map.get('宁宁>咲希'), '咲希酱')
  assert.equal(map.get('咲希>司'), '司')
  assert.equal(map.get('咲希>宁宁'), '宁宁')
  assert.ok(plan.understanding.addressRules.length > 0)
})

test('prompt structure routes 自称 and unprefixed 读作/念作 pronunciation rules into addressRules', () => {
  const prompt =
    '要求日语称呼上司是直接称呼队友的名字的，宁宁是直接称呼队友的名字的，笑梦是称呼司为司君（司くん）、类为类君（類くん）、宁宁为小宁宁（寧々ちゃん）。类称呼司为司君（司くん）、宁宁为宁宁（寧々）、笑梦为笑梦君（えむくん）。（设定上笑梦读作えむ，类会称呼为えむくん），司自称我（おれ）。笑梦念成emu。司自称是未来的大明星。'
  const structure = extractPromptStructure(prompt)
  assert.ok(
    structure.addressRules.some((item) => item.includes('司自称我（おれ）')),
    `expected 自称 in addressRules, got: ${JSON.stringify(structure.addressRules)}`
  )
  assert.ok(
    structure.addressRules.some((item) => item.includes('笑梦读作えむ')),
    `expected 读作 in addressRules, got: ${JSON.stringify(structure.addressRules)}`
  )
  assert.ok(
    structure.addressRules.some((item) => item.includes('笑梦念成emu')),
    `expected 念成 in addressRules, got: ${JSON.stringify(structure.addressRules)}`
  )
  assert.ok(
    structure.plotBeats.some((item) => item.includes('未来的大明星')),
    '剧情性「自称是未来的大明星」应保留在 plotBeats'
  )
  assert.ok(!structure.plotBeats.some((item) => item.includes('司自称我（おれ）')))
})

test('honorific address mentions pull the addressed character into cast', () => {
  const model = (id, name, shortName, characterId, unit) => ({
    id,
    name,
    shortName,
    cloudId: shortName,
    path: `cloud/${shortName}/${shortName}.model3.json`,
    source: 'cloud',
    characterId,
    unit,
    outfitCategory: '常服',
    outfitLabel: '常服',
    isDefault: true,
    motions: [],
    facials: [],
    defaultMotion: '',
    defaultFacial: ''
  })
  const view = new CatalogView({
    models: [
      model(1, '青柳冬弥', '冬弥', 11, 'Vivid BAD SQUAD'),
      model(2, '东云彰人', '彰人', 12, 'Vivid BAD SQUAD'),
      model(3, '天马司', '司', 13, 'Wonderlands×Showtime'),
      model(4, '神代类', '类', 14, 'Wonderlands×Showtime')
    ],
    images: ['cloud/bg.jpg'],
    imageDetails: [
      {
        id: 'bg',
        file: 'cloud/bg.jpg',
        name: '旧仓库',
        description: '学校旧仓库',
        source: 'cloud'
      }
    ],
    voices: [],
    bgm: [],
    bgmDetails: []
  })
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1, name: '冬弥' },
        { modelId: 2, name: '彰人' }
      ]
    },
    view,
    {
      scene: '冬弥和彰人之前问过神代前辈，冬弥还叫了一声司前辈。',
      personas: [],
      targetMinutes: 3
    }
  )
  assert.deepEqual(
    plan.cast.map((member) => member.name).sort(),
    ['冬弥', '司', '彰人', '类'].sort()
  )
})

test('secret constraints are moved out of positive requests and leaks are flagged', () => {
  const view = makeView()
  const prompt =
    '司在旧仓库里拒绝咲希，不能让咲希发现自己被触手寄生了，也不能被发现自己已经不是人类。'
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司' },
        { modelId: 1002, name: '咲希' }
      ],
      understanding: {
        explicitRequests: ['不能让咲希发现自己被触手寄生了', '司拒绝咲希'],
        plotBeats: ['不能让咲希发现自己被触手寄生了', '司把门反锁'],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: prompt, personas: [], targetMinutes: 3 }
  )
  assert.deepEqual(plan.understanding.explicitRequests, ['司拒绝咲希'])
  assert.ok(plan.understanding.knowledgeBoundaries.some((item) => item.includes('触手')))
  assert.ok(plan.understanding.plotBeats.includes('司把门反锁'))
  assert.ok(!plan.understanding.plotBeats.some((item) => item.includes('触手')))

  const understanding = { ...plan.understanding }
  const safe = lintDialogueFidelity(
    {
      title: 'x',
      lines: [
        line('l1', '司', '咲希，今天真的不方便，你先回去吧。'),
        line('l2', '咲希', '……为什么？')
      ]
    },
    { understanding, cast: plan.cast }
  )
  assert.equal(
    safe.issues.filter((issue) => issue.code === 'prompt_secret_leak').length,
    0,
    '回避话题不算泄露秘密'
  )

  const leak = lintDialogueFidelity(
    {
      title: 'x',
      lines: [line('l1', '司', '其实我已经被触手寄生了。'), line('l2', '咲希', '……')]
    },
    { understanding, cast: plan.cast }
  )
  const leaks = leak.issues.filter((issue) => issue.code === 'prompt_secret_leak')
  assert.equal(leaks.length, 1)
  assert.equal(leaks[0].severity, 'high')
  assert.ok(leaks[0].message.includes('触手'))
  assert.equal(leaks[0].lineId, 'l1')

  const innerOnly = lintDialogueFidelity(
    {
      title: 'x',
      lines: [line('l1', '司', '……', { inner: '不能被发现的触手寄生' }), line('l2', '咲希', '……')]
    },
    { understanding, cast: plan.cast }
  )
  assert.equal(
    innerOnly.issues.filter((issue) => issue.code === 'prompt_secret_leak').length,
    0,
    '潜台词不念出来，不算泄露'
  )
})

test('user constraints propagate globally to shared prefix and every stage prompt', () => {
  const personas = loadPersonas({
    personaDirs: [path.join(REPO_ROOT, 'personas', 'pjsk')],
    personas: []
  })
  const view = makeView()
  const prompt =
    '司把咲希锁在门外，不能让咲希知道自己被寄生；其实在那之前咲希问过宁宁。设定上司称呼咲希为「咲希」，咲希直呼其名。'
  const plan = normalizeCastPlan(
    {
      cast: [
        { modelId: 1013, name: '司', role: '主演' },
        { modelId: 1002, name: '咲希', role: '妹妹' }
      ],
      understanding: {
        explicitRequests: ['司把咲希锁在门外'],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        canonHooks: [],
        avoidList: []
      }
    },
    view,
    { scene: prompt, personas, targetMinutes: 3 }
  )
  const prefix = buildSharedContextPrefix(plan, {
    scene: prompt,
    personas,
    targetMinutes: 3
  })
  assert.ok(prefix.includes('【用户原始要求（最高优先级'))
  assert.ok(prefix.includes(prompt), '原始提示词逐字进入所有阶段共享前缀')
  assert.ok(prefix.includes('前情背景'))
  assert.ok(prefix.includes('知识边界/秘密'))
  assert.ok(prefix.includes('用户指定称呼'))

  const dialogue = {
    title: 'x',
    lines: [line('l1', '司', '咲希，今天先回去吧。'), line('l2', '咲希', '……为什么？')]
  }
  const options = { scene: prompt, personas, targetMinutes: 3 }
  const polish = buildDialoguePolishPrompt(plan, dialogue, [], options)
  assert.ok(polish.user.includes('知识边界/秘密'))
  assert.ok(polish.user.includes('前情背景'))
  const direction = buildDirectionPrompt(view, plan, dialogue, options)
  assert.ok(direction.user.includes('知识边界/秘密'))
  assert.ok(direction.user.includes('司把咲希锁在门外'))
  const staging = buildStagingPrompt(view, plan, dialogue, options)
  assert.ok(staging.user.includes('知识边界/秘密'))
  assert.ok(staging.user.includes('前情背景'))
  const review = buildDirectorReviewPrompt(
    view,
    plan,
    {
      models: [],
      snippets: [
        {
          type: 'Talk',
          wait: true,
          delay: 0,
          data: { speaker: '司', content: '咲希，今天先回去吧。', modelId: 1013 }
        }
      ]
    },
    options
  )
  assert.ok(review.user.includes('知识边界/秘密'))
  assert.ok(review.system.includes('知识边界'))
})
