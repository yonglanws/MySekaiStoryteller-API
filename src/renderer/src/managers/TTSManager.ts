import {
  TTSService,
  TTSConfig,
  DEFAULT_TTS_CONFIG,
  CharacterVoiceConfig,
  TranslationConfig,
  BGMConfig,
  type TtsResultKind
} from '../services/TTSService'
import { TranslationService } from '../services/TranslationService'
import { AudioTrackData } from './video-export/AudioMuxer'
import getSubLogger from '../utils/Logger'
import { ILogObj, Logger } from 'tslog'
import type { SnippetData } from '../../../common/types/Story'
import { isThinkingTalkSnippet } from '../../../common/official/innerThought'
import {
  calculateTimeline as calcTimelineFull,
  validateTimelineIntegrity,
  type TimelineOptions,
  type TTSMapping as CalcTTSMapping
} from '../utils/TimelineCalculator'
import { hasSpeakableSpeechText } from '../../../common/tts/speechText'
import type { IrodoriLineOverride } from '../../../common/tts/irodori'
import {
  buildStoryModelUnitMap,
  normalizeVoiceUnit,
  type VoiceUnit
} from '../../../common/tts/voiceUnit'

export interface SnippetTimelineEntry {
  snippetIndex: number
  snippetType: string
  delayStartTimeMs?: number
  startTimeMs: number
  durationMs: number
  endTimeMs: number
  ttsDurationMs: number
  hasTTS: boolean
  blocking?: boolean
  /** 时间线时长来源（tts_audio/content_estimation/type_default…），导出诊断用 */
  durationSource?: string
}

interface TalkSnippet {
  index: number
  speaker: string
  content: string
  ttsText: string
  emotion: string
  ttsCaption?: string
  ttsSpeed?: number
  ttsSpecialScene?: boolean
  modelId?: number
}

interface SynthesizeResult {
  success: boolean
  duration: number
  index: number
  status?: TtsResultKind
  error?: string
}

const DEFAULT_CONCURRENCY = 4
const PREFETCH_CACHE_SIZE = 100

/**
 * TTS管理器 - 负责文本转语音的全流程管理
 *
 * 功能包括：
 * - 语音合成（本地TTS和远程TTS服务）
 * - 文本翻译（支持多语言翻译）
 * - 时间线构建（预合成语音并计算时间轴）
 * - 并发控制（批量处理语音合成任务）
 * - BGM配置管理
 *
 * @example
 * ```typescript
 * const ttsManager = new TTSManager();
 * ttsManager.initialize();
 * await ttsManager.preSynthesizeAll(snippets);
 * ```
 */
export class TTSManager {
  private readonly logger: Logger<ILogObj> = getSubLogger('TTSManager')
  private ttsService: TTSService | null = null
  private translationService: TranslationService | null = null
  private config: TTSConfig
  private translationConfig: TranslationConfig
  private bgmConfig: BGMConfig
  private characterConfigs: Map<string, CharacterVoiceConfig> = new Map()
  /** 当前剧本 modelId -> 团版虚拟歌手声线归属（由 App 在导出前注入） */
  private storyModelUnits: Map<number, VoiceUnit> = new Map()
  private audioTracks: AudioTrackData[] = []
  private audioTrackBySnippetIndex: Map<number, AudioTrackData> = new Map()
  private currentTimeMs: number = 0
  private preSynthesizedTimeline: SnippetTimelineEntry[] = []
  private preSynthesizedTtsDurations: Map<number, number> = new Map()
  /** 内心独白 Talk 的原始 snippetIndex：不合成 TTS，位置兜底查找音轨/口型时也跳过。 */
  private thinkingSnippetIndices: Set<number> = new Set()

  // 预取缓存 - 用于提前准备翻译结果
  private prefetchCache: Map<
    string,
    { text: string; characterName: string; translatedText: string }
  > = new Map()

  // 并发控制
  private concurrency: number = DEFAULT_CONCURRENCY

  constructor() {
    this.config = {
      ...DEFAULT_TTS_CONFIG,
      enabled: true,
      apiBaseUrl: 'http://127.0.0.1:9880',
      defaultRefAudioPath: 'a.wav',
      defaultPromptText: 'ふっふっふ、このまたのなおーっていうやッ、言ってみたかったんだよねえ',
      textLang: 'ja',
      speedFactor: 1.0
    }
    this.translationConfig = {
      enabled: true,
      apiType: 'openai',
      apiUrl: '',
      apiKey: '',
      model: 'longcat-flash-chat',
      sourceLang: 'zh',
      targetLang: 'ja',
      systemPrompt: ''
    }
    this.bgmConfig = {
      enabled: true,
      path: 'audio/bgm/bg1.mp3',
      volume: 0.35
    }
  }

  /**
   * 初始化TTS服务和翻译服务
   *
   * 根据配置创建TTS服务实例和翻译服务实例。
   * 如果服务已存在则不会重复创建。
   */
  initialize(): void {
    if (!this.ttsService) {
      this.ttsService = new TTSService(this.config)
      this.logger.info('TTS service initialized')
    }
    if (this.translationConfig.enabled && !this.translationService) {
      this.translationService = new TranslationService(this.translationConfig)
      this.logger.info('Translation service initialized')
    }
  }

  updateConfig(newConfig: Partial<TTSConfig>): void {
    this.config = { ...this.config, ...newConfig }
    if (this.ttsService) {
      this.ttsService.updateConfig(newConfig)
    }
  }

  updateTranslationConfig(newConfig: Partial<TranslationConfig>): void {
    this.translationConfig = { ...this.translationConfig, ...newConfig }
    if (this.translationService) {
      this.translationService.updateConfig(newConfig)
    } else if (this.translationConfig.enabled) {
      this.translationService = new TranslationService(this.translationConfig)
      this.logger.info(`Translation service initialized: ${this.translationConfig.apiUrl}`)
    }
    this.logger.info(
      `Translation config updated: enabled=${this.translationConfig.enabled}, apiUrl=${this.translationConfig.apiUrl}, model=${this.translationConfig.model}`
    )
  }

  updateBGMConfig(newConfig: Partial<BGMConfig>): void {
    this.bgmConfig = { ...this.bgmConfig, ...newConfig }
  }

  setConcurrency(concurrency: number): void {
    this.concurrency = Math.max(1, Math.min(concurrency, 8))
    this.logger.info(`TTS concurrency set to ${this.concurrency}`)
  }

  /** 新导出的第一句强制重新确认 GSV 权重，避免继承上一场或外部改过的全局状态 */
  beginExportSession(): void {
    if (!this.ttsService) {
      this.initialize()
    }
    this.ttsService?.beginSession()
  }

  setStoryModels(models: Array<{ id: number; model: string }> | undefined): void {
    this.storyModelUnits = buildStoryModelUnitMap(models)
  }

  unitForModelId(modelId?: number): VoiceUnit | undefined {
    if (typeof modelId !== 'number' || !Number.isFinite(modelId)) return undefined
    return this.storyModelUnits.get(modelId)
  }

  setCharacterVoice(characterName: string, voiceConfig: CharacterVoiceConfig): void {
    if (!this.ttsService) {
      this.initialize()
    }
    const key = `${characterName}\u0000${normalizeVoiceUnit(voiceConfig.unit) ?? ''}`
    this.characterConfigs.set(key, voiceConfig)
    this.ttsService?.setCharacterVoice(characterName, voiceConfig)
    this.logger.info(
      `Character voice configured: ${characterName}${voiceConfig.unit ? ` [${voiceConfig.unit}]` : ''}`
    )
  }

  /** 已配置音色的角色名（供导出诊断区分无音色角色）。 */
  getConfiguredCharacterNames(): string[] {
    const names = new Set<string>()
    for (const key of this.characterConfigs.keys()) {
      names.add(key.split('\u0000')[0])
    }
    return [...names]
  }

  /** 角色是否有可用音色（含全局默认参考音频回退）。 */
  hasVoiceForCharacter(characterName: string): boolean {
    const name = characterName.trim()
    if (!name) return false
    if (this.ttsService?.getCharacterVoice?.(name)) return true
    for (const key of this.characterConfigs.keys()) {
      const configured = key.split('\u0000')[0]
      if (configured.includes(name) || name.includes(configured)) return true
    }
    return Boolean(this.config.defaultRefAudioPath?.trim())
  }

  setCurrentTime(timeMs: number): void {
    this.currentTimeMs = timeMs
  }

  getAudioTracks(): AudioTrackData[] {
    return this.audioTracks
  }

  clearAudioTracks(): void {
    this.audioTracks = []
    this.audioTrackBySnippetIndex.clear()
    this.currentTimeMs = 0
    this.preSynthesizedTimeline = []
    this.preSynthesizedTtsDurations.clear()
    this.thinkingSnippetIndices.clear()
  }

  async preSynthesizeAll(
    snippets: SnippetData[],
    onProgress?: (current: number, total: number, message: string) => void
  ): Promise<SnippetTimelineEntry[]> {
    this.clearAudioTracks()
    this.prefetchCache.clear()

    if (!this.config.enabled) {
      this.logger.info('TTS disabled, building timeline without pre-synthesis')
      return this.buildTimelineWithoutTTS(snippets)
    }

    this.initialize()

    const talkSnippets = this.extractTalkSnippets(snippets)
    this.logger.info(
      `Pre-synthesis: ${talkSnippets.length} Talk snippets out of ${snippets.length} total (concurrency: ${this.concurrency})`
    )

    if (talkSnippets.length === 0) {
      return this.buildTimelineWithoutTTS(snippets)
    }

    // 并行预翻译所有文本
    if (this.translationConfig.enabled) {
      await this.prefetchAllTranslations(talkSnippets)
    }

    // 并行合成语音（带并发控制）
    const results = await this.synthesizeBatch(talkSnippets, onProgress)

    // 处理结果
    let successCount = 0
    let failedCount = 0
    for (const result of results) {
      if (result.success && result.duration > 0) {
        this.preSynthesizedTtsDurations.set(result.index, result.duration)
        successCount++
      } else {
        failedCount++
      }
    }

    this.logger.info(
      `Pre-synthesis complete: ${successCount}/${talkSnippets.length} succeeded, ${failedCount} failed`
    )

    const timeline = this.buildTimelineWithTTS(snippets)
    this.preSynthesizedTimeline = timeline
    // 同步预合成音轨的起点与最终时间线对齐（并发合成时按索引排序后回填精确起点）
    const entryByIndex = new Map(timeline.map((e) => [e.snippetIndex, e]))
    for (const track of this.audioTracks) {
      if (track.snippetIndex === undefined) continue
      const entry = entryByIndex.get(track.snippetIndex)
      if (!entry) continue
      const trackDuration = Math.max(0, track.endTime - track.startTime)
      track.startTime = entry.startTimeMs
      track.endTime = entry.startTimeMs + trackDuration
    }
    this.logger.info(
      `Timeline built: ${timeline.length} entries, total duration=${timeline[timeline.length - 1]?.endTimeMs ?? 0}ms`
    )

    return timeline
  }

  extractTalkSnippets(snippets: SnippetData[]): TalkSnippet[] {
    const talkSnippets: TalkSnippet[] = []
    for (let i = 0; i < snippets.length; i++) {
      const s = snippets[i]
      if (s.type === 'Talk') {
        // 内心独白（Thinking / Internal / 整句心理括号）保持字幕与特写，不合成也不翻译配音。
        if (isThinkingTalkSnippet(s)) {
          this.thinkingSnippetIndices.add(i)
          continue
        }
        const data = s.data as {
          speaker: string
          content: string
          ttsText?: string
          emotion?: string
          ttsCaption?: string
          ttsSpeed?: number
          ttsSpecialScene?: boolean
          modelId?: number
        }
        talkSnippets.push({
          index: i,
          speaker: data.speaker,
          content: data.content,
          ttsText: data.ttsText || '',
          emotion: data.emotion || '',
          ttsCaption: data.ttsCaption || undefined,
          ttsSpeed: typeof data.ttsSpeed === 'number' ? data.ttsSpeed : undefined,
          ttsSpecialScene:
            typeof data.ttsSpecialScene === 'boolean' ? data.ttsSpecialScene : undefined,
          modelId: typeof data.modelId === 'number' ? data.modelId : undefined
        })
      }
    }
    return talkSnippets
  }

  private async prefetchAllTranslations(talkSnippets: TalkSnippet[]): Promise<void> {
    if (!this.translationConfig.enabled) {
      this.logger.info('Translation disabled, skipping prefetch')
      return
    }

    if (!this.translationService) {
      this.translationService = new TranslationService(this.translationConfig)
      this.logger.info('Translation service created for prefetch')
    }

    this.logger.info(`Starting prefetch for ${talkSnippets.length} snippets`)

    const executing: Set<Promise<void>> = new Set()
    let succeeded = 0
    let failed = 0

    for (const talk of talkSnippets) {
      if (hasSpeakableSpeechText(talk.ttsText) || !hasSpeakableSpeechText(talk.content)) {
        continue
      }
      const cacheKey = talk.content
      if (this.prefetchCache.has(cacheKey)) {
        continue
      }

      const promise = this.translationService!.translate(talk.content)
        .then((result) => {
          if (result.success) {
            this.prefetchCache.set(cacheKey, {
              text: talk.content,
              characterName: talk.speaker,
              translatedText: result.translatedText
            })
            succeeded++
          } else {
            this.logger.warn(
              `Translation failed for: "${talk.content.substring(0, 30)}..." - ${result.error}`
            )
            failed++
          }
        })
        .catch((error) => {
          this.logger.warn(
            `Translation error for: "${talk.content.substring(0, 30)}..." - ${error instanceof Error ? error.message : String(error)}`
          )
          failed++
        })

      executing.add(promise)
      promise.finally(() => executing.delete(promise))

      if (executing.size >= this.concurrency) {
        await Promise.race(executing)
      }
    }

    await Promise.all(executing)

    while (this.prefetchCache.size > PREFETCH_CACHE_SIZE) {
      const firstKey = this.prefetchCache.keys().next().value
      if (firstKey !== undefined) {
        this.prefetchCache.delete(firstKey)
      }
    }

    this.logger.info(
      `Prefetch complete: ${succeeded} succeeded, ${failed} failed, cache size: ${this.prefetchCache.size}`
    )
  }

  private async synthesizeBatch(
    talkSnippets: TalkSnippet[],
    onProgress?: (current: number, total: number, message: string) => void
  ): Promise<SynthesizeResult[]> {
    const results: SynthesizeResult[] = new Array(talkSnippets.length)
    let completedCount = 0
    const executing: Set<Promise<void>> = new Set()

    for (let i = 0; i < talkSnippets.length; i++) {
      const talk = talkSnippets[i]

      const promise = this.synthesizeSingle(talk, i).then((result) => {
        results[i] = result
        completedCount++
        if (onProgress) {
          onProgress(
            completedCount,
            talkSnippets.length,
            `正在合成语音 ${completedCount}/${talkSnippets.length}: ${talk.speaker}`
          )
        }
      })

      executing.add(promise)
      promise.finally(() => executing.delete(promise))

      if (executing.size >= this.concurrency) {
        await Promise.race(executing)
      }
    }

    await Promise.all(executing)
    return results
  }

  private upsertAudioTrack(audioTrack: AudioTrackData): void {
    if (audioTrack.snippetIndex !== undefined) {
      this.audioTrackBySnippetIndex.set(audioTrack.snippetIndex, audioTrack)
      const existingIdx = this.audioTracks.findIndex(
        (t) => t.snippetIndex === audioTrack.snippetIndex
      )
      if (existingIdx >= 0) {
        this.audioTracks[existingIdx] = audioTrack
      } else {
        this.audioTracks.push(audioTrack)
      }
      this.audioTracks.sort((a, b) => {
        const ai = a.snippetIndex ?? Number.MAX_SAFE_INTEGER
        const bi = b.snippetIndex ?? Number.MAX_SAFE_INTEGER
        return ai - bi
      })
      return
    }
    this.audioTracks.push(audioTrack)
  }

  private async synthesizeSingle(
    talk: TalkSnippet,
    _arrayIndex: number
  ): Promise<SynthesizeResult> {
    try {
      const trackStartTimeMs = this.calculateCurrentTimeMsFromIndex(talk.index)
      const hasSpeakableTts = hasSpeakableSpeechText(talk.ttsText)
      const hasSpeakableContent = hasSpeakableSpeechText(talk.content)
      if (!hasSpeakableTts && !hasSpeakableContent) {
        return { success: false, duration: 0, status: 'non_verbal_skip', index: talk.index }
      }
      const lineOverride: IrodoriLineOverride | undefined =
        talk.ttsCaption || talk.ttsSpeed !== undefined || talk.ttsSpecialScene !== undefined
          ? {
              ttsCaption: talk.ttsCaption,
              ttsSpeed: talk.ttsSpeed,
              ttsSpecialScene: talk.ttsSpecialScene
            }
          : undefined
      if (hasSpeakableTts) {
        const result = await this.synthesizeWithText(
          talk.ttsText,
          talk.speaker,
          talk.index,
          talk.emotion,
          lineOverride,
          trackStartTimeMs,
          talk.modelId
        )
        return { ...result, index: talk.index }
      }
      const result = await this.translateAndSynthesizeWithPrefetch(
        talk.content,
        talk.speaker,
        talk.index,
        talk.emotion,
        lineOverride,
        trackStartTimeMs,
        talk.modelId
      )
      return { ...result, index: talk.index }
    } catch (error) {
      this.logger.error(
        `Pre-synthesis exception [${talk.index}]: ${error instanceof Error ? error.message : String(error)}`
      )
      return { success: false, duration: 0, index: talk.index }
    }
  }

  async synthesizeWithText(
    text: string,
    characterName: string,
    snippetIndex?: number,
    emotion = '',
    lineOverride?: IrodoriLineOverride,
    trackStartTimeMs?: number,
    modelId?: number
  ): Promise<{ success: boolean; duration: number; status?: TtsResultKind; error?: string }> {
    if (!hasSpeakableSpeechText(text)) {
      return { success: false, duration: 0, status: 'non_verbal_skip' }
    }
    if (!this.ttsService) {
      this.initialize()
    }

    if (!this.ttsService) {
      return { success: false, duration: 0, status: 'error' }
    }

    const startTime = trackStartTimeMs ?? this.currentTimeMs
    const ttsResult = await this.ttsService.synthesizeSpeech(
      text,
      characterName,
      undefined,
      emotion,
      lineOverride,
      this.unitForModelId(modelId)
    )

    if (ttsResult.success && ttsResult.audioBuffer.byteLength > 0) {
      const audioTrack: AudioTrackData = {
        audioBuffer: ttsResult.audioBuffer,
        startTime,
        endTime: startTime + ttsResult.duration,
        characterName,
        text,
        snippetIndex
      }
      this.upsertAudioTrack(audioTrack)
      return { success: true, duration: ttsResult.duration, status: 'ok' }
    }

    return {
      success: false,
      duration: 0,
      status: ttsResult.kind ?? 'error',
      ...(ttsResult.error ? { error: ttsResult.error } : {})
    }
  }

  private calculateCurrentTimeMsFromIndex(targetIndex: number): number {
    let timeMs = 0
    for (let i = 0; i < targetIndex; i++) {
      const ttsDurationMs = this.preSynthesizedTtsDurations.get(i) ?? 0
      timeMs += Math.max(0, ttsDurationMs)
    }
    return timeMs
  }

  private async translateAndSynthesizeWithPrefetch(
    text: string,
    characterName: string,
    snippetIndex?: number,
    emotion = '',
    lineOverride?: IrodoriLineOverride,
    trackStartTimeMs?: number,
    modelId?: number
  ): Promise<{ success: boolean; duration: number; status?: TtsResultKind; error?: string }> {
    if (!hasSpeakableSpeechText(text)) {
      return { success: false, duration: 0, status: 'non_verbal_skip' }
    }
    // 使用纯文本内容作为缓存键，与预取时保持一致
    const cacheKey = text
    const prefetched = this.prefetchCache.get(cacheKey)

    let translatedText = text

    if (this.translationConfig.enabled) {
      if (prefetched) {
        translatedText = prefetched.translatedText
        this.logger.debug(`Using prefetched translation for "${text.substring(0, 30)}..."`)
      } else if (this.translationService) {
        this.logger.debug(`No prefetch cache for "${text.substring(0, 30)}...", translating now...`)
        const translationResult = await this.translationService.translate(text)
        if (translationResult.success) {
          translatedText = translationResult.translatedText
          this.logger.debug(
            `Live translated: "${text.substring(0, 30)}..." -> "${translatedText.substring(0, 30)}..."`
          )
        } else {
          this.logger.warn(`Live translation failed: ${translationResult.error}`)
        }
      } else {
        this.logger.warn(`Translation enabled but no translation service available`)
      }
    }

    if (!this.ttsService) {
      this.initialize()
    }

    if (!this.ttsService) {
      return { success: false, duration: 0, status: 'error' }
    }

    const startTime = trackStartTimeMs ?? this.currentTimeMs
    const ttsResult = await this.ttsService.synthesizeSpeech(
      translatedText,
      characterName,
      undefined,
      emotion,
      lineOverride,
      this.unitForModelId(modelId)
    )

    if (ttsResult.success && ttsResult.audioBuffer.byteLength > 0) {
      const audioTrack: AudioTrackData = {
        audioBuffer: ttsResult.audioBuffer,
        startTime,
        endTime: startTime + ttsResult.duration,
        characterName,
        text: translatedText,
        snippetIndex
      }
      this.upsertAudioTrack(audioTrack)
      return { success: true, duration: ttsResult.duration, status: 'ok' }
    }

    return {
      success: false,
      duration: 0,
      status: ttsResult.kind ?? 'error',
      ...(ttsResult.error ? { error: ttsResult.error } : {})
    }
  }

  private buildTimelineWithTTS(snippets: SnippetData[]): SnippetTimelineEntry[] {
    const ttsMappings = new Map<number, CalcTTSMapping>()
    for (const [idx, dur] of this.preSynthesizedTtsDurations) {
      if (snippets[idx]?.type === 'Talk' && dur > 0) {
        ttsMappings.set(idx, { snippetIndex: idx, durationMs: dur })
      }
    }
    const result = calcTimelineFull(snippets, ttsMappings)
    this.logTimelineValidation(result)
    return result.entries.map((e) => this.toSnippetTimelineEntry(e))
  }

  buildTimelineWithoutTTS(
    snippets: SnippetData[],
    options: TimelineOptions = {}
  ): SnippetTimelineEntry[] {
    const result = calcTimelineFull(snippets, new Map(), options)
    this.logTimelineValidation(result)
    return result.entries.map((e) => this.toSnippetTimelineEntry(e))
  }

  buildTimelineWithTTSFromTracks(snippets: SnippetData[]): SnippetTimelineEntry[] {
    const ttsMappings = new Map<number, CalcTTSMapping>()
    const positionalTracks: AudioTrackData[] = []
    for (const track of this.audioTracks) {
      const dur = track.endTime - track.startTime
      const indexedSnippet =
        track.snippetIndex !== undefined ? snippets[track.snippetIndex] : undefined
      if (indexedSnippet && isThinkingTalkSnippet(indexedSnippet)) continue
      if (track.snippetIndex !== undefined && indexedSnippet?.type === 'Talk') {
        if (dur > 0) {
          ttsMappings.set(track.snippetIndex, { snippetIndex: track.snippetIndex, durationMs: dur })
        }
      } else {
        positionalTracks.push(track)
      }
    }
    let talkIdx = 0
    for (let i = 0; i < snippets.length; i++) {
      if (
        snippets[i].type === 'Talk' &&
        !isThinkingTalkSnippet(snippets[i]) &&
        !ttsMappings.has(i) &&
        talkIdx < positionalTracks.length
      ) {
        const track = positionalTracks[talkIdx]
        const dur = track.endTime - track.startTime
        if (dur > 0) {
          ttsMappings.set(i, { snippetIndex: i, durationMs: dur })
        }
        talkIdx++
      }
    }
    const result = calcTimelineFull(snippets, ttsMappings)
    this.logTimelineValidation(result)
    return result.entries.map((e) => this.toSnippetTimelineEntry(e))
  }

  private toSnippetTimelineEntry(
    e: import('../utils/TimelineCalculator').TimelineEntry
  ): SnippetTimelineEntry {
    return {
      snippetIndex: e.snippetIndex,
      snippetType: e.snippetType,
      delayStartTimeMs: e.delayStartTimeMs,
      startTimeMs: e.startTimeMs,
      durationMs: e.durationMs,
      endTimeMs: e.endTimeMs,
      ttsDurationMs: e.ttsDurationMs,
      hasTTS: e.hasTTS,
      blocking: e.blocking,
      durationSource: e.durationSource
    }
  }

  private logTimelineValidation(
    result: import('../utils/TimelineCalculator').TimelineCalculationResult
  ): void {
    const v = result.validationSummary
    if (!v.crossValidationPassed || v.anomaliesDetected.length > 0) {
      this.logger.warn(
        `Timeline validation: ${v.validCount} valid, ${v.warningCount} warnings, ${v.errorCount} errors`
      )
      for (const a of v.anomaliesDetected) {
        this.logger.warn(`  Anomaly: ${a}`)
      }
    }
    const integrity = validateTimelineIntegrity(result.entries)
    if (!integrity.valid) {
      this.logger.error('Timeline integrity check FAILED:')
      for (const err of integrity.errors) {
        this.logger.error(`  ${err}`)
      }
    }
  }

  getPreSynthesizedTtsDuration(snippetIndex: number): number {
    return this.preSynthesizedTtsDurations.get(snippetIndex) ?? 0
  }

  getPreSynthesizedTtsDurations(): Map<number, number> {
    return new Map(this.preSynthesizedTtsDurations)
  }

  getTimeline(): SnippetTimelineEntry[] {
    return this.preSynthesizedTimeline
  }

  setTimeline(timeline: SnippetTimelineEntry[]): void {
    this.preSynthesizedTimeline = timeline
  }

  async translateAndSynthesize(
    text: string,
    characterName: string,
    snippetIndex?: number,
    emotion = '',
    lineOverride?: IrodoriLineOverride,
    modelId?: number
  ): Promise<{ success: boolean; duration: number; status?: TtsResultKind; error?: string }> {
    // 不清空缓存，允许复用预取结果
    return this.translateAndSynthesizeWithPrefetch(
      text,
      characterName,
      snippetIndex,
      emotion,
      lineOverride,
      undefined,
      modelId
    )
  }

  getService(): TTSService | null {
    if (!this.ttsService) {
      this.initialize()
    }
    return this.ttsService
  }

  getTranslationService(): TranslationService | null {
    return this.translationService
  }

  getConfig(): TTSConfig {
    return { ...this.config }
  }

  getTranslationConfig(): TranslationConfig {
    return { ...this.translationConfig }
  }

  getBGMConfig(): BGMConfig {
    return { ...this.bgmConfig }
  }

  isTTSEnabled(): boolean {
    return this.config.enabled
  }

  getAudioBufferForSnippet(snippetIndex: number): ArrayBuffer | null {
    if (this.thinkingSnippetIndices.has(snippetIndex)) return null
    const indexed = this.audioTrackBySnippetIndex.get(snippetIndex)
    if (indexed) return indexed.audioBuffer
    const byIndex = this.audioTracks.find((t) => t.snippetIndex === snippetIndex)
    if (byIndex) return byIndex.audioBuffer
    const talkIdx = this.getTalkTrackIndex(snippetIndex)
    const track =
      talkIdx >= 0 && talkIdx < this.audioTracks.length ? this.audioTracks[talkIdx] : undefined
    return track && track.startTime >= 0 ? track.audioBuffer : null
  }

  private getTalkTrackIndex(snippetIndex: number): number {
    let talkCount = -1
    if (!this.preSynthesizedTimeline || this.preSynthesizedTimeline.length === 0) return -1
    for (let i = 0; i <= snippetIndex && i < this.preSynthesizedTimeline.length; i++) {
      if (
        this.preSynthesizedTimeline[i].snippetType === 'Talk' &&
        !this.thinkingSnippetIndices.has(i)
      ) {
        talkCount++
      }
    }
    return talkCount
  }

  isTranslationEnabled(): boolean {
    return this.translationConfig.enabled
  }

  dispose(): void {
    if (this.ttsService) {
      this.ttsService.dispose()
    }
    if (this.translationService) {
      this.translationService.clearCache()
    }
    this.ttsService = null
    this.translationService = null
    this.audioTracks = []
    this.prefetchCache.clear()
  }

  async testTTSConnection(): Promise<{ success: boolean; message: string; details?: string }> {
    if (!this.ttsService) {
      this.initialize()
    }
    if (!this.ttsService) {
      return {
        success: false,
        message: 'TTS服务未初始化'
      }
    }
    return await this.ttsService.testConnection()
  }

  async checkTTSAvailability(): Promise<boolean> {
    const apiBaseUrl = (this.config.apiBaseUrl || 'http://127.0.0.1:9880')
      .trim()
      .replace(/\/+$/, '')
    const url = this.config.provider === 'irodori' ? `${apiBaseUrl}/health` : `${apiBaseUrl}/tts`
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 5000)
    try {
      await fetch(url, {
        method: 'HEAD',
        signal: controller.signal
      })
      return true
    } catch {
      const ipc = typeof window !== 'undefined' ? window.electron?.ipcRenderer : undefined
      if (!ipc?.invoke) return false
      try {
        const ipcResult = await Promise.race([
          ipc.invoke('electron:tts-fetch', {
            url,
            method: 'HEAD',
            headers: {},
            body: ''
          }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
        ])
        return ipcResult.ok || ipcResult.status > 0
      } catch {
        return false
      }
    } finally {
      clearTimeout(timeoutId)
    }
  }

  async testTranslationConnection(): Promise<{
    success: boolean
    message: string
    details?: string
  }> {
    if (!this.translationService) {
      if (this.translationConfig.enabled) {
        this.translationService = new TranslationService(this.translationConfig)
      } else {
        return {
          success: false,
          message: '翻译功能未启用'
        }
      }
    }
    return await this.translationService.testConnection()
  }
}
