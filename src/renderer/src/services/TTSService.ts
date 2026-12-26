import { ILogObj, Logger } from 'tslog'
import getSubLogger from '../utils/Logger'
import {
  buildIrodoriSpeechRequest,
  resolveIrodoriVoice,
  type IrodoriDefaults,
  type IrodoriEmotionConfig,
  type IrodoriLineOverride,
  type IrodoriVoiceConfig
} from '../../../common/tts/irodori'
import { isJapaneseSpeechText } from '../../../common/tts/speechText'
import { normalizeVoiceUnit } from '../../../common/tts/voiceUnit'

export type TtsProvider = 'gpt-sovits' | 'irodori'

export interface TTSConfig {
  enabled: boolean
  /** gpt-sovits：/tts + 权重租约；irodori：/v1/audio/speech */
  provider: TtsProvider
  apiBaseUrl: string
  /** 单次 TTS 请求超时（毫秒） */
  timeoutMs: number
  /** 宿主 API 地址；用于申请 GSV 权重租约（空 = 不租约，直接合成） */
  hostApiBaseUrl: string
  textLang: string
  promptLang: string
  defaultRefAudioPath: string
  defaultPromptText: string
  speedFactor: number
  topK: number
  topP: number
  temperature: number
  mediaType: 'wav' | 'ogg' | 'aac' | 'raw'
  fragmentInterval: number
  gptWeightsPath: string
  sovitsWeightsPath: string
  /** Irodori 推理默认值与全局默认参考音频/caption */
  irodori: IrodoriDefaults & {
    defaultLoraAdapter: string
    defaultCaption: string
  }
}

export interface TranslationConfig {
  enabled: boolean
  apiType: 'openai' | 'deepseek' | 'claude' | 'custom'
  apiUrl: string
  apiKey: string
  model: string
  sourceLang: string
  targetLang: string
  systemPrompt: string
}

export interface BGMConfig {
  enabled: boolean
  path: string
  volume: number
}

export interface TTSRequest {
  text: string
  text_lang: string
  ref_audio_path: string
  aux_ref_audio_paths: string[]
  prompt_text: string
  prompt_lang: string
  top_k: number
  top_p: number
  temperature: number
  text_split_method: string
  batch_size: number
  batch_threshold: number
  split_bucket: boolean
  speed_factor: number
  fragment_interval: number
  seed: number
  media_type: string
  streaming_mode: boolean
  parallel_infer: boolean
  repetition_penalty: number
  gpt_weights?: string
  sovits_weights?: string
}

export interface CharacterVoiceConfig extends IrodoriVoiceConfig {
  characterName: string
  /** 团版虚拟歌手声线归属（ln / mmj / vbs / wxs / n25）；同名角色可配多条按团区分 */
  unit?: string
  refAudioPath: string
  promptText: string
  promptLang: string
  gptWeightsPath?: string
  sovitsWeightsPath?: string
  emotions?: IrodoriEmotionConfig[]
}

export const DEFAULT_TTS_CONFIG: TTSConfig = {
  enabled: false,
  provider: 'gpt-sovits',
  apiBaseUrl: 'http://127.0.0.1:9880',
  timeoutMs: 120000,
  hostApiBaseUrl: '',
  textLang: 'zh',
  promptLang: 'zh',
  defaultRefAudioPath: '',
  defaultPromptText: '',
  speedFactor: 1.0,
  topK: 5,
  topP: 1.0,
  temperature: 1.0,
  mediaType: 'wav',
  fragmentInterval: 0.3,
  gptWeightsPath: '',
  sovitsWeightsPath: '',
  irodori: {
    model: 'irodori-tts',
    responseFormat: 'wav',
    numSteps: 40,
    cfgScaleText: 3.0,
    cfgScaleCaption: 3.0,
    cfgScaleSpeaker: 5.0,
    durationScale: 1.0,
    chunkingEnabled: true,
    chunkMinChars: 80,
    seed: -1,
    defaultLoraAdapter: '',
    defaultCaption: '',
    speakerKvScale: 1.15,
    speakerKvMinT: 0.9,
    timbreLockMode: 'normal',
    specialSceneCfgScaleCaption: 3.6
  }
}

export type TtsResultKind = 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'

export interface TTSResult {
  audioBuffer: ArrayBuffer
  duration: number
  success: boolean
  error?: string
  /** 失败/跳过原因分类：用于导出诊断区分无音色角色、非语言跳过与真实服务失败 */
  kind?: TtsResultKind
}

interface CacheEntry {
  result: TTSResult
  timestamp: number
}

interface Dialogue {
  text: string
  characterName: string
}

interface TtsWeights {
  gptWeightsPath: string
  sovitsWeightsPath: string
}

interface TtsLeaseGrant {
  leaseId: string
  currentWeights: TtsWeights | null
}

const MAX_CACHE_SIZE = 50
const CACHE_TTL_MS = 30 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30000
const TEST_TIMEOUT_MS = 15000
/** 排队等租约的上限：要覆盖前面若干个导出各占一次 30s 合成的最坏情况 */
const LEASE_ACQUIRE_TIMEOUT_MS = 180000
const LEASE_RELEASE_TIMEOUT_MS = 5000
/** 切 GPT/SoVITS 权重是加载几百 MB 模型，给足时间 */
const WEIGHT_SWITCH_TIMEOUT_MS = 120000

export class TTSService {
  private readonly logger: Logger<ILogObj>
  private config: TTSConfig
  private characterConfigs: Map<string, CharacterVoiceConfig>
  private audioCache: Map<string, CacheEntry>
  private audioContext: AudioContext | null = null
  /** 每次导出开始时置位：首句强制重切权重，避免继承上一次导出或 WebUI 留下的状态 */
  private forceWeightSwitch: boolean = false
  private leaseUnavailableLogged: boolean = false
  /** 宿主没有租约端点（Electron/开发模式）时永久降级，避免每句都白等一次 */
  private leaseDisabled: boolean = false
  private consecutiveLeaseNetworkErrors: number = 0

  constructor(config: TTSConfig) {
    this.config = config
    this.characterConfigs = new Map()
    this.audioCache = new Map()
    this.logger = getSubLogger('TTSService')
  }

  updateConfig(config: Partial<TTSConfig>): void {
    this.config = { ...this.config, ...config }
  }

  /** 新导出开始：首句必须重新确认 GSV 权重，不能信任上一场留下的全局状态 */
  beginSession(): void {
    this.forceWeightSwitch = true
  }

  private voiceConfigKey(characterName: string, unit?: string): string {
    return `${characterName}\u0000${normalizeVoiceUnit(unit) ?? ''}`
  }

  setCharacterVoice(characterName: string, voiceConfig: CharacterVoiceConfig): void {
    this.characterConfigs.set(this.voiceConfigKey(characterName, voiceConfig.unit), voiceConfig)
  }

  getCharacterVoice(characterName: string, unit?: string): CharacterVoiceConfig | undefined {
    const wanted = normalizeVoiceUnit(unit)
    const exact = this.characterConfigs.get(this.voiceConfigKey(characterName, wanted))
    if (exact) return exact
    const generic = this.characterConfigs.get(this.voiceConfigKey(characterName))
    if (generic) return generic
    // 兜底：speaker 与配置名"全名/短名"不完全一致时做包含匹配（如"瑞希" ↔ "晓山瑞希"）
    let fallback: CharacterVoiceConfig | undefined
    let fallbackN25: CharacterVoiceConfig | undefined
    for (const [key, config] of this.characterConfigs) {
      const [name, entryUnitRaw] = key.split('\u0000')
      if (!(name.includes(characterName) || characterName.includes(name))) continue
      const entryUnit = normalizeVoiceUnit(entryUnitRaw)
      if (wanted && entryUnit === wanted) return config
      if (!entryUnit) return config
      if (!fallback) fallback = config
      if (entryUnit === 'n25') fallbackN25 = config
    }
    return fallbackN25 ?? fallback
  }

  /** 该角色是否配置了可用音色（含全局默认参考音频回退）。 */
  hasVoiceForCharacter(characterName: string): boolean {
    if (this.getCharacterVoice(characterName)) return true
    return Boolean(this.config.defaultRefAudioPath?.trim())
  }

  /** 当前已配置音色的角色名列表（供导出诊断分类使用）。 */
  getConfiguredCharacterNames(): string[] {
    const names = new Set<string>()
    for (const key of this.characterConfigs.keys()) {
      names.add(key.split('\u0000')[0])
    }
    return [...names]
  }

  clearCache(): void {
    this.audioCache.clear()
  }

  private getCacheKey(
    text: string,
    characterName: string,
    speedFactor?: number,
    gptWeightsPath: string = '',
    sovitsWeightsPath: string = '',
    refAudioPath?: string,
    promptText?: string,
    promptLang?: string,
    unit?: string
  ): string {
    const charConfig = this.getCharacterVoice(characterName, unit)
    const effectiveRef =
      refAudioPath ?? (charConfig?.refAudioPath || this.config.defaultRefAudioPath)
    const effectivePrompt = promptText ?? (charConfig?.promptText || this.config.defaultPromptText)
    const effectivePromptLang = promptLang ?? (charConfig?.promptLang || this.config.promptLang)
    const effectiveGpt =
      gptWeightsPath || charConfig?.gptWeightsPath || this.config.gptWeightsPath || ''
    const effectiveSovits =
      sovitsWeightsPath || charConfig?.sovitsWeightsPath || this.config.sovitsWeightsPath || ''
    // 权重与关键推理参数都进缓存键：修改配置或角色音色后不能复用旧缓存
    return [
      characterName,
      speedFactor ?? this.config.speedFactor,
      effectiveGpt,
      effectiveSovits,
      effectiveRef,
      effectivePrompt,
      effectivePromptLang,
      this.config.textLang,
      this.config.topK,
      this.config.topP,
      this.config.temperature,
      this.config.mediaType,
      this.config.fragmentInterval,
      text
    ].join(':')
  }

  private addToCache(key: string, result: TTSResult): void {
    if (this.audioCache.size >= MAX_CACHE_SIZE) {
      const oldestKey = this.audioCache.keys().next().value
      if (oldestKey !== undefined) {
        this.audioCache.delete(oldestKey)
      }
    }
    this.audioCache.set(key, { result, timestamp: Date.now() })
  }

  private cleanupExpiredCache(): void {
    const now = Date.now()
    for (const [key, entry] of this.audioCache.entries()) {
      if (now - entry.timestamp > CACHE_TTL_MS) {
        this.audioCache.delete(key)
      }
    }
  }

  async synthesizeSpeech(
    text: string,
    characterName: string,
    speedFactor?: number,
    emotion = '',
    lineOverride?: IrodoriLineOverride,
    unit?: string
  ): Promise<TTSResult> {
    this.cleanupExpiredCache()

    if (!this.config.enabled) {
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: 'TTS is not enabled',
        kind: 'error'
      }
    }

    // 仅用于本地语种判定：剥离 v5 ASCII 方括号标签与作用域标签，不改写实际发送的 text。
    const speechLangProbe =
      this.config.provider === 'irodori'
        ? text
            .replace(/\[[^\]]*\]/g, '')
            .replace(/<\/?[A-Za-z][A-Za-z0-9_-]*>/g, '')
            .trim()
        : text
    if (this.config.provider === 'irodori' && !isJapaneseSpeechText(speechLangProbe)) {
      // 绝不把中文/非日文送去 Irodori：宁可这一句没有声音，也不能读出错误语言。
      const message = `IrodoriTTS requires Japanese text; refusing non-Japanese line: "${text.slice(0, 30)}"`
      this.logger.error(message)
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: message,
        kind: 'error'
      }
    }

    const charConfig = this.getCharacterVoice(characterName, unit)
    if (this.config.provider === 'irodori') {
      return this.synthesizeIrodori(
        text,
        characterName,
        charConfig,
        speedFactor,
        emotion,
        lineOverride
      )
    }
    const refAudioPath = charConfig?.refAudioPath || this.config.defaultRefAudioPath
    const promptText = charConfig?.promptText || this.config.defaultPromptText
    const promptLang = charConfig?.promptLang || this.config.promptLang
    const gptWeightsPath = charConfig?.gptWeightsPath || this.config.gptWeightsPath || ''
    const sovitsWeightsPath = charConfig?.sovitsWeightsPath || this.config.sovitsWeightsPath || ''

    const cacheKey = this.getCacheKey(
      text,
      characterName,
      speedFactor,
      gptWeightsPath,
      sovitsWeightsPath,
      refAudioPath,
      promptText,
      promptLang,
      unit
    )
    const cached = this.audioCache.get(cacheKey)
    if (cached) {
      cached.timestamp = Date.now()
      return cached.result
    }

    if (!refAudioPath) {
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: `No reference audio configured for character: ${characterName}`,
        kind: 'unconfigured_voice'
      }
    }

    const request: TTSRequest = {
      text: text,
      text_lang: this.config.textLang.toLowerCase(),
      ref_audio_path: refAudioPath,
      aux_ref_audio_paths: [],
      prompt_text: promptText,
      prompt_lang: promptLang.toLowerCase(),
      top_k: this.config.topK,
      top_p: this.config.topP,
      temperature: this.config.temperature,
      text_split_method: 'cut5',
      batch_size: 1,
      batch_threshold: 0.75,
      split_bucket: true,
      speed_factor: speedFactor ?? this.config.speedFactor,
      fragment_interval: this.config.fragmentInterval,
      seed: -1,
      media_type: this.config.mediaType,
      streaming_mode: false,
      parallel_infer: true,
      repetition_penalty: 1.35
    }

    if (gptWeightsPath) {
      request.gpt_weights = gptWeightsPath
    }
    if (sovitsWeightsPath) {
      request.sovits_weights = sovitsWeightsPath
    }

    // GSV 的权重是服务端全局状态：拿租约 → 切权重 → /tts → 释放，
    // 全程串行，避免别的渲染 worker 在合成途中把权重换掉。
    const lease = await this.acquireTtsLease()
    const baseWeights = lease?.currentWeights ?? null
    const effectiveGpt = gptWeightsPath || baseWeights?.gptWeightsPath || ''
    const effectiveSovits = sovitsWeightsPath || baseWeights?.sovitsWeightsPath || ''
    let releaseWeights: TtsWeights | null =
      effectiveGpt && effectiveSovits
        ? { gptWeightsPath: effectiveGpt, sovitsWeightsPath: effectiveSovits }
        : null

    try {
      if (lease) {
        await this.ensureWeights(gptWeightsPath, sovitsWeightsPath, lease.currentWeights)
      }

      const audioBuffer = await this.fetchTTS(request)

      if (!audioBuffer || audioBuffer.byteLength === 0) {
        return {
          audioBuffer: new ArrayBuffer(0),
          duration: 0,
          success: false,
          error: 'TTS API returned empty audio data',
          kind: 'error'
        }
      }

      this.logger.info(`TTS API returned audio: ${audioBuffer.byteLength} bytes`)

      const duration = await this.calculateAudioDuration(audioBuffer)

      this.logger.info(`Calculated audio duration: ${duration}ms`)

      const result: TTSResult = {
        audioBuffer,
        duration,
        success: true,
        kind: 'ok'
      }

      this.addToCache(cacheKey, result)
      return result
    } catch (error) {
      // 切权重失败时服务端可能处于新旧混合状态，下一次必须重新切
      releaseWeights = null
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: `TTS request failed: ${error instanceof Error ? error.message : String(error)}`,
        kind: 'error'
      }
    } finally {
      if (lease) {
        await this.releaseTtsLease(lease.leaseId, releaseWeights)
      }
    }
  }

  /**
   * Irodori-TTS：每句一个 `/v1/audio/speech` 请求，参考音频/LoRA/caption 都在请求体里。
   * 服务端没有 GSV 那种全局权重状态，所以不需要权重租约。
   */
  private async synthesizeIrodori(
    text: string,
    characterName: string,
    charConfig: CharacterVoiceConfig | undefined,
    speedFactor: number | undefined,
    emotion: string,
    lineOverride?: IrodoriLineOverride
  ): Promise<TTSResult> {
    const base: IrodoriVoiceConfig = {
      refAudioPath: charConfig?.refAudioPath || this.config.defaultRefAudioPath,
      refAudioPaths: charConfig?.refAudioPaths,
      loraAdapter: charConfig?.loraAdapter || this.config.irodori.defaultLoraAdapter,
      caption: charConfig?.caption || charConfig?.promptText || this.config.irodori.defaultCaption,
      speed: charConfig?.speed,
      numSteps: charConfig?.numSteps,
      cfgScaleSpeaker: charConfig?.cfgScaleSpeaker,
      cfgScaleCaption: charConfig?.cfgScaleCaption,
      cfgScaleText: charConfig?.cfgScaleText,
      speakerKvScale: charConfig?.speakerKvScale
    }
    const timbreLockMode = this.config.irodori.timbreLockMode ?? 'normal'
    const voice = resolveIrodoriVoice(base, charConfig?.emotions, emotion, {
      timbreLockMode,
      lineOverride
    })
    const refs = (voice.refAudioPaths ?? []).map((item) => item.trim()).filter(Boolean)
    if (!refs.length && !voice.refAudioPath?.trim()) {
      // 角色未在 tts.characters 配置音色（且没有全局默认参考音频）：这是预期静默，
      // 按文案估算时长，不应报成 Irodori 服务合成失败。
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: `No reference audio configured for character: ${characterName}`,
        kind: 'unconfigured_voice'
      }
    }

    const cacheKey = [
      'irodori',
      this.config.irodori.variant ?? 'v4',
      lineOverride?.durationScale ?? this.config.irodori.durationScale ?? '',
      lineOverride?.continuationWav ?? this.config.irodori.continuationWav ?? '',
      lineOverride?.originalText ?? this.config.irodori.originalText ?? '',
      lineOverride?.numCandidates ?? this.config.irodori.numCandidates ?? '',
      (lineOverride?.clarityStyleEnabled ?? this.config.irodori.clarityStyleEnabled)
        ? 'clarity1'
        : 'clarity0',
      characterName,
      emotion,
      timbreLockMode,
      lineOverride?.ttsCaption ?? '',
      lineOverride?.ttsSpeed ?? '',
      lineOverride?.ttsSpecialScene ? '1' : '0',
      lineOverride?.cfgScaleCaption ?? '',
      speedFactor ?? this.config.speedFactor,
      voice.refAudioPath ?? '',
      refs.join(','),
      voice.loraAdapter ?? '',
      voice.caption ?? '',
      voice.speed ?? '',
      voice.numSteps ?? this.config.irodori.numSteps ?? '',
      voice.cfgScaleSpeaker ?? this.config.irodori.cfgScaleSpeaker ?? '',
      voice.cfgScaleCaption ?? this.config.irodori.cfgScaleCaption ?? '',
      voice.cfgScaleText ?? this.config.irodori.cfgScaleText ?? '',
      voice.speakerKvScale ?? this.config.irodori.speakerKvScale ?? '',
      this.config.irodori.specialSceneCfgScaleCaption ?? '',
      this.config.irodori.speakerKvMinT ?? '',
      text
    ].join(':')
    const cached = this.audioCache.get(cacheKey)
    if (cached) {
      cached.timestamp = Date.now()
      return cached.result
    }

    const baseUrl = this.normalizeBaseUrl(this.config.apiBaseUrl)
    if (!baseUrl) {
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: `Invalid TTS apiBaseUrl: ${this.config.apiBaseUrl}`,
        kind: 'error'
      }
    }

    const effectiveOverride: IrodoriLineOverride | undefined =
      lineOverride || emotion ? { ...lineOverride, ...(emotion ? { emotion } : {}) } : undefined
    const payload = buildIrodoriSpeechRequest(
      text,
      voice,
      this.config.irodori,
      speedFactor ?? this.config.speedFactor,
      effectiveOverride
    )
    if (!String(payload.input ?? '').trim()) {
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: 'Skipped empty or non-verbal Irodori TTS input',
        kind: 'non_verbal_skip'
      }
    }
    const irodoriMeta = (payload.irodori ?? {}) as Record<string, unknown>
    this.logger.info(
      `Irodori TTS [${characterName}/${emotion || 'default'}] ref=${String(
        irodoriMeta.ref_wav ?? (Array.isArray(irodoriMeta.ref_wavs) ? irodoriMeta.ref_wavs[0] : '')
      )} cfg_cap=${String(irodoriMeta.cfg_scale_caption ?? '')} cfg_spk=${String(
        irodoriMeta.cfg_scale_speaker ?? ''
      )} special=${
        lineOverride?.ttsSpecialScene ? 'true' : 'false'
      } caption="${String(irodoriMeta.caption ?? '')}" input="${String(payload.input ?? '').slice(0, 60)}"`
    )
    try {
      const audioBuffer = await this.fetchAudio(`${baseUrl}/v1/audio/speech`, payload)
      if (!audioBuffer || audioBuffer.byteLength === 0) {
        return {
          audioBuffer: new ArrayBuffer(0),
          duration: 0,
          success: false,
          error: 'Irodori TTS returned empty audio data',
          kind: 'error'
        }
      }
      this.logger.info(`Irodori TTS returned audio: ${audioBuffer.byteLength} bytes`)
      const duration = await this.calculateAudioDuration(audioBuffer)
      const result: TTSResult = { audioBuffer, duration, success: true, kind: 'ok' }
      this.addToCache(cacheKey, result)
      return result
    } catch (error) {
      return {
        audioBuffer: new ArrayBuffer(0),
        duration: 0,
        success: false,
        error: `Irodori TTS request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        kind: 'error'
      }
    }
  }

  /**
   * 申请宿主租约。宿主不可用（例如 Electron/开发模式）时返回 null，
   * 退化为直接合成；API 模式下宿主一定提供该端点。
   */
  private async acquireTtsLease(): Promise<TtsLeaseGrant | null> {
    if (this.leaseDisabled) return null
    const base = this.normalizeBaseUrl(this.config.hostApiBaseUrl)
    if (!base) return null

    let permanentFailure = false
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), LEASE_ACQUIRE_TIMEOUT_MS)
    try {
      const response = await fetch(`${base}/api/v1/tts/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal
      })
      if (response.status === 404) {
        permanentFailure = true
        throw new Error('HTTP 404')
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const contentType = response.headers.get('content-type') || ''
      if (!contentType.includes('application/json')) {
        permanentFailure = true
        throw new Error(`unexpected lease response type: ${contentType || 'unknown'}`)
      }
      const data = (await response.json()) as {
        success?: boolean
        leaseId?: string
        currentWeights?: TtsWeights | null
      }
      if (!data.success || typeof data.leaseId !== 'string') {
        permanentFailure = true
        throw new Error('invalid lease response')
      }
      this.consecutiveLeaseNetworkErrors = 0
      return {
        leaseId: data.leaseId,
        currentWeights: data.currentWeights ?? null
      }
    } catch (error) {
      if (permanentFailure) {
        this.leaseDisabled = true
      } else if (error instanceof TypeError) {
        this.consecutiveLeaseNetworkErrors++
        if (this.consecutiveLeaseNetworkErrors >= 3) {
          this.leaseDisabled = true
        }
      }
      if (!this.leaseUnavailableLogged) {
        this.leaseUnavailableLogged = true
        this.logger.warn(
          `TTS lease unavailable (${error instanceof Error ? error.message : String(error)}); ` +
            'falling back to direct synthesis without weight serialization'
        )
      }
      return null
    } finally {
      clearTimeout(timeoutId)
    }
  }

  private async releaseTtsLease(leaseId: string, weights: TtsWeights | null): Promise<void> {
    const base = this.normalizeBaseUrl(this.config.hostApiBaseUrl)
    if (!base) return

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), LEASE_RELEASE_TIMEOUT_MS)
    try {
      await fetch(`${base}/api/v1/tts/lease/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leaseId, weights }),
        signal: controller.signal
      })
    } catch (error) {
      // 释放失败由宿主租约 TTL 兜底，不能阻塞导出
      this.logger.warn(
        `TTS lease release failed: ${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      clearTimeout(timeoutId)
    }
  }

  /**
   * 在租约内把 GSV 权重切到当前角色。空路径表示沿用服务端已有权重。
   */
  private async ensureWeights(
    gptWeightsPath: string,
    sovitsWeightsPath: string,
    currentWeights: TtsWeights | null
  ): Promise<void> {
    const force = this.forceWeightSwitch
    const needGpt = !!gptWeightsPath && (force || currentWeights?.gptWeightsPath !== gptWeightsPath)
    const needSovits =
      !!sovitsWeightsPath && (force || currentWeights?.sovitsWeightsPath !== sovitsWeightsPath)

    if (needGpt) {
      const startedAt = Date.now()
      await this.setWeights('gpt', gptWeightsPath)
      this.logger.info(`TTS GPT weights switched in ${Date.now() - startedAt}ms: ${gptWeightsPath}`)
    }
    if (needSovits) {
      const startedAt = Date.now()
      await this.setWeights('sovits', sovitsWeightsPath)
      this.logger.info(
        `TTS SoVITS weights switched in ${Date.now() - startedAt}ms: ${sovitsWeightsPath}`
      )
    }

    // 只在真正处理过租约后清除；宿主不可用时保留，等下次拿到租约再强制切
    this.forceWeightSwitch = false
  }

  private async setWeights(kind: 'gpt' | 'sovits', weightsPath: string): Promise<void> {
    const base = this.normalizeBaseUrl(this.config.apiBaseUrl)
    if (!base) {
      throw new Error(`Invalid TTS apiBaseUrl: ${this.config.apiBaseUrl}`)
    }

    const url = `${base}/set_${kind}_weights?weights_path=${encodeURIComponent(weightsPath)}`
    const response = await this.fetchTtsAuxiliary(url)

    let parsed: { message?: string; Exception?: string } | null = null
    try {
      parsed = JSON.parse(response.text) as { message?: string; Exception?: string }
    } catch {
      // 非 JSON 响应（例如代理层错误页）在下面统一报错
    }

    if (!response.ok || parsed?.message !== 'success') {
      const detail =
        parsed?.Exception ||
        parsed?.message ||
        response.text.slice(0, 200) ||
        `HTTP ${response.status}`
      throw new Error(`Failed to switch ${kind} weights: ${detail}`)
    }
  }

  /**
   * GSV 不带 CORS 头，浏览器直连 /set_* 会被拦；走宿主已有的 tts-fetch 代理
   * （与 /tts 直连失败时的兜底路径一致），Electron 下由主进程转发。
   */
  private async fetchTtsAuxiliary(
    url: string
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const ipc = typeof window !== 'undefined' ? window.electron?.ipcRenderer : undefined

    if (ipc?.invoke) {
      let timeoutId: ReturnType<typeof setTimeout> | null = null
      try {
        const result = (await Promise.race([
          ipc.invoke('electron:tts-fetch', {
            url,
            method: 'GET',
            headers: {},
            body: ''
          }),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new Error('TTS auxiliary request timed out')),
              WEIGHT_SWITCH_TIMEOUT_MS
            )
          })
        ])) as { ok: boolean; status: number; body: ArrayBuffer }

        return {
          ok: result.ok,
          status: result.status,
          text: new TextDecoder().decode(new Uint8Array(result.body))
        }
      } catch (error) {
        // IPC 代理不可用时再退回直连（同源/开发环境）
        this.logger.warn(
          `TTS auxiliary IPC proxy failed, trying direct fetch: ${error instanceof Error ? error.message : String(error)}`
        )
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
      }
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), WEIGHT_SWITCH_TIMEOUT_MS)
    try {
      const response = await fetch(url, { method: 'GET', signal: controller.signal })
      return {
        ok: response.ok,
        status: response.status,
        text: await response.text()
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Timed out requesting ${url}`)
      }
      throw error
    } finally {
      clearTimeout(timeoutId)
    }
  }

  private normalizeBaseUrl(raw: string | undefined): string {
    const value = raw?.trim()
    if (!value) return ''
    try {
      const parsed = new URL(value)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return ''
      return parsed.href.replace(/\/+$/, '')
    } catch {
      return ''
    }
  }

  private async fetchTTS(request: TTSRequest): Promise<ArrayBuffer> {
    const baseUrl = this.normalizeBaseUrl(this.config.apiBaseUrl)
    return this.fetchAudio(`${baseUrl}/tts`, request)
  }

  /**
   * 向 TTS 服务 POST JSON 并取回音频。直连失败（常见于服务端没有 CORS）时
   * 走宿主桥接代理；Electron/开发环境没有桥接时明确报错，不再访问 undefined。
   */
  private async fetchAudio(url: string, payload: unknown): Promise<ArrayBuffer> {
    const timeoutMs = this.config.timeoutMs || REQUEST_TIMEOUT_MS
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        })
      } finally {
        clearTimeout(timeoutId)
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => null)
        const errorMsg =
          errorData?.error?.message ||
          errorData?.message ||
          errorData?.Exception ||
          `HTTP ${response.status}`
        throw new Error(`TTS API error: ${errorMsg}`)
      }

      return await response.arrayBuffer()
    } catch (fetchError) {
      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        throw new Error('TTS request timed out')
      }

      const ipc = typeof window !== 'undefined' ? window.electron?.ipcRenderer : undefined
      if (!ipc?.invoke) throw fetchError

      this.logger.warn(
        `Direct fetch failed, trying IPC proxy: ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`
      )

      let ipcTimeoutId: ReturnType<typeof setTimeout> | undefined
      const ipcResult = (await (async () => {
        try {
          return await Promise.race([
            ipc.invoke('electron:tts-fetch', {
              url,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json'
              },
              body: JSON.stringify(payload)
            }),
            new Promise<never>((_, reject) => {
              ipcTimeoutId = setTimeout(
                () => reject(new Error('TTS IPC proxy timed out')),
                timeoutMs
              )
            })
          ])
        } finally {
          if (ipcTimeoutId !== undefined) clearTimeout(ipcTimeoutId)
        }
      })()) as { ok: boolean; status: number; body: ArrayBuffer }

      if (!ipcResult.ok) {
        throw new Error(`TTS IPC error: HTTP ${ipcResult.status}`)
      }

      return ipcResult.body
    }
  }

  private async testIrodoriConnection(): Promise<{
    success: boolean
    message: string
    details?: string
  }> {
    const voice: IrodoriVoiceConfig = {
      refAudioPath: this.config.defaultRefAudioPath || 'audio_ref.wav',
      loraAdapter: this.config.irodori.defaultLoraAdapter,
      caption: this.config.irodori.defaultCaption
    }
    const payload = buildIrodoriSpeechRequest('テスト', voice, this.config.irodori, 1.0)
    const baseUrl = this.normalizeBaseUrl(this.config.apiBaseUrl)
    try {
      const audioData = await this.fetchAudio(`${baseUrl}/v1/audio/speech`, payload)
      return {
        success: true,
        message: 'Irodori TTS 服务连接成功',
        details:
          audioData.byteLength > 0
            ? `Irodori API 正常响应，音频大小: ${(audioData.byteLength / 1024).toFixed(1)} KB`
            : 'Irodori API 响应正常（音频数据为空，请检查参考音频路径配置）'
      }
    } catch (error) {
      return {
        success: false,
        message: 'Irodori TTS 服务连接失败',
        details: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private async calculateAudioDuration(audioBuffer: ArrayBuffer): Promise<number> {
    if (audioBuffer.byteLength < 12) {
      return 0
    }

    const view = new DataView(audioBuffer)
    // "RIFF" (0x46464952) + "WAVE" (0x45564157)：按标准 RIFF chunk 遍历，兼容非 44 字节头部
    // （如扩展 fmt chunk、fact/LIST/JUNK/smpl 等附加 chunk）
    if (view.getUint32(0, true) === 0x46464952 && view.getUint32(8, true) === 0x45564157) {
      let offset = 12
      let sampleRate = 0
      let numChannels = 0
      let bitsPerSample = 0
      let headerByteRate = 0
      let dataSize = -1

      while (offset + 8 <= audioBuffer.byteLength) {
        const chunkId = view.getUint32(offset, true)
        const rawChunkSize = view.getUint32(offset + 4, true)
        const payloadOffset = offset + 8
        const availableBytes = audioBuffer.byteLength - payloadOffset

        if (chunkId === 0x20746d66 && availableBytes >= 16 && rawChunkSize >= 16) {
          // "fmt "
          numChannels = view.getUint16(payloadOffset + 2, true)
          sampleRate = view.getUint32(payloadOffset + 4, true)
          headerByteRate = view.getUint32(payloadOffset + 8, true)
          bitsPerSample = view.getUint16(payloadOffset + 14, true)
        } else if (chunkId === 0x61746164) {
          // "data"：流式服务端可能将 data chunk size 写成 0xffffffff 或未回填截断值，需钳制到实际可用字节数
          dataSize =
            rawChunkSize === 0xffffffff || rawChunkSize > availableBytes
              ? availableBytes
              : rawChunkSize
          break
        }

        if (rawChunkSize > availableBytes) {
          break
        }
        // RIFF 子块按 2 字节偶对齐填充
        offset = payloadOffset + rawChunkSize + (rawChunkSize & 1)
      }

      if (dataSize >= 0) {
        const effectiveByteRate =
          sampleRate > 0 && numChannels > 0 && bitsPerSample > 0
            ? sampleRate * numChannels * (bitsPerSample / 8)
            : headerByteRate
        if (effectiveByteRate > 0) {
          return (dataSize / effectiveByteRate) * 1000
        }
      }
    }

    try {
      if (!this.audioContext) {
        this.audioContext = new AudioContext()
      }
      const decoded = await this.audioContext.decodeAudioData(audioBuffer.slice(0))
      return decoded.duration * 1000
    } catch {
      return 0
    }
  }

  async synthesizeBatch(
    dialogues: Dialogue[],
    concurrency: number = 3
  ): Promise<Map<string, TTSResult>> {
    const results = new Map<string, TTSResult>()
    const executing: Set<Promise<void>> = new Set()

    for (let i = 0; i < dialogues.length; i++) {
      const dialogue = dialogues[i]
      const promise = this.synthesizeSpeech(dialogue.text, dialogue.characterName).then(
        (result) => {
          const cacheKey = this.getCacheKey(dialogue.text, dialogue.characterName)
          results.set(cacheKey, result)
        }
      )
      executing.add(promise)
      promise.finally(() => executing.delete(promise))

      if (executing.size >= concurrency) {
        await Promise.race(executing)
      }
    }

    await Promise.all(executing)
    return results
  }

  async testConnection(): Promise<{ success: boolean; message: string; details?: string }> {
    if (this.config.provider === 'irodori') {
      return this.testIrodoriConnection()
    }
    const refAudioPath = this.config.defaultRefAudioPath || 'audio_ref.wav'
    const promptText = this.config.defaultPromptText || '测试'
    const promptLang = this.config.promptLang || 'zh'
    const textLang = this.config.textLang || 'zh'

    const testRequest: TTSRequest = {
      text: '测试',
      text_lang: textLang.toLowerCase(),
      ref_audio_path: refAudioPath,
      aux_ref_audio_paths: [],
      prompt_text: promptText,
      prompt_lang: promptLang.toLowerCase(),
      top_k: this.config.topK,
      top_p: this.config.topP,
      temperature: this.config.temperature,
      text_split_method: 'cut5',
      batch_size: 1,
      batch_threshold: 0.75,
      split_bucket: true,
      speed_factor: this.config.speedFactor,
      fragment_interval: this.config.fragmentInterval,
      seed: -1,
      media_type: this.config.mediaType,
      streaming_mode: false,
      parallel_infer: true,
      repetition_penalty: 1.35
    }

    if (this.config.gptWeightsPath) {
      testRequest.gpt_weights = this.config.gptWeightsPath
    }
    if (this.config.sovitsWeightsPath) {
      testRequest.sovits_weights = this.config.sovitsWeightsPath
    }

    const baseUrl = this.normalizeBaseUrl(this.config.apiBaseUrl)

    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS)

      const response = await fetch(`${baseUrl}/tts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(testRequest),
        signal: controller.signal
      })
      clearTimeout(timeoutId)

      if (response.ok) {
        const audioData = await response.arrayBuffer()
        if (audioData.byteLength > 0) {
          return {
            success: true,
            message: 'TTS服务连接成功',
            details: `GPT-SoVITS API 正常响应，音频大小: ${(audioData.byteLength / 1024).toFixed(1)} KB`
          }
        }
        return {
          success: true,
          message: 'TTS服务连接成功',
          details: 'GPT-SoVITS API 响应正常（音频数据为空，请检查参考音频路径配置）'
        }
      }

      if (response.status === 400) {
        const errorData = await response.json().catch(() => null)
        const errorMsg = errorData?.message || errorData?.Exception || ''
        return {
          success: false,
          message: 'TTS服务参数错误',
          details: `HTTP 400: ${errorMsg || '请检查参考音频路径和提示文本配置是否正确'}`
        }
      }

      return {
        success: false,
        message: `连接异常，HTTP ${response.status}`
      }
    } catch (fetchError) {
      this.logger.warn(
        `Direct fetch failed in test, trying IPC: ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`
      )

      try {
        const ipcResult = await window.electron.ipcRenderer.invoke('electron:tts-fetch', {
          url: `${baseUrl}/tts`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(testRequest)
        })

        if (ipcResult.ok) {
          const audioSize = ipcResult.body?.byteLength ?? 0
          return {
            success: true,
            message: 'TTS服务连接成功',
            details: `GPT-SoVITS API 正常响应（通过IPC代理），音频大小: ${(audioSize / 1024).toFixed(1)} KB`
          }
        }

        if (ipcResult.status === 400) {
          return {
            success: false,
            message: 'TTS服务参数错误',
            details: `HTTP 400: 请检查参考音频路径和提示文本配置是否正确`
          }
        }

        return {
          success: false,
          message: `连接失败，HTTP ${ipcResult.status}`
        }
      } catch (ipcError) {
        return {
          success: false,
          message: `无法连接到TTS服务`,
          details: ipcError instanceof Error ? ipcError.message : String(ipcError)
        }
      }
    }
  }

  getConfig(): TTSConfig {
    return { ...this.config }
  }

  dispose(): void {
    if (this.audioContext) {
      this.audioContext.close().catch((err) => {
        this.logger.warn('AudioContext close error', err instanceof Error ? err.message : err)
      })
      this.audioContext = null
    }
    this.clearCache()
  }
}
