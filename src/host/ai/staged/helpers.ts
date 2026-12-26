import type { RagRetrieveResult } from '../../rag/types'
import type { CatalogModel } from '../../resources/resourceCatalog'
import * as corpusExamplesMod from '../corpusExamples'
import * as personasMod from '../personas'
import {
  actingPersonaPrompt,
  extractPairwiseAddressBook,
  inferUnitFromText,
  normalizePjskTerminology,
  normalizeUnit,
  personaFor,
  planningPersonaPrompt,
  type PersonaEntry,
  type PersonaLookupOptions
} from '../personas'
import {
  isBackViewModel,
  isExplicitDarkVoidContext,
  isSolidOrCurtainBackground,
  type CatalogView
} from '../prompt'
export {
  alignSceneAmbient,
  ambientFromTimeText,
  ambientTimeHint,
  type AmbientMode
} from '../ambient'
import { isVirtualSingerModel } from '../scenarioCues'
import {
  extractPromptCastIntent,
  resolveAliasModelExact,
  type ResolveAliasModelOptions
} from '../castIntent'
import { normalizeDialogueLineBreaks } from '../validate'
import type {
  CanonGroundingBriefOptions,
  JsonRecord,
  StagedCastMember,
  StagedCastPlan,
  StagedCharacterGoal,
  StagedCharacterHabit,
  StagedDialogue,
  StagedDialogueLine,
  StagedDirection,
  StagedPairwiseAddress,
  StagedStaging,
  StagedTransitionKind
} from './types'

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : fallback

export const num = (value: unknown, fallback = 0): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export const oneLine = (value: unknown, limit: number): string =>
  normalizePjskTerminology(str(value).replace(/\s+/g, ' ').trim()).slice(0, limit)

export const displayWidth = (text: string): number =>
  Array.from(text).reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x2e80 ? 1 : 0.5), 0)

export const formatDialogueLineForPrompt = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/\n/g, '\\n')

/** 把没说出口的潜台词附在台词后面，供声演 / 表演阶段参考（不会进入成片）。 */
export const formatLineSubtext = (line: Pick<StagedDialogueLine, 'inner'>): string =>
  line.inner?.trim() ? `（潜台词：${line.inner.trim()}）` : ''

export const cleanText = (value: unknown, preserveTerms = false): string => {
  const raw = normalizeDialogueLineBreaks(str(value))
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  // 台词包含用户必引原句时不做术语归一化，避免把「宁宁机器人」「Wonderhoi」等原样引用改坏。
  const text = preserveTerms ? raw : normalizePjskTerminology(raw)
  if (!text) return ''
  // 保留标点/空白后的自然断句换行；仅将词中间的硬断行并回。
  const parts = text.split('\n')
  let merged = parts[0] ?? ''
  for (let index = 1; index < parts.length; index++) {
    const previous = merged.slice(-1)
    merged += /[。！？!?…—、，,.\s”’」』）)]/.test(previous) ? `\n${parts[index]}` : parts[index]
  }
  return merged.trim()
}

interface PersonasStagedExt {
  characterActingProfile?: (
    nameOrPath: string,
    roleHint?: string
  ) => { restrained: boolean; temperament: string; actingNote: string }
}

interface CorpusExamplesStagedExt {
  getOfficialActingGuidelines?: (options?: {
    castCount?: number
    isSekai?: boolean
    isFlashback?: boolean
  }) => string
}

export const personasStagedApi = personasMod as unknown as PersonasStagedExt

export const corpusStagedApi = corpusExamplesMod as unknown as CorpusExamplesStagedExt

export const FOOD_DRINK_CUE_RE =
  /吃|喝|美味|好吃|甜品|蛋糕|面包|拉面|茶|咖啡|点心|便当|饮料|食物|品尝|味道|饿|嘴馋|delicious|eat|drink/i

export const SLEEP_CUE_RE = /困|睡|熬夜|累|疲惫|打哈欠|睡着|午睡|晚安|想睡|sleep|tired|yawn/i

/** 把模型写出的角色标识（modelId / cloudId / 名称 / 路径 / 服装描述 / 人设别名）收束到目录里的角色。 */
export function resolveModel(
  view: CatalogView,
  personas: PersonaEntry[],
  value: unknown,
  options?: ResolveAliasModelOptions
): CatalogModel | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return view.modelById(value)
  }
  const text = str(value).trim()
  if (!text) return null
  if (/^\d+$/.test(text)) return view.modelById(Number(text))

  const lower = text.toLowerCase()
  const exactCloudOrPath = view.models.find((model) => {
    const p = model.path.toLowerCase()
    const base = p.split('/').pop() ?? p
    return (model.cloudId ?? '').toLowerCase() === lower || p === lower || base === lower
  })
  if (exactCloudOrPath) return exactCloudOrPath

  // 按正面模型与默认服装优先匹配角色全名/简称
  const directByName = view.models
    .filter(
      (model) =>
        model.name.toLowerCase() === lower || (model.shortName ?? '').toLowerCase() === lower
    )
    .sort(
      (a, b) =>
        Number(isBackViewModel(a)) - Number(isBackViewModel(b)) ||
        Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
        a.id - b.id
    )
  if (directByName.length > 0) return directByName[0]

  // 精确别名 / 粉丝罗马缩写（mzk、mfy、knd、tks、ick 等）/ 日文异体字名 / 带团前缀歌姬
  const aliasExact = resolveAliasModelExact(view, text, personas, options)
  if (aliasExact) return aliasExact

  // 支持「角色名 服装」（如「星乃一歌 校服」「瑞希 私服」「25时KAITO」）；子串匹配只用 >=2 字名字，防止「新」撞上「更新」
  const lowerText = text.toLowerCase()
  for (const primary of view.primaryModels()) {
    const shortName = view.shortName(primary)
    const lowerName = (primary.name ?? '').toLowerCase()
    const lowerShort = shortName.toLowerCase()
    const nameHit = lowerName.length >= 2 && lowerText.includes(lowerName)
    const shortHit = lowerShort.length >= 2 && lowerText.includes(lowerShort)
    if (nameHit || shortHit) {
      let rest = lowerText
      if (lowerName) rest = rest.replace(lowerName, '')
      if (lowerShort) rest = rest.replace(lowerShort, '')
      rest = rest.trim()
      if (rest) {
        const outfitHit = view.resolveOutfitVariant(primary, rest)
        if (outfitHit) return outfitHit
      }
    }
  }

  const aliasHits = view.models
    .filter((model) => {
      const persona = personaFor(personas, model)
      return persona
        ? [persona.name, ...persona.aliases].some((alias) => alias.toLowerCase() === lower)
        : false
    })
    .sort(
      (a, b) =>
        Number(isBackViewModel(a)) - Number(isBackViewModel(b)) ||
        Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
        a.id - b.id
    )
  if (aliasHits.length > 0) return aliasHits[0]
  return null
}

export function resolveFirstModel(
  view: CatalogView,
  personas: PersonaEntry[],
  candidates: unknown[]
): CatalogModel | null {
  for (const candidate of candidates) {
    const model = resolveModel(view, personas, candidate)
    if (model) return model
  }
  return null
}

export function entriesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (!isRecord(value)) return []
  return Object.entries(value).map(([id, item]) => {
    if (isRecord(item)) return { ...item, id }
    if (typeof item === 'string') return { id, content: item, motion: item }
    return { id }
  })
}

export function unwrapRecord(raw: unknown, keys: string[]): unknown {
  if (!isRecord(raw)) return raw
  for (const key of keys) {
    const value = raw[key]
    if (
      isRecord(value) &&
      (Array.isArray(value.cast) ||
        Array.isArray(value.lines) ||
        Array.isArray(value.beats) ||
        Array.isArray(value.scenes) ||
        Array.isArray(value.events))
    ) {
      return value
    }
  }
  return raw
}

export function personaSummary(persona: PersonaEntry | null, maxChars = 320): string {
  if (!persona) return ''
  const distilled = planningPersonaPrompt(persona, maxChars)
  if (distilled) return distilled
  const text = persona.prompt.replace(/\s+/g, ' ').trim()
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

export function resolveMemberPersona(
  personas: PersonaEntry[],
  member: Pick<StagedCastMember, 'modelId' | 'name' | 'fullName' | 'path'>,
  view?: CatalogView,
  contextText = ''
): PersonaEntry | null {
  if (personas.length === 0) return null
  const model: CatalogModel = view?.modelById(member.modelId) ?? {
    id: member.modelId,
    name: member.fullName || member.name,
    shortName: member.name,
    path: member.path,
    motions: [],
    facials: [],
    defaultMotion: '',
    defaultFacial: ''
  }
  const unitHint = normalizeUnit(model.unit) ?? inferUnitFromText(contextText)
  return personaFor(personas, model, {
    ...(unitHint ? { unitHint } : {}),
    ...(contextText ? { contextText } : {})
  })
}

export function resolveCastPersonas(
  personas: PersonaEntry[],
  cast: ReadonlyArray<Pick<StagedCastMember, 'modelId' | 'name' | 'fullName' | 'path'>>,
  view?: CatalogView,
  contextText = ''
): PersonaEntry[] {
  if (personas.length === 0) return []
  const out: PersonaEntry[] = []
  const seen = new Set<PersonaEntry>()
  for (const member of cast) {
    const resolved = resolveMemberPersona(personas, member, view, contextText)
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved)
      out.push(resolved)
    }
  }
  return out
}

export function mergePairwiseAddresses(
  personas: PersonaEntry[] | undefined,
  castNames: string[],
  existing?: StagedPairwiseAddress[],
  lookupOptions?: PersonaLookupOptions
): StagedPairwiseAddress[] | undefined {
  const merged = new Map<string, StagedPairwiseAddress>()
  const safePersonas = Array.isArray(personas) ? personas : []
  for (const rule of extractPairwiseAddressBook(safePersonas, castNames, lookupOptions)) {
    const key = `${rule.from}::${rule.to}`
    merged.set(key, { from: rule.from, to: rule.to, zh: rule.zh })
  }
  for (const entry of existing ?? []) {
    const key = `${entry.from}::${entry.to}`
    const prev = merged.get(key)
    const ja = entry.ja ?? prev?.ja
    merged.set(key, {
      from: entry.from,
      to: entry.to,
      zh: entry.zh || prev?.zh || entry.to,
      ...(ja ? { ja } : {})
    })
  }
  return merged.size > 0 ? [...merged.values()] : undefined
}

export function castMemberFor(
  view: CatalogView,
  model: CatalogModel,
  role: unknown = ''
): StagedCastMember {
  return {
    modelId: model.id,
    name: view.shortName(model),
    fullName: model.name || view.shortName(model),
    path: model.path,
    role: activeRole(role),
    isVirtualSinger: isVirtualSingerModel(model)
  }
}

function activeRole(value: unknown): string {
  return oneLine(value, 80)
}

export function matchBackground(
  view: CatalogView,
  value: unknown,
  options: { allowSolidCurtain?: boolean; contextHint?: string } = {}
): string {
  const text = str(value).trim()
  if (!text) return ''
  // 把场景上下文（角色所属学校/团体、Telop、scene.ambient 时段）一起传入匹配，
  // 避免「走廊」「旧仓库」这类泛词在缺时段/学校线索时误选电视台或江户古装村。
  const entry = view.canonicalImageEntry(text, options.contextHint ?? '')
  if (!entry) return ''
  const allowSolid =
    Boolean(options.allowSolidCurtain) ||
    isExplicitDarkVoidContext(`${text} ${options.contextHint ?? ''}`)
  if (!allowSolid && isSolidOrCurtainBackground(entry)) {
    return ''
  }
  return entry.file
}

const GENERIC_SCENE_PLACE_RE =
  /^(?:房间|卧室|客厅|厨房|走廊|楼道|教室|空教室|舞台|后台|街道|公园|神社|学校|校园|学园|高中|高校|医院|病房|家里|家中|室内|室外|外面|路边|长椅|门口|校门|大厅|休息室|店内|咖啡厅|餐厅|神山高校|神山高中|宫益坂女子学园|宮益坂女子学園|宫益坂女子高校|宫益坂|宫女)$/

/**
 * 场景地点牌/字幕里的具体地点优先于模型随手填的背景：
 * 「MORE MORE HOUSE 练习室」「日野森家」「东云家 客厅」「奇幻舞台」等应直接落到目录里的对应背景，
 * 避免同一场戏两幕都被写成 MORE MORE HOUSE 或医院。
 */
export function resolveScenePlaceBackground(
  view: CatalogView,
  placeInfo: unknown,
  telop: unknown,
  contextHint = ''
): string {
  for (const candidate of [str(placeInfo).trim(), str(telop).trim()]) {
    if (!candidate) continue
    const compact = candidate.replace(/[·・\s]/g, '')
    if (!compact || GENERIC_SCENE_PLACE_RE.test(compact)) continue
    const entry = view.canonicalImageEntry(candidate, contextHint)
    if (entry && !isSolidOrCurtainBackground(entry)) return entry.file
  }
  return ''
}

export function normalizeBackground(view: CatalogView, value: unknown, contextHint = ''): string {
  const raw = str(value).trim()
  const allowSolidCurtain = isExplicitDarkVoidContext(`${raw} ${contextHint}`)
  const matched = matchBackground(view, raw, { allowSolidCurtain, contextHint })
  if (matched) return matched
  const combinedHint = [isSolidOrCurtainBackground(raw) ? '' : raw, contextHint.trim()]
    .filter(Boolean)
    .join(' ')
  return view.pickScenicFallbackImage(combinedHint) || view.defaultImage()
}

/** 模型常把「停曲」写成 STOP/none/off/静音，统一按 silence 处理，避免被当成无效文件名丢弃。 */
export function isBgmStopAlias(value: unknown): boolean {
  const text = str(value).trim().toLowerCase()
  return /^(?:stop|none|off|silence|mute|静音|停止|无声|关掉)$/i.test(text)
}

export function matchBgm(view: CatalogView, value: unknown): string {
  const text = str(value).trim()
  if (!text) return ''
  if (isBgmStopAlias(text) || text.toLowerCase().startsWith('bgm00000')) {
    return 'silence'
  }
  return view.canonicalBgm(text) ?? ''
}

export function normalizeAmbient(value: unknown): 'normal' | 'evening' | 'night' {
  const raw = str(value).trim().toLowerCase()
  return raw === 'evening' ? 'evening' : raw === 'night' ? 'night' : 'normal'
}

export function normalizeTransitionKind(value: unknown): StagedTransitionKind {
  const raw = str(value).trim().toLowerCase()
  if (raw.includes('flashback')) return 'flashback'
  if (raw.includes('sekaiout') || raw === 'sekai_out') return 'sekaiOut'
  if (raw.includes('sekaiin') || raw === 'sekai_in' || raw === 'sekai' || raw.includes('世界'))
    return 'sekaiIn'
  if (raw.includes('side') || raw.includes('wipe')) return 'sideFade'
  if (raw.includes('white')) return 'white'
  return 'black'
}

export const toBool = (value: unknown): boolean =>
  value === true || value === 1 || value === 'true' || value === 'yes'

export function castBlock(plan: StagedCastPlan): string {
  return plan.cast
    .map(
      (member) =>
        `- ${member.name}（say: "${member.name}"，modelId=${member.modelId}${
          member.isVirtualSinger ? '，虚拟歌手' : ''
        }）${member.role ? ` — ${member.role}` : ''}`
    )
    .join('\n')
}

export function lineBudget(targetMinutes: number): number {
  return Math.max(10, Math.min(80, Math.round(targetMinutes * 10)))
}

// ---------------------------------------------------------------------------
// 提示词画像：情节点 / 必用台词 / 复杂度
// ---------------------------------------------------------------------------

/** 提示词里对 AI 说的检索元指令（「搜索人设关系称呼」这类），不是剧情情节点。 */
const PROMPT_META_INSTRUCTION_RE =
  /搜索|检索|查找|查一下|参考.{0,6}(?:人设|官方|关系)|请确保|务必保证/i

/** 用户明确要求只演一句/短句（「只需要这一句」「只说这一句」「一句话就行」）。 */
const SINGLE_LINE_REQUEST_RE =
  /(?:只需要|只要|只需|仅需|仅要|只写|只说|只演|只讲|就)(?:这)?一句|一句话就行|一句就够|只来一句/

export function isSingleLineRequest(text: string): boolean {
  const value = String(text ?? '').trim()
  if (SINGLE_LINE_REQUEST_RE.test(value)) return true
  // 「宵崎奏说：没关系，我在这里」「XX独白：……」这类单句点单（无多拍换场）
  return (
    /^[^，。；\n]{1,12}(?:说|说道|独白)[：:][^\n]{1,90}$/.test(value) &&
    !/然后|接着|随后|再后来|转场/.test(value)
  )
}

/** 供 cast 阶段共用的意图抽取桥接，避免各处重复写单句/团正则。 */
export { extractPromptCastIntent }

/** 明确发生在当前场景之前的前情句（不是「想起小时候」这类本场演出内容）。 */
const STRONG_BACKSTORY_RE =
  /^(?:其实)?(?:在那之前|在此之前|此前|之前|以前|曾经|先前|早先|上次|前情|背景是|故事开始前|在那以前)/

/** 用户明确写出的称呼/自称/读音设定（如「A称呼B为X」「A直呼B名字」「司自称我（おれ）」「笑梦读作えむ」）。 */
const PROMPT_ADDRESS_RULE_RE =
  /(?:称呼|称作|称为|叫作|叫做|直呼|直接叫|直接称呼|喊|叫)[^，。；\n]{0,16}(?:为|作|做|名字|其名|姓名)|自称[^，。；\n]{0,4}(?:我|俺|僕|私|咱|人家|おれ|ぼく|わたし|あたし|わし|「|『|“|（|\()|(?:读作|读成(?!了)|念作|念成(?!了)|发音(?:是|为))[^，。；\n]{1,20}/

/** 带有「不能被谁发现/知道」语义的秘密边界。 */
const KNOWLEDGE_DISCOVERY_RE =
  /(?:不能|不要|不得|不许|禁止|不可以|别让|千万别|绝不能让?|不能被?|避免)[^，。；\n]{0,24}(?:发现|知道|察觉|看出|识破|明白|暴露|说破|揭穿)/

/** 不知情/怀疑类知识状态。 */
const IGNORANCE_RE = /(?:不知道|不清楚|不知情|蒙在鼓里|没发现|未察觉|毫不知情)/
const SUSPICION_RE =
  /(?:直觉|怀疑|察觉|感觉|觉得)[^，。；\n]{0,16}(?:说谎|撒谎|隐瞒|不对劲|有问题|可疑)/

/** 面向编剧的否定式硬约束（「不要 OOC」「禁止旁白」），不是剧情事实。 */
const WRITER_DIRECTIVE_RE = /^(?:请)?(?:不要|不能|不得|不许|禁止|避免|别让|千万别|切忌|严禁)/

/** 括号/设定说明与「要求…」类指令：属于设定/约束，不是要按顺序演出的剧情事件。 */
const PROMPT_SETTING_CLAUSE_RE =
  /^(?:[（(]?\s*(?:设定上|设定|规则上|关系上|注意(?![到了])|备注)|要求|请务必|必须)/

const PROMPT_ADDRESS_CLAUSE_RE =
  /(?:称呼|称作|称为|叫作|叫做|直呼|直接叫|直接称呼|自称|读作|读成|念作|念成|读音|发音|喊|叫)/

const FILLER_PROMPT_CLAUSE_RE =
  /^(?:后续|然后|结果|于是|随后|其实|另外|而且|但是|不过|所以|同时|其中|设定上|设定|规则上|关系上)$/

export interface PromptStructure {
  /** 本场按时间顺序发生、需要用戏演出来的事件 */
  plotBeats: string[]
  /** 当前场景之前的前情/背景，只作已知信息与对话暗示 */
  backstory: string[]
  /** 谁隐瞒/不知道/怀疑什么、绝不能让谁发现什么 */
  knowledgeBoundaries: string[]
  /** 否定式硬约束（对应 avoidList） */
  constraints: string[]
  /** 用户明确写出的称呼/自称/读音设定原文 */
  addressRules: string[]
  /** 对 AI 说的检索类元指令 */
  metaInstructions: string[]
}

export function isKnowledgeBoundaryText(text: string): boolean {
  const value = String(text ?? '').trim()
  if (!value) return false
  return KNOWLEDGE_DISCOVERY_RE.test(value) || IGNORANCE_RE.test(value) || SUSPICION_RE.test(value)
}

export function isBackstoryText(text: string): boolean {
  return STRONG_BACKSTORY_RE.test(String(text ?? '').trim())
}

export function isWriterDirectiveText(text: string): boolean {
  return WRITER_DIRECTIVE_RE.test(String(text ?? '').trim())
}

/**
 * 把用户原始提示词按「本场情节点 / 前情背景 / 知识边界 / 硬约束 / 称呼设定 / 元指令」拆开。
 * 通用规则而非针对具体题材：否定秘密约束与前情不会被误当成要按顺序演出的情节点，
 * 称呼设定也不会因为和「搜索人设关系称呼」同句而被整句丢掉。
 */
export function extractPromptStructure(text: string): PromptStructure {
  const result: PromptStructure = {
    plotBeats: [],
    backstory: [],
    knowledgeBoundaries: [],
    constraints: [],
    addressRules: [],
    metaInstructions: []
  }
  for (const rawSentence of String(text ?? '').split(/[。！？；;\n]/)) {
    const sentence = rawSentence.trim()
    if (!sentence) continue
    const sentenceIsBackstory = STRONG_BACKSTORY_RE.test(sentence)
    const clauses = sentence
      .split(/[，,]/)
      .map((clause) => clause.trim())
      .filter(Boolean)
    const beatClauses: string[] = []
    const backstoryClauses: string[] = []
    for (const clause of clauses) {
      if (Array.from(clause).length < 2) continue
      if (FILLER_PROMPT_CLAUSE_RE.test(clause)) continue
      if (PROMPT_ADDRESS_RULE_RE.test(clause)) {
        result.addressRules.push(clause)
        continue
      }
      if (isKnowledgeBoundaryText(clause)) {
        result.knowledgeBoundaries.push(clause)
        continue
      }
      if (PROMPT_META_INSTRUCTION_RE.test(clause) || isSingleLineRequest(clause)) {
        result.metaInstructions.push(clause)
        continue
      }
      if (PROMPT_SETTING_CLAUSE_RE.test(clause)) {
        if (PROMPT_ADDRESS_CLAUSE_RE.test(clause)) result.addressRules.push(clause)
        else result.constraints.push(clause)
        continue
      }
      if (isWriterDirectiveText(clause)) {
        result.constraints.push(clause)
        continue
      }
      if (sentenceIsBackstory || STRONG_BACKSTORY_RE.test(clause)) {
        backstoryClauses.push(clause)
      } else {
        beatClauses.push(clause)
      }
    }
    const beat = beatClauses.join('，').trim()
    if (Array.from(beat).length >= 4) result.plotBeats.push(beat)
    const backstory = backstoryClauses.join('，').trim()
    if (Array.from(backstory).length >= 4) result.backstory.push(backstory)
  }
  result.plotBeats = result.plotBeats.slice(0, 16)
  result.backstory = result.backstory.slice(0, 8)
  result.knowledgeBoundaries = result.knowledgeBoundaries.slice(0, 12)
  result.constraints = result.constraints.slice(0, 8)
  result.addressRules = result.addressRules.slice(0, 12)
  result.metaInstructions = result.metaInstructions.slice(0, 4)
  return result
}

/** 把提示词按句读切成情节点；只保留本场需要演出的内容。 */
export function splitPromptBeats(text: string): string[] {
  return extractPromptStructure(text).plotBeats
}

const PROMPT_ADDRESS_HONORIFICS =
  '前辈|学长|学姐|同学|君|桑|小姐|先生|老师|姐|哥|酱|亲|さん|ちゃん|くん'
const PROMPT_ADDRESS_HONORIFIC_RE = new RegExp(`^(?:${PROMPT_ADDRESS_HONORIFICS})`)
const SINGLE_CHAR_LEFT_DELIM_RE = /[与和跟对向把给连比让请由被、，。！？（）()“”"‘’'「」『』：:/\s]/
const SINGLE_CHAR_RIGHT_PARTICLE_RE =
  /^(?:则|是|都|也|均|和|与|跟|、|，|,|对|管|称|叫|喊|把|让|请|向|的)/

interface PromptCastEntry {
  shortName: string
  fullName: string
  familyName: string
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildPromptCastEntries(
  cast: ReadonlyArray<{ name: string; fullName?: string }>
): PromptCastEntry[] {
  return cast
    .map((member) => {
      const shortName = String(member.name ?? '').trim()
      const fullName = String(member.fullName ?? '').trim() || shortName
      const familyName =
        shortName && fullName.endsWith(shortName) && fullName.length > shortName.length
          ? fullName.slice(0, fullName.length - shortName.length)
          : ''
      return { shortName, fullName, familyName }
    })
    .filter((entry) => Boolean(entry.shortName))
}

function entryMentionedInText(text: string, entry: PromptCastEntry): boolean {
  const source = String(text ?? '').trim()
  if (!source || !entry.shortName) return false
  if (entry.fullName.length >= 2 && source.includes(entry.fullName)) return true
  if (entry.shortName.length >= 2 && source.includes(entry.shortName)) return true
  if (entry.shortName.length === 1) {
    let idx = source.indexOf(entry.shortName)
    while (idx !== -1) {
      const prev = idx > 0 ? source[idx - 1] : ''
      const after = source.slice(idx + 1)
      const leftOk = idx === 0 || SINGLE_CHAR_LEFT_DELIM_RE.test(prev)
      const rightOk =
        !after ||
        SINGLE_CHAR_RIGHT_PARTICLE_RE.test(after) ||
        PROMPT_ADDRESS_HONORIFIC_RE.test(after)
      if (leftOk && rightOk) return true
      idx = source.indexOf(entry.shortName, idx + 1)
    }
  }
  if (
    entry.familyName.length >= 2 &&
    new RegExp(`${escapeRegex(entry.familyName)}(?:${PROMPT_ADDRESS_HONORIFICS})`).test(source)
  ) {
    return true
  }
  return new RegExp(`${escapeRegex(entry.shortName)}(?:${PROMPT_ADDRESS_HONORIFICS})`).test(source)
}

function resolvePromptCastTargets(text: string, entries: PromptCastEntry[]): PromptCastEntry[] {
  const value = String(text ?? '').trim()
  if (!value) return []
  const direct = entries.filter((entry) => entry.shortName === value || entry.fullName === value)
  if (direct.length > 0) return direct
  const mentions = entries.filter((entry) => entryMentionedInText(value, entry))
  if (mentions.length <= 1) return mentions
  const byShort = mentions.filter((entry) => value.includes(entry.shortName))
  if (byShort.length > 0) return byShort
  const familyCounts = new Map<string, number>()
  for (const entry of entries) {
    if (!entry.familyName) continue
    familyCounts.set(entry.familyName, (familyCounts.get(entry.familyName) ?? 0) + 1)
  }
  const uniqueFamily = mentions.filter(
    (entry) => entry.familyName && familyCounts.get(entry.familyName) === 1
  )
  return uniqueFamily.length === 1 ? uniqueFamily : []
}

function cleanPromptCallToken(raw: string): string {
  let value = String(raw ?? '')
    .trim()
    // 去掉「司君（司くん）」里的日文读音/备注括号，只留中文称呼本身。
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[）)]+$/g, '')
    .trim()
    .replace(/^[「『“"'（(]+|[」』”"'）)]+$/g, '')
    .replace(/^(?:为|作|做|成|是|叫做|叫|称呼)\s*/g, '')
    .replace(/[，。；、！？!?.\s]+$/g, '')
    .trim()
  // 「司前辈/学长」这类并列写法只取第一种。
  value = value.split(/[／/]/)[0]?.trim() ?? ''
  if (!value || value.length > 12) return ''
  if (/^(?:名字|其名|姓名|全名)$/.test(value)) return ''
  if (!/^[\u4e00-\u9fffA-Za-z·～ー]+$/.test(value)) return ''
  return value
}

/** 从「司君（司くん）」这类写法里提取括号中的日文读音/称呼，供日文配音使用。 */
function extractPromptCallJa(raw: string): string {
  const match = /[（(]([^）)]+)[）)]/.exec(String(raw ?? ''))
  const inner = match?.[1]?.trim() ?? ''
  // 「寧々」里的々是 U+3005 叠字符，不在平假名/片假名区段内。
  return /[\u3040-\u30ff\u3005]/.test(inner) ? inner : ''
}

const OTHER_CAST_WORDS_RE = /(?:两人|二人|大家|全员|对方|彼此|他们|她们|两个人)/
const PAIR_WORDS_RE = /(?:两人|二人|两个人)/

/**
 * 「两人/大家」这类集合指代：优先取同一句/前文最近提到的两位角色
 * （如「冬弥彰人两人称呼司为司前辈，司则是直接称呼两人名字」里的两人=冬弥、彰人），
 * 没有上下文时再退回到除说话者外的其他入选角色。
 */
function resolveCollectiveTargets(
  subject: PromptCastEntry,
  text: string,
  entries: PromptCastEntry[],
  recentMentioned: PromptCastEntry[]
): PromptCastEntry[] {
  const others = entries.filter((entry) => entry.shortName !== subject.shortName)
  if (PAIR_WORDS_RE.test(text)) {
    const fromRecent = recentMentioned.filter((entry) => entry.shortName !== subject.shortName)
    const picked = fromRecent.slice(-2)
    if (picked.length === 2) return picked
    return others.slice(0, 2)
  }
  return others
}

/**
 * 从用户提示词里确定性提取称呼设定，如「冬弥彰人两人称呼司为司前辈」「司直呼两人名字」。
 * 只认已经入选角色之间的规则；返回结果由调用方以最高优先级并入 pairwiseAddress。
 */
export function extractPromptAddressRules(
  text: string,
  cast: ReadonlyArray<{ name: string; fullName?: string }>
): StagedPairwiseAddress[] {
  const entries = buildPromptCastEntries(cast)
  if (entries.length < 2) return []
  const clauses = extractPromptStructure(text).addressRules
  const rules = new Map<string, StagedPairwiseAddress>()
  const pushRule = (from: PromptCastEntry, to: PromptCastEntry, zh: string, ja?: string): void => {
    if (!from || !to || from.shortName === to.shortName || !zh) return
    const key = `${from.shortName}::${to.shortName}`
    const prev = rules.get(key)
    const resolvedJa = ja || prev?.ja
    rules.set(key, {
      from: from.shortName,
      to: to.shortName,
      zh,
      ...(resolvedJa ? { ja: resolvedJa } : {})
    })
  }

  const recentMentioned: PromptCastEntry[] = []
  const noteClauseMentions = (clauseText: string): void => {
    const mentions = entries
      .filter((entry) => entryMentionedInText(clauseText, entry))
      .sort((a, b) => {
        const ia = clauseText.indexOf(a.shortName)
        const ib = clauseText.indexOf(b.shortName)
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)
      })
    if (mentions.length === 0) return
    const merged = [...recentMentioned.filter((entry) => !mentions.includes(entry)), ...mentions]
    recentMentioned.splice(0, recentMentioned.length, ...merged.slice(-6))
  }

  const subjectEntriesFor = (subjectText: string): PromptCastEntry[] => {
    const cleaned = subjectText
      .replace(/^(?:会|则|就|都|也|均|平时|一直|向来|是|直接)+/g, '')
      .replace(/(?:会|则是|则|是|都|也|均|平时|一直|向来|直接)+$/g, '')
      .trim()
    if (!cleaned) return []
    return entries.filter((entry) => entryMentionedInText(cleaned, entry))
  }

  for (const rawClause of clauses) {
    const clause = rawClause
      .replace(
        /^(?:(?:设定上|设定|规则上|关系上|其中|另外|而且|并且|同时|还有|注意|要求|请务必|请|必须|务必|称呼上)[，,\s]*)+/g,
        ''
      )
      .trim()
    if (!clause) continue
    noteClauseMentions(clause)

    // 1) 「A称呼B名字 / A直呼两人名字」→ 对目标使用其名字（given name）
    const nameCall = /^(.+?)(?:直呼|直接叫|直接称呼|称呼|叫|称|喊)(.*(?:名字|其名|姓名).*)$/.exec(
      clause
    )
    if (nameCall) {
      const subjectEntries = subjectEntriesFor(nameCall[1] ?? '')
      const rest = (nameCall[2] ?? '').trim()
      if (subjectEntries.length > 0) {
        for (const subject of subjectEntries) {
          const explicitTargets = resolvePromptCastTargets(rest, entries)
          const targets =
            explicitTargets.length > 0
              ? explicitTargets
              : OTHER_CAST_WORDS_RE.test(rest)
                ? resolveCollectiveTargets(subject, rest, entries, recentMentioned)
                : entries.filter((entry) => entry.shortName !== subject.shortName)
          for (const target of targets) {
            pushRule(subject, target, target.shortName)
          }
        }
        continue
      }
    }

    // 2) 「A称呼B为X」「A叫B作X」「A称B为X」及其并列枚举：
    //    「笑梦是称呼司为司君（司くん）、类为类君（類くん）、宁宁为小宁宁（寧々ちゃん）」
    //    后续「B为X」继承前一段的主语 A。
    const segments = clause
      .split('、')
      .map((segment) => segment.trim())
      .filter(Boolean)
    let inheritedSubjects: PromptCastEntry[] = []
    for (const segment of segments) {
      const direct = /^(.+?)(?:称呼|称作|称为|叫作|叫做|叫|称|喊)(.+?)(?:为|作|做|成)(.+)$/.exec(
        segment
      )
      // 3) 「A对B称呼为X」「A管B叫X」
      const via =
        /^(.+?)(?:对|管)(.+?)(?:称呼|称作|称为|叫作|叫做|叫|称|喊)(?:为|作|做|成)?(.+)$/.exec(
          segment
        )
      // 4) 「A叫B「X」」
      const quoted =
        /^(.+?)(?:称呼|称作|称为|叫作|叫做|叫|称|喊)(.+?)[「『“"']([^」』”"']{1,12})[」』”"']$/.exec(
          segment
        )
      const parsed = direct ?? via ?? quoted
      let subjectEntries: PromptCastEntry[] = []
      let objectText = ''
      let callText = ''
      if (parsed) {
        subjectEntries = subjectEntriesFor(parsed[1] ?? '')
        objectText = (parsed[2] ?? '').trim()
        callText = (parsed[3] ?? '').trim()
      } else {
        // 并列枚举的后续项：「类为类君」「宁宁为小宁宁」
        const continuation = /^(.+?)(?:为|作|做|成|叫|称呼)(.+)$/.exec(segment)
        if (!continuation || inheritedSubjects.length === 0) continue
        subjectEntries = inheritedSubjects
        objectText = (continuation[1] ?? '').trim()
        callText = (continuation[2] ?? '').trim()
      }
      if (subjectEntries.length === 0) continue
      if (parsed) inheritedSubjects = subjectEntries
      const explicitTargets = resolvePromptCastTargets(objectText, entries)
      const call = cleanPromptCallToken(callText)
      const ja = extractPromptCallJa(callText)
      for (const subject of subjectEntries) {
        const targets =
          explicitTargets.length > 0
            ? explicitTargets
            : OTHER_CAST_WORDS_RE.test(objectText)
              ? resolveCollectiveTargets(subject, objectText, entries, recentMentioned)
              : []
        for (const target of targets) {
          const zh = call || target.shortName
          pushRule(subject, target, zh, ja || undefined)
        }
      }
    }
  }
  return [...rules.values()].slice(0, 24)
}

/** 引号内容出现在标题/术语/曲名等非台词语境时，不应当成必须念出来的台词。 */
const NON_DIALOGUE_QUOTE_BEFORE_RE =
  /(?:标题|题目|主题|曲名|歌名|名字|名称|术语|活动名|章节|作品名?|书名|电影|画名|称呼|外号|口号|标语|店名|地名|技能名|角色名|故事名|篇名|剧名|歌曲|曲子|曲目|歌词|背景音乐|BGM|bgm|关于|围绕|题为|名叫|叫做|名为|(?:唱|写|作|听|选)(?:了)?一首)[^。！？\n]{0,10}$/
const NON_DIALOGUE_QUOTE_AFTER_RE =
  /^[^。！？\n]{0,8}(?:作为标题|做标题|为题|这个名字|这个术语|这个曲名|这首歌|这首曲子|的风格|这种风格|那种风格|风格)/

/** 提示词里用引号写出的台词（「」『』“”与半角双引号），需要原样出现在台词稿里。 */
export function extractQuotedLines(text: string): string[] {
  const out: string[] = []
  const source = String(text ?? '')
  const re = /[「『“]([^「」『』“”\n]{4,})[」』”]|"([^"\n]{4,})"/g
  for (const match of source.matchAll(re)) {
    const quote = (match[1] ?? match[2] ?? '').trim()
    if (!quote || out.includes(quote)) continue
    const start = match.index ?? 0
    const end = start + match[0].length
    const before = source.slice(Math.max(0, start - 24), start)
    const after = source.slice(end, end + 16)
    if (NON_DIALOGUE_QUOTE_BEFORE_RE.test(before) || NON_DIALOGUE_QUOTE_AFTER_RE.test(after)) {
      continue
    }
    out.push(quote)
  }
  return out
}

/** 没加引号但用户明确要求原样说出的台词，如「宁宁说了一句老子才是老大」。 */
const EXPLICIT_SPOKEN_LINE_RE =
  /(?:说|喊|讲|念|回|答|问)了?一句[：:，,\s]*[“"「『]?([^，。！？；;,.!?\n“”"「」『』]{2,40})[”"」』]?/g

export function extractExplicitSpokenLines(text: string): string[] {
  const out: string[] = []
  for (const match of String(text ?? '').matchAll(EXPLICIT_SPOKEN_LINE_RE)) {
    const line = (match[1] ?? '').trim().replace(/[，,、\s]+$/g, '')
    if (line && !out.includes(line)) out.push(line)
  }
  return out
}

/** 提示词要求原样出现的台词：引号台词 + 「说了一句 X」这类明确指定。 */
export function extractRequiredSpokenLines(text: string): string[] {
  const out = [...extractQuotedLines(text)]
  for (const line of extractExplicitSpokenLines(text)) {
    if (!out.includes(line)) out.push(line)
  }
  return out
}

/**
 * 从用户提示词里兜底提取「谁演谁」的扮演分配（模型漏填 roleAssignments 时用）。
 *
 * 只认已经入选角色的名字，避免把「他演得太入戏」这类叙述误当成分配；
 * 角色名后面的宾语排除「得/的/了/着/完/到/成」等动词补语开头。
 */
export function extractRoleAssignments(text: string, castNames: string[] = []): string[] {
  const names = [
    ...new Set(castNames.map((name) => String(name ?? '').trim()).filter(Boolean))
  ].sort((a, b) => b.length - a.length)
  if (names.length === 0) return []
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const re = new RegExp(
    `(${escaped})\\s*(?:饰演|扮演|出演|饰|演)\\s*(?!(?:得|的|了|着|过|起|完|到|成|出|进|上|下|在|给|把|被|让|和|跟|与|是|不|没|很|太|更|最|都|也|又|还|就|才|只|真|好))([\\u4e00-\\u9fa5A-Za-z0-9·]{2,12})`,
    'g'
  )
  const out: string[] = []
  for (const match of String(text ?? '').matchAll(re)) {
    const who = (match[1] ?? '').trim()
    const role = (match[2] ?? '').trim()
    if (!who || !role) continue
    const label = `${who}→${role}`
    if (!out.includes(label)) out.push(label)
  }
  return out.slice(0, 8)
}

/**
 * 复杂提示词需要的戏比一句话愿望多：情节点多、篇幅长、带指定台词时，
 * 把成片时长按复杂度上浮（最多 1.5 倍），否则每个情节点只能分到一两句、全部演成提纲。
 */
export function resolveStoryMinutes(targetMinutes: number, prompt: string): number {
  // 极短时长只出现在测试与调试里，不参与上浮
  if (!(targetMinutes >= 0.5)) return targetMinutes
  const text = (prompt ?? '').trim()
  if (!text) return targetMinutes
  // 用户明确要求只演一句/短句：尊重原文，不按复杂度上浮时长
  if (isSingleLineRequest(text)) return targetMinutes
  // 复杂度按分句数算：中文的长句常用逗号串起一串情节，只按句号切会低估
  const clauses = String(text)
    .split(/[。！？；;，,\n]/)
    .filter((clause) => Array.from(clause.trim()).length >= 4).length
  const chars = Array.from(text).length
  const quotes = extractRequiredSpokenLines(text).length
  const factor = Math.min(
    1.5,
    1 + Math.max(0, clauses - 3) * 0.05 + Math.max(0, chars - 80) * 0.0015 + quotes * 0.05
  )
  return Math.round(targetMinutes * factor * 10) / 10
}

/** 成片时长估算：每句的对话框与停顿开销，加上按语速折算的念白时长。 */
export function estimateDialogueSeconds(lines: number, chars: number): number {
  return lines * 2.6 + chars * 0.2
}

export function titleOrDefault(value: unknown, fallback: string): string {
  return oneLine(value, 64) || fallback
}

// ---------------------------------------------------------------------------
// 第二段：只写台词（writeDialogue）
// ---------------------------------------------------------------------------

/** 解析 Stage 1 输出的角色表里动机；容忍字符串条目与不同字段别名。 */
export function normalizeCharacterGoals(raw: unknown): StagedCharacterGoal[] {
  if (!Array.isArray(raw)) return []
  const goals: StagedCharacterGoal[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const wants = oneLine(item, 120)
      if (wants) goals.push({ cast: '', wants, hides: '' })
    } else if (isRecord(item)) {
      const cast = oneLine(item.cast ?? item.name ?? item.id ?? item.speaker, 24)
      const wants = oneLine(item.wants ?? item.goal ?? item.desire, 120)
      const hides = oneLine(item.hides ?? item.secret ?? item.conceals, 120)
      if (wants || hides) goals.push({ cast, wants, hides })
    }
    if (goals.length >= 6) break
  }
  return goals
}

/** 解析 Stage 1 输出的私人小习惯；容忍字符串条目与不同字段别名。 */
export function normalizeCharacterHabits(raw: unknown): StagedCharacterHabit[] {
  if (!Array.isArray(raw)) return []
  const habits: StagedCharacterHabit[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const habit = oneLine(item, 80)
      if (habit) habits.push({ cast: '', habit })
    } else if (isRecord(item)) {
      const cast = oneLine(item.cast ?? item.name ?? item.who ?? item.id, 24)
      const habit = oneLine(item.habit ?? item.action ?? item.detail ?? item.tell, 80)
      if (habit) habits.push({ cast, habit })
    }
    if (habits.length >= 6) break
  }
  return habits
}

export function formatUnderstandingBlock(plan: StagedCastPlan): string {
  const u = plan.understanding
  if (!u) return ''
  const parts: string[] = []
  if (u.explicitRequests.length > 0) parts.push(`- 显性要求：${u.explicitRequests.join('；')}`)
  if (u.implicitSubtext) parts.push(`- 潜台词：${u.implicitSubtext}`)
  if (u.relationshipDynamic) parts.push(`- 关系张力：${u.relationshipDynamic}`)
  if (u.emotionalArc) parts.push(`- 情绪弧光：${u.emotionalArc}`)
  if (u.turningPoint) parts.push(`- 中段转折点：${u.turningPoint}`)
  if (u.openingMotif || u.closingCallback) {
    parts.push(
      `- 意象与收尾回扣：开场「${u.openingMotif || '日常小物件'}」→ 结尾「${u.closingCallback || '轻巧呼应，不作总结'}」`
    )
  }
  const goals = u.characterGoals ?? []
  if (goals.length > 0) {
    const rows = goals.map((goal) => {
      const who = goal.cast || '角色'
      return `${who}（想：${goal.wants || '—'} / 藏：${goal.hides || '—'}）`
    })
    parts.push(`- 角色表里动机：${rows.join('；')}`)
  }
  if (u.sceneTexture) parts.push(`- 场景质感：${u.sceneTexture}`)
  const habits = u.characterHabits ?? []
  if (habits.length > 0) {
    parts.push(
      `- 私人小习惯：${habits
        .map((habit) => `${habit.cast || '角色'}（${habit.habit}）`)
        .join('；')}`
    )
  }
  if (u.emotionalTell) parts.push(`- 情绪身体先行：${u.emotionalTell}`)
  if (u.styleAnchor) parts.push(`- 风格基调：${u.styleAnchor}`)
  if (u.canonHooks.length > 0) parts.push(`- 官方呼应点：${u.canonHooks.join('；')}`)
  if (u.avoidList.length > 0) parts.push(`- 避坑禁忌：${u.avoidList.join('；')}`)
  return parts.length > 0
    ? `\n## 导演意图、中段转折与意象呼应（务必落实到对话细节中，不要直白说破）\n${parts.join('\n')}\n`
    : ''
}

export function formatPairwiseAddressBlock(plan: StagedCastPlan): string {
  const list = plan.pairwiseAddress
  if (!list || list.length === 0) return ''
  const rows = list.map(
    (entry) =>
      `- ${entry.from} 称呼 ${entry.to}：中文「${entry.zh}」${entry.ja ? ` / 日文「${entry.ja}」` : ''}`
  )
  return `\n## 角色两两称呼表（严格遵守，禁止随意改称呼）\n${rows.join('\n')}\n`
}

/**
 * 按整段/整行边界装箱 RAG 摘录：宁可少给一条，也不在句子中间硬切，
 * 避免旧实现 `promptBlock.slice(0, 1500)` 把最后一条参考拦腰截断。
 */
export function packExcerptsCleanly(
  items: ReadonlyArray<string | { text?: string }> | undefined,
  budget: number
): string {
  if (!items || items.length === 0 || budget <= 0) return ''
  const kept: string[] = []
  let used = 0
  for (const item of items) {
    const text = (typeof item === 'string' ? item : (item.text ?? '')).trim()
    if (!text) continue
    if (kept.length > 0 && used + text.length + 2 > budget) break
    if (kept.length === 0 && text.length > budget) {
      const lines = text.split('\n')
      const acc: string[] = []
      let length = 0
      for (const line of lines) {
        if (acc.length > 0 && length + line.length + 1 > budget) break
        acc.push(line)
        length += line.length + 1
      }
      if (acc.length > 0) kept.push(acc.join('\n'))
      break
    }
    kept.push(text)
    used += text.length + 2
  }
  return kept.join('\n\n')
}

/**
 * 结构化 Canon & Prompt Grounding Brief：
 * ① 用户原始需求全文 → ② 导演意图/转折/意象（plan.understanding）→ ③ 官方剧情事实与世界观 → ④ 官方对白口吻样本 + 防照抄声明。
 * 全程按分段边界装箱，不做字符级硬截断。
 */
export function formatCanonGroundingBrief(options: CanonGroundingBriefOptions = {}): string {
  const {
    scene = '',
    plan = null,
    ragContext = null,
    stage = 'dialogue',
    maxChars = 2400
  } = options
  const blocks: string[] = []

  const prompt = scene.trim()
  if (stage !== 'cast' && prompt) {
    blocks.push(`## 用户原始需求（逐条核对，不要遗漏具体要求）\n${prompt}`)
  }

  const understanding = plan ? formatUnderstandingBlock(plan).trim() : ''
  if (understanding) blocks.push(understanding)

  const ragParts: string[] = []
  let remaining = maxChars
  if (ragContext) {
    const sections = ragContext.sections
    if (sections) {
      // 均衡分配 3 栏预算（canonPlot / worldviewLore / dialogueVoice），避免单一类别挤占其它栏目
      const plotCap = Math.min(remaining, Math.round(maxChars * 0.4))
      const plotText = packExcerptsCleanly(sections.canonPlot, plotCap)
      if (plotText) {
        ragParts.push(
          `### 相关官方剧情与事件参考（尊重事实与连续性，不要当成背景解说背诵）\n${plotText}`
        )
        remaining -= plotText.length
      }
      const loreCap = Math.min(remaining, Math.round(maxChars * 0.3))
      const loreText = packExcerptsCleanly(sections.worldviewLore, loreCap)
      if (loreText) {
        ragParts.push(`### 世界观、地点与角色补充设定\n${loreText}`)
        remaining -= loreText.length
      }
      if (stage !== 'cast' && remaining > 120) {
        const voiceCap = Math.min(remaining, Math.round(maxChars * 0.35))
        const voiceText = packExcerptsCleanly(sections.dialogueVoice, voiceCap)
        if (voiceText) {
          ragParts.push(
            `### 官方对白口吻样本（只学称呼、断句、停顿与互动节奏，严禁照抄原句或复述原事件）\n${voiceText}`
          )
        }
      }
    } else if (ragContext.promptBlock.trim()) {
      // 兜底：只填了 promptBlock 的旧/测试检索结果
      const legacy = packExcerptsCleanly([ragContext.promptBlock], maxChars)
      if (legacy) ragParts.push(legacy)
    }
  }
  if (ragParts.length > 0) {
    blocks.push(
      `## 官方剧情与设定参考（仅作事实、关系与口吻参考，严禁照抄原句或复述原剧情）\n${ragParts.join('\n\n')}`
    )
  }

  return blocks.length > 0 ? `\n${blocks.join('\n\n')}\n` : ''
}

/**
 * 导演/表演/配音阶段共用的 Stage 1 锚点：中段转折点、开场意象、收尾回扣与用户显性诉求。
 * 让镜头、BGM 停顿、动作与声演峰值精准落在计划转折点上，而不是平均铺满全篇。
 */
export function formatDirectingAnchorBlock(plan: StagedCastPlan): string {
  const u = plan.understanding
  if (!u) return ''
  const lines: string[] = []
  if (u.turningPoint) {
    lines.push(`- 中段转折点（镜头/BGM/停顿/动作与声演峰值优先落在这里）：${u.turningPoint}`)
  }
  if (u.openingMotif) lines.push(`- 开场日常意象（前 1~4 句具体出现）：${u.openingMotif}`)
  if (u.closingCallback) {
    lines.push(`- 收尾回扣（结尾 2~3 句轻巧呼应，不要升华说教）：${u.closingCallback}`)
  }
  if (u.explicitRequests.length > 0) {
    lines.push(`- 用户显性诉求（必须演到位）：${u.explicitRequests.join('；')}`)
  }
  if (u.emotionalArc) lines.push(`- 整体情绪弧光：${u.emotionalArc}`)
  if (u.styleAnchor) lines.push(`- 风格基调：${u.styleAnchor}`)
  return lines.length > 0 ? `\n## 导演锚点（Stage 1 已规划，务必对齐）\n${lines.join('\n')}\n` : ''
}

/**
 * 提示词贴合清单：风格基调、按顺序的情节点（带句数配额）与必须原样出现的台词。
 *
 * 详细提示词是分镜大纲，简短提示词是规划阶段替用户补出来的情节点；两种都逐条演出来，
 * 不能把用户的剧情压成一句旁白式的交代。
 */
export function formatPromptAdherenceBlock(plan: StagedCastPlan, budget: number): string {
  const u = plan.understanding
  if (!u) return ''
  const parts: string[] = []
  if (u.singleLineRequest) {
    parts.push(
      '- 用户明确要求只演这一句/短句：只保留 1~3 句台词，必须包含用户指定的原句；禁止扩写前因后果、禁止加无关角色的台词、禁止为凑时长补写。'
    )
  }
  if (u.styleAnchor) {
    parts.push(`- 风格基调：${u.styleAnchor}（从第一句贯穿到最后一句，用词、节奏与情绪都按它定调）`)
  }
  const castNames = plan.cast.map((member) => member.name).filter(Boolean)
  if (castNames.length >= 2 && !u.singleLineRequest) {
    parts.push(
      `- 全员开口：出场角色 ${castNames.join('、')} 每个人都必须有台词（除非用户明确要求某人沉默或单人独白）；不能把别人的台词并进一个人的独白里，也不能让角色对着不在场的空气说话。`
    )
  }
  const requests = (u.explicitRequests ?? [])
    .map((item) => oneLine(item, 80))
    .filter(Boolean)
    .slice(0, 6)
  if (requests.length > 0) {
    parts.push(
      `- 用户明确要求（只指本场必须发生的正面事件；每个都要用戏自然演到，不能只让角色口头汇报）：${requests.join('；')}`
    )
  }
  const roles = (u.roleAssignments ?? [])
    .map((item) => oneLine(item, 60))
    .filter(Boolean)
    .slice(0, 8)
  if (roles.length > 0) {
    parts.push(
      `- 扮演/剧中剧分配（必须由角色亲口说出来，连黑衣人/旁白这类小角色也不能省）：${roles.join('、')}`
    )
  }
  const addressRules = (u.addressRules ?? [])
    .map((item) => oneLine(item, 100))
    .filter(Boolean)
    .slice(0, 8)
  if (addressRules.length > 0) {
    parts.push(
      `- 用户指定称呼（最高优先级，优先于通用称呼/人设默认，严格照此叫）：${addressRules.join('；')}`
    )
  }
  const backstory = (u.backstory ?? [])
    .map((item) => oneLine(item, 140))
    .filter(Boolean)
    .slice(0, 6)
  if (backstory.length > 0) {
    parts.push(
      `- 前情背景（发生在当前场景之前，只作角色已知信息，在对话里自然提及/暗示即可；不要按顺序演成后续情节，也不要让角色集体复述）：${backstory.join('；')}`
    )
  }
  const boundaries = (u.knowledgeBoundaries ?? [])
    .map((item) => oneLine(item, 160))
    .filter(Boolean)
    .slice(0, 8)
  if (boundaries.length > 0) {
    parts.push(
      `- 知识边界/秘密（靠回避、改口、转移话题、沉默或试探演出来；绝不能由角色直白说破，也不能让不知情的人表现得像已经知道；只是怀疑的保持怀疑，不要擅自确认或揭穿）：${boundaries.join('；')}`
    )
  }
  if (u.sceneTexture) {
    parts.push(`- 场景质感：${u.sceneTexture}（台词要长在这个质感上，人物手上有事做）`)
  }
  const habits = (u.characterHabits ?? []).filter((item) => item.habit)
  if (habits.length > 0) {
    parts.push(
      `- 私人小习惯（至少自然露出 1~2 个，不要解释）：${habits
        .map((item) => `${item.cast || '角色'}（${item.habit}）`)
        .join('；')}`
    )
  }
  if (u.emotionalTell) {
    parts.push(`- 情绪身体先行：${u.emotionalTell}`)
  }
  const beats = (u.plotBeats ?? []).filter(Boolean)
  if (beats.length > 0) {
    const perBeat = Math.max(2, Math.floor(budget / beats.length))
    parts.push(
      `- 情节点（共 ${beats.length} 个，按顺序全部演出来，平均每个约 ${perBeat} 句；转折与情绪高点多给戏，过渡少给，不能一句话带过）：`
    )
    parts.push(...beats.map((beat, index) => `  ${index + 1}. ${beat}`))
    parts.push(
      '- 每条情节点至少用 2 句戏演出来；用户写「谁做了什么」，就必须由谁来做，禁止改写成另一个角色一句话讲解或总结。'
    )
  }
  const quotes = (u.quotedLines ?? []).filter(Boolean)
  if (quotes.length > 0) {
    parts.push(`- 必须原样出现的台词：${quotes.map((quote) => `「${quote}」`).join('、')}`)
  }
  const avoid = (u.avoidList ?? [])
    .map((item) => oneLine(item, 100))
    .filter(Boolean)
    .slice(0, 8)
  if (avoid.length > 0) {
    parts.push(`- 禁忌/负面约束（绝对不能违反）：${avoid.join('；')}`)
  }
  if (parts.length === 0) return ''
  return `\n## 提示词贴合清单（逐条落实，不许走样；与用户原始要求冲突时以原文为准）\n${parts.join('\n')}`
}

/**
 * 精简版约束索引，放进所有阶段共用的共享前缀：只列用户原文里最容易在阶段间丢失的
 * 硬约束（称呼、前情、知识边界、禁忌），不替代各阶段直接阅读原始要求。
 */
export function formatPromptConstraintsBrief(plan: StagedCastPlan): string {
  const u = plan.understanding
  if (!u) return ''
  const lines: string[] = []
  const addressRules = (u.addressRules ?? []).map((item) => oneLine(item, 100)).filter(Boolean)
  if (addressRules.length > 0) lines.push(`- 用户指定称呼：${addressRules.join('；')}`)
  const backstory = (u.backstory ?? []).map((item) => oneLine(item, 120)).filter(Boolean)
  if (backstory.length > 0)
    lines.push(`- 前情背景（只作背景/暗示，不按顺序演成后续）：${backstory.join('；')}`)
  const boundaries = (u.knowledgeBoundaries ?? []).map((item) => oneLine(item, 140)).filter(Boolean)
  if (boundaries.length > 0) {
    lines.push(
      `- 知识边界/秘密（不得直白说破，不知情者不能表现如已知，怀疑不等于证实）：${boundaries.join('；')}`
    )
  }
  const avoid = (u.avoidList ?? []).map((item) => oneLine(item, 90)).filter(Boolean)
  if (avoid.length > 0) lines.push(`- 禁忌/负面约束：${avoid.join('；')}`)
  return lines.length > 0
    ? `\n【用户约束索引（仅为便于核对，冲突时一律以【用户原始要求】原文为准）】\n${lines.join('\n')}`
    : ''
}

export function formatWorldviewCueBlock(ragContext?: RagRetrieveResult | null): string {
  const lore = ragContext?.sections?.worldviewLore ?? []
  if (lore.length === 0) return ''
  const compact = lore
    .slice(0, 3)
    .map((item) => item.text.slice(0, 260).trim())
    .filter(Boolean)
    .join('\n')
  return compact ? `\n## 场景与设定补充线索（仅用于核对环境/道具/氛围）\n${compact}\n` : ''
}

/**
 * 本次生成各阶段共用的稳定上下文前缀（拼在每个阶段 system 提示词最前面）。
 *
 * 目的有两个：
 * 1. **缓存命中**：上游的提示词缓存（DeepSeek 自动前缀缓存、OpenAI 自动缓存、
 *    Anthropic cache_control）都按「从第一条消息起的连续相同前缀」命中。把场景、
 *    选角、人设摘要与全局硬规则固定成逐字节一致的前缀，11 个阶段就能共享同一段缓存，
 *    而不必每次重算这 1~2k token。
 * 2. **一致性**：各阶段看到同一份选角/锚点，减少阶段之间角色名与 modelId 漂移。
 *
 * 只依赖选角结果与场景描述（生成过程中不再变化），因此天然稳定；
 * 不要往里塞阶段名、时间戳或任何随机内容。
 */
export function buildSharedContextPrefix(
  plan: StagedCastPlan,
  options: { scene: string; personas: PersonaEntry[]; targetMinutes: number },
  personaCharBudget = 420
): string {
  const contextText = `${options.scene}\n${plan.event}\n${plan.logline}`
  const castLines = plan.cast
    .map((member) => {
      const persona = resolveMemberPersona(options.personas, member, undefined, contextText)
      const acting = persona
        ? truncateAtSentence(actingPersonaPrompt(persona, personaCharBudget), personaCharBudget)
        : ''
      return `- ${member.name}（modelId=${member.modelId}）${member.role ? ` — ${member.role}` : ''}${
        acting ? `\n  ${acting.replace(/\n+/g, ' ')}` : ''
      }`
    })
    .join('\n')

  return [
    '【本场公共上下文（所有阶段共用，不要复述、只按它执行）】',
    '【用户原始要求（最高优先级：逐字逐句遵守，不得遗漏、改写或降级为二手概括；情节点、前情、称呼、知识边界与禁忌一律以这段原文为准）】',
    options.scene.trim(),
    plan.event ? `小事件：${plan.event}` : '',
    plan.logline ? `一句话：${plan.logline}` : '',
    `目标成片时长：约 ${options.targetMinutes} 分钟`,
    '出场角色（名字与 modelId 固定，禁止增删或改名）：',
    castLines,
    formatPromptConstraintsBrief(plan).trim(),
    formatDirectingAnchorBlock(plan).trim(),
    '【全局硬规则】',
    '- 只输出 JSON 对象本身，不要 markdown 代码块或解释文字。',
    '- JSON 用紧凑写法（不要缩进或多余换行），避免长输出被 max_tokens 截断。',
    '- 台词稿逐字引用 id，禁止改写、增删台词。',
    '- 角色名与 modelId 必须来自上面的出场角色；动作/表情只能用对应角色的清单。',
    '- 行号只能引用台词稿里出现过的 id，越界 id 会被直接丢弃。'
  ]
    .filter(Boolean)
    .join('\n')
}

function truncateAtSentence(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const slice = clean.slice(0, limit)
  const stop = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf('\n'))
  return (stop >= limit * 0.5 ? slice.slice(0, stop + 1) : slice).trim()
}

// ---------------------------------------------------------------------------
// 第五段：合并成官方 StoryData（composeStory）
// ---------------------------------------------------------------------------

export function activeCast(
  plan: StagedCastPlan,
  dialogue: StagedDialogue,
  direction: StagedDirection,
  staging?: StagedStaging
): StagedCastMember[] {
  const listeners = new Set(
    direction.lines
      .map((line) => line.listener?.modelId)
      .filter((id): id is number => typeof id === 'number')
  )
  // 听者动作被预算裁掉后，人仍按分幕 activeCast 留在台上安静倾听；
  // 出场名单以分幕为准，不能因为少了一个 listener 动作就把同台演员从画面里拿掉。
  const staged = new Set<number>()
  for (const scene of staging?.scenes ?? []) {
    for (const id of scene.activeCast) staged.add(id)
  }
  return plan.cast.filter(
    (member) =>
      staged.has(member.modelId) ||
      listeners.has(member.modelId) ||
      dialogue.lines.some((line) => line.speaker === member.name)
  )
}
