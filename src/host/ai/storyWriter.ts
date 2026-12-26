import { ILogObj, Logger } from 'tslog'
import type { LlmSettings } from '../config'
import type { CatalogModel, ResourceCatalog } from '../resources/resourceCatalog'
import type { StoryData } from '../../common/types/Story'
import {
  extractJson,
  repairTruncatedJson,
  LlmClient,
  type ChatMessage,
  type ChatResult,
  type ChatUsage
} from './llm'
import {
  inferUnitFromText,
  loadPersonas,
  normalizePjskTerminology,
  normalizeUnit,
  resolvePersonaByName,
  type PersonaEntry,
  type PersonaLookupOptions
} from './personas'
import {
  buildChatPrompt,
  buildStoryPrompt,
  CatalogView,
  formatImagePromptLine,
  isBackViewModel
} from './prompt'
import {
  applyDialoguePolish,
  applyDirectorReviewPatches,
  applyVoiceDirectionPlan,
  buildCastPrompt,
  buildDialoguePrompt,
  buildDialoguePolishPrompt,
  buildDialogueRepairPrompt,
  buildDialogueQuoteRepairPrompt,
  buildDialogueMissingCastPrompt,
  buildDialogueLengthPrompt,
  NATURAL_DIALOGUE_ANCHOR,
  applyDirectionDensityPatch,
  buildDirectionDensityPrompt,
  buildDirectionPrompt,
  buildDirectionRepairPrompt,
  buildDirectorReviewPrompt,
  buildEmotionPrompt,
  buildEmotionRepairPrompt,
  buildPersonaCriticPrompt,
  buildQuickCastPrompt,
  buildStagingPrompt,
  buildSharedContextPrefix,
  composeStory,
  condenseDialogue,
  countDialogueChars,
  countEmotionRuns,
  fallbackCastPlan,
  fallbackDirection,
  fallbackStaging,
  normalizeCastPlan,
  normalizeDialogue,
  normalizeDirection,
  normalizeDirectorReviewResult,
  normalizeVoiceDirectionPlan,
  normalizeStaging,
  resolveCastPersonas,
  resolveModel,
  estimateDialogueSeconds,
  extractPromptAddressRules,
  extractPromptStructure,
  extractRequiredSpokenLines,
  isSingleLineRequest,
  resolveStoryMinutes,
  stripSpokenInnerMonologue,
  formatDialogueLineForPrompt,
  mergePairwiseAddresses,
  type LlmPipeline,
  type StagedCastPlan,
  type StagedDialogue,
  type StagedDirection,
  type StagedMessages,
  type StagedPairwiseAddress,
  type StagedPromptOptions,
  type StagedStaging,
  type StagedVoiceDirectionLine,
  type StagedCastMember
} from './staged'
import { validateAndFixStory, normalizeDialogueLineBreaks, type ValidationResult } from './validate'
import { isVirtualSingerModel } from './scenarioCues'
import { findUserRequestedBgm, sanitizeStorySekaiBgms } from './bgmGuard'
import { extractPromptCastIntent } from './castIntent'
import {
  lintDialogueFidelity,
  repairAdjacentRepeatedLines,
  repairDialogueAddresses,
  reduceEllipsisOverload,
  stripStorySpokenParentheticals,
  type DialogueLintIssue
} from './dialogueLinter'
import {
  buildLocalizedDirectorReviewHints,
  runPhase1Exploration,
  type DirectorReviewRecord
} from './agentTools'
import { sanitizeIrodoriCaption } from '../../common/tts/irodori'
import { isIrodoriV5, resolveV5TranslateRules } from '../../common/tts/irodoriV5'
import {
  alignStoryTtsEmotionsAndCaptions,
  ensureJapaneseTtsText,
  type TtsBatchTranslator,
  type TtsTranslationItem
} from './ttsText'
import { EmbeddingClient, resolveEmbeddingConfig } from '../rag/embeddingClient'
import { RerankClient, resolveRerankConfig } from '../rag/rerankClient'
import { AdaptiveRagRetriever } from '../rag/retriever'
import { loadStoryCorpus, PJSK_CHARACTER_LEXICON } from '../rag/storyCorpus'
import type { RagMetaSummary, RagRetrieveResult } from '../rag/types'

export type StoryMode = 'story' | 'chat'

export interface StoryHistoryMessage {
  role: string
  content: string
}

export interface PlannedStoryAssetsHint {
  stage: 'cast' | 'staging' | 'director-review' | 'single'
  models: string[]
  backgrounds: string[]
  bgms: string[]
  ses: string[]
  inapp: string[]
}

const DEFAULT_TALK_INAPP_ASSETS = [
  'player/loose/Sprite/bg_story_adv.png',
  'player/loose/Sprite/bg_base_half_r8_wh.png',
  'player/loose/Sprite/bg_base_round_h48_wh.png',
  'player/loose/Sprite/icon_triangle_h22_wh.png',
  'player/loose/Sprite/btn_circle_h80_wh.png',
  'player/loose/Sprite/icon_menu_story_wh.png',
  'player/loose/Sprite/icon_pageForward_gn.png'
] as const

const TTS_TRANSLATE_CHUNK_SIZE = 12
const TTS_TRANSLATE_CONCURRENCY = 4

const PJSK_TTS_NAME_GLOSSARY = PJSK_CHARACTER_LEXICON.filter(
  (entry) => entry.cnFull !== entry.jpFull
)
  .map((entry) =>
    entry.key === 'emu'
      ? `${entry.cnFull}→${entry.jpFull}（${entry.jpKana}；严禁写笑夢/笑梦）`
      : `${entry.cnFull}→${entry.jpFull}（${entry.jpKana}）`
  )
  .join('、')

/** single / chat 一次成稿也必须在最终成片上校验用户明确给出的必引台词。 */
function assertSingleStoryRequiredQuotes(
  story: StoryData,
  view: CatalogView,
  prompt: string
): void {
  const quotedLines = extractRequiredSpokenLines(prompt)
  if (quotedLines.length === 0) return
  const lines: StagedDialogue['lines'] = []
  for (const snippet of story.snippets) {
    if (snippet.type !== 'Talk') continue
    const content = typeof snippet.data.content === 'string' ? snippet.data.content : ''
    if (!content) continue
    lines.push({
      id: `l${lines.length + 1}`,
      speaker: typeof snippet.data.speaker === 'string' ? snippet.data.speaker : '',
      content
    })
  }
  const cast = view.models.map((model) => ({
    modelId: model.id,
    name: view.shortName(model),
    fullName: model.name,
    path: model.path,
    role: ''
  }))
  const report = lintDialogueFidelity(
    { title: '', lines },
    {
      cast,
      understanding: {
        explicitRequests: [],
        implicitSubtext: '',
        relationshipDynamic: '',
        emotionalArc: '',
        quotedLines,
        canonHooks: [],
        avoidList: []
      }
    }
  )
  const missing = report.issues.filter((issue) => issue.code === 'prompt_quote_missing')
  if (missing.length > 0) {
    throw new Error(`必引台词校验失败：${missing.map((issue) => issue.message).join('；')}`)
  }
}

/**
 * 表演设计的身体动作覆盖率下限（带 motion 的台词占比）。
 * 官方最新活动剧情实测约四分之三台词会换身体动作、约四分之三会换表情
 * （事件 190+ 的 168 话；与 official-baseline 的 speakerActionsMean 0.7~1.0 一致）。
 * 低于 60% 才算明显站桩；补演只补到 72%，避免把克制的官方节奏补成每句都动。
 */
const DIRECTION_MIN_MOTION_COVERAGE = 0.6
const DIRECTION_TARGET_MOTION_COVERAGE = 0.72

export interface GenerateStoryOptions {
  prompt: string
  mode?: StoryMode
  /** 限定可选角色：角色名、简称、id 或模型 id 片段 */
  cast?: string[]
  targetMinutes?: number
  history?: StoryHistoryMessage[]
  translateForTts?: boolean
  /** 覆盖 llm.pipeline；chat 模式始终 single */
  pipeline?: LlmPipeline
  /** 启用工具调用 Agentic Harness（不设时仅在 pipeline === 'agent' 启用） */
  agentic?: boolean
  /** Agentic 模式最大工具调用/迭代轮次（默认沿用 llm.agentMaxSteps） */
  maxToolTurns?: number
  /** 是否在 staged 流水线成稿后执行导演终审（缺省时仅在 polishDialogue=true 且台词>=12句时自动启用） */
  directorReview?: boolean
  /**
   * 选角 / 舞台调度锁定所需云端资源后触发（早于 direction 与 director-review），
   * 供宿主在后台并行预热 Live2D 模型、背景、BGM、SE，与后续 LLM 阶段重叠。
   */
  onAssetsPlanned?: (hint: PlannedStoryAssetsHint) => void
  signal?: AbortSignal
}

export interface StoryStageMeta {
  stage: string
  model: string
  latencyMs: number
  usage: ChatUsage | null
  ok: boolean
  note?: string
}

export interface GenerateStoryMeta {
  mode: StoryMode
  pipeline: LlmPipeline
  title?: string
  model: string
  /** 单段：实际生成轮数；三段：LLM 调用次数（含修复） */
  rounds: number
  warnings: string[]
  usage: ChatUsage | null
  /** 各次 LLM 调用耗时之和；情绪/表演/翻译并行时会大于墙钟 */
  latencyMs: number
  /** 生成墙钟耗时（含翻译），毫秒 */
  durationMs: number
  ttsTranslated: number
  cast: string[]
  stages?: StoryStageMeta[]
  /** 自适应语义 RAG 检索诊断摘要（仅启用 RAG 时出现） */
  rag?: RagMetaSummary
  /** Agentic 模式下调用的工具名称与运行模式（native / react-json / staged-fallback） */
  toolCalls?: string[]
  agentMode?: 'native' | 'react-json' | 'staged-fallback'
  agentSteps?: number
  /** 导演终审评估与修补摘要（agent 或 staged 启用导演终审时产出） */
  directorReview?: DirectorReviewRecord
  /** 按任务编号修改润色时的一句话改动摘要 */
  revisionSummary?: string
}

export interface GenerateStoryResult {
  story: StoryData
  meta: GenerateStoryMeta
}

export interface ReviseStoryOptions {
  story: StoryData
  /** 用户的修改/润色要求（最高优先级） */
  instruction: string
  translateForTts?: boolean
  signal?: AbortSignal
}

export interface ReviseStoryResult {
  story: StoryData
  meta: GenerateStoryMeta
}

interface RevisionPatch {
  summary: string
  replacements: Array<{
    index: number
    speaker?: string
    content?: string
    emotion?: string
  }>
  deletions: number[]
  insertions: Array<{
    after: number
    speaker: string
    content: string
    emotion?: string
  }>
  background?: string
  backgroundTarget?: string
  backgroundChanges: Array<{
    target?: string
    background: string
  }>
  /** 把某个在场角色整体切换为同一角色的另一套 Live2D 造型/世界线服装。 */
  castChanges: Array<{
    from: string
    to: string
  }>
}

export class StoryGenerationError extends Error {
  readonly details: string[]
  readonly raw: string | null

  constructor(message: string, details: string[], raw: string | null = null) {
    super(message)
    this.name = 'StoryGenerationError'
    this.details = details
    this.raw = raw
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function normalizeRevisionContent(value: unknown): string {
  if (typeof value !== 'string') return ''
  return normalizeDialogueLineBreaks(normalizePjskTerminology(value)).trim()
}

/** 把模型返回的修改补丁归一化成安全可应用的操作（越界/空内容一律丢弃）。 */
export function normalizeRevisionPatch(raw: unknown, talkCount: number): RevisionPatch | null {
  if (!isPlainRecord(raw)) return null
  const doc = isPlainRecord(raw.patch) ? raw.patch : raw
  const inRange = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < talkCount
  const replacements: RevisionPatch['replacements'] = []
  if (Array.isArray(doc.replacements)) {
    for (const item of doc.replacements.slice(0, 80)) {
      if (!isPlainRecord(item) || !inRange(item.index)) continue
      const content = normalizeRevisionContent(item.content)
      const speaker = typeof item.speaker === 'string' ? item.speaker.trim() : ''
      const emotion = typeof item.emotion === 'string' ? item.emotion.trim() : ''
      if (!content && !speaker && !emotion) continue
      replacements.push({
        index: item.index,
        ...(speaker ? { speaker } : {}),
        ...(content ? { content } : {}),
        ...(emotion ? { emotion } : {})
      })
    }
  }
  const deletions: number[] = []
  if (Array.isArray(doc.deletions)) {
    for (const item of doc.deletions.slice(0, 40)) {
      if (inRange(item) && !deletions.includes(item)) deletions.push(item)
    }
  }
  const insertions: RevisionPatch['insertions'] = []
  if (Array.isArray(doc.insertions)) {
    for (const item of doc.insertions.slice(0, 40)) {
      if (!isPlainRecord(item)) continue
      const after = item.after
      if (
        typeof after !== 'number' ||
        !Number.isInteger(after) ||
        after < -1 ||
        after >= talkCount
      ) {
        continue
      }
      const speaker = typeof item.speaker === 'string' ? item.speaker.trim() : ''
      const content = normalizeRevisionContent(item.content)
      if (!speaker || !content) continue
      const emotion = typeof item.emotion === 'string' ? item.emotion.trim() : ''
      insertions.push({
        after,
        speaker,
        content,
        ...(emotion ? { emotion } : {})
      })
    }
  }
  const background =
    typeof doc.background === 'string' && doc.background.trim() ? doc.background.trim() : undefined
  const backgroundTarget =
    typeof doc.backgroundTarget === 'string' && doc.backgroundTarget.trim()
      ? doc.backgroundTarget.trim()
      : typeof doc.backgroundScene === 'string' && doc.backgroundScene.trim()
        ? doc.backgroundScene.trim()
        : undefined
  const backgroundChanges: RevisionPatch['backgroundChanges'] = []
  if (Array.isArray(doc.backgroundChanges)) {
    for (const item of doc.backgroundChanges.slice(0, 12)) {
      if (!isPlainRecord(item)) continue
      const bg = typeof item.background === 'string' ? item.background.trim() : ''
      if (!bg) continue
      const target =
        typeof item.target === 'string' && item.target.trim()
          ? item.target.trim()
          : typeof item.scene === 'string' && item.scene.trim()
            ? item.scene.trim()
            : typeof item.place === 'string' && item.place.trim()
              ? item.place.trim()
              : undefined
      backgroundChanges.push({ ...(target ? { target } : {}), background: bg })
    }
  }
  const castChanges: RevisionPatch['castChanges'] = []
  const rawCastChanges = Array.isArray(doc.castChanges)
    ? doc.castChanges
    : Array.isArray(doc.speakerChanges)
      ? doc.speakerChanges
      : Array.isArray(doc.castReplacements)
        ? doc.castReplacements
        : []
  for (const item of rawCastChanges.slice(0, 12)) {
    if (!isPlainRecord(item)) continue
    const from =
      typeof item.from === 'string'
        ? item.from.trim()
        : typeof item.fromSpeaker === 'string'
          ? item.fromSpeaker.trim()
          : typeof item.source === 'string'
            ? item.source.trim()
            : ''
    const to =
      typeof item.to === 'string'
        ? item.to.trim()
        : typeof item.toSpeaker === 'string'
          ? item.toSpeaker.trim()
          : typeof item.target === 'string'
            ? item.target.trim()
            : typeof item.modelId === 'string'
              ? item.modelId.trim()
              : typeof item.modelId === 'number'
                ? String(item.modelId)
                : ''
    if (!from || !to) continue
    if (!castChanges.some((change) => change.from === from && change.to === to)) {
      castChanges.push({ from, to })
    }
  }
  const summary = typeof doc.summary === 'string' ? doc.summary.trim().slice(0, 200) : ''
  if (
    replacements.length === 0 &&
    deletions.length === 0 &&
    insertions.length === 0 &&
    !background &&
    backgroundChanges.length === 0 &&
    castChanges.length === 0
  ) {
    return null
  }
  return {
    summary,
    replacements,
    deletions,
    insertions,
    backgroundChanges,
    castChanges,
    ...(background ? { background } : {}),
    ...(backgroundTarget ? { backgroundTarget } : {})
  }
}

interface BackgroundRevisionInstruction {
  target?: string
  background?: string
}

/** 从「日野森家改成雫房间的背景」「live那段的背景改成VBS的livehouse背景（就是我引用的这个）」里解析目标场景与目标背景。 */
export function parseBackgroundRevisionInstruction(
  instruction: string
): BackgroundRevisionInstruction {
  const text = String(instruction ?? '')
    .replace(/^.*?剧本修改\s*#\w+\s*/i, '')
    .replace(/（[^）]*(?:引用|图片|如图|这个|那张|这张)[^）]*）/g, '')
    .replace(/\([^)]*(?:引用|图片|如图|这个|那张|这张)[^)]*\)/g, '')
    .trim()
  if (!text) return {}
  const cleanTarget = (value: string): string =>
    value
      .replace(/^(?:把|将)/, '')
      .replace(/的?背景$/, '')
      .replace(/^[「『"']|[」』"']$/g, '')
      .trim()
  const cleanBackground = (value: string): string => {
    const head = (value.split(/[，。；,;！？\n（(]/)[0] ?? '').trim()
    return head
      .replace(/的?背景$/, '')
      .replace(/^(?:背景|场景)?(?:是|为|用)/, '')
      .replace(/^[「『"']|[」』"']$/g, '')
      .trim()
  }
  const patterns = [
    /(?:把|将)?\s*([^，。；,;！？\n]{1,24}?)\s*的?\s*背景\s*(?:改成|换成|改为|换为|替换为|变为|设为)\s*(.+)$/,
    /(?:把|将)?\s*([^，。；,;！？\n]{1,24}?)\s*(?:改成|换成|改为|换为|替换为|变为|设为)\s*(.+)$/
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (!match) continue
    let target = cleanTarget(match[1] ?? '')
    const background = cleanBackground(match[2] ?? '')
    if (/^(?:背景|场景|画面)$/.test(target)) target = ''
    if (background && background !== target) return { ...(target ? { target } : {}), background }
  }
  return {}
}

const EXPLICIT_VARIANT_DESCRIPTOR_RE =
  /25时|25時|无人世界|空白世界|空无世界|night|教室世界|乐队|band|舞台世界|偶像|idol|街头世界|street|乐园世界|wonder|校服|制服|私服|便服|常服|演出服|队服|运动服|练习服|泳装|浴衣|和服|文化祭|女仆|执事|打工|礼服|睡衣|愚人节|联动|新立绘/i

function hasExplicitVariantDescriptor(text: string): boolean {
  return EXPLICIT_VARIANT_DESCRIPTOR_RE.test(text)
}

function findCastMemberForText(
  castMembers: StagedCastMember[],
  text: string
): StagedCastMember | null {
  const clean = text.trim()
  if (!clean) return null
  const direct = castMembers.find(
    (member) =>
      member.name === clean || member.fullName === clean || String(member.modelId) === clean
  )
  if (direct) return direct
  return (
    castMembers.find(
      (member) =>
        (member.name.length >= 2 && (clean.includes(member.name) || member.name.includes(clean))) ||
        (member.fullName.length >= 2 &&
          (clean.includes(member.fullName) || member.fullName.includes(clean)))
    ) ?? null
  )
}

/** 从「把初音未来换成25时初音未来」「初音未来→无人世界初音未来」里解析角色造型切换。 */
function parseCastSwapInstruction(instruction: string): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = []
  const clauses = instruction
    .split(/[，。；;,]/)
    .map((clause) => clause.trim())
    .filter(Boolean)
  const patterns = [
    /(?:把|将)?\s*([^，。；,;]{1,20}?)\s*(?:换成|换为|改成|改为|变成|变为|替换成|替换为|替换|→|->)\s*([^，。；,;]{1,24}?)(?:\s*(?:的)?(?:模型|立绘|live2d|造型|服装|版本))?\s*$/i,
    /(?:把|将)?\s*([^，。；,;]{1,20}?)\s*(?:的)?(?:模型|立绘|live2d|造型|服装)?\s*(?:换成|换为|改成|改为|变成|变为|替换成|替换为|替换|→|->)\s*([^，。；,;]{1,24}?)\s*$/i
  ]
  for (const clause of clauses) {
    for (const pattern of patterns) {
      const match = pattern.exec(clause)
      if (!match) continue
      const from = (match[1] ?? '').replace(/^(?:把|将)/, '').trim()
      const to = (match[2] ?? '').replace(/的?背景$/, '').trim()
      if (!from || !to) continue
      if (!out.some((item) => item.from === from && item.to === to)) {
        out.push({ from, to })
      }
      break
    }
  }
  return out
}

interface StoryBackgroundSegment {
  index: number
  startIndex: number
  bgSnippetIndex: number
  imageId?: number
  placeText: string
  telop: string
  talkText: string
  backgroundName: string
  backgroundFile: string
}

/** 把扁平 snippets 切成按 ChangeBackgroundImage 划分的场景段，供 revise 精确替换某一幕的背景。 */
function collectStoryBackgroundSegments(
  story: StoryData,
  view: CatalogView
): StoryBackgroundSegment[] {
  const imageById = new Map<number, string>()
  for (const image of story.images ?? []) {
    if (typeof image.id === 'number' && typeof image.image === 'string') {
      imageById.set(image.id, image.image)
    }
  }
  const segments: StoryBackgroundSegment[] = []
  let current: StoryBackgroundSegment | null = null
  const createSegment = (
    startIndex: number,
    bgSnippetIndex: number,
    imageId?: number
  ): StoryBackgroundSegment => {
    const file = imageId !== undefined ? (imageById.get(imageId) ?? '') : ''
    const entry = file ? view.canonicalImageEntry(file) : null
    const segment: StoryBackgroundSegment = {
      index: segments.length + 1,
      startIndex,
      bgSnippetIndex,
      ...(imageId !== undefined ? { imageId } : {}),
      placeText: '',
      telop: '',
      talkText: '',
      backgroundName: entry?.name || file,
      backgroundFile: file
    }
    segments.push(segment)
    return segment
  }
  for (let i = 0; i < story.snippets.length; i++) {
    const snippet = story.snippets[i] as Record<string, unknown>
    if (snippet.type === 'ChangeBackgroundImage') {
      const data = (snippet.data ?? {}) as Record<string, unknown>
      const imageId = typeof data.imageId === 'number' ? data.imageId : undefined
      current = createSegment(i, i, imageId)
      continue
    }
    if (!current) {
      // 首个 ChangeBackgroundImage 之前的 BGM / 布局 / 黑场不算场景。
      if (!['PlaceInfo', 'Telop', 'Talk'].includes(String(snippet.type ?? ''))) continue
      current = createSegment(i, -1)
    }
    const active: StoryBackgroundSegment = current
    if (snippet.type === 'PlaceInfo') {
      const data = (snippet.data ?? {}) as Record<string, unknown>
      if (typeof data.text === 'string' && data.text.trim()) active.placeText = data.text.trim()
    } else if (snippet.type === 'Telop') {
      const data = (snippet.data ?? {}) as Record<string, unknown>
      const text =
        typeof data.text === 'string'
          ? data.text
          : typeof data.content === 'string'
            ? data.content
            : ''
      if (text.trim()) active.telop = text.trim()
    } else if (snippet.type === 'Talk') {
      const data = (snippet.data ?? {}) as Record<string, unknown>
      if (typeof data.content === 'string') active.talkText += `${data.content} `
    }
  }
  return segments
}

/** single/chat 一次成稿后应用用户点名的开场 BGM 与首场景背景（不改动后续剧情分段）。 */
function applySingleUserAssetLocks(story: StoryData, view: CatalogView, prompt: string): void {
  if (!story || !Array.isArray(story.snippets)) return
  const bgLock = view.explicitBackgroundLock(prompt)
  if (bgLock) {
    let img = story.images.find((i) => i.image === bgLock)
    if (!img) {
      const nextId = story.images.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0) + 1
      img = { id: nextId, image: bgLock }
      story.images.push(img)
    }
    const firstBgSnippet = story.snippets.find((s) => s.type === 'ChangeBackgroundImage') as
      | { data?: { imageId?: number } }
      | undefined
    if (firstBgSnippet?.data) {
      firstBgSnippet.data.imageId = img.id
    } else {
      story.snippets.unshift({
        type: 'ChangeBackgroundImage',
        wait: true,
        progressBehavior: 'Now',
        delay: 0,
        data: { imageId: img.id }
      } as StoryData['snippets'][number])
    }
  }

  const userBgm = findUserRequestedBgm(view.bgmDetailsList(), prompt)
  if (!userBgm || userBgm === 'silence') return
  const firstBgm = story.snippets.find((s) => s.type === 'ChangeBgm' && !s.data.stop) as
    | { data?: { file?: string; stop?: boolean } }
    | undefined
  if (firstBgm?.data) {
    firstBgm.data.file = userBgm
    firstBgm.data.stop = false
  } else {
    story.snippets.unshift({
      type: 'ChangeBgm',
      wait: true,
      progressBehavior: 'Now',
      delay: 0,
      data: { file: userBgm, stop: false, fadeMs: 1000, volume: 1 }
    } as StoryData['snippets'][number])
  }
}

const REPAIR_HINT = `上一次输出无法使用：{error}

请只输出修复后的完整 JSON（仅含 models、images、snippets），保留原有剧情、台词与表演，不要解释，不要 markdown。
注意：角色必须在 LayoutAppear 之后才能说话/表演；Normal 模式同屏最多 2 人（Left/Right），Three 模式同屏最多 3 人（Left/Center/Right），同槽位不能重叠两人。`

export function filterByCast(view: CatalogView, cast: string[] | undefined): CatalogView {
  if (!cast || cast.length === 0) return view
  const tokens = cast.map((token) => token.trim().toLowerCase()).filter(Boolean)
  const matched = view.models.filter((model) =>
    tokens.some((token) => {
      const tokenNoDe = token.replace(/的/g, '')
      const name = model.name.toLowerCase()
      const shortName = (model.shortName ?? '').toLowerCase()
      const cloudId = (model.cloudId ?? '').toLowerCase()
      const aliases = (model.aliases ?? []).map((alias) => alias.toLowerCase())
      const aliasNoDeHit = aliases.some((alias) => {
        const aliasNoDe = alias.replace(/的/g, '')
        return aliasNoDe.length >= 2 && aliasNoDe === tokenNoDe
      })
      const numeric = /^\d+$/.test(token)
      return (
        String(model.id) === token ||
        name === token ||
        shortName === token ||
        (cloudId !== '' && cloudId === token) ||
        aliases.includes(token) ||
        aliasNoDeHit ||
        // 数字 token 只做精确 id 匹配；否则 cast ["1"] 会把 10~19 也一起选中
        (!numeric &&
          (String(model.id).toLowerCase().includes(token) ||
            model.path.toLowerCase().includes(token) ||
            (cloudId !== '' && cloudId.includes(token))))
      )
    })
  )
  if (matched.length === 0) {
    throw new StoryGenerationError(`cast 无法匹配任何角色：${cast.join(', ')}`, [
      `可用角色：${view
        .primaryModels()
        .map((model) => `${model.name}(${model.id})`)
        .join('、')}`
    ])
  }
  return view.withModels(matched)
}

function mergeUsage(total: ChatUsage | null, next: ChatUsage | null): ChatUsage | null {
  if (!total) return next
  if (!next) return total
  return {
    promptTokens: (total.promptTokens ?? 0) + (next.promptTokens ?? 0),
    completionTokens: (total.completionTokens ?? 0) + (next.completionTokens ?? 0),
    totalTokens: (total.totalTokens ?? 0) + (next.totalTokens ?? 0)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function uniqueNonEmptyStrings(values: Array<string | undefined | null>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function collectInappAssetsFromStaging(staging: StagedStaging): string[] {
  const inapp = new Set<string>(DEFAULT_TALK_INAPP_ASSETS)
  for (const scene of staging.scenes) {
    if (scene.transitionIn === 'sekaiIn' || scene.transitionIn === 'sekaiOut') {
      inapp.add('player/loose/Texture2D/tex_common_tri_01.png')
      inapp.add('audio/MenuCommon/SE_AREA_TRANSITION_SEKAI.wav')
    } else if (scene.transitionIn === 'sideFade') {
      inapp.add('player/loose/Texture2D/tex_transition_left.png')
      inapp.add('player/loose/Texture2D/tex_transition_top.png')
    }
    if (scene.hologramCast && scene.hologramCast.length > 0) {
      inapp.add('player/loose/Texture2D/holo.png')
    }
  }
  for (const event of staging.events) {
    if (event.hologram?.enabled) {
      inapp.add('player/loose/Texture2D/holo.png')
    }
  }
  return [...inapp]
}

function extractAssetHintFromStory(
  stage: PlannedStoryAssetsHint['stage'],
  story: StoryData
): PlannedStoryAssetsHint {
  const models = uniqueNonEmptyStrings(story.models.map((m) => m.model))
  const backgrounds = uniqueNonEmptyStrings(story.images.map((img) => img.image))
  const bgms: string[] = []
  const ses: string[] = []
  const inapp = new Set<string>(DEFAULT_TALK_INAPP_ASSETS)
  for (const snippet of story.snippets) {
    if (snippet.type === 'ChangeBgm' && !snippet.data.stop && snippet.data.file) {
      bgms.push(snippet.data.file)
    } else if ((snippet.type === 'PlaySe' || snippet.type === 'StopSe') && snippet.data.file) {
      ses.push(snippet.data.file)
    } else if (snippet.type === 'SekaiIn' || snippet.type === 'SekaiOut') {
      inapp.add('player/loose/Texture2D/tex_common_tri_01.png')
      inapp.add('audio/MenuCommon/SE_AREA_TRANSITION_SEKAI.wav')
    } else if (snippet.type === 'SideFade') {
      inapp.add('player/loose/Texture2D/tex_transition_left.png')
      inapp.add('player/loose/Texture2D/tex_transition_top.png')
    } else if (
      snippet.type === 'AttachCharacterShader' &&
      (snippet.data.shader === 'hologram' || snippet.data.shader === 'monitor')
    ) {
      inapp.add('player/loose/Texture2D/holo.png')
    }
  }
  return {
    stage,
    models,
    backgrounds,
    bgms: uniqueNonEmptyStrings(bgms),
    ses: uniqueNonEmptyStrings(ses),
    inapp: [...inapp]
  }
}

function emitAssetsPlanned(options: GenerateStoryOptions, hint: PlannedStoryAssetsHint): void {
  if (!options.onAssetsPlanned || options.signal?.aborted) return
  try {
    options.onAssetsPlanned(hint)
  } catch {
    // 后台资源预热钩子绝不阻断或破坏剧本生成
  }
}

/** 提示词贴合类问题：角色分配/明示诉求缺口、情节点缺失或倒序、避坑违规、必引台词缺失、秘密泄露。 */
export function isPromptAdherenceGap(issue: Pick<DialogueLintIssue, 'code'>): boolean {
  return (
    issue.code === 'prompt_coverage_gap' ||
    issue.code === 'prompt_plot_order' ||
    issue.code === 'prompt_avoid_violation' ||
    issue.code === 'prompt_quote_missing' ||
    issue.code === 'prompt_secret_leak' ||
    issue.code === 'prompt_length_violation' ||
    issue.code === 'cast_silent'
  )
}

/** director-review 的自动触发条件：校验告警、动作密度不足、没有 Talk 或提示词贴合缺口。 */
export function shouldTriggerDirectorReview(params: {
  storyWarnings: readonly string[]
  motionCoverage: number
  talkCount: number
  promptAdherenceGaps: readonly Pick<DialogueLintIssue, 'code'>[]
}): boolean {
  return (
    params.storyWarnings.length > 0 ||
    params.motionCoverage < 0.6 ||
    params.talkCount === 0 ||
    params.promptAdherenceGaps.length > 0
  )
}

/**
 * 宿主内置 AI 剧本生成：提示词 → LLM → 校验/修复 → （可选）ttsText 翻译。
 *
 * `pipeline: staged`（默认）分三段：选角与大纲、只写台词、只设计表演；
 * `pipeline: single` 保持一次调用直接产出完整剧本。两条路径共用同一套
 * 资源目录、舞台校验和 TTS 翻译。
 */
export class StoryWriter {
  private readonly llm: LlmClient
  private readonly settings: LlmSettings
  private readonly catalog: ResourceCatalog
  private readonly logger: Logger<ILogObj>
  private readonly emotionLabels: string[]
  private readonly ttsVariant: string
  private personas: PersonaEntry[] | null = null
  private ragRetriever: AdaptiveRagRetriever | null | undefined

  constructor(
    llm: LlmClient,
    settings: LlmSettings,
    catalog: ResourceCatalog,
    logger: Logger<ILogObj>,
    emotionLabels: string[] = [],
    ragRetriever?: AdaptiveRagRetriever | null,
    options: { ttsVariant?: string } = {}
  ) {
    this.llm = llm
    this.settings = settings
    this.catalog = catalog
    this.logger = logger
    this.emotionLabels = emotionLabels.map((label) => label.trim()).filter(Boolean)
    this.ragRetriever = ragRetriever
    this.ttsVariant = options.ttsVariant ?? 'v4'
  }

  private getPersonas(): PersonaEntry[] {
    if (!this.personas) this.personas = loadPersonas(this.settings)
    return this.personas
  }

  private getRagRetriever(): AdaptiveRagRetriever | null {
    if (this.ragRetriever !== undefined) return this.ragRetriever
    const rag = this.settings.rag
    if (!rag?.enabled) {
      this.ragRetriever = null
      return null
    }
    const chunks = loadStoryCorpus({
      localDirs: rag.localDirs,
      personas: rag.includePersonas ? this.getPersonas() : [],
      personaDirs: rag.includePersonas ? this.settings.personaDirs : [],
      includePersonas: rag.includePersonas
    })
    if (chunks.length === 0) {
      this.ragRetriever = null
      return null
    }
    const embedConfig = resolveEmbeddingConfig(this.settings)
    const embeddingClient = embedConfig.enabled
      ? new EmbeddingClient(embedConfig, this.logger)
      : null
    const rerankConfig = resolveRerankConfig(this.settings)
    const rerankClient = rerankConfig.enabled ? new RerankClient(rerankConfig, this.logger) : null
    this.ragRetriever = new AdaptiveRagRetriever({
      chunks,
      settings: rag,
      embeddingClient,
      rerankClient,
      logger: this.logger
    })
    return this.ragRetriever
  }

  private summarizeRag(result: RagRetrieveResult | null): RagMetaSummary | undefined {
    if (!result || result.mode === 'disabled') return undefined
    return {
      domain: result.domain ?? 'pjsk',
      mode: result.mode,
      model: result.model,
      rerankMode: result.rerankMode ?? 'disabled',
      rerankModel: result.rerankModel ?? '',
      rerankLatencyMs: result.rerankLatencyMs ?? 0,
      expandedCount: result.expandedCount ?? 0,
      selectedCount: result.selectedCount,
      totalChars: result.totalChars,
      topScore: result.topScore,
      latencyMs: result.latencyMs
    }
  }

  /**
   * single/chat 的前置快速选角：从全角色池缩到与场景相关的子集（chat 最多 2 人，story 最多 4 人）。
   *
   * 顺序：场景点名 → 沿用上一轮角色 → 一次很短的选角调用；失败保留全目录。
   * 这样主提示词只带入选角色的紧凑人设，而不是 26 份完整人设。
   */
  private async resolveFastCast(
    view: CatalogView,
    prompt: string,
    options: GenerateStoryOptions
  ): Promise<CatalogView> {
    const primary = view.primaryModels()
    if (primary.length <= 2) {
      const picked = primary.map((m) => view.resolveOutfitVariant(m, prompt) ?? m)
      return view.withModels(picked)
    }
    const isChat = (options.mode ?? 'story') === 'chat'
    const maxFastCast = isChat ? 6 : 10
    const personas = this.getPersonas()
    const intent = extractPromptCastIntent(view, prompt, personas)

    // 确定性先行：只要用户点名了角色、团名/SEKAI 群像或明确团名，就不再交给快速选角 LLM 盲猜
    const hasGroupSignal =
      intent.asksForGroupExpansion ||
      intent.wantsAllCharacters ||
      (intent.explicitUnitScope !== undefined &&
        (intent.mentioned.length < 4 || /拉着|带着|全员|各位/.test(prompt)))
    if (intent.mentioned.length > 0 && !hasGroupSignal) {
      const picked = intent.mentioned.slice(0, Math.max(16, intent.mentioned.length))
      this.logger.info(
        `[AI] 场景点名角色：${picked.map((model) => view.shortName(model)).join('、')}`
      )
      return view.withModels(picked)
    }
    if (intent.mentioned.length > 0 || hasGroupSignal) {
      const plan = fallbackCastPlan(view, {
        scene: prompt,
        personas,
        targetMinutes: options.targetMinutes ?? 2
      })
      let picked: CatalogModel[] = []
      for (const member of plan.cast) {
        const model = view.modelById(member.modelId)
        if (!model) continue
        if (!picked.some((m) => m.id === model.id)) picked.push(model)
      }
      // 点名多个人时绝不截断点名单；只有模型自动补充的群像池在 chat 模式下收窄到前 6 人
      if (picked.length > maxFastCast && intent.mentioned.length < picked.length) {
        const cap = Math.max(maxFastCast, intent.mentioned.length, 2)
        picked = picked.slice(0, cap)
      }
      if (picked.length > 0) {
        this.logger.info(
          `[AI] 确定性选角：${picked.map((model) => view.shortName(model)).join('、')}`
        )
        return view.withModels(picked)
      }
    }

    const history = options.history ?? []
    for (let index = history.length - 1; index >= 0; index--) {
      const role = history[index]?.role ?? ''
      if (!role || ['user', 'assistant', 'system', '用户', '助手'].includes(role)) continue
      const model = primary.find((item) => item.name === role || (item.shortName ?? '') === role)
      if (model) {
        const chosen = view.resolveOutfitVariant(model, prompt) ?? model
        this.logger.info(`[AI] 沿用上一轮角色：${view.shortName(chosen)}`)
        return view.withModels([chosen])
      }
    }

    if (!this.llm.enabled) return view.withModels(primary)
    try {
      const messages = buildQuickCastPrompt(view, {
        scene: prompt,
        personas,
        history
      })
      const { data } = await this.llm.chatJson<Record<string, unknown> | unknown[]>(
        [
          { role: 'system', content: messages.system },
          { role: 'user', content: messages.user }
        ],
        { temperature: 0.2, signal: options.signal, stage: 'cast' }
      )
      const castField = Array.isArray(data) ? undefined : (data as Record<string, unknown>).cast
      const raw = Array.isArray(data)
        ? data
        : Array.isArray(castField)
          ? castField
          : castField != null
            ? [castField]
            : []
      const cast: CatalogModel[] = []
      for (const item of raw) {
        const text = String(item ?? '').trim()
        const model = /^\d+$/.test(text)
          ? view.modelById(Number(text))
          : (primary.find((entry) => entry.name === text || (entry.shortName ?? '') === text) ??
            view.models.find((entry) => (entry.cloudId ?? '') === text) ??
            null)
        if (model) {
          const resolved = /^\d+$/.test(text)
            ? model
            : (view.resolveOutfitVariant(model, prompt) ?? model)
          if (!cast.includes(resolved)) cast.push(resolved)
        }
      }
      if (cast.length > 0) {
        this.logger.info(
          `[AI] 快速选角：${cast
            .slice(0, maxFastCast)
            .map((model) => view.shortName(model))
            .join('、')}`
        )
        return view.withModels(cast.slice(0, maxFastCast))
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      this.logger.warn(`[AI] 快速选角失败，保留完整角色池：${errorMessage(error)}`)
    }
    return view.withModels(primary)
  }

  async generate(options: GenerateStoryOptions): Promise<GenerateStoryResult> {
    const startedAt = Date.now()
    const prompt = options.prompt?.trim()
    if (!prompt) throw new StoryGenerationError('场景描述不能为空', [])

    const mode = options.mode ?? 'story'
    const data = this.catalog.get()
    const view = filterByCast(new CatalogView(data), options.cast)
    const personas = this.getPersonas()
    const result = await this.generateWithContext(options, prompt, mode, view, personas)
    result.meta.durationMs = Date.now() - startedAt
    return result
  }

  /** 允许已持有 CatalogView 与人设数组的调用方（如 runAgenticStoryGeneration）直接复用统一流水线。 */
  async generateFromView(
    options: GenerateStoryOptions,
    view: CatalogView,
    personas: PersonaEntry[]
  ): Promise<GenerateStoryResult> {
    const startedAt = Date.now()
    const prompt = options.prompt?.trim()
    if (!prompt) throw new StoryGenerationError('场景描述不能为空', [])

    const mode = options.mode ?? 'story'
    const filteredView = filterByCast(view, options.cast)
    const result = await this.generateWithContext(options, prompt, mode, filteredView, personas)
    result.meta.durationMs = Date.now() - startedAt
    return result
  }

  /**
   * 按用户要求修改/润色已有剧本：只做外科手术式补丁（替换/删除/插入台词、可选换背景），
   * 保留原有舞台调度与动作设计；被修改的句子重新翻译日文 ttsText 并重新校验。
   */
  async revise(options: ReviseStoryOptions): Promise<ReviseStoryResult> {
    const startedAt = Date.now()
    const instruction = options.instruction?.trim()
    if (!instruction) throw new StoryGenerationError('修改要求不能为空', [])
    const story = options.story
    if (
      !story ||
      !Array.isArray(story.snippets) ||
      !Array.isArray(story.models) ||
      !Array.isArray(story.images)
    ) {
      throw new StoryGenerationError('story 必须是合法剧本对象', [])
    }
    const view = new CatalogView(this.catalog.get())
    const personas = this.getPersonas()
    type TalkSnippet = Extract<StoryData['snippets'][number], { type: 'Talk' }>
    const talkEntries = story.snippets.filter(
      (snippet): snippet is TalkSnippet => snippet.type === 'Talk'
    )
    if (talkEntries.length === 0) {
      throw new StoryGenerationError('剧本里没有可修改的台词', [])
    }

    const modelNames = new Map<number, string>()
    for (const model of story.models) {
      const catalogModel =
        view.modelById(model.id) ?? view.models.find((entry) => entry.path === model.model)
      const talk = talkEntries.find((snippet) => snippet.data.modelId === model.id)
      const name =
        talk?.data.speaker?.trim() ||
        (catalogModel ? view.shortName(catalogModel) : '') ||
        `角色${model.id}`
      modelNames.set(model.id, name)
    }
    for (const talk of talkEntries) {
      if (!modelNames.has(talk.data.modelId) && talk.data.speaker) {
        modelNames.set(talk.data.modelId, talk.data.speaker)
      }
    }
    const castMembers: StagedCastMember[] = story.models.map((model) => {
      const catalogModel =
        view.modelById(model.id) ?? view.models.find((entry) => entry.path === model.model)
      const name = modelNames.get(model.id) || `角色${model.id}`
      return {
        modelId: model.id,
        name,
        fullName: catalogModel?.name || name,
        path: model.model,
        role: ''
      }
    })
    const castNames = castMembers.map((member) => member.name)
    const instructionCastChanges: Array<{ from: string; to: string }> = []
    for (const candidate of parseCastSwapInstruction(instruction)) {
      const fromMember = findCastMemberForText(castMembers, candidate.from)
      if (!fromMember) continue
      const targetModel = resolveModel(view, personas, candidate.to)
      if (!targetModel || targetModel.id === fromMember.modelId) continue
      const fromModel = view.modelById(fromMember.modelId)
      const sameCharacter =
        (typeof fromModel?.characterId === 'number' &&
          typeof targetModel.characterId === 'number' &&
          fromModel.characterId === targetModel.characterId) ||
        fromMember.fullName === targetModel.name ||
        fromMember.name === view.shortName(targetModel)
      if (!sameCharacter) continue
      if (
        !instructionCastChanges.some(
          (change) => change.from === fromMember.name && change.to === String(targetModel.id)
        )
      ) {
        instructionCastChanges.push({ from: fromMember.name, to: String(targetModel.id) })
      }
    }
    const instructionAddressRules = extractPromptStructure(instruction).addressRules
    const pairwiseAddress = mergePairwiseAddresses(
      personas,
      castNames,
      extractPromptAddressRules(instruction, castMembers),
      { contextText: instruction }
    )
    const resolvedCastPersonas = resolveCastPersonas(personas, castMembers, view, instruction)
    const dialogue: StagedDialogue = {
      title: '',
      lines: talkEntries.map((talk, index) => ({
        id: `l${index + 1}`,
        speaker: talk.data.speaker,
        content: talk.data.content,
        ...(talk.data.emotion ? { emotion: talk.data.emotion } : {}),
        ...(talk.data.ttsText ? { ttsText: talk.data.ttsText } : {})
      }))
    }
    const lintReport = lintDialogueFidelity(dialogue, {
      cast: castMembers,
      personas: resolvedCastPersonas,
      pairwiseAddress
    })
    const lintMessages = Array.from(
      new Set(
        lintReport.issues
          .filter((issue) => issue.code !== 'cast_silent')
          .map((issue) => `${issue.lineId}：${issue.message}`)
      )
    ).slice(0, 16)

    const transcript = dialogue.lines
      .map(
        (line, index) =>
          `[${index}] ${line.speaker}${line.emotion ? `（${line.emotion}）` : ''}：${formatDialogueLineForPrompt(line.content)}`
      )
      .join('\n')
    const castBlockText = castMembers
      .map((member) => {
        const model = view.modelById(member.modelId)
        const outfit = model?.outfitLabel || model?.outfitCategory || '默认造型'
        const variants = model
          ? view
              .outfitsFor(model)
              .filter((variant) => !isBackViewModel(variant))
              .slice(0, 12)
          : []
        const variantText =
          variants.length > 1
            ? `｜可选造型：${variants
                .map(
                  (variant) =>
                    `${variant.outfitLabel || variant.outfitCategory || variant.cloudId}=${variant.id}`
                )
                .join('、')}`
            : ''
        const fullNameText =
          member.fullName && member.fullName !== member.name ? `，全名${member.fullName}` : ''
        return `- ${member.name}（${fullNameText ? fullNameText.slice(1) + '，' : ''}modelId=${member.modelId}，当前造型：${outfit}）${variantText}`
      })
      .join('\n')
    const backgroundChoices = view
      .imagePromptChoices(24, instruction)
      .map((detail) => formatImagePromptLine(detail))
      .join('\n')
    const sceneSegments = collectStoryBackgroundSegments(story, view)
    const sceneLines = sceneSegments
      .map((segment) => {
        const place = segment.placeText || segment.telop || '未标注'
        const bg = segment.backgroundName || segment.backgroundFile || '未知'
        const bgId = segment.backgroundFile
          ? `（${segment.backgroundFile.replace(/^cloud\//, '')}）`
          : ''
        return `- 场景${segment.index}：地点「${place}」｜当前背景「${bg}」${bgId}`
      })
      .join('\n')
    const examplePatch = {
      summary: '一句话说明改了什么',
      replacements: [{ index: 0, content: '改写后的台词（可带 speaker / emotion）' }],
      deletions: [],
      insertions: [
        {
          after: 0,
          speaker: castNames[1] ?? castNames[0] ?? '角色名',
          content: '新增的一句台词',
          emotion: '平静'
        }
      ],
      backgroundChanges: [
        { target: '要换背景的场景地点或场景编号', background: '可用背景名或 id' }
      ],
      castChanges: [{ from: '当前在场角色名', to: '目标造型名或 modelId（仅当用户要求换造型时）' }]
    }
    const system = [
      '你是 Project SEKAI 官方剧情剧本的精修编辑（script-revise）。',
      '基于用户提供的现有剧本做外科手术式修改/润色：只改用户要求或自动质检点名的句子，保留其余台词、说话人顺序、舞台调度与动作设计。只输出一个 JSON 对象。',
      NATURAL_DIALOGUE_ANCHOR,
      this.settings.systemPrompt?.trim() ?? ''
    ]
      .filter(Boolean)
      .join('\n')
    const user = `## 用户修改/润色要求（最高优先级）
${instruction}

## 当前剧本台词稿（共 ${dialogue.lines.length} 句，编号从 0 开始）
${transcript}

## 当前出场角色（默认由这些角色说话；用户明确要求新增角色时例外）
${castBlockText}

## 自动质检发现的问题（若用户要求润色/去 AI 味，优先修复这些）
${lintMessages.length > 0 ? lintMessages.map((message) => `- ${message}`).join('\n') : '- （无）'}

## 当前场景与背景（编号从 1 开始）
${sceneLines || '- （未识别到场景背景）'}

## 修改规则
- 只输出 JSON：{"summary": "...", "replacements": [{"index": 0, "speaker": "可选", "content": "新台词", "emotion": "可选"}], "deletions": [2], "insertions": [{"after": 0, "speaker": "角色名", "content": "新增台词", "emotion": "可选"}], "backgroundChanges": [{"target": "场景地点或场景编号", "background": "可用背景名或 id"}], "castChanges": [{"from": "当前在场角色名", "to": "目标造型名或 modelId"}]}。
- index 是上面台词稿的编号；replacements 只替换需要改的句子，不要整场重写；deletions 删除句子；insertions 在 after 句之后插入（after=-1 表示最前面）。
- 用户明确要求保留/指定的台词、称呼、情节点必须保留；用户要求润色/去 AI 味时，保持原意与角色口吻，去掉 AI 大词、说教总结、端水劝和、过度省略号，不要把所有角色改成同一种语气。
- 默认不要新增未在「当前出场角色」里的说话人；但如果用户明确要求加入/新增角色或让某角色出场，可以直接在 insertions/replacements 的 speaker 写该角色名（可带组合或服装前缀，如「25时KAITO」），宿主会解析角色模型并自动安排入场/退场。
- insertions/replacements 的 speaker 优先使用当前在场角色；新增角色无需自行编写入场或退场调度。
- 台词只写说出口的话，不写动作/心理括号；每行 <=30 字宽、最多 3 行；不要为凑时长注水。
- 若用户要求更换场景背景，**只改用户点名的场景**：在 backgroundChanges 里填写 target（场景地点名或场景编号，如「日野森家」或「场景3」）与 background（下方可用背景名或 id），可填多条；不要把其他场景一起改掉。只有用户明确要求整场都换背景时才列全部场景。用户没要求换背景时不要填 backgroundChanges。
- 若用户要求把某角色换成同一角色的另一套服装/世界线造型（如「初音未来换成25时初音未来」「初音未来换成无人世界初音未来」），在 castChanges 里填写 from（当前在场角色名或简称）与 to（目标造型标签或 modelId，可用上面角色行里的「可选造型」）；宿主会把该角色所有台词、入场和动作的 Live2D 模型整体替换，不需要逐句改 speaker，也不要重写台词。用户没要求换造型时不要填 castChanges。
- 不要输出 ttsText（宿主会重新翻译被修改的句子）。

## 可用背景（仅当用户要求换场景时使用）
${backgroundChoices}

## 输出 JSON
${JSON.stringify(examplePatch, null, 2)}

只输出 JSON 对象本身。`
    const baseMessages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]
    const parseStageJson = (result: ChatResult): unknown =>
      extractJson(result.content, {
        finishReason: result.finishReason,
        maxTokens:
          typeof this.llm.maxTokensForStage === 'function'
            ? this.llm.maxTokensForStage('script-revise')
            : this.settings.maxTokens
      })

    let patch: RevisionPatch | null = null
    let raw = ''
    let lastResult: ChatResult | null = null
    let rounds = 0
    for (let attempt = 0; attempt < 2 && !patch; attempt++) {
      const messages: ChatMessage[] = [...baseMessages]
      if (attempt > 0 && raw) {
        messages.push({ role: 'assistant', content: raw.slice(0, 6000) })
        messages.push({
          role: 'user',
          content:
            '上一次输出没有可应用的修改（或 JSON 无法解析）。请只输出合法 JSON patch，至少包含一处 replacements/deletions/insertions/backgroundChanges/castChanges。'
        })
      }
      const result = await this.llm.chat(messages, {
        json: true,
        signal: options.signal,
        temperature: 0.4,
        stage: 'script-revise'
      })
      rounds += 1
      lastResult = result
      raw = result.content
      try {
        patch = normalizeRevisionPatch(parseStageJson(result), talkEntries.length)
      } catch (error) {
        if (options.signal?.aborted) throw error
        patch = null
      }
    }
    if (!patch && lastResult && instructionCastChanges.length > 0) {
      patch = {
        summary: '切换角色造型',
        replacements: [],
        deletions: [],
        insertions: [],
        backgroundChanges: [],
        castChanges: instructionCastChanges
      }
    }
    if (!patch || !lastResult) {
      throw new StoryGenerationError('AI 没有返回可应用的剧本修改', [], raw || null)
    }
    for (const change of instructionCastChanges) {
      if (!patch.castChanges.some((item) => item.from === change.from && item.to === change.to)) {
        patch.castChanges.push(change)
      }
    }

    const patched = JSON.parse(JSON.stringify(story)) as StoryData
    const warnings: string[] = []

    const dominantCastUnit = (): string | undefined => {
      const counts = new Map<string, number>()
      for (const member of castMembers) {
        const unit = normalizeUnit(view.modelById(member.modelId)?.unit)
        if (unit) counts.set(unit, (counts.get(unit) ?? 0) + 1)
      }
      const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1])
      if (!ranked[0]) return undefined
      return ranked.length === 1 || ranked[0][1] > ranked[1][1] ? ranked[0][0] : undefined
    }

    const resolveCastMemberForSpeaker = (name: string): StagedCastMember | null => {
      const clean = name.trim()
      if (!clean) return null
      const direct = castMembers.find(
        (member) =>
          member.name === clean || member.fullName === clean || String(member.modelId) === clean
      )
      if (direct) return direct
      const resolved = resolveModel(view, personas, clean)
      if (resolved) {
        const existingExact = castMembers.find((member) => member.modelId === resolved.id)
        if (existingExact) return existingExact
        const existingCharacter = castMembers.find((member) => {
          const memberModel = view.modelById(member.modelId)
          return (
            (typeof resolved.characterId === 'number' &&
              typeof memberModel?.characterId === 'number' &&
              memberModel.characterId === resolved.characterId) ||
            member.fullName === resolved.name ||
            member.name === view.shortName(resolved)
          )
        })
        if (existingCharacter && !hasExplicitVariantDescriptor(clean)) {
          return existingCharacter
        }
        // 用户要求新增角色或明确指定另一套造型：按目录解析并加入/复用成员。
        let model = resolved
        if (isVirtualSingerModel(model)) {
          const unitHint = inferUnitFromText(instruction) ?? dominantCastUnit()
          if (unitHint) {
            const variant = view.resolveOutfitVariant(model, unitHint)
            if (variant) model = variant
          }
        }
        const existing = castMembers.find((member) => member.modelId === model.id)
        if (existing) return existing
        if (!patched.models.some((entry) => entry.id === model.id)) {
          patched.models.push({
            id: model.id,
            model: model.path,
            normal_scale: 2.1,
            small_scale: 1.8,
            anchor: 0.5
          })
        }
        const member: StagedCastMember = {
          modelId: model.id,
          name: view.shortName(model),
          fullName: model.name || view.shortName(model),
          path: model.path,
          role: '',
          isVirtualSinger: isVirtualSingerModel(model)
        }
        castMembers.push(member)
        modelNames.set(member.modelId, member.name)
        return member
      }
      return findCastMemberForText(castMembers, clean)
    }

    const findModelId = (name: string): number | null =>
      resolveCastMemberForSpeaker(name)?.modelId ?? null
    const nameForModelId = (id: number): string =>
      castMembers.find((member) => member.modelId === id)?.name ?? modelNames.get(id) ?? `角色${id}`

    let appliedChanges = 0
    const containsModelId = (value: unknown, id: number): boolean => {
      if (Array.isArray(value)) return value.some((item) => containsModelId(item, id))
      if (!isPlainRecord(value)) return false
      if (typeof value.modelId === 'number' && value.modelId === id) return true
      return Object.values(value).some((item) => containsModelId(item, id))
    }
    const replaceModelIdInValue = (value: unknown, oldId: number, newId: number): unknown => {
      if (Array.isArray(value)) {
        let changed = false
        const next = value.map((item) => {
          const replaced = replaceModelIdInValue(item, oldId, newId)
          if (replaced !== item) changed = true
          return replaced
        })
        return changed ? next : value
      }
      if (!isPlainRecord(value)) return value
      let changed = false
      const next: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value)) {
        if (key === 'modelId' && typeof item === 'number' && item === oldId) {
          next[key] = newId
          changed = true
          continue
        }
        const replaced = replaceModelIdInValue(item, oldId, newId)
        if (replaced !== item) changed = true
        next[key] = replaced
      }
      return changed ? next : value
    }
    const applyCastModelChange = (change: { from: string; to: string }): boolean => {
      const fromMember = findCastMemberForText(castMembers, change.from)
      if (!fromMember) return false
      const targetModel = resolveModel(view, personas, change.to)
      if (!targetModel) return false
      const fromModel = view.modelById(fromMember.modelId)
      const sameCharacter =
        (typeof fromModel?.characterId === 'number' &&
          typeof targetModel.characterId === 'number' &&
          fromModel.characterId === targetModel.characterId) ||
        fromMember.fullName === targetModel.name ||
        fromMember.name === view.shortName(targetModel)
      if (!sameCharacter) {
        warnings.push(`角色「${change.from}」与目标「${change.to}」不是同一角色，未替换模型`)
        return false
      }
      const oldId = fromMember.modelId
      const newId = targetModel.id
      if (oldId === newId) return false
      if (!patched.models.some((entry) => entry.id === newId)) {
        patched.models.push({
          id: newId,
          model: targetModel.path,
          normal_scale: 2.1,
          small_scale: 1.8,
          anchor: 0.5
        })
      }
      for (let i = 0; i < patched.snippets.length; i++) {
        const replaced = replaceModelIdInValue(patched.snippets[i], oldId, newId)
        if (replaced !== patched.snippets[i]) {
          patched.snippets[i] = replaced as StoryData['snippets'][number]
        }
      }
      const memberIndex = castMembers.findIndex((member) => member.modelId === oldId)
      if (memberIndex >= 0) {
        const updated: StagedCastMember = {
          ...castMembers[memberIndex],
          modelId: newId,
          name: view.shortName(targetModel),
          fullName: targetModel.name || view.shortName(targetModel),
          path: targetModel.path
        }
        castMembers[memberIndex] = updated
        modelNames.delete(oldId)
        modelNames.set(newId, updated.name)
      }
      const stillReferenced = patched.snippets.some((snippet) => containsModelId(snippet, oldId))
      if (!stillReferenced) {
        patched.models = patched.models.filter((entry) => entry.id !== oldId)
      }
      warnings.push(
        `角色「${fromMember.name}」的 Live2D 已切换为「${targetModel.outfitLabel || targetModel.name}」（modelId=${newId}）`
      )
      appliedChanges += 1
      return true
    }
    for (const change of patch.castChanges) {
      applyCastModelChange(change)
    }

    type ResolvedInsertion = RevisionPatch['insertions'][number] & { modelId: number }
    const insertionByAfter = new Map<number, ResolvedInsertion[]>()
    for (const insertion of patch.insertions) {
      const modelId = findModelId(insertion.speaker)
      if (modelId === null) {
        warnings.push(`忽略新增台词：角色「${insertion.speaker}」不在当前出场角色或角色目录中`)
        continue
      }
      const list = insertionByAfter.get(insertion.after) ?? []
      list.push({ ...insertion, modelId })
      insertionByAfter.set(insertion.after, list)
    }
    const replacementByIndex = new Map<number, RevisionPatch['replacements'][number]>()
    for (const replacement of patch.replacements)
      replacementByIndex.set(replacement.index, replacement)
    const deletionSet = new Set(patch.deletions)

    const makeTalk = (
      insertion: RevisionPatch['insertions'][number],
      modelId: number
    ): StoryData['snippets'][number] =>
      ({
        type: 'Talk',
        wait: true,
        progressBehavior: 'WaitFinished',
        delay: 0,
        data: {
          speaker: nameForModelId(modelId),
          content: insertion.content,
          modelId,
          voice: '',
          ttsText: '',
          emotion: insertion.emotion ?? '',
          ttsCaption: '',
          motion: '',
          facial: '',
          actions: []
        }
      }) as StoryData['snippets'][number]

    type StageActor = { side: string; facial: string }
    const cloneStage = (current: Map<number, StageActor>): Map<number, StageActor> =>
      new Map([...current.entries()].map(([id, state]) => [id, { ...state }]))
    const pushLayoutClear = (
      out: StoryData['snippets'],
      modelId: number,
      state: StageActor,
      wait: boolean
    ): void => {
      out.push({
        type: 'LayoutClear',
        wait,
        progressBehavior: wait ? 'WaitFinished' : 'Now',
        delay: 0,
        data: {
          modelId,
          from: { side: state.side, offset: 0 },
          to: { side: state.side, offset: 0 },
          motion: '',
          facial: '',
          moveSpeed: 'Normal'
        }
      } as StoryData['snippets'][number])
    }
    const pushLayoutAppear = (
      out: StoryData['snippets'],
      modelId: number,
      side: string,
      facial: string,
      wait: boolean
    ): void => {
      out.push({
        type: 'LayoutAppear',
        wait,
        progressBehavior: wait ? 'WaitFinished' : 'Now',
        delay: 0,
        data: {
          modelId,
          from: { side, offset: 0 },
          to: { side, offset: 0 },
          motion: '',
          facial,
          facialFirst: true,
          moveSpeed: 'Normal',
          hologram: false
        }
      } as StoryData['snippets'][number])
    }
    const closePreviousTalkWindow = (out: StoryData['snippets']): void => {
      for (let i = out.length - 1; i >= 0; i--) {
        const item = out[i]
        if (item.type === 'Talk') {
          ;(item.data as Record<string, unknown>).closeWindowOnFinish = true
          return
        }
        if (item.type === 'HideTalk') return
      }
    }
    const clearStage = (
      out: StoryData['snippets'],
      stage: Map<number, StageActor>,
      waitFirst: boolean
    ): void => {
      let wait = waitFirst
      for (const [id, state] of [...stage.entries()]) {
        pushLayoutClear(out, id, state, wait)
        wait = false
        stage.delete(id)
      }
    }
    const restoreStage = (
      out: StoryData['snippets'],
      saved: Map<number, StageActor>,
      stage: Map<number, StageActor>
    ): void => {
      const extra = [...stage.entries()].filter(([id]) => !saved.has(id))
      if (extra.length > 0) {
        closePreviousTalkWindow(out)
        let wait = true
        for (const [id, state] of extra) {
          pushLayoutClear(out, id, state, wait)
          wait = false
          stage.delete(id)
        }
      }
      let wait = true
      for (const [id, state] of saved) {
        if (stage.has(id)) continue
        pushLayoutAppear(out, id, state.side, state.facial || view.neutralFacial(id), wait)
        wait = false
        stage.set(id, { ...state })
      }
    }

    const newSnippets: StoryData['snippets'] = []
    const stage = new Map<number, StageActor>()
    const applyStageChange = (snippet: StoryData['snippets'][number]): void => {
      const rawData = (snippet as { data?: unknown }).data
      const data = isPlainRecord(rawData) ? rawData : {}
      if (snippet.type === 'LayoutAppear') {
        const modelId = typeof data.modelId === 'number' ? data.modelId : -1
        if (modelId !== -1) {
          const to = isPlainRecord(data.to) ? data.to : {}
          const side = typeof to.side === 'string' ? to.side : 'Left'
          const facial = typeof data.facial === 'string' ? data.facial : ''
          stage.set(modelId, { side, facial })
        }
      } else if (snippet.type === 'LayoutClear') {
        const modelId = typeof data.modelId === 'number' ? data.modelId : -1
        if (modelId !== -1) stage.delete(modelId)
      } else if (snippet.type === 'Move') {
        const modelId = typeof data.modelId === 'number' ? data.modelId : -1
        const current = stage.get(modelId)
        if (current) {
          const to = isPlainRecord(data.to) ? data.to : {}
          if (typeof to.side === 'string') current.side = to.side
          if (typeof data.facial === 'string' && data.facial) current.facial = data.facial
        }
      } else if (
        snippet.type === 'Talk' ||
        snippet.type === 'Motion' ||
        snippet.type === 'DoParam'
      ) {
        const modelId = typeof data.modelId === 'number' ? data.modelId : -1
        if (modelId !== -1 && typeof data.facial === 'string' && data.facial) {
          const current = stage.get(modelId)
          if (current) current.facial = data.facial
        }
        if (Array.isArray(data.actions)) {
          for (const action of data.actions) {
            if (!isPlainRecord(action)) continue
            const actionId = typeof action.modelId === 'number' ? action.modelId : modelId
            if (actionId === -1) continue
            if (typeof action.facial === 'string' && action.facial) {
              const current = stage.get(actionId)
              if (current) current.facial = action.facial
            }
          }
        }
      }
    }

    const emitInsertedTalks = (list: ResolvedInsertion[]): void => {
      let cursor = 0
      while (cursor < list.length) {
        const insertion = list[cursor]
        if (stage.has(insertion.modelId)) {
          newSnippets.push(makeTalk(insertion, insertion.modelId))
          appliedChanges += 1
          cursor += 1
          continue
        }
        // 新角色或当前不在场的说话人：做一次原地淡出淡入的单人特写，结束后恢复原舞台。
        const saved = cloneStage(stage)
        closePreviousTalkWindow(newSnippets)
        clearStage(newSnippets, stage, true)
        const facial = view.neutralFacial(insertion.modelId)
        pushLayoutAppear(newSnippets, insertion.modelId, 'Center', facial, true)
        stage.set(insertion.modelId, { side: 'Center', facial })
        while (cursor < list.length && list[cursor].modelId === insertion.modelId) {
          newSnippets.push(makeTalk(list[cursor], list[cursor].modelId))
          appliedChanges += 1
          cursor += 1
        }
        restoreStage(newSnippets, saved, stage)
      }
    }

    let talkIndex = -1
    for (const snippet of patched.snippets) {
      if (snippet.type !== 'Talk') {
        newSnippets.push(snippet)
        applyStageChange(snippet)
        continue
      }
      talkIndex += 1
      const index = talkIndex
      if (index === 0 && insertionByAfter.has(-1)) {
        emitInsertedTalks(insertionByAfter.get(-1)!)
      }
      const deleted = deletionSet.has(index)
      const replacement = replacementByIndex.get(index)
      if (deleted) {
        appliedChanges += 1
      } else {
        let savedStage: Map<number, StageActor> | null = null
        if (replacement) {
          const data = snippet.data as TalkSnippet['data'] & Record<string, unknown>
          if (replacement.speaker) {
            const modelId = findModelId(replacement.speaker)
            if (modelId !== null) {
              if (data.modelId !== modelId || data.speaker !== nameForModelId(modelId)) {
                if (!stage.has(modelId)) {
                  savedStage = cloneStage(stage)
                  closePreviousTalkWindow(newSnippets)
                  clearStage(newSnippets, stage, true)
                  const facial = view.neutralFacial(modelId)
                  pushLayoutAppear(newSnippets, modelId, 'Center', facial, true)
                  stage.set(modelId, { side: 'Center', facial })
                }
                data.modelId = modelId
                data.speaker = nameForModelId(modelId)
                if (Array.isArray(data.actions)) {
                  data.actions = (data.actions as Array<Record<string, unknown>>).filter(
                    (action) => isPlainRecord(action) && action.modelId === modelId
                  ) as typeof data.actions
                }
                appliedChanges += 1
              }
            } else {
              warnings.push(
                `忽略改说话人：角色「${replacement.speaker}」不在当前出场角色或角色目录中`
              )
            }
          }
          if (replacement.content && replacement.content !== data.content) {
            data.content = replacement.content
            data.ttsText = ''
            data.ttsCaption = ''
            delete (data as Record<string, unknown>).typingText
            appliedChanges += 1
          }
          if (replacement.emotion && replacement.emotion !== data.emotion) {
            data.emotion = replacement.emotion
            appliedChanges += 1
          }
        }
        newSnippets.push(snippet)
        applyStageChange(snippet)
        if (savedStage) restoreStage(newSnippets, savedStage, stage)
      }
      if (insertionByAfter.has(index)) {
        emitInsertedTalks(insertionByAfter.get(index)!)
      }
    }
    patched.snippets = newSnippets

    const backgroundChanges = [...patch.backgroundChanges]
    if (patch.background) {
      const parsedBg = parseBackgroundRevisionInstruction(instruction)
      const target = patch.backgroundTarget || parsedBg.target
      const background = parsedBg.background || patch.background
      backgroundChanges.push({ ...(target ? { target } : {}), background })
    }
    // 确定性指令兜底：即使 LLM 漏写 backgroundChanges（或 output []），用户明确写的「…改成…」也必须生效；
    // 放在最后执行，若与 LLM 的条目指向同一场景则以用户原话为准。
    const parsedBgInstruction = parseBackgroundRevisionInstruction(instruction)
    if (parsedBgInstruction.background) {
      const dup = backgroundChanges.some(
        (item) =>
          (item.target ?? '').replace(/\s+/g, '') ===
            (parsedBgInstruction.target ?? '').replace(/\s+/g, '') &&
          item.background.replace(/\s+/g, '') ===
            parsedBgInstruction.background!.replace(/\s+/g, '')
      )
      if (!dup) {
        backgroundChanges.push({
          ...(parsedBgInstruction.target ? { target: parsedBgInstruction.target } : {}),
          background: parsedBgInstruction.background
        })
      }
    }
    if (backgroundChanges.length > 0) {
      const segments = collectStoryBackgroundSegments(patched, view)
      const pendingInsertions: Array<{ index: number; imageId: number }> = []
      for (const change of backgroundChanges) {
        const bgQuery = change.background.replace(/的?背景$/, '').trim() || change.background
        const entry =
          view.canonicalImageEntry(bgQuery, instruction) ??
          view.canonicalImageEntry(change.background, instruction)
        if (!entry) {
          warnings.push(`未识别的背景「${change.background}」，已忽略`)
          continue
        }
        const target = (change.target ?? '').trim()
        let matched = segments
        if (target) {
          const sceneNumber = /^(?:场景|第|scene|s)?\s*(\d+)\s*(?:幕|段|个场景|场)?$/i.exec(target)
          if (sceneNumber) {
            const index = Number(sceneNumber[1])
            matched = segments.filter((segment) => segment.index === index)
          } else {
            const norm = target.replace(/[「」『』"'\s]/g, '').toLowerCase()
            const coreTarget = target
              .replace(/的?(?:那一段|那段|这一段|这段|那段剧情|部分|剧情).*$/g, '')
              .replace(/[「」『』"'\s]/g, '')
              .trim()
              .toLowerCase()
            const textMatches = (text: string): boolean => {
              const compact = text.replace(/\s+/g, '').toLowerCase()
              return (
                compact.length >= 2 &&
                ((norm.length >= 2 && compact.includes(norm)) ||
                  (coreTarget.length >= 2 && compact.includes(coreTarget)))
              )
            }
            const strongMatches = segments.filter(
              (segment) =>
                textMatches(segment.placeText) ||
                textMatches(segment.telop) ||
                textMatches(segment.backgroundName) ||
                textMatches(segment.backgroundFile)
            )
            if (strongMatches.length > 0) {
              matched = strongMatches
            } else {
              // 像「live那段」这类靠剧情内容定位的指代：在台词与背景类别里找相关度最高的一段
              const synonymRe = /^(?:live|livehouse|演出|演唱|唱歌|舞台|表演)$/i.test(coreTarget)
                ? /live|演出|演唱|唱歌|舞台|表演|livehouse/i
                : coreTarget.length >= 1
                  ? new RegExp(coreTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
                  : null
              let bestSeg: StoryBackgroundSegment | null = null
              let bestScore = 0
              for (const segment of segments) {
                let sc = 0
                if (synonymRe) {
                  if (synonymRe.test(segment.talkText)) sc += 30
                  if (synonymRe.test(segment.backgroundName)) sc += 20
                  if (synonymRe.test(segment.telop)) sc += 25
                }
                // 字符重合兜底（如「吃薯条那段」）
                if (sc === 0 && coreTarget.length >= 2) {
                  const t = segment.talkText
                  for (let k = 0; k + 2 <= coreTarget.length; k++) {
                    if (t.includes(coreTarget.slice(k, k + 2))) sc += 1
                  }
                }
                if (sc > bestScore) {
                  bestScore = sc
                  bestSeg = segment
                }
              }
              matched = bestSeg ? [bestSeg] : segments.length === 1 ? segments : []
            }
          }
        }
        if (matched.length === 0) {
          warnings.push(`未找到要修改背景的场景「${target}」，已忽略`)
          continue
        }
        const matchedSet = new Set(matched)
        const oldImageIds = [
          ...new Set(
            matched
              .map((segment) => segment.imageId)
              .filter((imageId): imageId is number => typeof imageId === 'number')
          )
        ]
        const assignNewImageId = (): number => {
          const existing = patched.images.find((image) => image.image === entry.file)?.id
          if (typeof existing === 'number') return existing
          const created =
            patched.images.reduce(
              (max, image) => Math.max(max, typeof image.id === 'number' ? image.id : 0),
              0
            ) + 1
          patched.images.push({ id: created, image: entry.file })
          return created
        }
        const replaceWholeImage = oldImageIds.filter((oldImageId) => {
          const usedBy = segments.filter((segment) => segment.imageId === oldImageId)
          return usedBy.length > 0 && usedBy.every((segment) => matchedSet.has(segment))
        })
        for (const oldImageId of replaceWholeImage) {
          const image = patched.images.find((item) => item.id === oldImageId)
          if (image && image.image !== entry.file) {
            image.image = entry.file
            appliedChanges += 1
          }
          warnings.push(`场景背景已切换为「${entry.name || entry.file}」`)
        }
        const needsNewImageId = matched.filter(
          (segment) =>
            typeof segment.imageId !== 'number' || !replaceWholeImage.includes(segment.imageId)
        )
        if (needsNewImageId.length > 0) {
          const imageId = assignNewImageId()
          for (const segment of needsNewImageId) {
            if (segment.bgSnippetIndex >= 0) {
              const snippet = patched.snippets[segment.bgSnippetIndex] as
                | { type?: string; data?: Record<string, unknown> }
                | undefined
              if (snippet?.type === 'ChangeBackgroundImage' && snippet.data) {
                snippet.data.imageId = imageId
                appliedChanges += 1
                warnings.push(`场景${segment.index}背景已切换为「${entry.name || entry.file}」`)
              }
            } else {
              pendingInsertions.push({ index: segment.startIndex, imageId })
              appliedChanges += 1
              warnings.push(`场景${segment.index}背景已切换为「${entry.name || entry.file}」`)
            }
          }
        }
      }
      for (const insertion of pendingInsertions.sort((a, b) => b.index - a.index)) {
        patched.snippets.splice(insertion.index, 0, {
          type: 'ChangeBackgroundImage',
          wait: true,
          progressBehavior: 'WaitFinished',
          delay: 0,
          data: { imageId: insertion.imageId }
        } as StoryData['snippets'][number])
      }
    }
    if (appliedChanges === 0) {
      throw new StoryGenerationError('修改没有产生可应用的变化', warnings, raw)
    }

    let validated = validateAndFixStory(patched, view, this.logger, {
      emotionLabels: this.emotionLabels,
      ttsVariant: this.ttsVariant
    })
    const bgGuard = sanitizeStorySekaiBgms(validated.story, view, {
      promptText: instruction,
      logger: this.logger
    })
    warnings.push(...bgGuard.warnings)
    let ttsTranslated = 0
    if (options.translateForTts !== false) {
      const finalPairwiseAddress = mergePairwiseAddresses(
        personas,
        castMembers.map((member) => member.name),
        extractPromptAddressRules(instruction, castMembers),
        { contextText: instruction }
      )
      ttsTranslated = await this.translateTtsText(
        validated.story,
        options.signal,
        personas,
        finalPairwiseAddress ?? pairwiseAddress,
        null,
        undefined,
        instructionAddressRules
      )
    }
    const aligned = alignStoryTtsEmotionsAndCaptions(validated.story, {
      emotionLabels: this.emotionLabels,
      ttsVariant: this.ttsVariant
    })
    if (aligned.updatedEmotions > 0) {
      validated = validateAndFixStory(validated.story, view, this.logger, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
      alignStoryTtsEmotionsAndCaptions(validated.story, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
    }

    const activeIds = new Set(validated.story.models.map((entry) => entry.id))
    const cast = view.models.filter((entry) => activeIds.has(entry.id)).map((entry) => entry.name)
    this.logger.info(
      `[AI] script-revise 应用 ${appliedChanges} 处修改${patch.summary ? `：${patch.summary}` : ''}`
    )
    return {
      story: validated.story,
      meta: {
        mode: 'story',
        pipeline: 'staged',
        model: lastResult.model,
        rounds,
        warnings: [...warnings, ...validated.warnings],
        usage: lastResult.usage,
        latencyMs: lastResult.latencyMs,
        durationMs: Date.now() - startedAt,
        ttsTranslated,
        cast,
        stages: [
          {
            stage: 'script-revise',
            model: lastResult.model,
            latencyMs: lastResult.latencyMs,
            usage: lastResult.usage,
            ok: true
          }
        ],
        ...(patch.summary ? { revisionSummary: patch.summary } : {})
      }
    }
  }

  private async generateWithContext(
    options: GenerateStoryOptions,
    prompt: string,
    mode: StoryMode,
    initialView: CatalogView,
    personas: PersonaEntry[]
  ): Promise<GenerateStoryResult> {
    let view = initialView
    const singleLine = isSingleLineRequest(prompt)
    // 复杂提示词（情节点多、篇幅长、带指定台词）按复杂度把成片时长上浮，否则每个情节点只能分到一两句。
    // 用户明确要求只演一句/短句时不上浮，避免把一句台词扩成三分钟短剧。
    const targetMinutes = singleLine
      ? 0.5
      : resolveStoryMinutes(options.targetMinutes ?? this.settings.targetMinutes, prompt)
    const pipeline: LlmPipeline =
      mode === 'chat'
        ? 'single'
        : options.agentic === true
          ? 'agent'
          : (options.pipeline ?? this.settings.pipeline ?? 'single')

    // single/chat 先做一次很短的选角，避免主提示词装入全部人设。
    if (mode === 'chat' || pipeline === 'single') {
      view = await this.resolveFastCast(view, prompt, options)
      return this.generateSingle({ mode, prompt, view, personas, targetMinutes, options })
    }

    if (pipeline === 'agent' || pipeline === 'hybrid') {
      return this.generateUnified({
        prompt,
        view,
        personas,
        targetMinutes,
        options,
        requestedPipeline: pipeline,
        explore: true
      })
    }

    return this.generateUnified({
      prompt,
      view,
      personas,
      targetMinutes,
      options,
      requestedPipeline: 'staged',
      explore: false
    })
  }

  private async generateSingle(args: {
    mode: StoryMode
    prompt: string
    view: CatalogView
    personas: PersonaEntry[]
    targetMinutes: number
    options: GenerateStoryOptions
  }): Promise<GenerateStoryResult> {
    const { mode, prompt, view, personas, targetMinutes, options } = args
    let singleRag: RagRetrieveResult | null = null
    const retriever = this.getRagRetriever()
    if (retriever) {
      try {
        singleRag = await retriever.retrieve({
          prompt,
          stage: 'single',
          cast: view.models.map((m) => ({
            name: view.shortName(m),
            fullName: m.name
          })),
          signal: options.signal
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        this.logger.warn(`[RAG] single 检索失败，跳过参考注入：${errorMessage(error)}`)
      }
    }
    const built =
      mode === 'chat'
        ? buildChatPrompt(view, {
            scene: prompt,
            personas,
            targetMinutes,
            systemPrompt: this.settings.systemPrompt,
            history: options.history,
            emotionLabels: this.emotionLabels,
            ragContext: singleRag?.promptBlock
          })
        : buildStoryPrompt(view, {
            scene: prompt,
            personas,
            targetMinutes,
            systemPrompt: this.settings.systemPrompt,
            emotionLabels: this.emotionLabels,
            ragContext: singleRag?.promptBlock
          })

    const messages: ChatMessage[] = [
      { role: 'system', content: built.system },
      { role: 'user', content: built.user }
    ]

    const details: string[] = []
    let raw: string | null = null
    let usage: ChatUsage | null = null
    let model = this.llm.model
    let latencyMs = 0
    const rounds = Math.max(0, this.settings.repairRounds)

    for (let round = 0; round <= rounds; round++) {
      this.logger.info(`[AI] 生成剧本（${mode}）round ${round + 1}/${rounds + 1}`)
      const result = await this.llm.chat(messages, {
        json: true,
        signal: options.signal,
        stage: mode === 'chat' ? 'chat' : 'single'
      })
      raw = result.content
      usage = result.usage
      model = result.model
      latencyMs += result.latencyMs

      let parsed: unknown
      try {
        parsed = extractJson(result.content, {
          finishReason: result.finishReason,
          maxTokens:
            typeof this.llm.maxTokensForStage === 'function'
              ? this.llm.maxTokensForStage(mode === 'chat' ? 'chat' : 'single')
              : this.settings.maxTokens
        })
      } catch (error) {
        const message = errorMessage(error)
        details.push(message)
        this.logger.warn(`[AI] 第 ${round + 1} 轮输出不是合法 JSON：${message}`)
        if (round >= rounds) break
        messages.push({ role: 'assistant', content: result.content.slice(0, 20_000) })
        messages.push({
          role: 'user',
          content: REPAIR_HINT.replace('{error}', message)
        })
        continue
      }

      try {
        let validated = validateAndFixStory(parsed, view, this.logger, {
          emotionLabels: this.emotionLabels,
          ttsVariant: this.ttsVariant
        })
        applySingleUserAssetLocks(validated.story, view, prompt)
        // 一次成稿同样只留说出口的话：括号里的内心独白与动作会被角色语音念出来
        stripStorySpokenParentheticals(validated.story)
        emitAssetsPlanned(options, extractAssetHintFromStory('single', validated.story))
        const alignedBefore = alignStoryTtsEmotionsAndCaptions(validated.story, {
          emotionLabels: this.emotionLabels,
          ttsVariant: this.ttsVariant
        })
        let ttsTranslated = 0
        if (options.translateForTts ?? this.settings.translateForTts) {
          const singleCast = validated.story.models.flatMap((model) => {
            const catalogModel =
              view.modelById(model.id) ?? view.models.find((entry) => entry.path === model.model)
            return catalogModel
              ? [{ name: view.shortName(catalogModel), fullName: catalogModel.name }]
              : []
          })
          const singlePairwise = extractPromptAddressRules(prompt, singleCast)
          ttsTranslated = await this.translateTtsText(
            validated.story,
            options.signal,
            personas,
            singlePairwise.length > 0 ? singlePairwise : undefined,
            singleRag,
            undefined,
            extractPromptStructure(prompt).addressRules
          )
        }
        const alignedAfter = alignStoryTtsEmotionsAndCaptions(validated.story, {
          emotionLabels: this.emotionLabels,
          ttsVariant: this.ttsVariant
        })
        if (alignedBefore.updatedEmotions > 0 || alignedAfter.updatedEmotions > 0) {
          validated = validateAndFixStory(validated.story, view, this.logger, {
            emotionLabels: this.emotionLabels,
            ttsVariant: this.ttsVariant
          })
          alignStoryTtsEmotionsAndCaptions(validated.story, {
            emotionLabels: this.emotionLabels,
            ttsVariant: this.ttsVariant
          })
        }
        assertSingleStoryRequiredQuotes(validated.story, view, prompt)
        const singleBgmGuard = sanitizeStorySekaiBgms(validated.story, view, {
          promptText: prompt,
          logger: this.logger
        })
        if (singleBgmGuard.warnings.length > 0) {
          validated.warnings.push(...singleBgmGuard.warnings)
        }
        return {
          story: validated.story,
          meta: {
            mode,
            pipeline: 'single',
            model,
            rounds: round + 1,
            warnings: validated.warnings,
            usage,
            latencyMs,
            durationMs: 0,
            ttsTranslated,
            cast: view.models.map((entry) => entry.name),
            ...(this.summarizeRag(singleRag) ? { rag: this.summarizeRag(singleRag) } : {})
          }
        }
      } catch (error) {
        const message = errorMessage(error)
        details.push(message)
        this.logger.warn(`[AI] 第 ${round + 1} 轮剧本校验失败：${message}`)
        if (round >= rounds) break
        messages.push({ role: 'assistant', content: result.content.slice(0, 20_000) })
        messages.push({
          role: 'user',
          content: REPAIR_HINT.replace('{error}', message)
        })
      }
    }

    throw new StoryGenerationError(`AI 剧本生成失败（已尝试 ${rounds + 1} 轮）`, details, raw)
  }

  /**
   * 统一三段式上下文隔离 + 工具驱动流水线（合并 `hybrid` 与 `agent`，并与 `staged` 共享核心编译骨干）：
   * - Phase 1（explore=true 时启用）：只读工具探索（lookup_character / search_official_corpus / search_assets，支持 Native + ReAct JSON + staged-fallback）锁定规划；
   * - Phase 2：彻底丢弃 Phase 1 工具消息，独立上下文纯写台词 + 确定性 Linter（仅限已解析出场人设）+ Critic/Polish；
   * - Phase 3：并行声演与舞台调度 + 演技导演 + 合成校验 + 单一轻量导演终审（含 onlyIssues 局部演技推荐）。
   */
  private async generateUnified(args: {
    prompt: string
    view: CatalogView
    personas: PersonaEntry[]
    targetMinutes: number
    options: GenerateStoryOptions
    requestedPipeline: 'staged' | 'hybrid' | 'agent'
    explore: boolean
  }): Promise<GenerateStoryResult> {
    const { prompt, view, personas, targetMinutes, options, requestedPipeline, explore } = args
    const retriever = this.getRagRetriever()

    let exploreResult: Awaited<ReturnType<typeof runPhase1Exploration>> | null = null
    if (explore) {
      exploreResult = await runPhase1Exploration({
        llm: this.llm,
        view,
        personas,
        scene: prompt,
        targetMinutes,
        emotionLabels: this.emotionLabels,
        ragRetriever: retriever,
        logger: this.logger,
        maxToolTurns: options.maxToolTurns ?? this.settings.agentMaxSteps,
        signal: options.signal
      })
    }

    const promptOptions: StagedPromptOptions = {
      scene: prompt,
      personas,
      targetMinutes,
      systemPrompt: this.settings.systemPrompt,
      emotionLabels: this.emotionLabels,
      ttsVariant: this.ttsVariant,
      ...(exploreResult?.researchBrief ? { researchBrief: exploreResult.researchBrief } : {})
    }

    const stages: StoryStageMeta[] = [...(exploreResult?.stages ?? [])]
    const warnings: string[] = []
    const details: string[] = []
    let usage: ChatUsage | null = exploreResult?.usage ?? null
    let model = this.llm.model
    let latencyMs = exploreResult?.latencyMs ?? 0
    /** 选角确定后填充：各阶段共用的稳定前缀（提升上游提示词缓存命中率） */
    let sharedPrefix = ''

    const runStage = async (
      stage: string,
      messages: StagedMessages,
      stageOptions: { temperature?: number } = {}
    ): Promise<ChatResult> => {
      this.logger.info(`[AI] staged: ${stage}`)
      const result = await this.llm.chat(
        [
          {
            role: 'system',
            // 稳定前缀放最前面：同一批阶段共享同一段 token，前缀缓存才有机会命中。
            content: [sharedPrefix, messages.system].filter(Boolean).join('\n\n')
          },
          { role: 'user', content: messages.user }
        ],
        {
          json: true,
          signal: options.signal,
          temperature: stageOptions.temperature,
          stage,
          cacheKey: sharedPrefix
        }
      )
      stages.push({
        stage,
        model: result.model,
        latencyMs: result.latencyMs,
        usage: result.usage,
        ok: true
      })
      this.logger.info(`[AI] staged: ${stage} ok in ${result.latencyMs}ms`)
      latencyMs += result.latencyMs
      usage = mergeUsage(usage, result.usage)
      model = result.model
      return result
    }

    const markStageFailed = (note: string, stage?: string): void => {
      const last = stage
        ? [...stages].reverse().find((entry) => entry.stage === stage)
        : stages[stages.length - 1]
      if (last) {
        last.ok = false
        last.note = note
      }
    }

    // 被 max_tokens 截断时允许回收最后一个完整条目：这些阶段的 JSON 都是「摘要 + 数组」结构，
    // 丢掉整段输出不如保留已经完整的条目继续用（其余缺口由后续 normalize/repair 补齐）。
    const SALVAGE_STAGES = new Set([
      'cast',
      'dialogue-polish',
      'dialogue-persona-critic',
      'emotion',
      'emotion-repair',
      'staging',
      'direction',
      'direction-repair',
      'direction-density',
      'director-review'
    ])
    const parseStageJson = (result: ChatResult, stage: string): unknown => {
      const maxTokens =
        typeof this.llm.maxTokensForStage === 'function'
          ? this.llm.maxTokensForStage(stage)
          : this.settings.maxTokens
      try {
        return extractJson(result.content, {
          finishReason: result.finishReason,
          maxTokens
        })
      } catch (error) {
        const truncated =
          result.finishReason === 'length' || /unterminated JSON/.test(errorMessage(error))
        if (!truncated || !SALVAGE_STAGES.has(stage)) throw error
        const recovered = repairTruncatedJson(result.content)
        if (recovered === null) throw error
        this.logger.warn(`[AI] ${stage} 输出被截断，已回收截断 JSON 中的完整条目继续使用`)
        return recovered
      }
    }

    // ---- 0.5 Pass A：选角前快速检索（仅在 Phase 1 未直接锁定规划时执行，<= 1500 字符） -------------------
    let preCastRag: RagRetrieveResult | null = null
    if (retriever && !exploreResult?.preBuiltPlan) {
      try {
        preCastRag = await retriever.retrieve({
          prompt,
          stage: 'cast',
          maxCharBudget: 1500,
          signal: options.signal
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        this.logger.warn(`[RAG] Pass A 选角前检索失败，继续无参考选角：${errorMessage(error)}`)
      }
    }

    // ---- 1. 选角与微事件（含深度意图理解、称呼表与多面 RAG 查询） ----------------------------------------------
    const castPromptOptions: StagedPromptOptions = { ...promptOptions, ragContext: preCastRag }
    let plan: StagedCastPlan | null = exploreResult?.preBuiltPlan ?? null
    if (!plan) {
      try {
        const result = await runStage('cast', buildCastPrompt(view, castPromptOptions))
        plan = normalizeCastPlan(parseStageJson(result, 'cast'), view, castPromptOptions)
        if (!plan) {
          markStageFailed('没有返回目录中的角色')
          warnings.push('选角结果没有可用角色，已按目录顺序回退')
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = errorMessage(error)
        details.push(`选角：${message}`)
        warnings.push(`选角失败，已按目录顺序回退：${message}`)
      }
    }
    if (!plan) plan = fallbackCastPlan(view, promptOptions)
    if (plan.cast.length === 0) {
      throw new StoryGenerationError('资源目录没有可用于生成的角色', details)
    }
    if (!plan.understanding) {
      this.logger.warn('[AI] cast 阶段没有返回深度理解，台词阶段将只依赖用户原文与官方参考')
    }

    // 选角锁定后生成各阶段共用的稳定前缀（逐字节一致，供上游前缀缓存命中）
    sharedPrefix = buildSharedContextPrefix(plan, {
      scene: prompt,
      personas,
      targetMinutes
    })
    const singleLine = Boolean(plan.understanding?.singleLineRequest) || isSingleLineRequest(prompt)
    const dialogueMaxLines = singleLine ? 4 : Math.max(12, Math.round(targetMinutes * 18))
    this.logger.info(
      `[AI] 共享上下文前缀 ${sharedPrefix.length} 字符（${plan.cast.length} 名角色）`
    )

    // 选角锁定后立刻在后台预热 Live2D 模型与初始背景/BGM，与后续对话/调度/表演/终审阶段完全重叠
    emitAssetsPlanned(options, {
      stage: 'cast',
      models: uniqueNonEmptyStrings(plan.cast.map((m) => m.path)),
      backgrounds: uniqueNonEmptyStrings([
        plan.background,
        ...(plan.scenes ?? []).map((s) => s.background)
      ]),
      bgms: uniqueNonEmptyStrings((plan.scenes ?? []).map((s) => s.bgm)),
      ses: [],
      inapp: [...DEFAULT_TALK_INAPP_ASSETS]
    })

    // ---- 1.5 Pass B：选角后多面自适应检索（结合入选角色、微事件与 Stage 1 retrievalQueries） -------------------
    let postCastRag: RagRetrieveResult | null = preCastRag
    if (retriever) {
      try {
        postCastRag = await retriever.retrieve({
          prompt,
          stage: 'dialogue',
          cast: plan.cast.map((m) => ({
            name: m.name,
            fullName: m.fullName
          })),
          event: plan.event,
          logline: plan.logline,
          outline: plan.outline,
          location: plan.scenes?.[0]?.placeInfo || plan.background,
          retrievalQueries: plan.retrievalQueries,
          signal: options.signal
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        this.logger.warn(`[RAG] Pass B 多面检索失败，回退 Pass A 结果：${errorMessage(error)}`)
      }
    }
    promptOptions.ragContext = postCastRag

    // ---- 2. 只写台词 ---------------------------------------------------------------------------------------
    let dialogue: StagedDialogue | null = null
    let dialogueRaw = ''
    try {
      const result = await runStage('dialogue', buildDialoguePrompt(view, plan, promptOptions))
      dialogueRaw = result.content
      dialogue = normalizeDialogue(
        parseStageJson(result, 'dialogue'),
        plan,
        dialogueMaxLines,
        this.emotionLabels
      )
      if (!dialogue) {
        markStageFailed('没有返回至少 2 条可用台词')
        warnings.push('台词稿为空或不完整，已请求重写一次')
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      const message = errorMessage(error)
      details.push(`台词：${message}`)
      warnings.push(`台词稿解析失败，已请求重写一次：${message}`)
    }
    if (!dialogue) {
      try {
        const repair = await runStage(
          'dialogue-repair',
          buildDialogueRepairPrompt(view, plan, promptOptions, dialogueRaw)
        )
        dialogue = normalizeDialogue(
          parseStageJson(repair, 'dialogue-repair'),
          plan,
          dialogueMaxLines,
          this.emotionLabels
        )
        if (!dialogue) markStageFailed('重写后仍没有至少 2 条可用台词')
      } catch (error) {
        if (options.signal?.aborted) throw error
        details.push(`台词重写：${errorMessage(error)}`)
      }
    }
    if (!dialogue) {
      throw new StoryGenerationError(
        'AI 没有返回可用的台词稿（已请求重写一次）',
        details,
        dialogueRaw || null
      )
    }

    // 出场角色被并进单人独白（例如用户点名的「WS 四人」只写了一个人说话）：
    // 定点请求 dialogue-cast-repair 补回缺失角色，不能把别人的台词并进一个人的独白。
    if (!singleLine && plan.cast.length >= 2) {
      const speakers = new Set(dialogue.lines.map((line) => line.speaker))
      const silentMembers = plan.cast.filter(
        (member) => !speakers.has(member.name) && !speakers.has(member.fullName)
      )
      if (silentMembers.length > 0) {
        const silentBefore = silentMembers.length
        const silentNames = silentMembers.map((member) => member.name)
        this.logger.warn(
          `[AI] 台词稿缺少出场角色 ${silentNames.join('、')}，请求 dialogue-cast-repair 补回`
        )
        warnings.push(`台词稿缺少出场角色 ${silentNames.join('、')}，已请求补回`)
        try {
          const repair = await runStage(
            'dialogue-cast-repair',
            buildDialogueMissingCastPrompt(view, plan, promptOptions, dialogue, silentNames)
          )
          const repairedDialogue = normalizeDialogue(
            parseStageJson(repair, 'dialogue-cast-repair'),
            plan,
            dialogueMaxLines,
            this.emotionLabels
          )
          if (repairedDialogue) {
            const speakersAfter = new Set(repairedDialogue.lines.map((line) => line.speaker))
            const silentAfter = plan.cast.filter(
              (member) => !speakersAfter.has(member.name) && !speakersAfter.has(member.fullName)
            ).length
            if (silentAfter < silentBefore) {
              dialogue = repairedDialogue
              this.logger.info(
                `[AI] dialogue-cast-repair 补回角色：缺失 ${silentBefore} -> ${silentAfter}`
              )
            }
          }
        } catch (error) {
          if (options.signal?.aborted) throw error
          details.push(`补回缺失角色：${errorMessage(error)}`)
          this.logger.warn(`[AI] dialogue-cast-repair 失败，保留原稿：${errorMessage(error)}`)
        }
      }
    }

    // 台词明显撑不起目标时长（估算不足八成）才补写。
    // 句数够、只是字数略少的稿子多半是短促的斗嘴，按字数门槛重写只会注水，还白花一轮时间。
    // 测试/调试用极短 targetMinutes 时不启用，避免和合成用例互相干扰。
    // 用户明确要求只演一句/短句时也不补写，尊重用户原文。
    const enforceDialogueLength = targetMinutes >= 0.5 && !singleLine
    const targetSeconds = targetMinutes * 60
    const estimatedSeconds = estimateDialogueSeconds(
      dialogue.lines.length,
      countDialogueChars(dialogue)
    )
    if (enforceDialogueLength && estimatedSeconds < targetSeconds * 0.8) {
      // 按 ~19 字/句的官方均值换算需要补到的句数与字数
      const requiredLines = Math.max(10, Math.round(targetMinutes * 10))
      const minDialogueChars = Math.max(10, Math.round(targetMinutes * 190))
      const expandDialogue = async (stage: string): Promise<boolean> => {
        const currentDialogue = dialogue as StagedDialogue
        const currentLines = currentDialogue.lines.length
        const currentChars = countDialogueChars(currentDialogue)
        this.logger.info(
          `[AI] ${stage}: ${currentLines} 句 / ${currentChars} 字，目标 ${requiredLines} 句 / ${minDialogueChars} 字`
        )
        const expanded = await runStage(
          stage,
          buildDialogueLengthPrompt(
            view,
            plan,
            promptOptions,
            currentDialogue,
            currentLines,
            requiredLines,
            minDialogueChars
          )
        )
        const expandedDialogue = normalizeDialogue(
          parseStageJson(expanded, stage),
          plan,
          dialogueMaxLines,
          this.emotionLabels
        )
        if (
          expandedDialogue &&
          (expandedDialogue.lines.length > currentLines ||
            countDialogueChars(expandedDialogue) > currentChars)
        ) {
          dialogue = expandedDialogue
          return true
        }
        return false
      }

      const actualDialogueChars = countDialogueChars(dialogue)
      markStageFailed(
        `台词太短（估算 ${Math.round(estimatedSeconds)} 秒 / 目标 ${Math.round(targetSeconds)} 秒；${dialogue.lines.length} 句 / ${actualDialogueChars} 字，至少需要约 ${requiredLines} 句 / ${minDialogueChars} 字）`
      )
      warnings.push(
        `台词只有 ${dialogue.lines.length} 句 / ${actualDialogueChars} 字，已请求补写（至少约 ${requiredLines} 句 / ${minDialogueChars} 字）`
      )
      try {
        await expandDialogue('dialogue-expand')
      } catch (error) {
        if (options.signal?.aborted) throw error
        details.push(`台词补写：${errorMessage(error)}`)
      }
      // 第一次补写后估算仍不足目标七成时再补一次，避免成片只有两分多钟。
      const afterFirst = estimateDialogueSeconds(
        dialogue.lines.length,
        countDialogueChars(dialogue)
      )
      if (afterFirst < targetSeconds * 0.7) {
        warnings.push('补写后仍然偏短，已再补写一次')
        try {
          await expandDialogue('dialogue-expand-2')
        } catch (error) {
          if (options.signal?.aborted) throw error
          details.push(`台词二次补写：${errorMessage(error)}`)
        }
      }
    }

    // 模型多写的同角色短句并回一条，拉长平均句长；只合并，不改字。
    // 只有在平均句长明显偏短（<16.5 字）时才合并；句长已经达标时保留原有连续说话段。
    if (enforceDialogueLength) {
      for (let pass = 0; pass < 2; pass++) {
        const totalChars = countDialogueChars(dialogue)
        const meanChars = totalChars / Math.max(1, dialogue.lines.length)
        if (meanChars >= 16.5) break
        const condenseTarget = Math.max(
          Math.max(20, Math.round(targetMinutes * 10)),
          Math.ceil(totalChars / 20)
        )
        if (dialogue.lines.length <= condenseTarget) break
        const condensed = condenseDialogue(dialogue, condenseTarget)
        if (condensed.lines.length === dialogue.lines.length) break
        dialogue = condensed
      }
    }

    // 必引台词缺失时先做一次最小范围重写，避免偶发漏写/改写直接让整次生成失败。
    const requiredQuotes = (plan.understanding?.quotedLines ?? [])
      .map((quote) => quote.trim())
      .filter((quote) => quote.length >= 4)
    const missingRequiredQuotes = (candidate: StagedDialogue): string[] =>
      requiredQuotes.filter(
        (quote) => !candidate.lines.some((line) => line.content.includes(quote))
      )
    const missingBeforeRepair = missingRequiredQuotes(dialogue)
    if (missingBeforeRepair.length > 0) {
      try {
        const repair = await runStage(
          'dialogue-repair',
          buildDialogueQuoteRepairPrompt(view, plan, promptOptions, dialogue, missingBeforeRepair)
        )
        const repaired = normalizeDialogue(
          parseStageJson(repair, 'dialogue-repair'),
          plan,
          dialogueMaxLines,
          this.emotionLabels
        )
        const missingAfterRepair = repaired ? missingRequiredQuotes(repaired) : missingBeforeRepair
        if (repaired && missingAfterRepair.length < missingBeforeRepair.length) {
          dialogue = repaired
          this.logger.info(
            `[AI] dialogue-repair 补回必引台词：缺失 ${missingBeforeRepair.length} -> ${missingAfterRepair.length}`
          )
        } else {
          markStageFailed('重写后仍未补回必引台词')
          warnings.push('必引台词缺失，已请求 dialogue-repair 重试但未补回')
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = errorMessage(error)
        details.push(`必引台词重写：${message}`)
        this.logger.warn(`[AI] dialogue-repair 必引台词修复失败，保留原稿：${message}`)
      }
    }

    // ---- 2.2 反套路对白质检与人设 Critic 润色（零成本确定性 Linter + 条件外科润色 / 统一人设审校） --------
    const dialogueContextText = [
      prompt,
      plan.event,
      plan.logline,
      ...plan.outline,
      ...plan.cast.map((c) => c.role),
      ...(plan.understanding?.explicitRequests ?? []),
      plan.understanding?.relationshipDynamic ?? ''
    ]
      .filter(Boolean)
      .join('\n')
    const castUnitHint =
      inferUnitFromText(dialogueContextText) ??
      plan.cast
        .map((c) => normalizeUnit(view.modelById(c.modelId)?.unit))
        .find((u): u is string => Boolean(u))
    const resolvedCastPersonas = resolveCastPersonas(personas, plan.cast, view, dialogueContextText)
    const dialogueLookupOptions: PersonaLookupOptions | undefined =
      castUnitHint || dialogueContextText
        ? {
            ...(castUnitHint ? { unitHint: castUnitHint } : {}),
            ...(dialogueContextText ? { contextText: dialogueContextText } : {})
          }
        : undefined
    const lintPersonas = resolvedCastPersonas.length > 0 ? resolvedCastPersonas : []
    const lintContext = { ...plan, personas: lintPersonas }
    const countMissingQuotes = (report: ReturnType<typeof lintDialogueFidelity>): number =>
      report.issues.filter((issue) => issue.code === 'prompt_quote_missing').length

    if (this.settings.polishDialogue === true || explore) {
      let lintBefore = lintDialogueFidelity(dialogue, lintContext)
      // 两轮台词改写（反套路润色 + 人设 Critic）合并成一轮：
      // 人设 Critic 的提示词已经带上 lint 问题清单，先跑润色再跑 Critic 只是让同一批句子被改两遍，
      // 多花一整轮 LLM 时间却几乎不带来额外收益。
      const willRunCritic =
        explore &&
        this.settings.polishDialogue !== false &&
        (resolvedCastPersonas.length > 0 || lintBefore.issues.length > 0)
      if (!willRunCritic && this.settings.polishDialogue === true && lintBefore.shouldPolish) {
        try {
          const polishResult = await runStage(
            'dialogue-polish',
            buildDialoguePolishPrompt(plan, dialogue, lintBefore.issues, {
              scene: prompt,
              view,
              personas,
              ragContext: postCastRag
            }),
            { temperature: 0.35 }
          )
          const polished = applyDialoguePolish(
            dialogue,
            parseStageJson(polishResult, 'dialogue-polish'),
            new Set(lintBefore.flaggedLineIds)
          )
          const lintAfter = lintDialogueFidelity(polished, lintContext)
          const beforeChars = countDialogueChars(dialogue)
          const afterChars = countDialogueChars(polished)
          if (
            polished.lines.length === dialogue.lines.length &&
            afterChars >= Math.floor(beforeChars * 0.85) &&
            lintAfter.issues.length < lintBefore.issues.length &&
            countMissingQuotes(lintAfter) <= countMissingQuotes(lintBefore)
          ) {
            this.logger.info(
              `[AI] dialogue-polish 采纳：问题 ${lintBefore.issues.length} -> ${lintAfter.issues.length}`
            )
            dialogue = polished
            lintBefore = lintAfter
          } else {
            this.logger.info(
              `[AI] dialogue-polish 未改善（问题 ${lintBefore.issues.length} -> ${lintAfter.issues.length}），保留原稿`
            )
          }
        } catch (error) {
          if (options.signal?.aborted) throw error
          this.logger.warn(`[AI] dialogue-polish 失败，保留原稿：${errorMessage(error)}`)
        }
      }

      // 统一探索模式（且有人设或剩余问题时）运行靶向「人设 Critic 审校」（已含 lint 问题清单）
      if (willRunCritic) {
        try {
          const criticResult = await runStage(
            'dialogue-persona-critic',
            buildPersonaCriticPrompt(
              plan,
              dialogue,
              {
                scene: prompt,
                view,
                personas,
                ragContext: postCastRag
              },
              lintBefore.issues
            ),
            { temperature: 0.3 }
          )
          const criticized = applyDialoguePolish(
            dialogue,
            parseStageJson(criticResult, 'dialogue-persona-critic'),
            new Set(dialogue.lines.map((l) => l.id))
          )
          const lintAfterCritic = lintDialogueFidelity(criticized, lintContext)
          const beforeChars = countDialogueChars(dialogue)
          const afterChars = countDialogueChars(criticized)
          const noNewHigh =
            lintAfterCritic.issues.filter((i) => i.severity === 'high').length <=
            lintBefore.issues.filter((i) => i.severity === 'high').length
          if (
            criticized.lines.length === dialogue.lines.length &&
            afterChars >= Math.floor(beforeChars * 0.85) &&
            lintAfterCritic.issues.length <= lintBefore.issues.length &&
            noNewHigh &&
            countMissingQuotes(lintAfterCritic) <= countMissingQuotes(lintBefore)
          ) {
            this.logger.info(
              `[AI] dialogue-persona-critic 采纳（问题 ${lintBefore.issues.length} -> ${lintAfterCritic.issues.length}）`
            )
            dialogue = criticized
          }
        } catch (error) {
          if (options.signal?.aborted) throw error
          this.logger.warn(`[AI] dialogue-persona-critic 失败，保留原稿：${errorMessage(error)}`)
        }
      }
    }

    // 确定性兜底：台词只留说出口的话。括号 / 星号里的内心独白、动作与旁白都会被角色语音
    // 念出来（「咲希：（……是在说我吗？）」会变成咲希亲口把疑问说出来），一律不留在 content 里。
    const cleanedDialogue = stripSpokenInnerMonologue(
      dialogue,
      (lintContext.understanding?.quotedLines ?? []).map((quote) => quote.trim()).filter(Boolean)
    )
    if (cleanedDialogue.lines.length !== dialogue.lines.length) {
      this.logger.info(
        `[AI] 台词稿有 ${dialogue.lines.length - cleanedDialogue.lines.length} 句整句内心独白并成了无声反应`
      )
    }
    dialogue = cleanedDialogue

    // 相邻复读确定性兜底：精修后常出现上一句被下一句完整复读再扩写的情况，
    // 保留信息更完整的一句，避免成片里同角色把同一句话念两遍。
    const repeatRepaired = repairAdjacentRepeatedLines(
      dialogue,
      (lintContext.understanding?.quotedLines ?? []).map((quote) => quote.trim()).filter(Boolean)
    )
    if (repeatRepaired.removed > 0) {
      dialogue = repeatRepaired.dialogue
      this.logger.info(`[AI] 相邻复读兜底合并了 ${repeatRepaired.removed} 句`)
    }

    // 称呼确定性兜底：LLM 精修后仍可能把「类先生」写成「类桑」、把「小宁宁」写成
    // 「宁宁酱」。只替换称呼位置上的错误形式，不改普通名词。
    const addressRepaired = repairDialogueAddresses(dialogue, {
      ...plan,
      personas: lintPersonas
    })
    if (addressRepaired > 0) {
      this.logger.info(`[AI] 称呼兜底修正了 ${addressRepaired} 句`)
    }

    // 省略号过载确定性压降：LLM 精修后仍超过 40% 含省略号时，去掉普通陈述句里多余的「……」。
    const ellipsisReduced = reduceEllipsisOverload(
      dialogue,
      (lintContext.understanding?.quotedLines ?? []).map((quote) => quote.trim()).filter(Boolean)
    )
    if (ellipsisReduced > 0) {
      this.logger.info(`[AI] 省略号过载兜底压降了 ${ellipsisReduced} 句`)
    }

    // 硬约束：用户明确给出的必引台词必须逐字逐标点连续出现。
    // 不受 polishDialogue / explore 开关影响，也不启用其它可选润色 lint。
    const missingQuoteIssues = lintDialogueFidelity(dialogue, lintContext).issues.filter(
      (issue) => issue.code === 'prompt_quote_missing'
    )
    if (missingQuoteIssues.length > 0) {
      const quoteDetails = missingQuoteIssues.map((issue) => issue.message)
      details.push(...quoteDetails.map((message) => `必引台词校验：${message}`))
      throw new StoryGenerationError(
        `AI 台词稿没有原样保留用户指定的台词：${quoteDetails.join('；')}`,
        details,
        dialogueRaw || null
      )
    }

    // ---- 2.5 语音导演（Voice Direction）与舞台调度并行 -------------------------------------------------------
    // 不再做机械的「句号改省略号」：按比例硬凑省略号会让所有角色都成了同一种欲言又止的腔调。
    const finalDialogue = dialogue
    const translateForTts = options.translateForTts ?? this.settings.translateForTts
    const emotionTask: Promise<Map<string, StagedVoiceDirectionLine> | null> = (async () => {
      if (this.emotionLabels.length === 0) return null
      let voicePlan: Map<string, StagedVoiceDirectionLine> | null = null
      let emotionRaw = ''
      try {
        const result = await runStage(
          'emotion',
          buildEmotionPrompt(plan, dialogue, promptOptions),
          { temperature: 0.25 }
        )
        emotionRaw = result.content
        voicePlan = normalizeVoiceDirectionPlan(
          parseStageJson(result, 'emotion'),
          dialogue,
          this.emotionLabels,
          { ttsVariant: this.ttsVariant }
        )
        if (!voicePlan) {
          markStageFailed('没有返回可用的语音导演指令', 'emotion')
          warnings.push('语音导演标注不可用，整场使用默认情绪')
        } else if (voicePlan.size < dialogue.lines.length) {
          // 部分覆盖不再整场丢弃：缺口由 stabilizeEmotions 按相邻句继承补齐。
          warnings.push(
            `语音导演只覆盖 ${voicePlan.size}/${dialogue.lines.length} 句，其余按相邻情绪继承`
          )
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = errorMessage(error)
        details.push(`语音导演：${message}`)
        // 保留栈首行，便于下次直接定位（此前只有一句 TypeError 文本，无从下手）。
        const stackHead =
          error instanceof Error ? (error.stack ?? '').split('\n').slice(1, 3).join(' | ') : ''
        this.logger.warn(`[AI] 语音导演阶段异常：${message}${stackHead ? ` @ ${stackHead}` : ''}`)
        warnings.push(`语音导演失败，整场使用默认情绪：${message}`)
      }

      // 只有较长剧本完全锁死单一情绪（只有 1 段）时才低温重标一次；不再机械要求 3~4 段来回切。
      if (voicePlan && this.emotionLabels.length > 1 && dialogue.lines.length >= 16) {
        const runs = countEmotionRuns(voicePlan, dialogue)
        if (runs < 2) {
          markStageFailed(`情绪分段过于单一（仅 ${runs} 段）`, 'emotion')
          warnings.push(`长剧本情绪只有 ${runs} 段，已请求按起承转合重标`)
          try {
            const repaired = await runStage(
              'emotion-repair',
              buildEmotionRepairPrompt(plan, dialogue, promptOptions, emotionRaw, runs),
              { temperature: 0.25 }
            )
            const repairedPlan = normalizeVoiceDirectionPlan(
              parseStageJson(repaired, 'emotion-repair'),
              dialogue,
              this.emotionLabels,
              { ttsVariant: this.ttsVariant }
            )
            if (repairedPlan && countEmotionRuns(repairedPlan, dialogue) > runs) {
              voicePlan = repairedPlan
            }
          } catch (error) {
            if (options.signal?.aborted) throw error
            details.push(`语音导演重标：${errorMessage(error)}`)
          }
        }
      }
      return voicePlan
    })()
    // 舞台调度/摄影策划与语音导演同时启动；等待语音导演回填后，再并行启动精细演技导演（direction）与上下文感知日文翻译（translateDialogue）。
    const stagingTask: Promise<StagedStaging> = (async () => {
      try {
        const result = await runStage(
          'staging',
          buildStagingPrompt(view, plan, finalDialogue, promptOptions)
        )
        return normalizeStaging(parseStageJson(result, 'staging'), view, plan, finalDialogue)
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = errorMessage(error)
        details.push(`舞台调度：${message}`)
        warnings.push(`舞台调度不可用，已使用默认转场与站位：${message}`)
        return fallbackStaging(view, plan, finalDialogue)
      }
    })()
    // 语音导演一完成立即启动上下文感知日文翻译（不等待 staging，进一步与 staging 尾段 + direction 全段重叠）
    const translationPersonas = resolvedCastPersonas.length > 0 ? resolvedCastPersonas : personas
    const voicedDialogueTask: Promise<StagedDialogue> = emotionTask.then((voiceDirectionPlan) =>
      applyVoiceDirectionPlan(finalDialogue, voiceDirectionPlan, this.emotionLabels, {
        ttsVariant: this.ttsVariant
      })
    )
    void voicedDialogueTask.catch(() => undefined)

    let dialogueTts: Promise<Map<string, string> | null> | null = null
    if (translateForTts) {
      dialogueTts = voicedDialogueTask
        .then((voiced) =>
          this.translateDialogue(
            voiced,
            translationPersonas,
            options.signal,
            plan.pairwiseAddress,
            postCastRag,
            dialogueLookupOptions,
            plan.understanding?.addressRules
          )
        )
        .catch((error) => {
          if (options.signal?.aborted) throw error
          this.logger.warn(`[AI] 台词日文翻译失败，合成后再补：${errorMessage(error)}`)
          return null
        })
      void dialogueTts.catch(() => undefined)
    }

    // 任一前置并行任务取消/报错时避免未捕获拒绝。
    void emotionTask.catch(() => undefined)
    void stagingTask.catch(() => undefined)

    // ---- 3. 等待语音导演与舞台调度完成，并回填情绪与逐句韵律指令 --------------------------------------------
    const [voicedDialogue, staging] = await Promise.all([voicedDialogueTask, stagingTask])
    dialogue = voicedDialogue

    // 舞台调度完成后所有幕次背景/BGM/SE/转场贴图已锁定：立即触发第二波后台预热，与 direction + director-review 重叠
    emitAssetsPlanned(options, {
      stage: 'staging',
      models: uniqueNonEmptyStrings(plan.cast.map((m) => m.path)),
      backgrounds: uniqueNonEmptyStrings([
        plan.background,
        ...staging.scenes.map((s) => s.background)
      ]),
      bgms: uniqueNonEmptyStrings([
        ...staging.scenes.map((s) => s.bgm),
        ...staging.events.map((e) => (e.bgmCut?.action === 'play' ? e.bgmCut.file : undefined))
      ]),
      ses: uniqueNonEmptyStrings(staging.events.map((e) => e.se?.file)),
      inapp: collectInappAssetsFromStaging(staging)
    })

    // ---- 4. 精细演技导演（带完整情绪段与舞台/分镜上下文） -------------------------------------------------
    let direction: StagedDirection = fallbackDirection(view, plan)
    let directionRaw = ''
    try {
      const result = await runStage(
        'direction',
        buildDirectionPrompt(view, plan, dialogue, promptOptions, staging)
      )
      directionRaw = result.content
      direction = normalizeDirection(parseStageJson(result, 'direction'), view, plan, dialogue)
      if (direction.lines.length === 0) {
        markStageFailed('没有返回可用的表演设计')
        warnings.push('表演设计为空，已请求重写一次')
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      const message = errorMessage(error)
      details.push(`表演设计：${message}`)
      warnings.push(`表演设计解析失败，已请求重写一次：${message}`)
    }
    if (direction.lines.length === 0) {
      try {
        const repair = await runStage(
          'direction-repair',
          buildDirectionRepairPrompt(view, plan, dialogue, promptOptions, directionRaw, staging)
        )
        direction = normalizeDirection(
          parseStageJson(repair, 'direction-repair'),
          view,
          plan,
          dialogue
        )
      } catch (error) {
        if (options.signal?.aborted) throw error
        details.push(`表演设计重写：${errorMessage(error)}`)
      }
    }
    if (direction.lines.length === 0) {
      warnings.push('表演设计不可用，已使用默认走位与无动作台词')
      direction = fallbackDirection(view, plan)
    }

    // ---- 4.2 动作密度兜底 -----------------------------------------------------------------------------------
    // 思考型模型（minimax / mimo 等）经常「想得多、写得稀」：整场只有零星几句带身体动作，
    // 成片就是站桩。这里只对缺动作的句子做一次定向补演，提示词小、耗时可控。
    const motionCoverage = (dir: StagedDirection): number => {
      const lines = dialogue?.lines ?? []
      if (lines.length === 0) return 1
      const byId = new Map(dir.lines.map((entry) => [entry.id, entry]))
      const withMotion = lines.filter((line) => {
        const entry = byId.get(line.id)
        return Boolean(entry?.motion || entry?.beats?.some((beat) => Boolean(beat.motion)))
      }).length
      return withMotion / lines.length
    }
    const beforeCoverage = motionCoverage(direction)
    if (beforeCoverage < DIRECTION_MIN_MOTION_COVERAGE && dialogue.lines.length >= 6) {
      const byId = new Map(direction.lines.map((entry) => [entry.id, entry]))
      const withMotionCount = dialogue.lines.filter((line) => {
        const entry = byId.get(line.id)
        return Boolean(entry?.motion || entry?.beats?.some((beat) => Boolean(beat.motion)))
      }).length
      // 只补到官方节奏附近，不把整场补成每句都有动作。
      const targetCount = Math.ceil(dialogue.lines.length * DIRECTION_TARGET_MOTION_COVERAGE)
      const missingIds = dialogue.lines
        .filter((line) => {
          const entry = byId.get(line.id)
          return !entry?.motion && !entry?.beats?.some((beat) => Boolean(beat.motion))
        })
        .slice(0, Math.max(0, targetCount - withMotionCount))
        .map((line) => line.id)
      warnings.push(
        `表演动作密度偏低（${Math.round(beforeCoverage * 100)}%），已请求定向补演 ${missingIds.length} 句`
      )
      try {
        const densityRepair = await runStage(
          'direction-density',
          buildDirectionDensityPrompt(view, plan, dialogue, missingIds)
        )
        // 只补缺失行、确定性并回原方向：让模型整篇重写时会把已有动作丢掉（实测 34%→32%）
        const denser = applyDirectionDensityPatch(
          direction,
          parseStageJson(densityRepair, 'direction-density'),
          view,
          plan,
          dialogue
        )
        const afterCoverage = motionCoverage(denser)
        if (denser.lines.length > 0 && afterCoverage > beforeCoverage) {
          this.logger.info(
            `[AI] direction-density 采纳：动作覆盖 ${Math.round(beforeCoverage * 100)}% -> ${Math.round(afterCoverage * 100)}%`
          )
          direction = denser
        } else {
          this.logger.info(
            `[AI] direction-density 未提升（${Math.round(beforeCoverage * 100)}% -> ${Math.round(afterCoverage * 100)}%），保留原稿`
          )
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        details.push(`动作密度补演：${errorMessage(error)}`)
      }
    }

    // ---- 4.5 收取并行翻译结果 ------------------------------------------------------------------------------
    // 背景翻译在情绪与舞台调度之前已经启动，通常在此前就已完成；这里只做等待与写入。
    let ttsTranslated = 0
    if (dialogueTts) {
      const translated = await dialogueTts
      if (translated) {
        for (const line of dialogue.lines) {
          const text = translated.get(line.id)
          if (text) {
            line.ttsText = text
            ttsTranslated += 1
          }
        }
      }
    }

    // ---- 5. 合成与校验 -------------------------------------------------------------------------------------
    let validated: ValidationResult
    try {
      const composed = composeStory(view, plan, dialogue, direction, staging)
      alignStoryTtsEmotionsAndCaptions(composed as unknown as StoryData, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
      validated = validateAndFixStory(composed, view, this.logger, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
      const initialBgmGuard = sanitizeStorySekaiBgms(validated.story, view, {
        promptText: prompt,
        logger: this.logger
      })
      if (initialBgmGuard.warnings.length > 0) {
        warnings.push(...initialBgmGuard.warnings)
      }
    } catch (error) {
      const message = errorMessage(error)
      this.logger.warn(`[AI] staged 合成校验失败，退回无动作版本：${message}`)
      details.push(`合成：${message}`)
      try {
        const fallbackComposed = composeStory(
          view,
          plan,
          dialogue,
          fallbackDirection(view, plan),
          staging
        )
        alignStoryTtsEmotionsAndCaptions(fallbackComposed as unknown as StoryData, {
          emotionLabels: this.emotionLabels,
          ttsVariant: this.ttsVariant
        })
        validated = validateAndFixStory(fallbackComposed, view, this.logger, {
          emotionLabels: this.emotionLabels,
          ttsVariant: this.ttsVariant
        })
        const fallbackBgmGuard = sanitizeStorySekaiBgms(validated.story, view, {
          promptText: prompt,
          logger: this.logger
        })
        if (fallbackBgmGuard.warnings.length > 0) {
          warnings.push(...fallbackBgmGuard.warnings)
        }
        warnings.push(`表演设计校验失败，已退回无动作版本：${message}`)
      } catch (fallbackError) {
        details.push(`合成回退：${errorMessage(fallbackError)}`)
        throw new StoryGenerationError(
          'AI 剧本合成后校验失败',
          details,
          directionRaw || dialogueRaw || null
        )
      }
    }

    // ---- 5.5 单一轻量导演终审（合并演技审计 + 仅问题句局部推荐 onlyIssues + 外科 operations 修补） ----------
    let stagedDirectorReview: DirectorReviewRecord | undefined
    // 终审是整条流水线里最贵的一步之一（实测常比 direction 本身还慢）。
    // 成稿已经满足动作密度、情绪覆盖且校验无告警时跳过；显式传 directorReview 仍可强制执行。
    const storyWarnings = validated.warnings ?? []
    // 提示词贴合缺口（角色分配未说出、情节点漏演/倒序、违反避坑清单）也要触发终审，
    // 否则结构合法但走样的剧本会直接跳过 director-review。
    const adherenceLint = lintDialogueFidelity(dialogue, lintContext)
    const promptAdherenceGaps = adherenceLint.issues.filter(isPromptAdherenceGap)
    // 门槛与 direction-density 对齐（0.6）：密度只是略低于官方基线时先走便宜的定向补演，
    // 不去付 one-shot 终审那 3~4 分钟；成稿有校验告警、近乎站桩或提示词贴合缺口时才需要终审。
    const reviewNeeded = shouldTriggerDirectorReview({
      storyWarnings,
      motionCoverage: motionCoverage(direction),
      talkCount: validated.story.snippets.filter((s) => s.type === 'Talk').length,
      promptAdherenceGaps
    })
    const shouldRunDirectorReview =
      options.directorReview ??
      (this.settings.polishDialogue === true && dialogue.lines.length >= 12 && reviewNeeded)
    if (!shouldRunDirectorReview && this.settings.polishDialogue === true) {
      this.logger.info('[AI] 成稿已满足密度/情绪与校验要求，跳过 director-review')
    } else if (promptAdherenceGaps.length > 0 && shouldRunDirectorReview) {
      this.logger.info(
        `[AI] 提示词贴合检查发现 ${promptAdherenceGaps.length} 项问题，触发 director-review`
      )
    }
    if (shouldRunDirectorReview) {
      try {
        const baseReviewHints = buildLocalizedDirectorReviewHints(
          validated.story,
          view,
          targetMinutes
        )
        const reviewHints =
          promptAdherenceGaps.length > 0
            ? {
                ...baseReviewHints,
                reviewFocusPoints: [
                  ...(baseReviewHints.reviewFocusPoints ?? []),
                  ...promptAdherenceGaps.map((issue) => issue.message)
                ]
              }
            : baseReviewHints
        const reviewResult = await runStage(
          'director-review',
          buildDirectorReviewPrompt(
            view,
            plan,
            validated.story as unknown as {
              models: Array<{ id: number }>
              snippets: Array<Record<string, unknown>>
            },
            promptOptions,
            reviewHints
          ),
          { temperature: 0.3 }
        )
        const parsedReview = normalizeDirectorReviewResult(
          parseStageJson(reviewResult, 'director-review')
        )
        if (parsedReview) {
          let appliedCount = 0
          if (parsedReview.operations.length > 0) {
            const patched = applyDirectorReviewPatches(
              validated.story as unknown as { snippets: Array<Record<string, unknown>> },
              parsedReview,
              {
                models: plan.cast.map((member) => ({
                  id: member.modelId,
                  name: member.name,
                  fullName: member.fullName
                })),
                enforceStageVisibility: true
              }
            )
            if (patched.skippedCount > 0) {
              this.logger.warn(
                `[AI] director-review 跳过 ${patched.skippedCount} 项越权/越界的舞台修补`
              )
            }
            if (patched.appliedCount > 0) {
              try {
                const revalidated = validateAndFixStory(patched.story, view, this.logger, {
                  emotionLabels: this.emotionLabels,
                  ttsVariant: this.ttsVariant
                })
                validated = revalidated
                appliedCount = patched.appliedCount
                this.logger.info(`[AI] director-review 采纳 ${appliedCount} 项导演修补`)
                emitAssetsPlanned(
                  options,
                  extractAssetHintFromStory('director-review', validated.story)
                )
              } catch (patchErr) {
                this.logger.warn(
                  `[AI] director-review 修补未通过舞台校验，保留原成稿：${errorMessage(patchErr)}`
                )
              }
            }
          }
          stagedDirectorReview = {
            dramaticArc: parsedReview.dramaticArc,
            emotionalContinuityAndVoice: parsedReview.emotionalContinuityAndVoice,
            audioAndSeDesign: parsedReview.audioAndSeDesign,
            stageRhythm: parsedReview.stageRhythm,
            actingNaturalness: parsedReview.actingNaturalness,
            concreteFixes: parsedReview.concreteFixes,
            appliedOperationsCount: appliedCount
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        this.logger.warn(`[AI] director-review 失败，保留原成稿：${errorMessage(error)}`)
      }
    }

    if (translateForTts) {
      ttsTranslated += await this.translateTtsText(
        validated.story,
        options.signal,
        translationPersonas,
        plan.pairwiseAddress,
        postCastRag,
        dialogueLookupOptions,
        plan.understanding?.addressRules
      )
    }
    const alignedStaged = alignStoryTtsEmotionsAndCaptions(validated.story, {
      emotionLabels: this.emotionLabels,
      ttsVariant: this.ttsVariant
    })
    if (alignedStaged.updatedEmotions > 0) {
      validated = validateAndFixStory(validated.story, view, this.logger, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
      alignStoryTtsEmotionsAndCaptions(validated.story, {
        emotionLabels: this.emotionLabels,
        ttsVariant: this.ttsVariant
      })
    }
    if (
      alignedStaged.updatedEmotions > 0 ||
      alignedStaged.updatedCaptions > 0 ||
      alignedStaged.updatedEmojis > 0 ||
      alignedStaged.updatedSpecialScenes > 0
    ) {
      this.logger.info(
        `[TTS] 情绪对齐（staged）：emotion=${alignedStaged.updatedEmotions} caption=${alignedStaged.updatedCaptions} emoji=${alignedStaged.updatedEmojis} special=${alignedStaged.updatedSpecialScenes}`
      )
    }

    const finalBgmGuard = sanitizeStorySekaiBgms(validated.story, view, {
      promptText: prompt,
      logger: this.logger
    })
    if (finalBgmGuard.warnings.length > 0) {
      warnings.push(...finalBgmGuard.warnings)
    }

    const activeIds = new Set(validated.story.models.map((entry) => entry.id))
    const cast = view.models.filter((entry) => activeIds.has(entry.id)).map((entry) => entry.name)

    // 并行阶段完成顺序不固定；按流水线顺序输出，便于日志与客户端展示。
    const stageOrder = [
      'hybrid-explore',
      'cast',
      'dialogue',
      'dialogue-repair',
      'dialogue-expand',
      'dialogue-expand-2',
      'dialogue-polish',
      'dialogue-persona-critic',
      'emotion',
      'emotion-repair',
      'staging',
      'direction',
      'direction-repair',
      'director-review'
    ]
    const stageRank = (stage: string): number => {
      const index = stageOrder.indexOf(stage)
      return index === -1 ? stageOrder.length : index
    }
    stages.sort((a, b) => stageRank(a.stage) - stageRank(b.stage))

    return {
      story: validated.story,
      meta: {
        mode: 'story',
        pipeline: requestedPipeline,
        title: dialogue.title || plan.title || undefined,
        model,
        rounds: stages.length,
        warnings: [...warnings, ...validated.warnings],
        usage,
        latencyMs,
        durationMs: 0,
        ttsTranslated,
        cast,
        stages,
        ...(exploreResult
          ? {
              toolCalls: exploreResult.toolCallsUsed,
              agentMode: exploreResult.modeUsed,
              agentSteps: exploreResult.agentSteps
            }
          : {}),
        ...(stagedDirectorReview ? { directorReview: stagedDirectorReview } : {}),
        ...(this.summarizeRag(postCastRag) ? { rag: this.summarizeRag(postCastRag) } : {})
      }
    }
  }

  /**
   * 批量翻译一段台词稿（携带说话人、人设口吻、日文称呼表、emotion、ttsCaption），返回 lineId → 日文 ttsText。
   *
   * 在语音导演完成后启动，与演技导演（direction）并行，不增加串行尾时间。
   */
  private async translateDialogue(
    dialogue: StagedDialogue,
    personas: PersonaEntry[],
    signal?: AbortSignal,
    pairwiseAddress?: StagedPairwiseAddress[],
    ragContext?: RagRetrieveResult | null,
    lookupOptions?: PersonaLookupOptions,
    addressRules?: string[]
  ): Promise<Map<string, string>> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
    }
    const slots = dialogue.lines.map((line) => ({
      line,
      data: {
        speaker: line.speaker,
        content: line.content,
        emotion: line.emotion ?? '',
        ttsCaption: line.ttsCaption
          ? sanitizeIrodoriCaption(
              line.ttsCaption,
              line.emotion,
              isIrodoriV5(this.ttsVariant)
                ? { variant: this.ttsVariant, requireKanaForCjk: false }
                : { requireKanaForCjk: true }
            )
          : '',
        ttsText: ''
      }
    }))
    // 走与剧本相同的一套规则：纯标点跳过、非日文结果丢弃、失败留空。
    const story = {
      models: [],
      images: [],
      snippets: slots.map((slot) => ({
        type: 'Talk',
        wait: false,
        delay: 0,
        data: slot.data
      }))
    } as unknown as StoryData
    const startedAt = Date.now()
    const { translated } = await ensureJapaneseTtsText(
      story,
      this.ttsTranslator(
        signal,
        personas,
        pairwiseAddress,
        ragContext,
        lookupOptions,
        addressRules
      ),
      this.logger,
      {
        chunkSize: TTS_TRANSLATE_CHUNK_SIZE,
        concurrency: TTS_TRANSLATE_CONCURRENCY,
        ttsVariant: this.ttsVariant
      }
    )
    const result = new Map<string, string>()
    for (const slot of slots) {
      const text = slot.data.ttsText.trim()
      if (text) result.set(slot.line.id, text)
    }
    if (translated > 0) {
      this.logger.info(`[AI] 台词日文翻译完成：${translated} 条，${Date.now() - startedAt}ms`)
    }
    return result
  }

  private speakerStyleHint(
    speaker: string | undefined,
    personas: PersonaEntry[],
    lookupOptions?: PersonaLookupOptions
  ): string {
    const name = speaker?.trim()
    if (!name || personas.length === 0) return ''
    const matched = resolvePersonaByName(personas, name, lookupOptions)
    if (!matched?.prompt) return ''
    const firstLine = matched.prompt
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find((line) => line.length >= 6)
    return firstLine ? firstLine.slice(0, 60) : ''
  }

  private ttsTranslator(
    signal?: AbortSignal,
    personas: PersonaEntry[] = this.getPersonas(),
    pairwiseAddress?: StagedPairwiseAddress[],
    ragContext?: RagRetrieveResult | null,
    lookupOptions?: PersonaLookupOptions,
    addressRules?: string[]
  ): TtsBatchTranslator {
    const addressLines = (pairwiseAddress ?? [])
      .map((a) => `${a.from}→${a.to}: ${a.ja || a.zh}`)
      .slice(0, 24)
    const userAddressRules = (addressRules ?? [])
      .map((rule) => rule.trim())
      .filter(Boolean)
      .slice(0, 20)
    const jpSamples = [
      ...(ragContext?.sections?.dialogueVoice ?? []),
      ...(ragContext?.sections?.canonPlot ?? [])
    ]
      .map((ex) => ex.jpText?.trim())
      .filter((t): t is string => Boolean(t))
      .slice(0, 2)
      .map((t) => t.slice(0, 280))

    const isV5Tts = isIrodoriV5(this.ttsVariant)
    const system = [
      '你是 Project SEKAI 二次元剧情的中日翻译（配音台词专精），为 IrodoriTTS 生成自然、贴合角色人设的日语配音文本。',
      '只输出与输入等长的 JSON 字符串数组，不要解释、不要 markdown。',
      '翻译规则：',
      isV5Tts
        ? '1. 严格结合每句提供的说话人、口吻提示、日文称呼约定、情绪标签（emotion）与英文声演指令（ttsCaption，即英文 style_caption），翻出地道、口语化、符合角色人称与敬语习惯的日语。'
        : '1. 严格结合每句提供的说话人、口吻提示、日文称呼约定、情绪标签（emotion）与日语声演指令（ttsCaption），翻出地道、口语化、符合角色人称与敬语习惯的日语。',
      '2. 每条译文都必须含假名，不要输出纯汉字（例如「了解」写成「了解だよ」「了解です」）。保留自然的停顿与语气（……、っ、！、？、——）。',
      isV5Tts
        ? `3. 标签与情绪表达规则（严禁任何 emoji 出现在日文台词中，emoji 不会被模型朗读，情绪一律用英文标签与英文 style_caption 表达；避免只写单个情绪的裸标签）：\n${resolveV5TranslateRules(this.ttsVariant)}`
        : '3. 按情绪与声演指令使用 0~1 个（长句最多 2 个）Irodori 官方内联演技表情：🤭(轻笑) 😮‍💨(叹气) 🥺(颤声/委屈/忍泪) 😰(慌张/结巴) 😆(开心) 😊(愉快) 😠(生气) 😭(哭泣/呜咽/撕裂恳求) 😲(惊讶) 🫣(害羞) 😌(安心) 🙄(无语) 😏(调侃) 🫶(温柔) ⏸️(停顿) ⏩(语速加快) 🐢(放慢) 😮(倒吸气) 🌬️(喘气) 👂(耳语)。普通叙述句可以不加；禁止使用 🥵👅💋😴🥤🥴👃 等不安全表情。\n' +
          '   - **哭泣/悲伤/愧疚/告别硬性规则**：当 `emotion` 为「伤心」或 `ttsCaption` 含哭腔/颤抖/悲痛时，**必须把 `😭`（哭泣/呜咽/撕裂呐喊/恳求）或 `🥺`（忍泪/哽咽/含泪道歉）或 `😮‍💨`（无力叹息）放在句首或含正面词的分句之前（严禁只放在整句最末尾！）**——尤其台词表面出现「笑」「冗談」「大丈夫」「バカ」「友達」「一緒」等正面词汇但语境悲伤时，务必从句首第 0 帧就以 `🥺`/`😭` 锚定悲伤声线，防止前半句先读出亮调或笑意！**严禁**在「伤心」「生气」「惊讶」台词中使用 `🤭 😆 😊 😏 🫶 🎵 😌` 等欢快/安心表情。\n' +
          '   - **开心/轻松日常保真规则**：当 `emotion` 为「开心」或轻松打趣、和好欢笑场景时，自然保留 `😊`、`😆`、`🤭` 等欢快内联表情，保持温暖明快的语气，不要把日常喜剧场景压成沉重腔调。',
      isV5Tts
        ? '4. 非语言语气句（如「……呜」「……っ」「嗯……」等）请译为自然的日语拟声或副语言英文事件标签（如 [soft breathy sigh]、[soft inhalation]、[soft breathy giggle]），不要只输出裸标点或孤立促音「……っ」，严禁用 emoji 代替。'
        : '4. 非语言语气句（如「……呜」「……っ」「嗯……」等）请译为自然的日语拟声或副语言提示，不要只输出裸标点或孤立促音「……っ」。',
      '5. 只输出说出口或内心独白的台词正文，严禁插入「(笑)」「（ため息）」等括号动作提示。',
      `6. 官方日文人名与读音表（一律使用官方日文写法/假名，严禁保留简体字或生造日文汉字如「笑夢」「宁々」）：${PJSK_TTS_NAME_GLOSSARY}`,
      ...(addressLines.length > 0
        ? [`7. 角色日文称呼表（务必遵守）：${addressLines.join('；')}`]
        : []),
      ...(userAddressRules.length > 0
        ? [
            `8. 用户指定的称呼/自称/读音设定（最高优先级，翻译时必须遵守）：${userAddressRules.join('；')}`
          ]
        : []),
      ...(jpSamples.length > 0
        ? [`9. 官方日文口吻参考（仅学语气与人称，严禁照抄）：\n${jpSamples.join('\n---\n')}`]
        : [])
    ].join('\n')

    return async (texts, items?: TtsTranslationItem[]) => {
      const effectiveLookup =
        lookupOptions ??
        (() => {
          const itemContext = (items ?? [])
            .flatMap((it) => [it.speaker ?? '', it.text ?? ''])
            .filter(Boolean)
            .join('\n')
          const inferredUnit = inferUnitFromText(itemContext)
          return inferredUnit || itemContext
            ? {
                ...(inferredUnit ? { unitHint: inferredUnit } : {}),
                ...(itemContext ? { contextText: itemContext } : {})
              }
            : undefined
        })()
      const hasContext = Boolean(
        items?.some((item) => item.speaker || item.emotion || item.ttsCaption)
      )
      const userContent =
        hasContext && items
          ? `把下面 ${items.length} 条台词结合角色与声演指令翻译成日语，只输出长度相同的 JSON 字符串数组：\n${JSON.stringify(
              items.map((item) => {
                const style = this.speakerStyleHint(item.speaker, personas, effectiveLookup)
                const cleanedItemCaption = item.ttsCaption
                  ? sanitizeIrodoriCaption(item.ttsCaption, item.emotion, {
                      requireKanaForCjk: !isV5Tts,
                      ...(isV5Tts ? { variant: this.ttsVariant } : {})
                    })
                  : ''
                return {
                  text: item.text,
                  ...(item.speaker ? { speaker: item.speaker } : {}),
                  ...(style ? { style } : {}),
                  ...(item.emotion ? { emotion: item.emotion } : {}),
                  ...(cleanedItemCaption ? { ttsCaption: cleanedItemCaption } : {})
                }
              })
            )}`
          : `把下面 ${texts.length} 条台词翻译成日语，只输出长度相同的 JSON 字符串数组：\n${JSON.stringify(texts)}`

      const { data } = await this.llm.chatJson<string[]>(
        [
          { role: 'system', content: system },
          { role: 'user', content: userContent }
        ],
        { temperature: 0.3, signal, stage: 'tts-translate' }
      )
      return data
    }
  }

  /**
   * 把缺失/非日文的 ttsText 批量翻译成日语。
   * 生成阶段翻译失败只保留空 ttsText，不阻断剧本；导出前会再做一次严格预检。
   */
  private async translateTtsText(
    story: StoryData,
    signal?: AbortSignal,
    personas: PersonaEntry[] = this.getPersonas(),
    pairwiseAddress?: StagedPairwiseAddress[],
    ragContext?: RagRetrieveResult | null,
    lookupOptions?: PersonaLookupOptions,
    addressRules?: string[]
  ): Promise<number> {
    const inferredLookup =
      lookupOptions ??
      (() => {
        const storyContext = story.snippets
          .filter(
            (s): s is Extract<(typeof story.snippets)[number], { type: 'Talk' }> =>
              s.type === 'Talk'
          )
          .slice(0, 10)
          .flatMap((s) => [s.data.speaker ?? '', s.data.content ?? ''])
          .filter(Boolean)
          .join('\n')
        const modelUnits = story.models
          .map((m) => normalizeUnit((m as { unit?: string }).unit) ?? '')
          .filter(Boolean)
        const unitHint = modelUnits[0] ?? inferUnitFromText(storyContext)
        return unitHint || storyContext
          ? {
              ...(unitHint ? { unitHint } : {}),
              ...(storyContext ? { contextText: storyContext } : {})
            }
          : undefined
      })()
    const { translated } = await ensureJapaneseTtsText(
      story,
      this.ttsTranslator(
        signal,
        personas,
        pairwiseAddress,
        ragContext,
        inferredLookup,
        addressRules
      ),
      this.logger,
      {
        chunkSize: TTS_TRANSLATE_CHUNK_SIZE,
        concurrency: TTS_TRANSLATE_CONCURRENCY,
        ttsVariant: this.ttsVariant
      }
    )
    return translated
  }

  /**
   * 供导出前预检使用：严格补齐日文 ttsText，仍有缺失则抛错。
   * IrodoriTTS 只接受日文，不能把中文 content 直接送去合成。
   */
  async ensureJapaneseTtsText(story: StoryData, signal?: AbortSignal): Promise<number> {
    const { translated } = await ensureJapaneseTtsText(
      story,
      this.ttsTranslator(signal),
      this.logger,
      {
        strict: true,
        chunkSize: TTS_TRANSLATE_CHUNK_SIZE,
        concurrency: TTS_TRANSLATE_CONCURRENCY,
        ttsVariant: this.ttsVariant
      }
    )
    return translated
  }
}
