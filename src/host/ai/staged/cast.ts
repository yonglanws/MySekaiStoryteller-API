import type { CatalogModel } from '../../resources/resourceCatalog'
import {
  extractPairwiseAddressBook,
  inferUnitFromText,
  normalizeUnit,
  personaFor,
  type PersonaEntry
} from '../personas'
import {
  formatBgmPromptLine,
  formatImagePromptLine,
  isBackViewModel,
  type CatalogView
} from '../prompt'
import { normalizeScenarioEffectName } from '../scenarioCues'
import {
  alignSceneAmbient,
  ambientTimeHint,
  castMemberFor,
  extractPromptAddressRules,
  extractPromptStructure,
  extractQuotedLines,
  extractRequiredSpokenLines,
  extractRoleAssignments,
  formatCanonGroundingBrief,
  isBackstoryText,
  isKnowledgeBoundaryText,
  isRecord,
  isSingleLineRequest,
  isWriterDirectiveText,
  lineBudget,
  matchBgm,
  mergePairwiseAddresses,
  normalizeAmbient,
  normalizeBackground,
  normalizeCharacterGoals,
  normalizeCharacterHabits,
  normalizeTransitionKind,
  oneLine,
  personaSummary,
  resolveFirstModel,
  resolveModel,
  resolveScenePlaceBackground,
  splitPromptBeats,
  str,
  titleOrDefault,
  toBool,
  unwrapRecord
} from './helpers'
import type {
  QuickCastOptions,
  StagedCastMember,
  StagedCastPlan,
  StagedMessages,
  StagedPairwiseAddress,
  StagedPromptOptions,
  StagedPromptUnderstanding,
  StagedRetrievalQueries,
  StagedScenePlan
} from './types'

const EXPLICIT_GROUP_INTENT_RE =
  /大家|全员|全体|全团|全队|众人|成员们|其他成员|其余成员|队友们|各位|所有人|全員|みんな|三人|四人|五人|聚会|团建|live|演唱会|文化祭|ln线/i

const EXPLICIT_UNIT_NAME_RE =
  /leo\s*\/?\s*need|leoneed|more\s*more\s*jump|vivid\s*bad\s*squad|wonderlands|nightcord|25时|25時|(?:^|[^a-z])(?:mmj|vbs|wxs?|l\/n)(?:[^a-z]|$)/i

/** 允许 6~8 人明确点名的群像；Normal 模式仍只同屏 2 人，由调度轮换上场。 */
const EXPLICIT_OUTFIT_CONTEXT_RE =
  /练习室|练习服|練習服|校服|制服|私服|便服|演出服|队服|泳装|浴衣|和服|文化祭|女仆|执事|打工|礼服|睡衣/

/** 明确需要同一角色以多套造型/两个版本同场出现的提示词（如「另一个世界的自己」）。 */
const EXPLICIT_MULTI_VARIANT_CONTEXT_RE =
  /另一个世界|另一个自己|另一世界|平行世界|不同世界|不同时间线|另一套|两套|两种造型|不同造型|换装|换上|变身|小时候|童年|幼年|长大后|成年后|两个.{0,6}(?:自己|世界|版本|时间线)|(?:过去|未来|回忆|闪回).{0,8}(?:造型|服装|校服|私服)/

const MAX_CAST_MEMBERS = 8

function asksForGroupScene(scene: string, mentionedCount = 0): boolean {
  const cleaned = scene.replace(META_EVENT_STYLE_RE, '')
  if (EXPLICIT_GROUP_INTENT_RE.test(cleaned)) return true
  if (!EXPLICIT_UNIT_NAME_RE.test(cleaned) || !inferUnitFromText(cleaned)) return false
  // 只出现团名且没有把整团 4 人逐一写出来时按群像补全；已逐一写全 4 人则严格按点名角色。
  return mentionedCount === 0 || mentionedCount < 4
}

function modelCharacterKey(model: CatalogModel): string {
  return typeof model.characterId === 'number'
    ? `char:${model.characterId}`
    : `name:${(model.name || model.shortName || String(model.id)).toLowerCase()}`
}

const META_EVENT_STYLE_RE = /活动风格|活动剧情|活动卡面|活动向|20\d\d\s*年活动/g

const PERSON_LEFT_DELIM_RE = /[与和跟找对向把给连比让请由被、，。！？（）()“”"‘’'「」『』：:/\s]/

const PERSON_RIGHT_DELIM_RE = /[与和跟对向把给、，。！？（）()“”"‘’'「」『』：:/\s]/

const PERSON_HONORIFIC_SUFFIX_RE =
  /^(?:前辈|学长|学姐|同学|君|桑|小姐|先生|老师|姐|哥|酱|亲|さん|ちゃん|くん)/

function modelFamilyName(model: CatalogModel): string {
  const full = (model.name ?? '').trim()
  const short = (model.shortName ?? '').trim()
  if (full && short && full.length > short.length && full.endsWith(short)) {
    return full.slice(0, full.length - short.length)
  }
  return ''
}

function hasHonorificMention(scene: string, base: string): boolean {
  if (!base || base.length < 2) return false
  let idx = scene.indexOf(base)
  while (idx !== -1) {
    if (PERSON_HONORIFIC_SUFFIX_RE.test(scene.slice(idx + base.length))) return true
    idx = scene.indexOf(base, idx + 1)
  }
  return false
}

const SINGLE_CHAR_NON_NAME_WORDS: Record<string, RegExp> = {
  类: /类型|类似|种类|分类|人类|同类|这类|那类|此类|另类|肉类|酒类|鱼类|鸟类|门类|之类|各类|全类|品类|大类/,
  司: /公司|司机|上司|司令|司仪|司法|司空|司职|司马|有司/,
  遥: /遥远|遥望|遥控|逍遥|遥想|遥感|遥测|遥相|路遥/,
  奏: /演奏|合奏|伴奏|前奏|间奏|节奏|独奏|重奏|奏效|奏章|奏折|奏鸣|先斩后奏/,
  杏: /银杏|杏仁|杏花|杏色|杏黄|杏子|青杏/,
  铃: /铃声|铃铛|门铃|电铃|响铃|风铃|闹铃|哑铃|铃兰/,
  连: /连续|连线|连夜|连日|连同|连连|牵连|接连|连接|连带|连累|连衣|连忙|连载|连贯|连锁|连胜|连任|连长|连队|一连|连日|相连|流连/
}

function hasSingleCharNameMention(scene: string, shortName: string): boolean {
  if (!scene || shortName.length !== 1) return false
  const compoundRe = SINGLE_CHAR_NON_NAME_WORDS[shortName]
  let idx = scene.indexOf(shortName)
  while (idx !== -1) {
    const prev = idx > 0 ? scene[idx - 1] : ''
    const next = idx + 1 < scene.length ? scene[idx + 1] : ''
    const leftOk = idx === 0 || PERSON_LEFT_DELIM_RE.test(prev)
    const rightSepOk = idx + 1 === scene.length || PERSON_RIGHT_DELIM_RE.test(next)
    const honorificOk = PERSON_HONORIFIC_SUFFIX_RE.test(scene.slice(idx + 1))
    // 「连」作副词（如「连我都忘了」）高频误判，仅在明确人名并列/介词称谓且非后续代词时匹配
    const particleGuard =
      shortName !== '连' ||
      ((prev === '' || /[与和跟对向把给、，：:「『（\s]/.test(prev)) &&
        !/^[我你他她它这那谁也都很再]/.test(next))
    let spansCompound = false
    if (compoundRe) {
      const window2Left = scene.slice(Math.max(0, idx - 1), idx + 1)
      const window2Right = scene.slice(idx, Math.min(scene.length, idx + 2))
      const window3 = scene.slice(Math.max(0, idx - 1), Math.min(scene.length, idx + 2))
      const window4 = scene.slice(Math.max(0, idx - 2), Math.min(scene.length, idx + 3))
      if (
        compoundRe.test(window2Left) ||
        compoundRe.test(window2Right) ||
        compoundRe.test(window3) ||
        compoundRe.test(window4)
      ) {
        spansCompound = true
      }
    }
    if (!spansCompound && particleGuard && (leftOk || rightSepOk || honorificOk)) {
      return true
    }
    idx = scene.indexOf(shortName, idx + 1)
  }
  return false
}

function isModelMentionedInScene(
  scene: string,
  model: CatalogModel,
  familyCounts?: Map<string, number>
): boolean {
  if (model.name && scene.includes(model.name)) return true
  const short = (model.shortName ?? '').trim()
  if (!short) return false
  if (short.length >= 2 && scene.includes(short)) return true
  if (short.length === 1 && hasSingleCharNameMention(scene, short)) return true
  // 姓氏+敬语（如「神代前辈」）也要识别成点名；同姓多人时避免把两个都拉进 cast。
  const family = modelFamilyName(model)
  if (family.length >= 2) {
    const count = familyCounts?.get(family) ?? 1
    if (count <= 1 && hasHonorificMention(scene, family)) return true
  }
  return false
}

function findMentionedPrimaryModels(scene: string, models: CatalogModel[]): CatalogModel[] {
  const familyCounts = new Map<string, number>()
  for (const model of models) {
    const family = modelFamilyName(model)
    if (!family) continue
    familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1)
  }
  const seenChar = new Set<string>()
  const picked: CatalogModel[] = []
  for (const model of models) {
    const key =
      typeof model.characterId === 'number'
        ? `char:${model.characterId}`
        : `name:${model.name.toLowerCase()}`
    if (seenChar.has(key)) continue
    if (isModelMentionedInScene(scene, model, familyCounts)) {
      seenChar.add(key)
      picked.push(model)
    }
  }
  return picked
}

function isGroupPrompt(scene: string, view: CatalogView): boolean {
  if (view.models.length < 3) return false
  const mentionedCount = findMentionedPrimaryModels(scene, view.primaryModels()).length
  if (mentionedCount >= 3) return true
  const cleanedScene = scene.replace(META_EVENT_STYLE_RE, '')
  if (mentionedCount >= 1) {
    return EXPLICIT_GROUP_INTENT_RE.test(cleanedScene)
  }
  return (
    EXPLICIT_GROUP_INTENT_RE.test(cleanedScene) ||
    /社团|排练|25时|nightcord|leo\/need|mmj|vbs|ws|wxs|sekai/i.test(cleanedScene)
  )
}

// ---------------------------------------------------------------------------
// 第一段：选角与分幕节奏表（planEpisode）
// ---------------------------------------------------------------------------

function compactOutfitOptions(view: CatalogView, model: CatalogModel, scene: string): string {
  const variants = view.outfitsFor(model)
  if (variants.length <= 1) return ''
  const allowBack = /背影|背面|背对|back\s*view/i.test(scene)
  const frontVariants = allowBack ? variants : variants.filter((v) => !isBackViewModel(v))
  const pool = frontVariants.length > 0 ? frontVariants : variants
  // 每个服装大类取代表性变体，优先命中的场景服装/组合关键词放前，适配 576+ 云端模型目录
  const picked: CatalogModel[] = []
  const seenCats = new Set<string>()
  const sceneMatched = view.resolveOutfitVariant(model, scene)
  if (
    sceneMatched &&
    sceneMatched.id !== model.id &&
    (allowBack || !isBackViewModel(sceneMatched))
  ) {
    picked.push(sceneMatched)
    seenCats.add(sceneMatched.outfitCategory ?? sceneMatched.outfitLabel ?? '')
  }
  for (const variant of pool) {
    if (picked.length >= 6) break
    const cat = variant.outfitCategory || variant.outfitLabel || String(variant.id)
    if (cat === '特殊' && !/幼年|剪影|童年/.test(scene)) continue
    if (seenCats.has(cat)) continue
    seenCats.add(cat)
    picked.push(variant)
  }
  if (picked.length <= 1) return ''
  return ` [服装: ${picked.map((v) => `${v.outfitLabel || v.outfitCategory || '默认'}=${v.id}`).join(', ')}]`
}

export function buildCastPrompt(view: CatalogView, options: StagedPromptOptions): StagedMessages {
  const budget = lineBudget(options.targetMinutes)
  const primary = view.primaryModels()
  const mainRoster = primary.filter((m) => !m.isSubCharacter)
  const subRosterAll = primary.filter((m) => m.isSubCharacter)
  const subMentioned = subRosterAll.filter((m) => isModelMentionedInScene(options.scene, m))
  const subShown = [
    ...subMentioned,
    ...subRosterAll
      .filter((m) => !subMentioned.includes(m))
      .slice(0, Math.max(0, 12 - subMentioned.length))
  ]

  const mentionedModels = findMentionedPrimaryModels(options.scene, primary)
  const mentionedSet = new Set(mentionedModels.map((m) => m.id))
  const sceneUnitHint = inferUnitFromText(options.scene)
  const cleanedSceneForGroup = options.scene.replace(META_EVENT_STYLE_RE, '')
  const asksForGroup = asksForGroupScene(options.scene, mentionedModels.length)
  const groupStyle = isGroupPrompt(options.scene, view)
  const richRoster = mainRoster.length <= 6
  const models = mainRoster
    .map((model) => {
      const normalizedUnit = normalizeUnit(model.unit)
      const persona = personaFor(options.personas, model, {
        unitHint: sceneUnitHint ?? normalizedUnit,
        contextText: options.scene
      })
      const group = model.unit ? `（${model.unit}）` : persona?.group ? `（${persona.group}）` : ''
      const isFocused =
        richRoster ||
        mentionedSet.has(model.id) ||
        Boolean(sceneUnitHint && normalizeUnit(persona?.unit) === sceneUnitHint)
      const digest = personaSummary(
        persona,
        mentionedSet.has(model.id) ? 2200 : isFocused ? 1100 : 260
      )
      const outfits = compactOutfitOptions(view, model, options.scene)
      return `- modelId=${model.id} ${view.shortName(model)}${group}${outfits}${
        digest ? `\n${digest}` : ''
      }`
    })
    .join('\n')

  const subModelsBlock =
    subShown.length > 0
      ? `\n\n## 可选配角 / 特别角色（按需选用）\n${subShown
          .map((m) => {
            const p = subMentioned.includes(m)
              ? personaFor(options.personas, m, {
                  unitHint: sceneUnitHint ?? normalizeUnit(m.unit),
                  contextText: options.scene
                })
              : null
            const subDigest = p ? personaSummary(p, 900) : ''
            return `- modelId=${m.id} ${view.shortName(m)}${m.outfitLabel ? `（${m.outfitLabel}）` : ''}${
              subDigest ? `\n${subDigest}` : ''
            }`
          })
          .join('\n')}`
      : ''

  const candidateAddressBook =
    mentionedModels.length >= 2
      ? extractPairwiseAddressBook(
          options.personas,
          mentionedModels.map((m) => view.shortName(m)),
          {
            ...(sceneUnitHint ? { unitHint: sceneUnitHint } : {}),
            ...(options.scene ? { contextText: options.scene } : {})
          }
        )
      : []
  const candidateAddressBlock =
    candidateAddressBook.length > 0
      ? `\n\n## 候选角色已知人设称呼（pairwiseAddress 必须采纳；用户原文明确写出的称呼优先于这里）\n${candidateAddressBook
          .map((r) => `- ${r.from} → ${r.to}：「${r.zh}」${r.note ? `（${r.note}）` : ''}`)
          .join('\n')}`
      : ''
  const researchBriefBlock = options.researchBrief?.trim()
    ? `\n\n## 前置探索研究简报（已核实人设记忆、官方剧情与云端素材；用于核对事实，若与用户原始要求冲突一律以用户原始要求为准）\n${options.researchBrief.trim()}`
    : ''

  const backgrounds = view
    .imagePromptChoices(72, options.scene)
    .map((detail) => formatImagePromptLine(detail))
    .join('\n')

  const bgmList = view
    .bgmPromptChoices(32, options.scene)
    .map((detail) => formatBgmPromptLine(detail))
    .join('\n')

  const first = mainRoster[0] ?? view.models[0]
  const second = mainRoster[1] ?? view.models[1]
  const third = mainRoster[2] ?? view.models[2]
  const exampleCast = [
    {
      modelId: first?.id ?? 1,
      name: first ? view.shortName(first) : '角色A',
      role: '发起话题'
    },
    ...(second ? [{ modelId: second.id, name: view.shortName(second), role: '回应与吐槽' }] : []),
    ...(groupStyle && third
      ? [{ modelId: third.id, name: view.shortName(third), role: '中段加入/调和' }]
      : [])
  ]
  const firstBgm = view.bgmPromptChoices(10)[0]?.id ?? view.bgmPromptChoices(10)[0]?.file ?? ''
  const example = {
    title: '短标题',
    logline: '一句话概括这一场',
    event: '一个具体的小事件',
    background: view.defaultImage() || '背景文件名',
    cast: exampleCast,
    scenes: [
      {
        id: 's1',
        summary: '开场铺垫与日常进入',
        background: view.defaultImage() || '背景文件名',
        ambient: 'normal',
        telop: '放学后',
        placeInfo: '放学后的教室',
        transitionIn: 'black',
        activeCast: exampleCast.slice(0, 2).map((c) => c.name),
        bgm: firstBgm || 'keep'
      },
      {
        id: 's2',
        summary: '情绪转折或回忆插叙',
        background: view.defaultImage() || '背景文件名',
        ambient: 'evening',
        transitionIn: 'sideFade',
        activeCast: exampleCast.slice(0, 2).map((c) => c.name),
        bgm: 'silence'
      }
    ],
    outline: ['开场日常……', '小事件出现波澜……', '情绪转折/留白……', '温柔收束……'],
    understanding: {
      explicitRequests: ['用户明确要求的场景/事件/角色'],
      implicitSubtext: '潜台词与角色真正想说却没直接出口的情绪',
      relationshipDynamic: '所选角色之间当下的关系张力与相处模式',
      emotionalArc: '从起手到高潮再到余韵收尾的情绪弧光',
      turningPoint: '中段某一拍情绪温度转向的原因（如看见对方留下的笔记，语气从拘谨转为坦白）',
      openingMotif: '开场 1~4 句里出现的具体日常物件或感官细节',
      closingCallback: '结尾 2~3 句怎样轻描淡写地回扣这个意象，而不是总结道理',
      characterGoals:
        exampleCast.length > 0
          ? [
              {
                cast: exampleCast[0].name,
                wants: '表面上想达成的事',
                hides: '没说出口的担心或私心'
              }
            ]
          : [],
      sceneTexture: '本场的物理质感：谁手上在做什么、环境里有什么声音/光线/气味',
      characterHabits:
        exampleCast.length > 0
          ? [
              {
                cast: exampleCast[0].name,
                habit: '本场会露出的一个私人小习惯/小动作（不是通用口头禅）'
              }
            ]
          : [],
      emotionalTell: '情绪最重的那一拍，角色身体先于台词做了什么',
      plotBeats: [
        '按顺序要演出来的情节点：谁做了什么、导致什么（只写本场镜头里发生的事件；简短 4~8 条，详细分镜 6~16 条）'
      ],
      backstory: [
        '发生在当前场景之前的前情/背景（只作角色已知信息与对话暗示，不按顺序演成后续情节）；没有则留空数组'
      ],
      knowledgeBoundaries: [
        '谁隐瞒什么、绝不能让谁发现/知道什么、谁不知道什么、谁只是怀疑什么；没有则留空数组'
      ],
      addressRules: ['用户原文里明确写出的称呼设定（如「A称呼B为X」）；没有则留空数组'],
      quotedLines: ['提示词里用引号写出的台词，逐字照抄；没有则留空数组'],
      roleAssignments: [
        '用户点名的扮演/剧中剧分配（如「宁宁→玛利亚」「类→黑衣人奥格」）；没有则留空数组'
      ],
      styleAnchor: '一句话的题材与基调，如「剧中剧 + 恐怖题材的喜剧反差」',
      canonHooks: ['可自然呼应的官方设定、地点或过往事件'],
      avoidList: ['避免 OOC、说教式总结或套路化抒情']
    },
    pairwiseAddress:
      exampleCast.length >= 2
        ? [
            {
              from: exampleCast[0].name,
              to: exampleCast[1].name,
              zh: exampleCast[1].name,
              ja: exampleCast[1].name
            }
          ]
        : [],
    retrievalQueries: {
      plot: '与本场核心事件相关的官方剧情或过往经历',
      voice: `${exampleCast
        .slice(0, 2)
        .map((c) => c.name)
        .join(' ')} 日常互动对白与称呼`,
      worldview: '相关地点、社团/团体设定或关系背景'
    }
  }

  const preCastRagBlock = formatCanonGroundingBrief({
    ragContext: options.ragContext,
    stage: 'cast',
    maxChars: 1500
  })

  const mentionedLabels = mentionedModels
    .map((m) => `${view.shortName(m)}(modelId=${m.id})`)
    .join('、')
  const singleLine = isSingleLineRequest(options.scene)
  const castRule =
    view.models.length <= 2
      ? '从角色池选 1~2 名角色（默认 2 人；仅明确要求独白时选 1 人）。'
      : singleLine
        ? `用户明确要求只演一句/短句：只选用户点名的角色（${mentionedLabels || '1 人'}），不要加入额外角色，不要扩写剧情。`
        : mentionedModels.length >= 2
          ? `用户已明确点名出场角色（${mentionedLabels}），**这些角色必须全部入选，一个都不能漏**${
              asksForGroup
                ? `；用户同时要求团体/群像，建议选 **3~8 名角色** 参演（可在 8 人上限内补充同团体角色，但不得挤掉点名角色）。`
                : `，且未要求其他成员或群像加入：本次严格只选这 ${mentionedModels.length} 名角色，严禁擅自加入未点名的同组合队友或其他无关角色。`
            }`
          : mentionedModels.length === 1 && !asksForGroup
            ? `用户已明确点名「${mentionedLabels}」：若描述为单人独白则只选这 1 人；若需要对手戏且剧情隐含另一位搭档，最多再配 1 名最相关角色（共 1~2 人），切勿无故拉入未提及的多余队友。`
            : groupStyle
              ? `本场偏向团体/活动场景：建议选 **3~8 名角色** 参演${
                  sceneUnitHint ? `，优先从「${sceneUnitHint}」组合里选人，不要串到其他团` : ''
                }，用 scenes 或 stageGroup 安排每幕 1~2 人在场（官方 Normal 模式每次最多 2 人同台，通过 2 人交叠淡出淡入轮换上场）。`
              : '按场景需要选 **2~8 名角色**（双人对话选 2 人，日常同框为主、内心独白或思索时也允许切单人 Center 留白；团体/活动场景选 3~8 人并按场景或对话轮换保持每次最多 2 人在场；仅明确独白选 1 人），严禁擅自加入未提及的多余角色。'

  return {
    system: [
      '你是 Project SEKAI 风格视觉小说的编剧兼总导演。',
      '这是五阶段创作的第一轮（Episode Beat Sheet）：选角（1~8人）、设计小事件，并按剧情需要规划 1~3 幕节奏表（scenes；连续同时空对话只写 1 幕即可）。',
      '用户原始要求是最高优先级的第一真相源：先逐字逐句读原文，再拆解本场事件、前情背景、知识边界、称呼设定、风格与禁忌；用户明确写出的设定不得改写、合并或降级成泛泛概括。',
      '不要写台词正文，不要写动作编号。只输出一个 JSON 对象。'
    ].join('\n'),
    user: `## 用户原始要求（最高优先级：逐字逐句读原文，不要只依赖概括）
${options.scene}

- 语言：中文（台词 content 用中文，日文 ttsText 由宿主另行翻译）
- 目标时长：约 ${options.targetMinutes} 分钟，约 ${budget} 句台词（按 PJSK 配音与停顿约 7 秒/句换算，凝练紧凑，切勿注水拉长）
- 只演完一个核心事件或情绪弧光，禁止塞入多条无关支线${
    singleLine
      ? '\n- 用户明确要求只演一句/短句：目标时长与句数不是扩写理由，只保留用户指定的那一句/短句，禁止加戏。'
      : ''
  }${preCastRagBlock}

## 可选角色（modelId — 显示名；含重写人设记忆与关系；若角色有 [服装: ...=ID]，按场合直接选对应 modelId）
${models || '（资源目录为空）'}${subModelsBlock}${candidateAddressBlock}${researchBriefBlock}

## 可选背景（按场景地点、时段[白天/黄昏/夜晚/深夜]与[室内/室外]精准选择）
${backgrounds || '（目录暂未提供背景）'}

## 可选 BGM（按[情绪·节奏]选择；含 silence 静音切停）
${bgmList || '（可使用 keep 或 silence）'}

## 选角与分幕要求
- ${castRule}
- **服装贴合提示词**：用户点名了服装（演出服/队服/校服/私服/特定活动服）时，必须从该角色的 \`[服装: ...=ID]\` 里选对应的 modelId；同名服装不存在就选最接近的一档，并在 role 里注明，不能因为默认服装更熟就忽略。
- 若用户描述涉及明确的三方关系冲突（例如「真冬 + 真冬母亲 + 25时 KAITO」），请勿删掉核心当事人导致其余两人隔空争执，应一并选入 \`cast\`（通过 Normal 每次最多 2 人同框轮换呈现）；非「世界」持有者不直接肉身进入 SEKAI，虚拟歌手介入现实场景优先使用手机全息投影或梦境/错觉包装。
- 给每个角色标明本场功能（谁发起、谁回应、谁吐槽、谁压轴）。
- **自然分幕（1~3 幕 scenes，不强制凑数）**：
  - 同一地点、同一时段的连续对话只规划 **1 幕（s1）** 即可，切勿硬拆成 2~3 幕；仅当真正需要换地点、跳时间、插回忆或出入 SEKAI 时才拆出第 2~3 幕。
  - 每幕写明 \`id\`（s1/s2/s3）、\`summary\`、\`background\`（必须来自可用背景清单中的真实场景背景，严禁使用纯黑/纯色过渡幕布如 \`bg_a000000\` 或 \`特效与纯色\`）、\`ambient\`（normal/evening/night）、\`activeCast\`（1~2 名本幕起手在场角色名，Normal 模式每次最多 2 人）。
  - 合理规划转场与标题条：首幕可用 \`telop\`（时间/气氛短标题，如「放学后」）或 \`placeInfo\`（左上角地点条）；后续幕次可用 \`transitionIn\`：\`sideFade\`（横向遮罩擦除）、\`flashback\`（白光闪入回忆：WhiteOut->FlashbackIn->WhiteIn）、\`sekaiIn\`/\`sekaiOut\`（出入 SEKAI）或 \`black\`。
  - 若场景涉及回忆，标注 \`isFlashback: true\`、\`transitionIn: "flashback"\`；若涉及出入 SEKAI，标注 \`isSekai: true\` 与 \`sekaiIn\`/\`sekaiOut\`。
  - 善用 BGM 弧光：首幕（s1）必须从可用 BGM 清单选择贴合气氛的开场配乐（严禁首幕大段无声，只有 2~4 句冷开场且第 5 句前切入 BGM 才可留空）；中后段情绪转折或坦白前一幕可写 \`bgm: "silence"\`（对应官方 \`bgm00000\` 静音停曲留白），之后再接入情绪曲。
- title 是短标题（不超过 12 个字），logline 一句话，outline 4~6 条写“发生什么”。
- **先判断提示词是哪一种**：
  - **简短提示词（愿望）**：用户给的是「想看什么」——一个设定、一对关系、一种反差或一种情绪，而不是大纲。把它读成一句愿望，再替用户补出一个**具体、可信、有画面**的小事件：谁在什么地方想做成什么、什么挡在前面、哪一刻发生反转、最后落在哪种情绪上。处境要能同时逼出每个角色最像自己的那一面（性格、口头禅、关系里的默契或别扭）；结尾让用户的愿望**自然发生**，而不是由角色把它说出来。至少留一个让人记得住的具体细节（一个道具、一个习惯、一次误会或一句只有这对角色才会说的话），不要写成谁都能套用的普通探班/聊天日常。优先写人物之间真实会发生的拌嘴、误会与和解，不要写成围坐轮流谈心的座谈会。
  - **详细提示词（分镜）**：用户已经写好了剧情。提示词里的每个情节点都要按原顺序演出来，不得合并、跳过、颠倒因果或改写人物动机；用户给出的台词原样使用；题材风格（恐怖 / 悬疑 / 喜剧 / 催泪 / 剧中剧……）从头贯穿到尾。
- **先逐句拆解用户原文**：动笔前把原文分成五类——①本场按顺序发生的正面事件（plotBeats）；②发生在当前场景之前的前情/背景（backstory）；③谁隐瞒/不知道/怀疑什么、绝不能让谁发现什么（knowledgeBoundaries）；④用户明确给出的称呼设定（addressRules/pairwiseAddress）；⑤风格基调与禁忌（styleAnchor/avoidList）。用户写的否定式秘密约束不是要演出来的台词，而是不能违反的边界；用户明确写出的设定优先于通用模板与人设默认。若用户以「后续/续写/接着」开头或描述前情，按续篇处理：直接进入当前场景，前情只作背景/暗示，不要从头介绍人物或把前情当本场事件重演。
- **情节点表（plotBeats）**：把本场**镜头里按时间顺序发生**的情节点列成 4~8 条（详细分镜 6~16 条），每条一句话写「谁做了什么、导致什么」。详细提示词必须一条不漏地对应到用户原文：按用户原文的句子/段落拆，每个独立事件（含每一段「后续」）单独一条，**禁止把两个以上事件合并成一条**；用户写谁做了什么，就必须由谁来做，不能把「A 发现/通关/决定」改写成「B 直接讲解」。**前情背景（「在那之前/曾经/之前……」）、秘密边界（「不能让谁发现……」）与称呼设定不要塞进 plotBeats**，分别放进 backstory / knowledgeBoundaries / addressRules；简短提示词由你补全出有起承转合的情节点。
- **前情背景（backstory）**：把用户描述里发生在当前场景之前的事件/关系背景逐条列出（如「A 和 B 之前问过 C 某件事」）。它们只作为角色已知信息，在对话里自然提及、暗示或作为回忆依据即可；不要当成本场后续情节按顺序再演一遍。用户没有写前情则留空数组。
- **知识边界（knowledgeBoundaries）**：逐条写清「谁隐瞒什么、绝不能让谁知道/发现什么、谁不知道什么、谁只是怀疑什么」。秘密必须靠回避、改口、转移话题、沉默或试探演出来，**绝不能由角色直白说破，也不能让不知情的人表现得像已经知道**；只是怀疑的保持怀疑，不要擅自确认或揭穿。没有则留空数组。
- **称呼设定（addressRules）**：用户原文里明确写出的称呼设定逐条照抄（如「A 称呼 B 为 X」「A 直呼 B 名字」），并在 pairwiseAddress 里用准确 zh 落地；**用户指定称呼优先于人设默认与通用推断**。没有则留空数组。
- **扮演分配（roleAssignments）**：用户点名的剧中剧/扮演关系逐条列出（如「宁宁→玛利亚」「类→黑衣人奥格」），**连黑衣人、旁白、道具这类小角色也不能省**；后续台词阶段必须让角色亲口把分配说出来。没有则留空数组。
- **必用台词（quotedLines）**：提示词里用引号写出的台词，逐字照抄进数组；没有就留空数组。
- **风格基调（styleAnchor）**：一句话概括题材、情绪基调与叙事节奏，后续台词与表演都按它定调。
- **深度意图拆解（understanding）**：提炼显性要求（explicitRequests，只放正面事件，不要把「不能/不要让谁发现」这类负面约束或称呼设定塞进来）、潜台词（implicitSubtext）、角色关系张力（relationshipDynamic）、情绪弧光（emotionalArc）、中段转折点（turningPoint：情绪温度在哪一拍转向及动因）、开场日常意象（openingMotif：前 1~4 句出现的具体物件或感官细节）、收尾回扣（closingCallback：结尾 2~3 句怎样轻巧呼应开场意象，替代说教总结）、各角色表里动机（characterGoals：想得到什么 vs 隐瞒什么）、官方连续性钩子（canonHooks）与禁忌避坑清单（avoidList）。
- **场景质感（sceneTexture）**：写清本场谁的手上在做什么、环境里有什么声音/光线/气味（如「司蹲在舞台边用胶带补道具，侧幕被风吹得沙沙响」）。台词要长在这个质感上，人物手上有事做，不要两个人在真空里对话。
- **私人小习惯（characterHabits）**：给每个主要角色一个本场会露出的私人小习惯/小动作（转笔、拽袖口、把便当盒摆正、笑到一半收住），不是通用口头禅；后续台词与表演要自然用到，不要解释。
- **情绪身体先行（emotionalTell）**：指出情绪最重的那一拍，角色身体先于台词做了什么（手指停在半空、把杯子放歪、笑到一半收住），供表演阶段选动作。
- **两两称呼表（pairwiseAddress）**：列出入选角色彼此的准确官方中文称呼与日文称呼/敬语（如 zh/ja），供后续对白与日文配音翻译严格遵守；用户明确写出的称呼设定必须原样体现且优先级最高。
- **多面检索查询（retrievalQueries）**：给出 2~3 条简短精准的检索短语（plot 剧情事件、voice 角色互动口吻、worldview 地点/设定），用于下一阶段检索官方参考语料。

## 输出 JSON
${JSON.stringify(example)}

只输出 JSON 对象本身（紧凑写法，不要缩进或 markdown），不要解释。`
  }
}

/**
 * 快速选角：single/chat 只有一次主生成，先把 26 人缩到合适人数，
 * 避免把 26 份完整人设全部塞进主提示词。
 */
export function buildQuickCastPrompt(view: CatalogView, options: QuickCastOptions): StagedMessages {
  const primary = view.primaryModels()
  const roster = primary
    .filter(
      (m) =>
        !m.isSubCharacter ||
        (m.name && options.scene.includes(m.name)) ||
        (m.shortName && options.scene.includes(m.shortName))
    )
    .map((model) => {
      const persona = personaFor(options.personas, model)
      const summary = personaSummary(persona)
      const outfits = compactOutfitOptions(view, model, options.scene)
      return `- modelId=${model.id} ${view.shortName(model)}${outfits}${summary ? `：${summary}` : ''}`
    })
    .join('\n')
  const history = (options.history ?? [])
    .slice(-4)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n')
  return {
    system:
      '你是角色选择器。根据用户消息从角色池选最合适的角色（对话选 1~2 个，团体活动选 2~4 个）。只输出 JSON：{"cast":[modelId,...]}。',
    user: `用户说：${options.scene}\n${history ? `最近对话：\n${history}\n` : ''}\n可选角色：\n${roster}\n\n只输出 JSON。`
  }
}

function resolveCastNameList(
  rawList: unknown,
  cast: StagedCastMember[],
  view: CatalogView,
  personas: PersonaEntry[]
): string[] {
  const arr = Array.isArray(rawList) ? rawList : []
  const picked: string[] = []
  for (const item of arr) {
    const byName = cast.find(
      (c) =>
        c.name === str(item).trim() ||
        c.fullName === str(item).trim() ||
        String(c.modelId) === str(item).trim()
    )
    if (byName) {
      if (!picked.includes(byName.name)) picked.push(byName.name)
      continue
    }
    const model = resolveModel(view, personas, item)
    if (model) {
      const member = cast.find((c) => c.modelId === model.id)
      if (member && !picked.includes(member.name)) picked.push(member.name)
    }
  }
  return picked.slice(0, 3)
}

function promptItemKey(value: string): string {
  return value.replace(/[\s，。；、,.;:!?！？"'“”「」『』（）()]/g, '')
}

function appendPromptItem(target: string[], value: string, limit: number): void {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  if (!text) return
  const key = promptItemKey(text)
  if (!key) return
  const exists = target.some((item) => {
    const existing = promptItemKey(item)
    return existing === key || existing.includes(key) || key.includes(existing)
  })
  if (!exists && target.length < limit) target.push(text)
}

export function normalizeCastPlan(
  raw: unknown,
  view: CatalogView,
  options: StagedPromptOptions
): StagedCastPlan | null {
  const doc = unwrapRecord(raw, ['plan', 'cast_plan', 'episode', 'story'])
  if (!isRecord(doc)) return null

  const entries = Array.isArray(doc.cast)
    ? doc.cast
    : isRecord(doc.cast)
      ? Object.entries(doc.cast).map(([id, value]) =>
          typeof value === 'string'
            ? { model: value, modelId: id }
            : { ...(isRecord(value) ? value : {}), modelId: id }
        )
      : []

  type RawCastEntry = { model: CatalogModel; role: unknown }
  const rawByChar = new Map<string, RawCastEntry[]>()
  for (const entry of entries) {
    const item = typeof entry === 'string' ? { name: entry } : entry
    if (!isRecord(item)) continue
    let model = resolveFirstModel(view, options.personas, [
      item.model,
      item.modelId,
      item.id,
      item.name,
      item.shortName
    ])
    const outfitHint = str(item.outfit ?? item.costume ?? item.cloth ?? '').trim()
    if (model && outfitHint) {
      model = view.resolveOutfitVariant(model, outfitHint) ?? model
    }
    if (!model) continue
    const key = modelCharacterKey(model)
    const list = rawByChar.get(key) ?? []
    list.push({ model, role: item.role })
    rawByChar.set(key, list)
  }
  const multiVariantIntent = EXPLICIT_MULTI_VARIANT_CONTEXT_RE.test(options.scene)
  const sceneOutfitContext = EXPLICIT_OUTFIT_CONTEXT_RE.test(options.scene)
  const cast: StagedCastMember[] = []
  for (const [key, groupRaw] of rawByChar) {
    if (cast.length >= MAX_CAST_MEMBERS) break
    const group: RawCastEntry[] = []
    const seenModelIds = new Set<number>()
    for (const raw of groupRaw) {
      if (seenModelIds.has(raw.model.id)) continue
      seenModelIds.add(raw.model.id)
      group.push(raw)
    }
    const primary =
      view.primaryModels().find((candidate) => modelCharacterKey(candidate) === key) ?? group[0].model
    if (sceneOutfitContext && (group.length === 1 || !multiVariantIntent)) {
      const preferred = view.resolveOutfitVariant(primary, options.scene)
      if (preferred) {
        cast.push(castMemberFor(view, preferred, group[0].role))
        continue
      }
    }
    if (group.length > 1 && !multiVariantIntent) {
      // 未要求多套造型时，同角色多选视为重复：保留先出现的模型，避免出现幽灵在场角色。
      cast.push(castMemberFor(view, group[0].model, group[0].role))
      continue
    }
    for (const raw of group) {
      if (cast.length >= MAX_CAST_MEMBERS) break
      cast.push(castMemberFor(view, raw.model, raw.role))
    }
  }
  if (cast.length === 0) return null

  // 用户点名的角色必须真的进 cast。模型偶发会把「瑞希和绘名」写成同组合其他成员，
  // 或把「WS 四人」这类群像请求缩成一个人；这里做确定性兜底：
  // - 点名角色全部保留（不再按 5 人截断，明确点名的 6~8 人也全部入选）；
  // - 群像请求时在 8 人上限内补充同团成员（点名角色绝不被挤掉）；
  // - 非群像点名 >=2 时严格只留点名角色。
  const mentionedModels = findMentionedPrimaryModels(options.scene, view.primaryModels())
  const asksForGroup = asksForGroupScene(options.scene, mentionedModels.length)
  const sceneUnitHint = inferUnitFromText(options.scene)
  const singleLineScene = isSingleLineRequest(options.scene)
  const findExistingForModel = (model: CatalogModel): StagedCastMember | undefined => {
    const key = modelCharacterKey(model)
    return cast.find((member) => {
      const memberModel = view.modelById(member.modelId)
      return memberModel ? modelCharacterKey(memberModel) === key : false
    })
  }
  const findAllExistingForModel = (model: CatalogModel): StagedCastMember[] => {
    const key = modelCharacterKey(model)
    return cast.filter((member) => {
      const memberModel = view.modelById(member.modelId)
      return memberModel ? modelCharacterKey(memberModel) === key : false
    })
  }
  const memberCharacterKey = (member: StagedCastMember): string => {
    const memberModel = view.modelById(member.modelId)
    return memberModel ? modelCharacterKey(memberModel) : `id:${member.modelId}`
  }
  const hasCharacter = (list: StagedCastMember[], model: CatalogModel): boolean => {
    const key = modelCharacterKey(model)
    return list.some((member) => {
      const memberModel = view.modelById(member.modelId)
      return memberModel ? modelCharacterKey(memberModel) === key : false
    })
  }
  if (singleLineScene && mentionedModels.length >= 1) {
    const model = mentionedModels[0]
    cast.splice(0, cast.length, findExistingForModel(model) ?? castMemberFor(view, model, ''))
  } else if (mentionedModels.length >= 1) {
    const required = mentionedModels.slice(0, MAX_CAST_MEMBERS)
    const requiredMembers: StagedCastMember[] = []
    const seenRequiredIds = new Set<number>()
    for (const model of required) {
      const existing = findAllExistingForModel(model)
      const list = existing.length > 0 ? existing : [castMemberFor(view, model, '')]
      for (const member of list) {
        if (seenRequiredIds.has(member.modelId)) continue
        seenRequiredIds.add(member.modelId)
        requiredMembers.push(member)
      }
    }
    if (asksForGroup) {
      const requiredKeys = new Set(requiredMembers.map(memberCharacterKey))
      const extras = cast.filter(
        (member) =>
          !requiredKeys.has(memberCharacterKey(member)) &&
          (!sceneUnitHint ||
            normalizeUnit(view.modelById(member.modelId)?.unit) === sceneUnitHint)
      )
      const merged = [...requiredMembers, ...extras]
      if (sceneUnitHint) {
        const unitModels = view
          .primaryModels()
          .filter(
            (model) => !model.isSubCharacter && normalizeUnit(model.unit) === sceneUnitHint
          )
        for (const model of unitModels) {
          if (merged.length >= MAX_CAST_MEMBERS) break
          if (hasCharacter(merged, model)) continue
          merged.push(findExistingForModel(model) ?? castMemberFor(view, model, ''))
        }
      }
      cast.splice(0, cast.length, ...merged.slice(0, MAX_CAST_MEMBERS))
    } else if (mentionedModels.length >= 2) {
      cast.splice(0, cast.length, ...requiredMembers)
    } else if (!findExistingForModel(mentionedModels[0])) {
      cast.unshift(requiredMembers[0])
    }
  } else if (asksForGroup && sceneUnitHint) {
    // 用户只写了「Ln线 / 25时团建」这类组合名，没逐一点名：按组合名补齐整团成员。
    const unitModels = view
      .primaryModels()
      .filter((model) => !model.isSubCharacter && normalizeUnit(model.unit) === sceneUnitHint)
    if (unitModels.length >= 2) {
      cast.splice(
        0,
        cast.length,
        ...unitModels
          .slice(0, MAX_CAST_MEMBERS)
          .map((model) => findExistingForModel(model) ?? castMemberFor(view, model, ''))
      )
    }
  } else if (cast.length > MAX_CAST_MEMBERS) {
    cast.splice(MAX_CAST_MEMBERS)
  }
  const outline = Array.isArray(doc.outline)
    ? doc.outline
        .map((item) => oneLine(item, 200))
        .filter(Boolean)
        .slice(0, 8)
    : []

  const planBgHint = [
    options.scene,
    str(doc.event),
    str(doc.logline),
    cast.map((c) => c.name).join(' ')
  ]
    .filter(Boolean)
    .join(' ')
  const backgroundLock = view.explicitBackgroundLock(options.scene)
  const defaultBg =
    backgroundLock ||
    normalizeBackground(view, doc.background ?? doc.image ?? doc.scene, planBgHint)
  const rawScenes = Array.isArray(doc.scenes) ? doc.scenes : []
  const scenes: StagedScenePlan[] = []
  for (const [index, item] of rawScenes.slice(0, 4).entries()) {
    if (!isRecord(item)) continue
    const active = resolveCastNameList(
      item.activeCast ?? item.cast ?? item.speakers,
      cast,
      view,
      options.personas
    ).slice(0, 2)
    const fallbackActive =
      cast.length === 2
        ? cast.map((c) => c.name)
        : cast.slice(0, Math.min(2, cast.length)).map((c) => c.name)
    const isFlashback = toBool(item.isFlashback ?? item.flashback)
    const isSekai = toBool(item.isSekai ?? item.sekai)
    let transitionIn = normalizeTransitionKind(item.transitionIn ?? item.transition)
    if (isFlashback && transitionIn === 'black') transitionIn = 'flashback'
    if (isSekai && transitionIn === 'black') transitionIn = 'sekaiIn'
    const bgmRaw = str(item.bgm).trim()
    const bgm =
      bgmRaw.toLowerCase() === 'keep'
        ? 'keep'
        : bgmRaw.toLowerCase() === 'silence' || bgmRaw.toLowerCase() === 'bgm00000'
          ? 'silence'
          : matchBgm(view, bgmRaw)
    const effect = normalizeScenarioEffectName(item.scenarioEffect ?? item.effect)
    const scenePlaceInfo = oneLine(item.placeInfo ?? item.place, 40)
    const sceneTelop = oneLine(item.telop, 40)
    const sceneSummary = oneLine(item.summary ?? item.description, 160) || outline[index] || ''
    const rawAmbient = normalizeAmbient(item.ambient ?? item.timeOfDay)
    const castNameHint = cast.map((c) => c.name).join(' ')
    const sceneBgHint = [
      scenePlaceInfo,
      sceneTelop,
      ambientTimeHint(rawAmbient),
      castNameHint,
      sceneSummary
    ]
      .filter(Boolean)
      .join(' ')
    const placeBackground =
      !isFlashback && !isSekai
        ? resolveScenePlaceBackground(view, scenePlaceInfo, sceneTelop, sceneBgHint)
        : ''
    const sceneBackground =
      backgroundLock && !isFlashback && !isSekai
        ? backgroundLock
        : placeBackground ||
          normalizeBackground(view, item.background ?? item.image ?? defaultBg, sceneBgHint)
    const sceneBgDetail = view.canonicalImageEntry(sceneBackground)
    scenes.push({
      id: str(item.id).trim() || `s${index + 1}`,
      summary: sceneSummary,
      background: sceneBackground,
      ambient: alignSceneAmbient(rawAmbient, {
        telop: sceneTelop,
        backgroundEntry: sceneBgDetail,
        isFlashback
      }),
      ...(sceneTelop ? { telop: sceneTelop } : {}),
      ...(scenePlaceInfo ? { placeInfo: scenePlaceInfo } : {}),
      transitionIn,
      ...(isFlashback ? { isFlashback: true } : {}),
      ...(isSekai ? { isSekai: true } : {}),
      activeCast:
        active.length > 0
          ? active.slice(0, 2)
          : cast.length === 2
            ? cast.map((c) => c.name)
            : fallbackActive,
      ...(bgm ? { bgm } : {}),
      ...(effect ? { scenarioEffect: effect } : {})
    })
  }

  if (scenes.length === 0) {
    scenes.push({
      id: 's1',
      summary: oneLine(doc.event || doc.logline || options.scene, 160),
      background: defaultBg,
      ambient: 'normal',
      transitionIn: 'black',
      activeCast:
        cast.length === 2
          ? cast.map((c) => c.name)
          : cast.slice(0, Math.min(2, cast.length)).map((c) => c.name)
    })
  }

  const parseStringList = (val: unknown, limit = 6): string[] =>
    Array.isArray(val)
      ? val
          .map((item) => oneLine(item, 140))
          .filter(Boolean)
          .slice(0, limit)
      : []
  // 必引台词逐字保留原文，不能截断或改写术语，否则会和用户提示词对不上。
  // 模型偶尔会改写或补写引号内容；只接受在用户提示词原文中逐字出现的台词引用，
  // 标题/术语/曲名等普通引号短语已在 extractQuotedLines 里排除，不能混进硬校验。
  // 重复条目只保留一次。
  const sourceQuotes = extractRequiredSpokenLines(options.scene)
  const sourceQuoteSet = new Set(sourceQuotes)
  const singleLine = isSingleLineRequest(options.scene)
  const parseQuotedLines = (val: unknown): string[] => {
    const out: string[] = []
    if (!Array.isArray(val)) return out
    for (const item of val) {
      const quote = str(item).trim()
      if (!quote || out.includes(quote)) continue
      if (!sourceQuoteSet.has(quote)) continue
      out.push(quote)
    }
    return out
  }

  const promptStructure = extractPromptStructure(options.scene)
  const promptAddressRules = extractPromptAddressRules(options.scene, cast)

  let understanding: StagedPromptUnderstanding | undefined
  if (isRecord(doc.understanding)) {
    const u = doc.understanding
    const parsed: StagedPromptUnderstanding & {
      plotBeats: string[]
      backstory: string[]
      knowledgeBoundaries: string[]
      addressRules: string[]
      quotedLines: string[]
      roleAssignments: string[]
      styleAnchor: string
    } = {
      explicitRequests: parseStringList(u.explicitRequests),
      implicitSubtext: oneLine(u.implicitSubtext, 200),
      relationshipDynamic: oneLine(u.relationshipDynamic, 200),
      emotionalArc: oneLine(u.emotionalArc, 200),
      turningPoint: oneLine(u.turningPoint, 200),
      openingMotif: oneLine(u.openingMotif, 140),
      closingCallback: oneLine(u.closingCallback, 160),
      characterGoals: normalizeCharacterGoals(u.characterGoals),
      sceneTexture: oneLine(u.sceneTexture ?? u.texture ?? u.physicalTexture, 220),
      characterHabits: normalizeCharacterHabits(u.characterHabits ?? u.habits),
      emotionalTell: oneLine(u.emotionalTell ?? u.physicalTell ?? u.emotionalBeat, 180),
      plotBeats: parseStringList(u.plotBeats ?? u.beats, 16),
      backstory: parseStringList(
        u.backstory ?? u.priorEvents ?? u.previousEvents ?? u.context ?? u.前情,
        8
      ),
      knowledgeBoundaries: parseStringList(
        u.knowledgeBoundaries ??
          u.knowledgeBoundary ??
          u.secrets ??
          u.hiddenTruths ??
          u.informationBoundaries,
        12
      ),
      addressRules: parseStringList(
        u.addressRules ?? u.addressRule ?? u.addressing ?? u.addressSettings,
        12
      ),
      quotedLines: parseQuotedLines(u.quotedLines ?? u.quotes),
      roleAssignments: parseStringList(
        u.roleAssignments ?? u.roleAssignment ?? u.playRoles ?? u.roles,
        8
      ),
      styleAnchor: oneLine(u.styleAnchor ?? u.style, 80),
      ...(singleLine ? { singleLineRequest: true } : {}),
      canonHooks: parseStringList(u.canonHooks),
      avoidList: parseStringList(u.avoidList)
    }

    // 显性要求只保留正面事件：模型误把「不能让谁发现…」或称呼设定塞进 explicitRequests 时，
    // 归位到知识边界/称呼设定，避免后续贴合检查反过来逼角色把秘密说出口。
    const positiveRequests: string[] = []
    for (const request of parsed.explicitRequests) {
      if (isKnowledgeBoundaryText(request)) {
        appendPromptItem(parsed.knowledgeBoundaries, request, 12)
      } else if (extractPromptStructure(request).addressRules.length > 0) {
        appendPromptItem(parsed.addressRules, request, 12)
      } else if (isWriterDirectiveText(request)) {
        appendPromptItem(parsed.avoidList, request, 8)
      } else {
        appendPromptItem(positiveRequests, request, 8)
      }
    }
    parsed.explicitRequests = positiveRequests

    // 模型把前情或秘密边界误写进 plotBeats 时移到对应栏目，别让它们被当成后续情节按顺序演出。
    const keptBeats: string[] = []
    for (const beat of parsed.plotBeats) {
      if (isKnowledgeBoundaryText(beat)) {
        appendPromptItem(parsed.knowledgeBoundaries, beat, 12)
        continue
      }
      const matchesBackstory = promptStructure.backstory.some((item) => {
        const itemKey = promptItemKey(item)
        const beatKey = promptItemKey(beat)
        return (
          Boolean(itemKey && beatKey) && (itemKey.includes(beatKey) || beatKey.includes(itemKey))
        )
      })
      if (isBackstoryText(beat) || matchesBackstory) {
        appendPromptItem(parsed.backstory, beat, 8)
        continue
      }
      keptBeats.push(beat)
    }
    parsed.plotBeats = keptBeats

    // 模型漏抄或只抄回一部分时用原文补齐：提示词里所有引号台词都必须进入 quotedLines，
    // 不能因为规划阶段偷懒而丢掉必引台词。
    const mergedQuotes = [...parsed.quotedLines]
    for (const quote of sourceQuotes) {
      if (!mergedQuotes.includes(quote)) mergedQuotes.push(quote)
    }
    parsed.quotedLines = mergedQuotes
    if (parsed.roleAssignments.length === 0) {
      parsed.roleAssignments = extractRoleAssignments(
        options.scene,
        cast.map((member) => member.name)
      )
    }
    if (parsed.plotBeats.length === 0) {
      // 只在提示词本身已经写成多句剧情时才切分兜底；一句话愿望留给规划自己补
      const fallbackBeats = splitPromptBeats(options.scene)
      if (fallbackBeats.length >= 2) parsed.plotBeats = fallbackBeats
    }
    // 用户原文里确定性的前情/知识边界/称呼/禁忌永远补进理解块（模型漏填也不丢）。
    for (const item of promptStructure.backstory) appendPromptItem(parsed.backstory, item, 8)
    for (const item of promptStructure.knowledgeBoundaries) {
      appendPromptItem(parsed.knowledgeBoundaries, item, 12)
    }
    for (const item of promptStructure.addressRules) appendPromptItem(parsed.addressRules, item, 12)
    for (const item of promptStructure.constraints) appendPromptItem(parsed.avoidList, item, 8)

    if (
      parsed.explicitRequests.length > 0 ||
      parsed.implicitSubtext ||
      parsed.relationshipDynamic ||
      parsed.emotionalArc ||
      parsed.turningPoint ||
      parsed.openingMotif ||
      parsed.closingCallback ||
      (parsed.characterGoals?.length ?? 0) > 0 ||
      Boolean(parsed.sceneTexture) ||
      (parsed.characterHabits?.length ?? 0) > 0 ||
      Boolean(parsed.emotionalTell) ||
      parsed.plotBeats.length > 0 ||
      parsed.backstory.length > 0 ||
      parsed.knowledgeBoundaries.length > 0 ||
      parsed.addressRules.length > 0 ||
      parsed.quotedLines.length > 0 ||
      parsed.roleAssignments.length > 0 ||
      Boolean(parsed.styleAnchor) ||
      Boolean(parsed.singleLineRequest) ||
      parsed.canonHooks.length > 0 ||
      parsed.avoidList.length > 0
    ) {
      understanding = parsed
    }
  }
  // 规划阶段完全没给 understanding 时，扮演分配、必引台词与确定性约束仍不能丢：直接从原文兜底成最小理解块。
  if (!understanding) {
    const roles = extractRoleAssignments(
      options.scene,
      cast.map((member) => member.name)
    )
    const quotedLines = extractRequiredSpokenLines(options.scene)
    const fallbackBeats = promptStructure.plotBeats.length >= 2 ? promptStructure.plotBeats : []
    const hasStructure =
      fallbackBeats.length > 0 ||
      promptStructure.backstory.length > 0 ||
      promptStructure.knowledgeBoundaries.length > 0 ||
      promptStructure.addressRules.length > 0 ||
      promptStructure.constraints.length > 0 ||
      singleLine
    if (roles.length > 0 || quotedLines.length > 0 || hasStructure) {
      understanding = {
        explicitRequests: [],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        ...(singleLine ? { singleLineRequest: true } : {}),
        ...(fallbackBeats.length > 0 ? { plotBeats: fallbackBeats } : {}),
        ...(promptStructure.backstory.length > 0 ? { backstory: promptStructure.backstory } : {}),
        ...(promptStructure.knowledgeBoundaries.length > 0
          ? { knowledgeBoundaries: promptStructure.knowledgeBoundaries }
          : {}),
        ...(promptStructure.addressRules.length > 0
          ? { addressRules: promptStructure.addressRules }
          : {}),
        ...(quotedLines.length > 0 ? { quotedLines } : {}),
        ...(roles.length > 0 ? { roleAssignments: roles } : {}),
        canonHooks: [],
        avoidList: promptStructure.constraints
      }
    }
  }

  let rawPairwiseAddress: StagedPairwiseAddress[] | undefined
  if (Array.isArray(doc.pairwiseAddress)) {
    const list: StagedPairwiseAddress[] = []
    for (const item of doc.pairwiseAddress.slice(0, 12)) {
      if (!isRecord(item)) continue
      const from = oneLine(item.from, 24)
      const to = oneLine(item.to, 24)
      const zh = oneLine(item.zh ?? item.cn ?? item.address, 24)
      const ja = oneLine(item.ja ?? item.jp, 24)
      if (!from || !to || (!zh && !ja)) continue
      list.push({ from, to, zh: zh || to, ...(ja ? { ja } : {}) })
    }
    if (list.length > 0) rawPairwiseAddress = list
  }
  const planContext = [options.scene, str(doc.event), str(doc.logline), ...outline]
    .filter(Boolean)
    .join('\n')
  const planUnitHint = inferUnitFromText(planContext)
  // 用户明确写出的称呼规则排在最后合并：覆盖人设默认与模型推断，优先级最高。
  const pairwiseCandidates = [...(rawPairwiseAddress ?? []), ...promptAddressRules]
  const pairwiseAddress = mergePairwiseAddresses(
    options.personas,
    cast.map((c) => c.name),
    pairwiseCandidates.length > 0 ? pairwiseCandidates : undefined,
    {
      ...(planUnitHint ? { unitHint: planUnitHint } : {}),
      ...(planContext ? { contextText: planContext } : {})
    }
  )

  let retrievalQueries: StagedRetrievalQueries | undefined
  if (isRecord(doc.retrievalQueries)) {
    const rq = doc.retrievalQueries
    const plot = oneLine(rq.plot, 120)
    const voice = oneLine(rq.voice, 120)
    const worldview = oneLine(rq.worldview, 120)
    if (plot || voice || worldview) {
      retrievalQueries = {
        ...(plot ? { plot } : {}),
        ...(voice ? { voice } : {}),
        ...(worldview ? { worldview } : {})
      }
    }
  }

  return {
    title: titleOrDefault(doc.title, options.title ?? ''),
    event: oneLine(doc.event || doc.logline || options.scene, 300),
    logline: oneLine(doc.logline, 300),
    outline: outline.length > 0 ? outline : scenes.map((s) => s.summary).filter(Boolean),
    cast,
    background: scenes[0]?.background || defaultBg,
    ...(backgroundLock ? { backgroundLock } : {}),
    scenes,
    ...(understanding ? { understanding } : {}),
    ...(pairwiseAddress ? { pairwiseAddress } : {}),
    ...(retrievalQueries ? { retrievalQueries } : {})
  }
}

/** 选角失败时的退路：优先匹配台词里点名的角色（按角色去重且优先正面模型），否则按目录顺序取前两名。 */
export function fallbackCastPlan(view: CatalogView, options: StagedPromptOptions): StagedCastPlan {
  const sorted = [...view.models].sort(
    (a, b) =>
      Number(isBackViewModel(a)) - Number(isBackViewModel(b)) ||
      Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
      a.id - b.id
  )
  const pool: CatalogModel[] = []
  const seenChar = new Set<string>()
  for (const model of sorted) {
    const key =
      typeof model.characterId === 'number'
        ? `char:${model.characterId}`
        : `name:${model.name.toLowerCase()}`
    if (seenChar.has(key)) continue
    seenChar.add(key)
    pool.push(model)
  }
  const mentioned = findMentionedPrimaryModels(options.scene, pool)
  const singleLine = isSingleLineRequest(options.scene)
  const fallbackUnitHint = inferUnitFromText(options.scene)
  const mentionedModels = singleLine
    ? mentioned.slice(0, 1)
    : mentioned.length >= 2
      ? mentioned.slice(0, MAX_CAST_MEMBERS)
      : mentioned.length === 1 && asksForGroupScene(options.scene, mentioned.length)
        ? (() => {
            const unitModels = pool.filter(
              (model) =>
                model.id !== mentioned[0].id && normalizeUnit(model.unit) === fallbackUnitHint
            )
            return [mentioned[0], ...unitModels].slice(0, MAX_CAST_MEMBERS)
          })()
        : pool.slice(0, Math.min(2, pool.length))
  const models = mentionedModels.length > 0 ? mentionedModels : pool.slice(0, Math.min(2, pool.length))
  const cast = models.map((model) => castMemberFor(view, model))
  const backgroundLock = view.explicitBackgroundLock(options.scene)
  const bg =
    backgroundLock ||
    view.pickScenicFallbackImage(`${options.scene} ${cast.map((c) => c.name).join(' ')}`) ||
    view.defaultImage()
  const promptStructure = extractPromptStructure(options.scene)
  const promptAddressRules = extractPromptAddressRules(options.scene, cast)
  const pairwiseAddress = mergePairwiseAddresses(
    options.personas,
    cast.map((c) => c.name),
    promptAddressRules.length > 0 ? promptAddressRules : undefined,
    {
      ...(fallbackUnitHint ? { unitHint: fallbackUnitHint } : {}),
      ...(options.scene ? { contextText: options.scene } : {})
    }
  )
  const quotedLines = extractRequiredSpokenLines(options.scene)
  const roles = extractRoleAssignments(
    options.scene,
    cast.map((member) => member.name)
  )
  const fallbackBeats = promptStructure.plotBeats.length >= 2 ? promptStructure.plotBeats : []
  const hasUnderstanding =
    quotedLines.length > 0 ||
    roles.length > 0 ||
    fallbackBeats.length > 0 ||
    promptStructure.backstory.length > 0 ||
    promptStructure.knowledgeBoundaries.length > 0 ||
    promptStructure.addressRules.length > 0 ||
    promptStructure.constraints.length > 0 ||
    singleLine
  return {
    title: options.title ?? '',
    event: oneLine(options.scene, 300),
    logline: '',
    outline: [],
    cast,
    background: bg,
    ...(backgroundLock ? { backgroundLock } : {}),
    ...(hasUnderstanding
      ? {
          understanding: {
            explicitRequests: [],
            implicitSubtext: '',
            relationshipDynamic: '',
            emotionalArc: '',
            ...(singleLine ? { singleLineRequest: true } : {}),
            ...(fallbackBeats.length > 0 ? { plotBeats: fallbackBeats } : {}),
            ...(promptStructure.backstory.length > 0
              ? { backstory: promptStructure.backstory }
              : {}),
            ...(promptStructure.knowledgeBoundaries.length > 0
              ? { knowledgeBoundaries: promptStructure.knowledgeBoundaries }
              : {}),
            ...(promptStructure.addressRules.length > 0
              ? { addressRules: promptStructure.addressRules }
              : {}),
            ...(quotedLines.length > 0 ? { quotedLines } : {}),
            ...(roles.length > 0 ? { roleAssignments: roles } : {}),
            canonHooks: [],
            avoidList: promptStructure.constraints
          }
        }
      : {}),
    ...(pairwiseAddress ? { pairwiseAddress } : {}),
    scenes: [
      {
        id: 's1',
        summary: oneLine(options.scene, 160),
        background: bg,
        ambient: 'normal',
        transitionIn: 'black',
        activeCast: cast.slice(0, Math.min(2, cast.length)).map((c) => c.name)
      }
    ]
  }
}
