import type { CatalogModel } from '../../resources/resourceCatalog'
import {
  extractPairwiseAddressBook,
  inferUnitFromText,
  normalizeUnit,
  personaFor,
  type PersonaEntry
} from '../personas'
import {
  entriesShareLocation,
  formatBgmPromptLine,
  formatImagePromptLine,
  isBackViewModel,
  isSolidOrCurtainBackground,
  type CatalogView
} from '../prompt'
import { normalizeScenarioEffectName } from '../scenarioCues'
import { findUserRequestedBgm } from '../bgmGuard'
import {
  EXPLICIT_OUTFIT_WORD_RE,
  extractPromptCastIntent,
  inferExplicitUnitsFromText,
  isCatalogModelMentioned,
  isVsCharacterModel,
  modelUnitKey,
  unitMainModels,
  unitVirtualSingers,
  vsUnitKeyOf,
  type CastUnitKey,
  type PromptCastIntent
} from '../castIntent'
import {
  alignSceneAmbient,
  ambientTimeHint,
  castMemberFor,
  extractPromptAddressRules,
  extractPromptStructure,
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

/** 允许 6~8 人明确点名的群像；Normal 模式仍只同屏 2 人，由调度轮换上场。 */
const EXPLICIT_OUTFIT_CONTEXT_RE =
  /练习室|练习服|練習服|校服|制服|私服|便服|演出服|队服|泳装|浴衣|和服|文化祭|女仆|执事|打工|礼服|睡衣/

/** 明确需要同一角色以多套造型/两个版本同场出现的提示词（如「另一个世界的自己」）。 */
const EXPLICIT_MULTI_VARIANT_CONTEXT_RE =
  /另一个世界|另一个自己|另一世界|平行世界|不同世界|不同时间线|另一套|两套|两种造型|不同造型|换装|换上|变身|小时候|童年|幼年|长大后|成年后|两个.{0,6}(?:自己|世界|版本|时间线)|(?:过去|未来|回忆|闪回).{0,8}(?:造型|服装|校服|私服)/

const MAX_CAST_MEMBERS = 8
const MAX_EXPLICIT_CAST_MEMBERS = 16
const MAX_MULTI_UNIT_CAST_MEMBERS = 28
const MAX_ALL_CHARACTERS = 30
const MAX_PLAN_SCENES = 8

const META_EVENT_STYLE_RE = /活动风格|活动剧情|活动卡面|活动向|20\d\d\s*年活动/g

function asksForGroupScene(scene: string, intent?: PromptCastIntent): boolean {
  if (intent?.singleLine || isSingleLineRequest(scene)) return false
  const baseGroup = intent
    ? intent.asksForGroupExpansion
    : /其他成员|其余成员|全团|全员|全体|所有成员|全部成员|大家|各位|众人|群像/.test(
        scene.replace(META_EVENT_STYLE_RE, '')
      )
  const uScope = intent?.explicitUnitScope
  // 「杏拉着vbs去猪圈」「带着mmj出门」：单成员 + 明确团名集体作宾语，按团群像处理
  const dragsUnit =
    Boolean(uScope) &&
    /拉着\s*(?:vbs|mmj|ln|l\/n|ws|wonderlands|25时)|带着\s*(?:vbs|mmj|ln|l\/n|ws|25时)|叫上\s*(?:vbs|mmj|ln|ws)|喊上\s*(?:vbs|mmj|ln|ws)/i.test(
      scene
    )
  const bareUnitOnly = Boolean(uScope) && (intent?.mentionedBase.length ?? 0) === 0
  // 明确写出团名（如「mmj线」「Ln线」「25时」）但没逐一点齐 4 人：按整团群像补全（用显式团关键词而非姓名投票）
  const namedUnitPartialGroup = Boolean(uScope) && (intent?.mentionedBase.length ?? 0) < 4
  // 「vbs四人 / ws四人」明确点出某团人数，即使后面还有配角名也按整团补齐
  const unitSizeCue =
    /(?:vbs|mmj|ws|ln|l\/n|25时|雷欧尼|leo\s*\/?\s*need)\s*(?:的)?\s*(?:四人|4人|五人|5人|三人|3人)/i.test(
      scene
    )
  const multiUnitCast =
    (intent?.explicitUnits.length ?? 0) >= 2 &&
    ((intent?.mentionedBase.length ?? 0) < 4 || Boolean(intent?.asksForGroupExpansion))
  return Boolean(
    baseGroup || dragsUnit || bareUnitOnly || namedUnitPartialGroup || unitSizeCue || multiUnitCast
  )
}

function modelCharacterKey(model: CatalogModel): string {
  return typeof model.characterId === 'number'
    ? `char:${model.characterId}`
    : `name:${(model.name || model.shortName || String(model.id)).toLowerCase()}`
}

function memberCharKey(view: CatalogView, member: Pick<StagedCastMember, 'modelId'>): string {
  const model = view.modelById(member.modelId)
  return model ? modelCharacterKey(model) : `id:${member.modelId}`
}

function isModelMentionedInScene(
  scene: string,
  model: CatalogModel,
  personas?: PersonaEntry[]
): boolean {
  return isCatalogModelMentioned(scene, model, personas)
}

function isGroupPrompt(scene: string, view: CatalogView, personas: PersonaEntry[] = []): boolean {
  if (view.models.length < 3) return false
  const intent = extractPromptCastIntent(view, scene, personas)
  return asksForGroupScene(scene, intent) || intent.mentioned.length >= 3
}

/**
 * 统一把 LLM 选出的 cast 与确定性点名/团群像意图合并收敛。
 * normalizeCastPlan 与 fallbackCastPlan 共用，保证 LLM 截断/跑歪甚至完全失败时演员表也不跑偏。
 */
function assembleDeterministicCast(
  view: CatalogView,
  options: StagedPromptOptions,
  llmCast: StagedCastMember[],
  intent: PromptCastIntent
): StagedCastMember[] {
  const scene = options.scene
  const isGroup = asksForGroupScene(scene, intent)
  const outfitSceneContext =
    EXPLICIT_OUTFIT_WORD_RE.test(scene) || /练习室|练习服|排练室/.test(scene)

  const memberModel = (m: StagedCastMember): CatalogModel | null => view.modelById(m.modelId)

  // 为某个被点名角色挑最终模型：优先保留 LLM 选的合适变体与 role；若用户明确指定了团版/服装则强制对齐
  const memberForPreferred = (base: CatalogModel, preferred: CatalogModel): StagedCastMember => {
    const existing = llmCast.find((c) => {
      const cm = memberModel(c)
      return cm ? modelCharacterKey(cm) === modelCharacterKey(base) : false
    })
    const existingModel = existing ? memberModel(existing) : null
    let chosenModel = preferred
    if (existingModel) {
      const sameChar = modelCharacterKey(existingModel) === modelCharacterKey(preferred)
      if (sameChar) {
        if (isVsCharacterModel(preferred) && vsUnitKeyOf(preferred)) {
          // 团版歌姬必须是对应世界线的变体（不能拿原皮 normal 糊弄 25 时/空白世界）
          chosenModel = preferred
        } else if (outfitSceneContext) {
          const wanted = view.resolveOutfitVariant(base, scene) ?? preferred
          chosenModel = wanted
        } else {
          chosenModel = existingModel
        }
      }
    }
    return castMemberFor(view, chosenModel, existing?.role ?? '')
  }

  const requiredMembers: StagedCastMember[] = []
  for (let i = 0; i < intent.mentioned.length; i++) {
    const pref = intent.mentioned[i]
    const base = intent.mentionedBase[i] ?? pref
    if (intent.multiVariantIntent) {
      const bck = modelCharacterKey(base)
      const existingVariants = llmCast.filter((c) => {
        const cm = memberModel(c)
        return cm && modelCharacterKey(cm) === bck
      })
      if (existingVariants.length > 0) {
        for (const ev of existingVariants) {
          if (!requiredMembers.some((x) => x.modelId === ev.modelId)) requiredMembers.push(ev)
        }
        continue
      }
    }
    const m = memberForPreferred(base, pref)
    const isDup = requiredMembers.some((x) =>
      intent.multiVariantIntent
        ? x.modelId === m.modelId
        : memberCharKey(view, x) === memberCharKey(view, m)
    )
    if (!isDup) requiredMembers.push(m)
  }

  const singleLine = intent.singleLine || isSingleLineRequest(scene)
  if (singleLine && requiredMembers.length >= 1) {
    return requiredMembers.slice(0, 1)
  }
  if (singleLine && llmCast.length > 0) {
    return llmCast.slice(0, 1)
  }

  const multiUnitGroup = intent.explicitUnits.length >= 2 && isGroup
  const hardCap = intent.wantsAllCharacters
    ? MAX_ALL_CHARACTERS
    : multiUnitGroup
      ? MAX_MULTI_UNIT_CAST_MEMBERS
      : isGroup
        ? MAX_EXPLICIT_CAST_MEMBERS
        : MAX_EXPLICIT_CAST_MEMBERS

  const result: StagedCastMember[] = []
  const pushMember = (m: StagedCastMember): void => {
    if (result.length >= hardCap) return
    const ck = memberCharKey(view, m)
    if (result.some((x) => x.modelId === m.modelId || memberCharKey(view, x) === ck)) return
    result.push(m)
  }

  if (intent.wantsAllCharacters) {
    for (const m of requiredMembers) pushMember(m)
    const allMain = view
      .primaryModels()
      .filter((m) => !m.isSubCharacter)
      .sort((a, b) => (a.characterId ?? 99) - (b.characterId ?? 99) || a.id - b.id)
    for (const base of allMain) {
      const model = outfitSceneContext ? (view.resolveOutfitVariant(base, scene) ?? base) : base
      pushMember(castMemberFor(view, model, ''))
    }
    return result
  }

  if (isGroup) {
    for (const m of requiredMembers) pushMember(m)

    if (multiUnitGroup) {
      // 多团接力（先 Ln…然后 MMJ… VBS… WS… 25…）：每个明确提到的团都补齐本团 4 名成员
      for (const unit of intent.explicitUnits) {
        for (const base of unitMainModels(view, unit)) {
          const model = outfitSceneContext ? (view.resolveOutfitVariant(base, scene) ?? base) : base
          pushMember(castMemberFor(view, model, ''))
        }
      }
      if (intent.wantsVirtualSingers) {
        // 「包括歌姬」：补齐真实的虚拟歌姬模型（每个 VS 角色不重复堆人），绝不拿 NPC sub_diva 凑数
        const vsAdded = new Set<number>()
        for (const m of result) {
          const cm = memberModel(m)
          if (cm && isVsCharacterModel(cm) && typeof cm.characterId === 'number') {
            vsAdded.add(cm.characterId)
          }
        }
        for (const unit of intent.explicitUnits) {
          for (const vs of unitVirtualSingers(view, unit)) {
            if (result.length >= hardCap) break
            if (typeof vs.characterId === 'number' && vsAdded.has(vs.characterId)) continue
            if (typeof vs.characterId === 'number') vsAdded.add(vs.characterId)
            pushMember(castMemberFor(view, vs, ''))
          }
        }
      }
      return result
    } else if (intent.ensembleUnitScope) {
      const unit = intent.ensembleUnitScope
      const includeUnitVs =
        intent.wantsVirtualSingers ||
        (intent.mentionsSekai &&
          (intent.mentionedBase.length === 0 ||
            intent.mentionedBase.every((m) => modelUnitKey(m) === unit)))
      const unitHumanModels = unitMainModels(view, unit)
      const unitVsModels = includeUnitVs ? unitVirtualSingers(view, unit) : []
      const unitTotalNeeded = requiredMembers.length + unitHumanModels.length + unitVsModels.length
      // 若用户点名 10 人（含跨团）还要团群像，硬上限自动放大到能装下全部必入成员，绝不挤掉点名角色
      const effectiveCap = Math.min(
        MAX_MULTI_UNIT_CAST_MEMBERS,
        Math.max(hardCap, Math.min(unitTotalNeeded, MAX_MULTI_UNIT_CAST_MEMBERS))
      )
      const pushGroup = (m: StagedCastMember): void => {
        if (result.length >= effectiveCap) return
        pushMember(m)
      }

      for (const base of unitHumanModels) {
        const model = outfitSceneContext ? (view.resolveOutfitVariant(base, scene) ?? base) : base
        pushGroup(castMemberFor(view, model, ''))
      }
      for (const vs of unitVsModels) pushGroup(castMemberFor(view, vs, ''))
      // 未逐一点名人名或明确要歌姬/SEKAI 语境时，允许保留 LLM 选的本团/无团歌姬（仍排除路人 sub_diva 与别团歌姬）
      for (const extra of llmCast) {
        if (result.length >= hardCap) break
        const cm = memberModel(extra)
        if (!cm || cm.cloudId === 'sub_diva' || cm.isSubCharacter) continue
        if (!isVsCharacterModel(cm)) continue
        if (intent.mentionedBase.length > 0 && !intent.wantsVirtualSingers && !intent.mentionsSekai)
          continue
        const cu = modelUnitKey(cm)
        if (!cu || cu === unit) pushGroup(extra)
      }
      void effectiveCap
      return result
    }

    // 无明确单团作用域的群像（如「心羽和大家」但跨团）：只留 LLM 选出的、与点名角色不冲突的成员并保留点名角色
    for (const extra of llmCast) {
      if (result.length >= MAX_EXPLICIT_CAST_MEMBERS) break
      pushMember(extra)
    }
    return result
  }

  // 非群像：严格尊重用户点名
  if (requiredMembers.length >= 2) {
    return requiredMembers.slice(0, MAX_EXPLICIT_CAST_MEMBERS)
  }
  if (requiredMembers.length === 1) {
    if (
      /独白|单人|独自|一个人/.test(scene) &&
      !/碰到|遇到|来找|搭档|和.{1,4}(?:聊天|一起)/.test(scene)
    ) {
      return requiredMembers.slice(0, 1)
    }
    // 单人点名未要群像：最多再配 1 名 LLM 选出的对手戏搭档（共 1~2 人），杜绝膨胀成 8 人
    const first = requiredMembers[0]
    const firstCk = memberCharKey(view, first)
    const partner = llmCast.find((c) => memberCharKey(view, c) !== firstCk)
    return partner ? [first, partner] : [first]
  }

  return llmCast.slice(0, MAX_CAST_MEMBERS)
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
  const intent = extractPromptCastIntent(view, options.scene, options.personas)
  const primary = view.primaryModels()
  const mainRoster = primary.filter((m) => !m.isSubCharacter)
  const subRosterAll = primary.filter((m) => m.isSubCharacter && m.cloudId !== 'sub_diva')
  const subMentioned = subRosterAll.filter((m) =>
    isModelMentionedInScene(options.scene, m, options.personas)
  )
  const subShown = [
    ...subMentioned,
    ...subRosterAll
      .filter((m) => !subMentioned.includes(m))
      .slice(0, Math.max(0, 12 - subMentioned.length))
  ]

  const mentionedModels = intent.mentioned
  const mentionedSet = new Set(intent.mentionedBase.map((m) => m.id))
  const sceneUnitHint = intent.explicitUnitScope ?? inferUnitFromText(options.scene)
  const asksForGroup = asksForGroupScene(options.scene, intent)
  const groupStyle = isGroupPrompt(options.scene, view, options.personas)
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
        mentionedSet.has(model.id) ? 1800 : isFocused ? 950 : 240
      )
      const outfits = compactOutfitOptions(view, model, options.scene)
      const displayLabel =
        model.name && model.name !== view.shortName(model)
          ? `${model.name}（简称${view.shortName(model)}）`
          : view.shortName(model)
      return `- modelId=${model.id} ${displayLabel}${group}${outfits}${digest ? `\n${digest}` : ''}`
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
  const singleLine = isSingleLineRequest(options.scene) || intent.singleLine
  const userBgmLock = findUserRequestedBgm(view.bgmDetailsList(), options.scene)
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

  const vsRule = intent.wantsVirtualSingers
    ? '\n- **虚拟歌姬防坑**：用户说的「歌姬/虚拟歌姬」指 Project SEKAI 的虚拟歌手（初音未来/镜音铃/镜音连/巡音流歌/MEIKO/KAITO），**严禁选名叫「歌姬」的路人 NPC（sub_diva）**；若指定了某团世界线，选该世界线的虚拟歌姬造型。'
    : ''
  const bgmUserRule =
    userBgmLock === 'silence'
      ? '\n- **用户指定不要 BGM**：所有幕次的 `bgm` 写 `"silence"`，不要自行加配乐。'
      : userBgmLock
        ? `\n- **用户明确指定 BGM**：首幕 \`bgm\` 必须使用 \`${userBgmLock}\`（已从目录精确解析），不要擅自换成其他曲目。`
        : ''

  return {
    system: [
      '你是 Project SEKAI 风格视觉小说的编剧兼总导演。',
      '这是五阶段创作的第一轮（Episode Beat Sheet）：选角（1~8人；用户点名或明确多团群像时可更多）、设计小事件，并按剧情需要规划 1~3 幕节奏表（scenes；连续同时空对话只写 1 幕，多团/多地点切换最多 8 幕）。',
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
- ${castRule}${vsRule}${bgmUserRule}
- **服装贴合提示词**：用户点名了服装（演出服/队服/校服/私服/特定活动服）时，必须从该角色的 \`[服装: ...=ID]\` 里选对应的 modelId；同名服装不存在就选最接近的一档，并在 role 里注明，不能因为默认服装更熟就忽略。
- 若用户描述涉及明确的三方关系冲突（例如「真冬 + 真冬母亲 + 25时 KAITO」），请勿删掉核心当事人导致其余两人隔空争执，应一并选入 \`cast\`（通过 Normal 每次最多 2 人同框轮换呈现）；非「世界」持有者不直接肉身进入 SEKAI，虚拟歌手介入现实场景优先使用手机全息投影或梦境/错觉包装。
- 给每个角色标明本场功能（谁发起、谁回应、谁吐槽、谁压轴）。
- **自然分幕（1~3 幕 scenes，不强制凑数；多团/多地点明确切换时最多 8 幕）**：
  - 同一地点、同一时段的连续对话只规划 **1 幕（s1）** 即可，切勿硬拆成 2~3 幕；仅当真正需要换地点、跳时间、插回忆、出入 SEKAI 或切换不同团体场景（如「先 Ln 再 MMJ」）时才拆出后续幕（id 依次 s1、s2、s3…，每个用户点名的地点/团体单元都要对应到一幕）。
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
- **两两称呼表（pairwiseAddress）**：只列用户原文明确指定的称呼或极特殊的非默认昵称，**最多 8 条**（普通两两称呼宿主会自动按人设库补全，严禁把 N×N 组合全部列一遍！）。
- **多面检索查询（retrievalQueries）**：给出 2~3 条简短精准的检索短语（plot 剧情事件、voice 角色互动口吻、worldview 地点/设定），用于下一阶段检索官方参考语料。

## 输出 JSON
${JSON.stringify(example)}

只输出 JSON 对象本身（紧凑写法，不要缩进或 markdown），不要解释；字符串精炼（普通字段每条 <= 40 字），优先保证整个 JSON 完整闭合。`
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
        (!m.isSubCharacter && m.cloudId !== 'sub_diva') ||
        isCatalogModelMentioned(options.scene, m, options.personas)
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

function unitSekaiQuery(unit: CastUnitKey): string {
  switch (unit) {
    case '25时':
      return '无人「世界」'
    case 'Leo/need':
      return '教室「世界」'
    case 'MORE MORE JUMP!':
      return '舞台「世界」'
    case 'Vivid BAD SQUAD':
      return '街头「世界」'
    case 'Wonderlands x Showtime':
      return '奇幻乐园「世界」'
  }
}

function findUnitStageBackground(view: CatalogView, unit: CastUnitKey, sceneText: string): string {
  // 若提示词在该团附近点名了地点（如「VBS的咖啡厅」「MMJ的舞台」「25的无人世界」），优先用该地点
  const unitRe =
    unit === '25时'
      ? /25时|无人世界|空无世界|空白世界/i
      : unit === 'Leo/need'
        ? /leo[\s/_-]*need|l\/n|\bln\b|雷欧尼/i
        : unit === 'MORE MORE JUMP!'
          ? /mmj|more\s*more\s*jump/i
          : unit === 'Vivid BAD SQUAD'
            ? /vbs|vivid\s*bad\s*squad/i
            : /\bws\b|wonderlands/i
  const m = unitRe.exec(sceneText)
  if (m && m.index !== undefined) {
    // 只截取该团所在的子句，避免 +28 字窗口越过「然后/画面转到」串到下一个团的地点词
    const afterRaw = sceneText.slice(m.index + m[0].length, m.index + m[0].length + 24)
    const after = afterRaw.split(/[，。；、\n]|然后|接着|随后|画面|转到|切换到|切换到/)[0] ?? ''
    const win = `${sceneText.slice(Math.max(0, m.index - 6), m.index + m[0].length)}${after}`
    const locRe =
      /(无人世界|空白世界|教室世界|舞台世界|街头世界|奇幻世界|奇幻乐园|咖啡厅|咖啡馆|咖啡店|舞台|LiveHouse|livehouse)/i.exec(
        win
      )
    if (locRe) {
      const kw = locRe[1]
      if (/世界/.test(kw)) {
        const se = view.canonicalImageEntry(kw)
        if (se) return se.file
      }
      const query = /咖啡/.test(kw) ? '咖啡店' : /live/i.test(kw) ? 'LiveHouse' : kw
      const hit = view.canonicalImageEntry(query, `${unit} ${win}`)
      if (hit && !isSolidOrCurtainBackground(hit)) return hit.file
    }
  }
  const se = view.canonicalImageEntry(unitSekaiQuery(unit))
  if (se && !isSolidOrCurtainBackground(se)) return se.file
  const fallback = view.pickScenicFallbackImage(`${unit} ${sceneText}`)
  return fallback || view.defaultImage()
}

function rotatePairNames(cast: StagedCastMember[], index: number): string[] {
  if (cast.length <= 2) return cast.map((c) => c.name)
  const start = (index * 2) % cast.length
  return [cast[start].name, cast[(start + 1) % cast.length].name]
}

function buildFinalizedScenes(
  view: CatalogView,
  options: StagedPromptOptions,
  rawScenes: unknown[],
  outline: string[],
  cast: StagedCastMember[],
  intent: PromptCastIntent,
  fallbackDoc: {
    background?: unknown
    image?: unknown
    scene?: unknown
    event?: unknown
    logline?: unknown
  }
): {
  scenes: StagedScenePlan[]
  defaultBg: string
  backgroundLock?: string
  sceneBackgroundLocks?: Record<string, string>
  userBgmLock?: string
} {
  const backgroundLock = view.explicitBackgroundLock(options.scene) ?? undefined
  const planBgHint = [
    options.scene,
    str(fallbackDoc.event),
    str(fallbackDoc.logline),
    cast.map((c) => c.name).join(' ')
  ]
    .filter(Boolean)
    .join(' ')
  const defaultBg =
    backgroundLock ||
    normalizeBackground(
      view,
      fallbackDoc.background ?? fallbackDoc.image ?? fallbackDoc.scene,
      planBgHint
    )
  const scenes: StagedScenePlan[] = []

  for (const [index, item] of rawScenes.slice(0, MAX_PLAN_SCENES).entries()) {
    if (!isRecord(item)) continue
    const active = resolveCastNameList(
      item.activeCast ?? item.cast ?? item.speakers,
      cast,
      view,
      options.personas
    ).slice(0, 2)
    const fallbackActive = rotatePairNames(cast, index)
    const isFlashback = toBool(item.isFlashback ?? item.flashback)
    let isSekai = toBool(item.isSekai ?? item.sekai)
    let transitionIn = normalizeTransitionKind(item.transitionIn ?? item.transition)
    if (isFlashback && transitionIn === 'black') transitionIn = 'flashback'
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
    const sceneBgHint = [
      scenePlaceInfo,
      sceneTelop,
      ambientTimeHint(rawAmbient),
      cast.map((c) => c.name).join(' '),
      sceneSummary
    ]
      .filter(Boolean)
      .join(' ')
    const placeBackground =
      !isFlashback && !isSekai
        ? resolveScenePlaceBackground(view, scenePlaceInfo, sceneTelop, sceneBgHint)
        : ''
    const lockIsSekai = Boolean(
      backgroundLock && view.canonicalImageEntry(backgroundLock)?.category === 'SEKAI世界'
    )
    let sceneBackground =
      backgroundLock && !isFlashback && (!isSekai || lockIsSekai)
        ? backgroundLock
        : placeBackground ||
          normalizeBackground(view, item.background ?? item.image ?? defaultBg, sceneBgHint)
    // 若模型把非 SEKAI 背景填给了明确在 SEKAI 的幕（或反之用户没锁背景但场景发生在 SEKAI），按 SEKAI 名纠偏
    if (!backgroundLock && isSekai && item.background) {
      const se = view.canonicalImageEntry(scenePlaceInfo || str(item.background))
      if (se && se.category === 'SEKAI世界') sceneBackground = se.file
    }
    const sceneBgDetail = view.canonicalImageEntry(sceneBackground)
    if (sceneBgDetail?.category === 'SEKAI世界') isSekai = true
    if (isSekai && isFlashback) isSekai = false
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
          : fallbackActive.length > 0
            ? fallbackActive
            : cast.slice(0, 1).map((c) => c.name),
      ...(bgm ? { bgm } : {}),
      ...(effect ? { scenarioEffect: effect } : {})
    })
  }

  if (scenes.length === 0) {
    const initialPair = rotatePairNames(cast, 0)
    scenes.push({
      id: 's1',
      summary: oneLine(fallbackDoc.event || fallbackDoc.logline || options.scene, 160),
      background: defaultBg,
      ambient: 'normal',
      transitionIn: 'black',
      activeCast: initialPair.length > 0 ? initialPair : []
    })
  }

  // 多团接力提示词里模型漏写的团（或截断丢掉后半段 scenes）：按原文团序对齐/补齐分幕
  const hasMultiSeqCue =
    intent.explicitUnits.length >= 2 &&
    /先|然后|接着|随后|还有|画面|切换|分别|最后|转到/.test(options.scene)
  if (hasMultiSeqCue && intent.explicitUnits.length <= MAX_PLAN_SCENES) {
    const usedOrig = new Set<number>()
    const orderedScenes: StagedScenePlan[] = []
    intent.explicitUnits.forEach((unit, ui) => {
      // 找一个明确属于该团的原始分幕保留其 summary/bgm/transition 意图
      let matchIdx = -1
      scenes.forEach((s, si) => {
        if (usedOrig.has(si)) return
        const textUnits = inferExplicitUnitsFromText(
          `${s.placeInfo ?? ''} ${s.telop ?? ''} ${s.summary}`
        )
        if (textUnits.includes(unit) && matchIdx === -1) matchIdx = si
      })
      let baseScene: StagedScenePlan | undefined
      if (matchIdx >= 0) {
        usedOrig.add(matchIdx)
        baseScene = scenes[matchIdx]
      } else if (
        !scenes.every((_, si) => usedOrig.has(si)) &&
        scenes.length >= intent.explicitUnits.length
      ) {
        const candidateIdx = ui
        if (!usedOrig.has(candidateIdx)) {
          usedOrig.add(candidateIdx)
          baseScene = scenes[candidateIdx]
        }
      }
      const bgFile = findUnitStageBackground(view, unit, options.scene)
      const bgEntry = view.canonicalImageEntry(bgFile)
      const unitMembers = cast
        .filter((c) => modelUnitKey(view.modelById(c.modelId)) === unit)
        .map((c) => c.name)
      const pair = unitMembers.slice(0, 2)
      const id = `s${ui + 1}`
      const fallbackPair = pair.length > 0 ? pair : rotatePairNames(cast, ui)
      orderedScenes.push({
        id,
        summary: baseScene?.summary || `${unit} 全员登场`,
        background: bgFile,
        ambient: baseScene?.ambient ?? 'normal',
        ...(baseScene?.telop ? { telop: baseScene.telop } : {}),
        ...(baseScene?.placeInfo ? { placeInfo: baseScene.placeInfo } : {}),
        transitionIn:
          ui === 0
            ? 'black'
            : (baseScene?.transitionIn ?? 'sideFade') === 'black'
              ? 'sideFade'
              : (baseScene?.transitionIn ?? 'sideFade'),
        ...(bgEntry?.category === 'SEKAI世界' ? { isSekai: true } : {}),
        activeCast: fallbackPair,
        ...(baseScene?.bgm ? { bgm: baseScene.bgm } : {})
      })
    })
    scenes.splice(0, scenes.length, ...orderedScenes)
  } else if (intent.explicitUnits.length >= 2 && scenes.length < MAX_PLAN_SCENES) {
    const hasSeqCue = /先|然后|接着|随后|还有|画面|切换|分别|最后|转到/.test(options.scene)
    if (hasSeqCue || scenes.length === 1) {
      const covered = new Set<CastUnitKey>()
      for (const s of scenes) {
        const textUnits = inferExplicitUnitsFromText(
          `${s.placeInfo ?? ''} ${s.telop ?? ''} ${s.summary}`
        )
        for (const u of textUnits) covered.add(u)
        if (covered.size === intent.explicitUnits.length) break
        const bgEntry = view.canonicalImageEntry(s.background)
        if (bgEntry) {
          for (const u of inferExplicitUnitsFromText(
            `${bgEntry.name} ${(bgEntry.tags ?? []).join(' ')}`
          )) {
            covered.add(u)
          }
        }
      }
      let nextNum = scenes.length + 1
      for (const unit of intent.explicitUnits) {
        if (scenes.length >= MAX_PLAN_SCENES) break
        if (covered.has(unit)) continue
        const bgFile = findUnitStageBackground(view, unit, options.scene)
        const bgEntry = view.canonicalImageEntry(bgFile)
        const unitMembers = cast
          .filter((c) => modelUnitKey(view.modelById(c.modelId)) === unit)
          .map((c) => c.name)
        const pair = unitMembers.slice(0, 2)
        let id = `s${nextNum++}`
        while (scenes.some((s) => s.id === id)) id = `s${nextNum++}`
        scenes.push({
          id,
          summary: `${unit} 全员登场`,
          background: bgFile,
          ambient: 'normal',
          ...(bgEntry?.category === 'SEKAI世界' ? { isSekai: true } : {}),
          transitionIn: scenes.length === 0 ? 'black' : 'sideFade',
          activeCast:
            pair.length > 0 ? pair : cast.slice(0, Math.min(2, cast.length)).map((c) => c.name),
          bgm: 'keep'
        })
        covered.add(unit)
      }
    }
  }

  // 用户逐处写明的背景指令：优先对齐到对应场景（优先保留已一致的地点牌细分背景），并写入逐幕背景锁
  const sceneBackgroundLocks: Record<string, string> = {}
  const directives = view.explicitBackgroundDirectives(options.scene)
  if (directives.length > 0) {
    const usedSceneIdx = new Set<number>()
    directives.forEach((d, dirIdx) => {
      let bestIdx = -1
      let bestScore = -Infinity
      scenes.forEach((s, sIdx) => {
        if (usedSceneIdx.has(sIdx)) return
        const hay = `${s.placeInfo ?? ''} ${s.telop ?? ''} ${s.summary}`.toLowerCase()
        let score = 0
        const labelLower = d.label.toLowerCase()
        if (labelLower.length >= 2 && hay.includes(labelLower)) score += 50
        for (const kw of [
          'weekend',
          'garage',
          'sekai',
          '街头',
          '世界',
          '咖啡',
          'livehouse',
          'live',
          '教室',
          '天台',
          '舞台',
          '医院',
          'more'
        ]) {
          if (labelLower.includes(kw) && hay.includes(kw)) score += 15
          else if (d.entry.name.toLowerCase().includes(kw) && hay.includes(kw)) score += 10
        }
        if (d.entry.category === 'SEKAI世界' && (s.isSekai || /世界|sekai/i.test(hay))) score += 30
        score += Math.max(0, 30 - Math.abs(sIdx - dirIdx) * 12)
        if (score > bestScore) {
          bestScore = score
          bestIdx = sIdx
        }
      })
      if (bestIdx < 0) return
      usedSceneIdx.add(bestIdx)
      const s = scenes[bestIdx]
      if (s.isFlashback) return
      const sceneBgHint = [s.placeInfo, s.telop, s.summary, options.scene].filter(Boolean).join(' ')
      const placeBg = !s.isSekai
        ? resolveScenePlaceBackground(view, s.placeInfo, s.telop, sceneBgHint)
        : ''
      const placeEntry = placeBg ? view.canonicalImageEntry(placeBg) : null
      if (
        placeEntry &&
        placeBg &&
        (placeEntry.category === 'SEKAI世界') === (d.entry.category === 'SEKAI世界') &&
        entriesShareLocation(placeEntry, d.entry)
      ) {
        // 模型地点牌已经指向用户要的同一地点（且可能更细分到具体房间/区域）：保留它并锁死，防后续 staging 改歪
        s.background = placeBg
        sceneBackgroundLocks[s.id] = placeBg
        return
      }
      s.background = d.entry.file
      if (d.entry.category === 'SEKAI世界') {
        s.isSekai = true
      }
      if (!s.placeInfo && d.label.length <= 30) s.placeInfo = d.label
      sceneBackgroundLocks[s.id] = d.entry.file
    })
  }

  const userBgmLock = findUserRequestedBgm(view.bgmDetailsList(), options.scene)
  if (userBgmLock === 'silence') {
    for (const s of scenes) s.bgm = 'silence'
  } else if (userBgmLock && scenes[0]) {
    scenes[0].bgm = userBgmLock
  }

  return {
    scenes,
    defaultBg,
    ...(backgroundLock ? { backgroundLock } : {}),
    ...(Object.keys(sceneBackgroundLocks).length > 0 ? { sceneBackgroundLocks } : {}),
    ...(userBgmLock ? { userBgmLock } : {})
  }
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

  const intent = extractPromptCastIntent(view, options.scene, options.personas)
  type RawCastEntry = { model: CatalogModel; role: unknown }
  const rawByChar = new Map<string, RawCastEntry[]>()
  for (const entry of entries.slice(0, MAX_MULTI_UNIT_CAST_MEMBERS * 2)) {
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
  const multiVariantIntent =
    intent.multiVariantIntent || EXPLICIT_MULTI_VARIANT_CONTEXT_RE.test(options.scene)
  const sceneOutfitContext =
    EXPLICIT_OUTFIT_WORD_RE.test(options.scene) || EXPLICIT_OUTFIT_CONTEXT_RE.test(options.scene)
  const llmCast: StagedCastMember[] = []
  for (const [key, groupRaw] of rawByChar) {
    if (llmCast.length >= MAX_MULTI_UNIT_CAST_MEMBERS) break
    const group: RawCastEntry[] = []
    const seenModelIds = new Set<number>()
    for (const raw of groupRaw) {
      if (seenModelIds.has(raw.model.id)) continue
      seenModelIds.add(raw.model.id)
      group.push(raw)
    }
    const primary =
      view.primaryModels().find((candidate) => modelCharacterKey(candidate) === key) ??
      group[0].model
    if (sceneOutfitContext && (group.length === 1 || !multiVariantIntent)) {
      const preferred = view.resolveOutfitVariant(primary, options.scene)
      if (preferred) {
        llmCast.push(castMemberFor(view, preferred, group[0].role))
        continue
      }
    }
    if (group.length > 1 && !multiVariantIntent) {
      llmCast.push(castMemberFor(view, group[0].model, group[0].role))
      continue
    }
    for (const raw of group) {
      if (llmCast.length >= MAX_MULTI_UNIT_CAST_MEMBERS) break
      llmCast.push(castMemberFor(view, raw.model, raw.role))
    }
  }

  const cast = assembleDeterministicCast(view, options, llmCast, intent)
  if (cast.length === 0) return null

  const outline = Array.isArray(doc.outline)
    ? doc.outline
        .map((item) => oneLine(item, 200))
        .filter(Boolean)
        .slice(0, 10)
    : []

  const rawScenes = Array.isArray(doc.scenes) ? doc.scenes : []
  const finalized = buildFinalizedScenes(
    view,
    options,
    rawScenes,
    outline,
    cast,
    intent,
    doc as {
      background?: unknown
      image?: unknown
      scene?: unknown
      event?: unknown
      logline?: unknown
    }
  )
  const { scenes, defaultBg, backgroundLock, sceneBackgroundLocks, userBgmLock } = finalized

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
  const singleLine = isSingleLineRequest(options.scene) || intent.singleLine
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
    ...(sceneBackgroundLocks ? { sceneBackgroundLocks } : {}),
    ...(userBgmLock ? { userBgmLock } : {}),
    scenes,
    ...(understanding ? { understanding } : {}),
    ...(pairwiseAddress ? { pairwiseAddress } : {}),
    ...(retrievalQueries ? { retrievalQueries } : {})
  }
}

/** 选角失败时的确定性退路：与 normalizeCastPlan 完全共用点名/群像/逐幕背景/BGM 收敛规则。 */
export function fallbackCastPlan(view: CatalogView, options: StagedPromptOptions): StagedCastPlan {
  const intent = extractPromptCastIntent(view, options.scene, options.personas)
  const singleLine = isSingleLineRequest(options.scene) || intent.singleLine
  const defaultPrimary = view
    .primaryModels()
    .filter((m) => !m.isSubCharacter && !isBackViewModel(m))
  const seedModels =
    defaultPrimary.length >= 2
      ? defaultPrimary.slice(0, 2)
      : defaultPrimary.length === 1
        ? defaultPrimary
        : view.models.slice(0, 2)
  const seedLlmCast: StagedCastMember[] = seedModels.map((m) => {
    const model = view.resolveOutfitVariant(m, options.scene) ?? m
    return castMemberFor(view, model)
  })
  const cast = assembleDeterministicCast(view, options, seedLlmCast, intent)
  const bgHint = `${options.scene} ${cast.map((c) => c.name).join(' ')}`
  const scenicBg =
    view.pickScenicFallbackImage(bgHint) || view.defaultImage() || cast[0]?.path || ''
  const finalized = buildFinalizedScenes(view, options, [], [], cast, intent, {
    background: scenicBg,
    event: options.scene
  })
  const { scenes, defaultBg, backgroundLock, sceneBackgroundLocks, userBgmLock } = finalized
  const bg = scenes[0]?.background || defaultBg || scenicBg

  const promptStructure = extractPromptStructure(options.scene)
  const promptAddressRules = extractPromptAddressRules(options.scene, cast)
  const fallbackUnitHint = intent.explicitUnitScope ?? inferUnitFromText(options.scene)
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
    ...(sceneBackgroundLocks ? { sceneBackgroundLocks } : {}),
    ...(userBgmLock ? { userBgmLock } : {}),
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
    scenes
  }
}
