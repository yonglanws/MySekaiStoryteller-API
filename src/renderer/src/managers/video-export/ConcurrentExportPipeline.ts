import { ExportLogger } from './ExportLogger'
import type { TTSManager } from '../TTSManager'
import type { SnippetData } from '../../../../common/types/Story'
import { hasSpeakableSpeechText } from '../../../../common/tts/speechText'
import { isThinkingTalkSnippet } from '../../../../common/official/innerThought'
import {
  buildIrodoriSpeechRequest,
  resolveIrodoriVoice,
  type IrodoriLineOverride,
  type IrodoriVoiceConfig
} from '../../../../common/tts/irodori'

function formatShortRefPath(refPath: string): string {
  const normalized = refPath.trim().replace(/\\/g, '/')
  if (!normalized) return ''
  const parts = normalized.split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : parts[0] || ''
}

function buildTtsTelemetrySummary(
  ttsManager: TTSManager,
  talk: {
    speaker: string
    content: string
    ttsText: string
    emotion: string
    ttsCaption?: string
    ttsSpeed?: number
    ttsSpecialScene?: boolean
    modelId?: number
  },
  lineOverride?: IrodoriLineOverride
): string {
  const emotionLabel = talk.emotion || 'default'
  const ttsConfig = ttsManager.getConfig?.()
  if (ttsConfig?.provider !== 'irodori') {
    const specialPart =
      talk.ttsSpecialScene !== undefined
        ? `, special=${talk.ttsSpecialScene ? 'true' : 'false'}`
        : ''
    const captionRaw = talk.ttsCaption?.replace(/\s+/g, ' ').trim() ?? ''
    const captionPart = captionRaw
      ? `, caption="${captionRaw.length > 48 ? `${captionRaw.slice(0, 48)}…` : captionRaw}"`
      : ''
    return `, emo=${emotionLabel}${specialPart}${captionPart}`
  }

  const charConfig = ttsManager
    .getService?.()
    ?.getCharacterVoice?.(talk.speaker, ttsManager.unitForModelId?.(talk.modelId))
  const base: IrodoriVoiceConfig = {
    refAudioPath: charConfig?.refAudioPath || ttsConfig.defaultRefAudioPath,
    refAudioPaths: charConfig?.refAudioPaths,
    loraAdapter: charConfig?.loraAdapter || ttsConfig.irodori.defaultLoraAdapter,
    caption: charConfig?.caption || charConfig?.promptText || ttsConfig.irodori.defaultCaption,
    speed: charConfig?.speed,
    numSteps: charConfig?.numSteps,
    cfgScaleSpeaker: charConfig?.cfgScaleSpeaker,
    cfgScaleCaption: charConfig?.cfgScaleCaption,
    cfgScaleText: charConfig?.cfgScaleText,
    speakerKvScale: charConfig?.speakerKvScale
  }
  const timbreLockMode = ttsConfig.irodori.timbreLockMode ?? 'normal'
  const voice = resolveIrodoriVoice(base, charConfig?.emotions, talk.emotion, {
    timbreLockMode,
    lineOverride,
    variant: ttsConfig.irodori.variant
  })
  const effectiveOverride: IrodoriLineOverride | undefined =
    lineOverride || talk.emotion
      ? { ...lineOverride, ...(talk.emotion ? { emotion: talk.emotion } : {}) }
      : undefined
  const payload = buildIrodoriSpeechRequest(
    talk.ttsText || talk.content,
    voice,
    ttsConfig.irodori,
    ttsConfig.speedFactor,
    effectiveOverride
  )
  const meta = (payload.irodori ?? {}) as Record<string, unknown>
  const rawRef = String(
    meta.ref_wav ?? (Array.isArray(meta.ref_wavs) ? meta.ref_wavs[0] : '') ?? ''
  )
  const shortRef = formatShortRefPath(rawRef) || 'none'
  const unit = ttsManager.unitForModelId?.(talk.modelId) ?? ''
  const packMatch = /\/PJSK_Extra\/([^/]+)\//.exec(rawRef)
  const packPart = packMatch ? `, pack=${packMatch[1]}` : ''
  const cfgCap = meta.cfg_scale_caption ?? ''
  const cfgSpk = meta.cfg_scale_speaker ?? ''
  const special = talk.ttsSpecialScene ? 'true' : 'false'
  const caption = String(meta.caption ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const captionShort = caption.length > 48 ? `${caption.slice(0, 48)}…` : caption
  return `, emo=${emotionLabel}, ref=${shortRef}, unit=${unit || '-'}${packPart}, cfg_cap=${String(cfgCap)}, cfg_spk=${String(cfgSpk)}, special=${special}${captionShort ? `, caption="${captionShort}"` : ''}`
}

export interface ConcurrentPipelineConfig {
  ttsLookahead: number
  ttsTimeoutMs: number
  targetFps: number
  maxConcurrentTts: number
  /** 等待函数；fast 模式下必须用真实时钟 sleep，否则虚拟时钟会把等待编进视频 */
  waitMs?: (ms: number) => Promise<void>
  /** 真实墙钟 now；fast 模式下 performance.now 是虚拟时间 */
  nowMs?: () => number
  /** 单句 TTS 完成（含成功/失败）后的回调，用于提前异步预解码口型包络等 */
  onTtsReady?: (snippetIndex: number, result: PipelineTTSResult) => void
}

export interface PipelineTTSResult {
  success: boolean
  duration: number
  /** ok / unconfigured_voice / non_verbal_skip / error */
  status?: 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'
  error?: string
}

export interface PipelineMetrics {
  ttsLatenciesMs: number[]
  averageTtsLatencyMs: number
  maxTtsLatencyMs: number
  p95TtsLatencyMs: number
  ttsSuccessCount: number
  ttsFailureCount: number
  ttsTimeoutCount: number
  frameCaptureTimesMs: number[]
  averageFrameTimeMs: number
  droppedFrames: number
  totalFrames: number
  dropRate: number
  pipelineStartTime: number
  pipelineEndTime: number
  totalDurationMs: number
  ttsPipelineDurationMs: number
  renderPipelineDurationMs: number
  overlapDurationMs: number
}

type TTSWaitResolver = () => void

export class ConcurrentExportPipeline {
  private readonly logger: ExportLogger = new ExportLogger('ConcurrentExportPipeline')
  private readonly config: ConcurrentPipelineConfig

  private ttsResults: Map<number, PipelineTTSResult> = new Map()
  private ttsReadyFlags: Map<number, boolean> = new Map()
  private ttsWaitResolvers: Map<number, Set<TTSWaitResolver>> = new Map()

  private isRunning: boolean = false
  private isAborted: boolean = false
  private ttsPipelinePromise: Promise<void> | null = null

  private ttsPipelineStartTime: number = 0
  private ttsPipelineEndTime: number = 0
  private renderPipelineStartTime: number = 0
  private renderPipelineEndTime: number = 0

  /** currentTimeMs 增量游标：Talk 按索引升序处理，无需每条重算全部前序片段 */
  private timeCursorIndex: number = 0
  private timeCursorMs: number = 0

  private metrics: PipelineMetrics

  constructor(config?: Partial<ConcurrentPipelineConfig>) {
    this.config = {
      ttsLookahead: config?.ttsLookahead ?? 3,
      ttsTimeoutMs: config?.ttsTimeoutMs ?? 30000,
      targetFps: config?.targetFps ?? 30,
      maxConcurrentTts: Math.max(1, config?.maxConcurrentTts ?? 3),
      waitMs: config?.waitMs,
      nowMs: config?.nowMs,
      onTtsReady: config?.onTtsReady
    }
    this.metrics = this.createInitialMetrics()
  }

  private createInitialMetrics(): PipelineMetrics {
    return {
      ttsLatenciesMs: [],
      averageTtsLatencyMs: 0,
      maxTtsLatencyMs: 0,
      p95TtsLatencyMs: 0,
      ttsSuccessCount: 0,
      ttsFailureCount: 0,
      ttsTimeoutCount: 0,
      frameCaptureTimesMs: [],
      averageFrameTimeMs: 0,
      droppedFrames: 0,
      totalFrames: 0,
      dropRate: 0,
      pipelineStartTime: 0,
      pipelineEndTime: 0,
      totalDurationMs: 0,
      ttsPipelineDurationMs: 0,
      renderPipelineDurationMs: 0,
      overlapDurationMs: 0
    }
  }

  startTTSPipeline(
    snippets: SnippetData[],
    ttsManager: TTSManager,
    onProgress?: (current: number, total: number, message: string) => void
  ): void {
    this.isRunning = true
    this.isAborted = false
    this.metrics = this.createInitialMetrics()
    this.metrics.pipelineStartTime = this.now()
    this.ttsPipelineStartTime = this.metrics.pipelineStartTime
    this.timeCursorIndex = 0
    this.timeCursorMs = 0

    for (let i = 0; i < snippets.length; i++) {
      if (snippets[i].type === 'Talk') {
        if (isThinkingTalkSnippet(snippets[i])) {
          // 内心独白不合成语音，直接预置 non_verbal_skip 就绪态：调用方立即放行，不触发 TTS 超时或失败计数。
          this.ttsReadyFlags.set(i, true)
          this.ttsResults.set(i, { success: false, duration: 0, status: 'non_verbal_skip' })
        } else {
          this.ttsReadyFlags.set(i, false)
        }
      }
    }

    this.ttsPipelinePromise = this.runTTSPipeline(snippets, ttsManager, onProgress)
    this.logger.info('TTS pipeline started', {
      talkSnippetCount: this.ttsReadyFlags.size,
      lookahead: this.config.ttsLookahead,
      concurrency: this.config.maxConcurrentTts,
      timeout: this.config.ttsTimeoutMs
    })
  }

  private async runTTSPipeline(
    snippets: SnippetData[],
    ttsManager: TTSManager,
    onProgress?: (current: number, total: number, message: string) => void
  ): Promise<void> {
    const talkSnippets: {
      index: number
      speaker: string
      content: string
      ttsText: string
      emotion: string
      ttsCaption?: string
      ttsSpeed?: number
      ttsSpecialScene?: boolean
      modelId?: number
    }[] = []

    for (let i = 0; i < snippets.length; i++) {
      if (snippets[i].type === 'Talk') {
        if (isThinkingTalkSnippet(snippets[i])) continue
        const snippet = snippets[i] as SnippetData & {
          data?: {
            speaker: string
            content: string
            ttsText?: string
            emotion?: string
            ttsCaption?: string
            ttsSpeed?: number
            ttsSpecialScene?: boolean
            modelId?: number
          }
        }
        const data =
          snippet.data ||
          ((snippet as Record<string, unknown>).data as
            | {
                speaker: string
                content: string
                ttsText?: string
                emotion?: string
                ttsCaption?: string
                ttsSpeed?: number
                ttsSpecialScene?: boolean
                modelId?: number
              }
            | undefined)
        talkSnippets.push({
          index: i,
          speaker: data?.speaker || '',
          content: data?.content || '',
          ttsText: data?.ttsText || '',
          emotion: data?.emotion || '',
          ttsCaption: data?.ttsCaption || undefined,
          ttsSpeed: typeof data?.ttsSpeed === 'number' ? data.ttsSpeed : undefined,
          ttsSpecialScene:
            typeof data?.ttsSpecialScene === 'boolean' ? data.ttsSpecialScene : undefined,
          modelId: typeof data?.modelId === 'number' ? data.modelId : undefined
        })
      }
    }

    const total = talkSnippets.length
    let completed = 0
    const synthesizedDurations: Map<number, number> = new Map()
    const provider = ttsManager.getConfig?.()?.provider
    // GPT-SoVITS 服务端权重全局互斥（TtsLeaseManager 串行化），限制为 <=2 流水线预取即可避免无意义连接堆积；
    // IrodoriTTS 等无状态服务按完整 maxConcurrentTts 并发合成。
    const effectiveMaxConcurrency =
      provider === 'gpt-sovits'
        ? Math.min(Math.max(1, this.config.maxConcurrentTts), 2)
        : Math.max(1, this.config.maxConcurrentTts)
    const concurrency = Math.min(effectiveMaxConcurrency, Math.max(1, total))

    this.logger.info(
      `TTS pipeline: ${total} Talk snippets to synthesize (concurrency=${concurrency})`
    )

    let nextTalkPos = 0

    const processOneTalk = async (talk: (typeof talkSnippets)[number]): Promise<void> => {
      if (this.isAborted) return

      // 游标增量推进到当前 Talk：任务按 talk.index 升序领取，同步段保证单调前进
      while (this.timeCursorIndex < talk.index) {
        const snippet = snippets[this.timeCursorIndex]
        const baseDelayMs = Math.max((snippet.delay || 0) * 1000, 200)
        const ttsDurationMs = synthesizedDurations.get(this.timeCursorIndex) ?? 0
        const durationMs =
          ttsDurationMs > 0 ? Math.max(baseDelayMs, ttsDurationMs + 80) : baseDelayMs
        this.timeCursorMs += durationMs
        this.timeCursorIndex++
      }

      ttsManager.setCurrentTime(this.timeCursorMs)

      const startTime = this.now()
      let pipelineResult: PipelineTTSResult = { success: false, duration: 0, status: 'error' }

      try {
        const hasSpeakableTts = hasSpeakableSpeechText(talk.ttsText)
        const hasSpeakableContent = hasSpeakableSpeechText(talk.content)

        if (!hasSpeakableTts && !hasSpeakableContent) {
          this.logger.info(
            `TTS [${talk.index}] "${talk.speaker}": skipped (punctuation-only silent beat)`
          )
          pipelineResult = { success: false, duration: 0, status: 'non_verbal_skip' }
        } else {
          let result: {
            success: boolean
            duration: number
            status?: 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'
            error?: string
          }

          const lineOverride =
            talk.ttsCaption || talk.ttsSpeed !== undefined || talk.ttsSpecialScene !== undefined
              ? {
                  ttsCaption: talk.ttsCaption,
                  ttsSpeed: talk.ttsSpeed,
                  ttsSpecialScene: talk.ttsSpecialScene
                }
              : undefined

          if (hasSpeakableTts) {
            result = await ttsManager.synthesizeWithText(
              talk.ttsText,
              talk.speaker,
              talk.index,
              talk.emotion,
              lineOverride,
              undefined,
              talk.modelId
            )
          } else {
            result = await ttsManager.translateAndSynthesize(
              talk.content,
              talk.speaker,
              talk.index,
              talk.emotion,
              lineOverride,
              talk.modelId
            )
          }

          const latency = this.now() - startTime
          this.metrics.ttsLatenciesMs.push(latency)

          pipelineResult = {
            success: result.success,
            duration: result.duration,
            ...(result.status ? { status: result.status } : {}),
            ...(result.error ? { error: result.error } : {})
          }

          const telemetry = buildTtsTelemetrySummary(ttsManager, talk, lineOverride)
          if (result.success) {
            this.metrics.ttsSuccessCount++
            synthesizedDurations.set(talk.index, result.duration)
            this.logger.info(
              `TTS [${talk.index}] "${talk.speaker}": success, duration=${result.duration}ms, latency=${latency.toFixed(0)}ms${telemetry}`
            )
          } else if (result.status === 'unconfigured_voice') {
            this.logger.info(
              `TTS [${talk.index}] "${talk.speaker}": 无配置音色，按文本估算时长（预期静默）`
            )
          } else if (result.status === 'non_verbal_skip') {
            this.logger.info(`TTS [${talk.index}] "${talk.speaker}": 非语言/纯标点行，跳过合成`)
          } else {
            this.metrics.ttsFailureCount++
            this.logger.warn(
              `TTS [${talk.index}] "${talk.speaker}": failed, latency=${latency.toFixed(0)}ms${telemetry}`
            )
          }
        }
      } catch (error) {
        const latency = this.now() - startTime
        this.metrics.ttsLatenciesMs.push(latency)
        this.metrics.ttsFailureCount++
        pipelineResult = { success: false, duration: 0, status: 'error' }
        this.logger.error(
          `TTS [${talk.index}] exception: ${error instanceof Error ? error.message : String(error)}`
        )
      }

      if (this.isAborted) return

      this.ttsResults.set(talk.index, pipelineResult)
      if (this.config.onTtsReady) {
        try {
          this.config.onTtsReady(talk.index, pipelineResult)
        } catch (cbError) {
          this.logger.warn(`onTtsReady callback failed for snippet ${talk.index}`, cbError)
        }
      }

      this.ttsReadyFlags.set(talk.index, true)
      const resolvers = this.ttsWaitResolvers.get(talk.index)
      if (resolvers) {
        this.ttsWaitResolvers.delete(talk.index)
        for (const resolver of resolvers) {
          resolver()
        }
      }

      completed++
      onProgress?.(completed, total, `正在合成语音 ${completed}/${total}: ${talk.speaker}`)
    }

    if (talkSnippets.length > 0) {
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (!this.isAborted) {
            const idx = nextTalkPos++
            if (idx >= talkSnippets.length) break
            await processOneTalk(talkSnippets[idx])
          }
        })
      )
    }

    if (this.isAborted) {
      this.logger.info('TTS pipeline aborted')
    }

    this.ttsPipelineEndTime = this.now()
    this.logger.info(
      `TTS pipeline completed: ${this.metrics.ttsSuccessCount} succeeded, ${this.metrics.ttsFailureCount} failed, duration=${(this.ttsPipelineEndTime - this.ttsPipelineStartTime).toFixed(0)}ms`
    )
  }

  async waitForTTSReady(snippetIndex: number): Promise<PipelineTTSResult | null> {
    if (!this.ttsReadyFlags.has(snippetIndex)) {
      return null
    }

    if (this.isAborted) {
      return this.ttsResults.get(snippetIndex) ?? { success: false, duration: 0, status: 'error' }
    }

    if (this.ttsReadyFlags.get(snippetIndex)) {
      return this.ttsResults.get(snippetIndex) ?? null
    }

    // 事件驱动：合成完成时 runTTSPipeline 调用 ttsWaitResolvers 里注册的
    // resolver 立即唤醒；支持同 snippetIndex 多并发等待者，且仅在超时路径按低频/可取消定时器兜底。
    return new Promise<PipelineTTSResult | null>((resolve) => {
      const startTime = this.now()
      const maxWaitTime = this.config.ttsTimeoutMs
      let settled = false
      let nativeTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (result: PipelineTTSResult | null): void => {
        if (settled) return
        settled = true
        if (nativeTimer !== null) {
          clearTimeout(nativeTimer)
          nativeTimer = null
        }
        const set = this.ttsWaitResolvers.get(snippetIndex)
        if (set) {
          set.delete(onReady)
          if (set.size === 0) this.ttsWaitResolvers.delete(snippetIndex)
        }
        resolve(result)
      }

      const onReady = (): void => {
        finish(
          this.ttsResults.get(snippetIndex) ?? { success: false, duration: 0, status: 'error' }
        )
      }

      let resolverSet = this.ttsWaitResolvers.get(snippetIndex)
      if (!resolverSet) {
        resolverSet = new Set()
        this.ttsWaitResolvers.set(snippetIndex, resolverSet)
      }
      resolverSet.add(onReady)

      // 注册与合成完成存在竞态：JS 单线程下注册后的同步复检可覆盖
      // 「先置 ready 标志、后找到 resolver」的交替顺序
      if (this.ttsReadyFlags.get(snippetIndex)) {
        onReady()
        return
      }

      const triggerTimeout = (): void => {
        if (settled) return
        if (this.isAborted) {
          finish({ success: false, duration: 0 })
          return
        }
        if (this.ttsReadyFlags.get(snippetIndex)) {
          onReady()
          return
        }
        this.metrics.ttsTimeoutCount++
        this.logger.warn(
          `TTS wait timeout for snippet ${snippetIndex} (${this.config.ttsTimeoutMs}ms)`
        )
        this.ttsReadyFlags.set(snippetIndex, true)
        this.ttsResults.set(snippetIndex, { success: false, duration: 0, status: 'error' })
        finish({ success: false, duration: 0 })
      }

      if (!this.config.waitMs) {
        nativeTimer = setTimeout(triggerTimeout, Math.max(0, maxWaitTime))
        return
      }

      // 低频兜底轮询：fast 模式下 this.wait 走真实时钟（虚拟时钟不会推进它），
      // 覆盖 resolver 丢失/中止/超时三类情况
      void (async () => {
        while (!settled) {
          const remaining = maxWaitTime - (this.now() - startTime)
          if (remaining <= 0) {
            triggerTimeout()
            return
          }
          await this.wait(Math.min(1000, remaining))
          if (settled) return
          if (this.isAborted) {
            finish({ success: false, duration: 0 })
            return
          }
          if (this.ttsReadyFlags.get(snippetIndex)) {
            onReady()
            return
          }
          if (this.now() - startTime >= maxWaitTime) {
            triggerTimeout()
            return
          }
        }
      })()
    })
  }

  private wait(ms: number): Promise<void> {
    if (this.config.waitMs) return this.config.waitMs(ms)
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private now(): number {
    return this.config.nowMs ? this.config.nowMs() : performance.now()
  }

  isTTSReady(snippetIndex: number): boolean {
    return this.ttsReadyFlags.get(snippetIndex) ?? true
  }

  getTTSResult(snippetIndex: number): PipelineTTSResult | null {
    return this.ttsResults.get(snippetIndex) ?? null
  }

  markRenderStart(): void {
    this.renderPipelineStartTime = this.now()
  }

  markRenderEnd(): void {
    this.renderPipelineEndTime = this.now()
  }

  recordFrameCapture(frameTimeMs: number, dropped: boolean): void {
    this.metrics.frameCaptureTimesMs.push(frameTimeMs)
    this.metrics.totalFrames++
    if (dropped) {
      this.metrics.droppedFrames++
    }
  }

  getMetrics(): PipelineMetrics {
    const latencies = this.metrics.ttsLatenciesMs
    const frameTimes = this.metrics.frameCaptureTimesMs

    const sortedLatencies = [...latencies].sort((a, b) => a - b)
    const p95Index = Math.floor(sortedLatencies.length * 0.95)
    const p95 =
      sortedLatencies.length > 0
        ? sortedLatencies[Math.min(p95Index, sortedLatencies.length - 1)]
        : 0

    const ttsDuration = this.ttsPipelineEndTime - this.ttsPipelineStartTime
    const renderDuration = this.renderPipelineEndTime - this.renderPipelineStartTime

    const overlapStart = Math.max(this.ttsPipelineStartTime, this.renderPipelineStartTime)
    const overlapEnd = Math.min(this.ttsPipelineEndTime, this.renderPipelineEndTime)
    const overlap = overlapEnd > overlapStart ? overlapEnd - overlapStart : 0

    const now = this.now()
    return {
      ...this.metrics,
      averageTtsLatencyMs:
        latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0,
      maxTtsLatencyMs: latencies.length > 0 ? Math.max(...latencies) : 0,
      p95TtsLatencyMs: p95,
      averageFrameTimeMs:
        frameTimes.length > 0 ? frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length : 0,
      dropRate:
        this.metrics.totalFrames > 0 ? this.metrics.droppedFrames / this.metrics.totalFrames : 0,
      pipelineEndTime: now,
      totalDurationMs: now - this.metrics.pipelineStartTime,
      ttsPipelineDurationMs: ttsDuration,
      renderPipelineDurationMs: renderDuration,
      overlapDurationMs: overlap
    }
  }

  isPipelineRunning(): boolean {
    return this.isRunning
  }

  abort(): void {
    this.isAborted = true
    this.logger.info('Concurrent pipeline abort requested')

    for (const [index, resolvers] of this.ttsWaitResolvers) {
      this.ttsReadyFlags.set(index, true)
      this.ttsResults.set(index, { success: false, duration: 0, status: 'error' })
      for (const resolver of Array.from(resolvers)) {
        resolver()
      }
    }
    this.ttsWaitResolvers.clear()
  }

  async waitForTTSPipeline(): Promise<void> {
    if (this.ttsPipelinePromise) {
      try {
        await this.ttsPipelinePromise
      } catch (error) {
        this.logger.error('TTS pipeline error during wait', error)
      }
    }
  }

  async dispose(): Promise<void> {
    this.abort()

    if (this.ttsPipelinePromise) {
      try {
        await this.ttsPipelinePromise
      } catch {
        // ignore
      }
    }

    this.ttsResults.clear()
    this.ttsReadyFlags.clear()
    this.ttsWaitResolvers.clear()
    this.ttsPipelinePromise = null
    this.isRunning = false

    this.logger.info('Concurrent pipeline disposed')
  }
}
