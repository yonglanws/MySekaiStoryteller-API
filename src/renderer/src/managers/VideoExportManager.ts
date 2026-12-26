import { App } from '../app/App'
import AnimationManager from './AnimationManager'
import {
  EXPORT_MOTION_LOAD_TIMEOUT_MS,
  isExportMotionLoadPending,
  resetExportMotionLoads,
  waitForExportMotionLoads
} from './video-export/ExportMotionLoadGate'
import { RenderTexture, Ticker } from 'pixi.js'
import {
  ExportLogger,
  ProgressTracker,
  ErrorRecoveryManager,
  ExportError,
  ExportResult,
  AudioMuxer,
  ConcurrentExportPipeline,
  SnippetTimestampRecorder,
  buildExportDiagnostics,
  sanitizeDiagnostics,
  exportLogBus,
  motionTrace,
  exportTraceContext,
  type ExportDiagnostics
} from './video-export'
import { VirtualClockController } from './video-export/VirtualClockController'
import { BgmPlan } from './video-export/BgmPlan'
import { SePlan } from './video-export/SePlan'
import { WebCodecsMp4Encoder, type WebCodecsProbeResult } from './video-export/WebCodecsMp4Encoder'
import { JpegFrameSink } from './video-export/JpegFrameSink'
import { FrameInterpolator, type FrameSnapshot } from './video-export/FrameInterpolator'
import { LipSyncCoordinator, resolveLipSyncScale } from './video-export/LipSyncCoordinator'
import { WebGLValidationProbe } from './video-export/WebGLValidationProbe'
import { applyTalkPatch } from './video-export/talkPatch'
import {
  normalizeExportVideoCodec,
  resolveRemuxCodecPlan,
  type VideoExportOptions
} from './video-export/types'
import type { ExportProgress as ExtendedExportProgress } from './video-export'
import type { SnippetData } from '../../../common/types/Story'
import { snippetHasPreFence } from '../../../common/export/snippetSemantics'
import { bakeStoryPlan } from '../../../common/export/storyPlan'
import type { SnippetTimelineEntry } from './TTSManager'
import { estimateSnippetDuration } from '../utils/TimelineCalculator'
import { calculateTalkDurationMs } from '../utils/TalkTiming'
import {
  FRAME_MS,
  OPENING_COVER_FADE_MS,
  PLAYCORE_WARMUP_FRAMES,
  PLAYED_WAIT_TIME_MS,
  SCENARIO_EXIT_BGM_FADE_MS,
  SILENT_PUNCTUATION_HOLD_MS,
  STORY_FPS,
  TALK_WINDOW_OPEN_CLOSE_MS,
  framesForSeconds,
  framesToMs,
  storyFrameForVideoFrame,
  storyFrameTweenForVideoFrame,
  videoFrameCountForStoryFrames
} from '../../../common/official/timing'
import { hasSpeakableSpeechText } from '../../../common/tts/speechText'
import type { TimelineOptions } from '../utils/TimelineCalculator'
import {
  getLayoutRunningEndMs,
  getMotionSettledEndMs,
  resetStageTiming,
  type ExtendedApp
} from '../snippets/stageTiming'
import { webGLValidator } from '../utils/WebGLContextValidator'
import { frameValidator } from '../utils/FrameContentValidator'
import { resolveBgmUrl } from '../utils/ResourceUrl'

export { VideoExportOptions }
export interface ExportProgress {
  stage: 'initializing' | 'loading' | 'capturing' | 'encoding' | 'saving' | 'complete'
  current: number
  total: number
  message: string
}

type ProgressCallback = (progress: ExportProgress) => void
type InternalProgressCallback = (progress: ExtendedExportProgress) => void

/**
 * 导出停滞守卫：帧泵连续这么久无任何故事步/帧进展就显式失败。
 * 所有已知的无界等待（动作加载、TTS 就绪、阶段信令）都比它短，走到这里
 * 说明出现了未知卡点——宁可让任务失败重试，也不允许永久空转堵死队列。
 */
const EXPORT_STALL_LIMIT_MS = 300_000
/** 单条台词 TTS 就绪等待上限；超时按无语音继续（wav 已生成但页面没收到就绪信号的竞态）。 */
const EXPORT_TTS_READY_TIMEOUT_MS = 120_000
/** 舞台就绪信令上限；超时后放行进入帧泵，由停滞守卫兜底。 */
const EXPORT_STAGE_READY_TIMEOUT_MS = 120_000

interface TalkSnippetLike {
  content: string
  ttsText?: string
  /** 官方正文；打字机按它的长度计时（content 是译文）。 */
  typingText?: string
  /** 官方语音时长（毫秒）：参考实现按官方语音计时，优先于 TTS 音频。 */
  voiceDurationMs?: number
  modelId: number
  motion?: string
  actions?: Array<{ at: number; modelId: number; motion?: string }>
}

export default class VideoExportManager {
  private readonly logger: ExportLogger
  private readonly errorRecovery: ErrorRecoveryManager
  private readonly progressTracker: ProgressTracker
  private readonly lipSync: LipSyncCoordinator
  private readonly validationProbe: WebGLValidationProbe

  private readonly app: App
  private isAborted: boolean = false
  private abortController: AbortController | null = null
  /** Talk 索引 -> 动作收尾帧数（相对 Talk 开始），用于 diagnostics 的逐帧计划。 */
  private talkSettleFramesByIndex = new Map<number, number>()
  /**
   * 导出计划用的角色 shown 状态：按剧本顺序维护，避免 Now 布局片段尚未
   * await 时 `layerModel.isModelShown` 还是旧值（Appear 与 Talk 同帧时尤其明显）。
   */
  private exportModelShown = new Map<number, boolean>()
  private lastWebCodecsProbeConfig: VideoEncoderConfig | null = null
  /** 最近一次导出实际使用的帧通道，用于诊断报告（encoder/convert 字段）。 */
  private lastSinkKind: 'webcodecs' | 'image2pipe' = 'image2pipe'
  private lastEncoderLabel = 'ffmpeg'
  /** 收尾转换由谁完成：browser=WebCodecs 流满足 BT.709/tv 直接 remux；ffmpeg=重编码修正 */
  private lastConvert: 'browser' | 'ffmpeg' = 'ffmpeg'

  /** 按 App 实例隔离的 WebCodecs 探测缓存，避免跨复用页重复 5 帧测速 */
  private static readonly webCodecsProbeCache = new WeakMap<
    object,
    Map<string, WebCodecsProbeResult | null>
  >()

  private rustBackendProbe: Promise<boolean> | null = null
  private rustAudioUnavailable = false

  constructor(app: App) {
    this.app = app
    this.logger = new ExportLogger('VideoExportManager')
    this.errorRecovery = new ErrorRecoveryManager(3)
    this.progressTracker = new ProgressTracker()
    this.lipSync = new LipSyncCoordinator({
      app: this.app,
      logger: this.logger,
      checkAborted: () => this.checkAborted(),
      probeRustBackendAvailable: () => this.probeRustBackendAvailable(),
      bridgeFetchHeaders: (extra) => this.bridgeFetchHeaders(extra),
      onRustAudioUnavailable: () => {
        this.rustAudioUnavailable = true
      }
    })
    this.validationProbe = new WebGLValidationProbe(this.app, this.logger, webGLValidator)
  }

  private isHttpBridgeMode(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof fetch === 'function' &&
      typeof location !== 'undefined' &&
      location.protocol.startsWith('http')
    )
  }

  private bridgeFetchHeaders(extra?: Record<string, string>): Record<string, string> {
    const token =
      typeof location !== 'undefined' ? new URLSearchParams(location.search).get('token') || '' : ''
    return token ? { ...extra, 'x-mss-bridge-token': token } : { ...extra }
  }

  private probeRustBackendAvailable(): Promise<boolean> {
    if (this.rustAudioUnavailable || !this.isHttpBridgeMode()) {
      return Promise.resolve(false)
    }
    if (!this.rustBackendProbe) {
      this.rustBackendProbe = fetch('/bridge/binary-stream-endpoint', {
        headers: this.bridgeFetchHeaders()
      })
        .then(async (res) => {
          if (!res.ok) return false
          const body = (await res.json()) as { ok?: boolean; backend?: string }
          return Boolean(body?.ok && body.backend === 'rust')
        })
        .catch(() => false)
    }
    return this.rustBackendProbe
  }

  private arrayBufferToBase64(buf: ArrayBuffer): string {
    const bytes = new Uint8Array(buf)
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    }
    return btoa(binary)
  }

  public get signal(): AbortSignal | undefined {
    return this.abortController?.signal
  }

  public abort(): void {
    this.isAborted = true
    this.abortController?.abort()
    this.app.currentTalkLipSync = null
    this.logger.info('Export aborted by user')
  }

  private lipScaleForSnippet(snippets: SnippetData[], index: number): number {
    return resolveLipSyncScale(this.app, snippets, index)
  }

  private getOpeningCurtainColor(snippets: SnippetData[]): 'black' | 'white' | null {
    for (const snippet of snippets) {
      if (snippet.type === 'BlackOut' || snippet.type === 'BlackIn') {
        const color = (snippet as { data?: { color?: string } }).data?.color
        return color === 'white' ? 'white' : 'black'
      }
      if (snippet.type === 'LayoutAppear' || snippet.type === 'Talk') return null
    }
    return null
  }

  /**
   * 参考 `motions_settled` 只看 `CurrentDisplayStatus == Appear` 的角色：
   * 已 Clear（shown=false）的角色即使同帧 `set_body` 了也不阻塞 Talk
   * （片尾 HideTalk/BlackOut 前的两句实测被隐藏角色的动作多拖了 97/12 帧）。
   * 这里用布局层的 shown 状态，不用 alpha：Appear 与 Talk 同帧启动时 alpha 还是 0。
   */
  private motionGateCounts(modelId: number): boolean {
    const scripted = this.exportModelShown.get(modelId)
    if (scripted !== undefined) return scripted
    const layer = this.app.layerModel as unknown as {
      isModelShown?: (id: number) => boolean
    }
    return typeof layer?.isModelShown === 'function' ? layer.isModelShown(modelId) : true
  }

  /**
   * 跟随 Talk 同帧注册的 Now 片段（例如 delay=1.75s 的 Motion）会在 Talk 的
   * 语音结束前开始身体动作；官方 `motions_settled` 会等它播完再进入停留。
   * 导出必须在算 Talk 目标时长时预读这些并发动作，否则计划会比参考短。
   *
   * 帧数按参考的方式分段换算：`frames_for(delay)` + `frames_for(clip 秒)`。
   * 合成一段毫秒再 `frames_for` 会少一帧（1s + 2.033s = 61+122 = 183 帧，
   * 而 3.033s 只有 182 帧）。Now 片段与 Talk 在同一帧注册，delay 也各自从
   * 注册帧起算；换成相对 Talk act 的偏移要 `frames_for(现在) − frames_for(Talk delay)`
   * 再相减（Talk delay=2s、Motion delay=6s 时是 361−121=240，不是 frames_for(4s)=241）。
   */
  private concurrentMotionSettleFrames(
    snippets: readonly SnippetData[],
    index: number,
    talkDelayFrames: number,
    windowFrames: number
  ): number {
    if (index < 0 || index >= snippets.length) return 0
    let settleFrames = 0
    const consider = (modelId: number, motion: string | undefined, startFrames: number): void => {
      if (!motion) return
      if (!this.motionGateCounts(modelId)) return
      try {
        const model = this.app.getModelById(modelId)
        if (model.isMotionLooping?.(motion)) return
        const clipMs = model.getMotionDurationMs?.(motion) ?? 0
        if (clipMs > 0) {
          settleFrames = Math.max(settleFrames, startFrames + framesForSeconds(clipMs / 1000))
        }
      } catch {
        /* model not loaded; the gate cannot be planned */
      }
    }
    for (let j = index + 1; j < snippets.length; j++) {
      const next = snippets[j]
      // 遇到 WaitFinished 片段就说明后续动作不会在 Talk 结束前启动。
      if (snippetHasPreFence(next)) break
      const data = ((next as { data?: unknown }).data ?? {}) as {
        modelId?: number
        motion?: string
        duration?: number
        actions?: Array<{ at?: number; modelId?: number; motion?: string }>
      }
      const nextDelayNum = Number(next.delay)
      const nextDelaySec = Number.isFinite(nextDelayNum) && nextDelayNum > 0 ? nextDelayNum : 0
      const delayFrames = framesForSeconds(nextDelaySec)
      const startFrames = Math.max(0, delayFrames - talkDelayFrames)
      if (startFrames > windowFrames + 1) continue
      consider(Number(data.modelId) || -1, data.motion, startFrames)
      const nextDurNum = Number(data.duration)
      const actionWindowFrames = framesForSeconds(
        Number.isFinite(nextDurNum) && nextDurNum > 0 ? nextDurNum : 2
      )
      for (const action of data.actions ?? []) {
        consider(
          Number(action.modelId ?? data.modelId) || -1,
          action.motion,
          startFrames + Math.max(0, Math.round((Number(action.at) || 0) * actionWindowFrames))
        )
      }
    }
    return settleFrames
  }

  /**
   * 计划层用的 `modelId|motion` -> clip 帧数表。计划自己按剧本帧推导 Talk gate，
   * 不再把运行时时间戳（带 1–3 帧启动漂移）回灌进计划。
   */
  private buildMotionClipFrames(snippets: readonly SnippetData[]): Map<string, number> {
    const frames = new Map<string, number>()
    const add = (modelRaw: unknown, motionRaw: unknown): void => {
      const motion = typeof motionRaw === 'string' ? motionRaw.trim() : ''
      if (!motion) return
      const modelId = Number(modelRaw) || -1
      const key = `${modelId}|${motion}`
      if (frames.has(key)) return
      try {
        const model = this.app.getModelById(modelId)
        if (model.isMotionLooping?.(motion)) {
          frames.set(key, 0)
          return
        }
        const clipMs = model.getMotionDurationMs(motion)
        frames.set(key, clipMs > 0 ? framesForSeconds(clipMs / 1000) : 0)
      } catch {
        frames.set(key, 0)
      }
    }
    for (const snippet of snippets) {
      const data = ((snippet as { data?: unknown }).data ?? {}) as {
        modelId?: number
        motion?: string
        actions?: Array<{ modelId?: number; motion?: string }>
      }
      add(data.modelId, data.motion)
      for (const action of data.actions ?? []) {
        add(action.modelId ?? data.modelId, action.motion)
      }
    }
    return frames
  }

  /**
   * 本句 Talk 自己的动作（顶层 motion 与 actions）的收尾帧数（相对 act）。
   *
   * 官方 `talk_start` 在同帧 `set_body`，`motions_settled` 会一直等到该 clip 结束；
   * 计划与运行时都要算进来，否则会把动作提前掐断（snippets[19] 的 215ms 打断就是
   * 这类）。这里不看当前 alpha/visible：Appear 与 Talk 同帧启动时角色还没淡入，
   * 但 `set_body` 已经生效。
   */
  private talkOwnMotionSettleFrames(talk: TalkSnippetLike, baseDurationMs = 0): number {
    const cues: Array<{ at: number; modelId: number; motion?: string }> = []
    if (talk.motion) cues.push({ at: 0, modelId: talk.modelId, motion: talk.motion })
    for (const action of talk.actions ?? []) {
      if (action.motion) cues.push(action)
    }
    let settleFrames = 0
    for (const cue of cues) {
      if (!cue.motion) continue
      if (!this.motionGateCounts(cue.modelId)) continue
      try {
        const model = this.app.getModelById(cue.modelId)
        if (model.isMotionLooping?.(cue.motion)) continue
        const clipMs = model.getMotionDurationMs(cue.motion)
        if (clipMs > 0) {
          const startFrames = cue.at > 0 ? framesForSeconds((cue.at * baseDurationMs) / 1000) : 0
          settleFrames = Math.max(settleFrames, startFrames + framesForSeconds(clipMs / 1000))
        }
      } catch {
        /* model not loaded; the gate cannot be planned */
      }
    }
    return settleFrames
  }

  private talkDurationWithMotionGate(
    talk: TalkSnippetLike,
    ttsDurationMs: number,
    windowOpenMs = 0,
    snippetIndex = -1,
    layoutRunningMs = 0,
    existingMotionSettleMs = 0,
    silentHoldMs?: number,
    talkDelayMs = 0
  ): number {
    const officialVoiceMs =
      typeof talk.voiceDurationMs === 'number' &&
      Number.isFinite(talk.voiceDurationMs) &&
      talk.voiceDurationMs > 0
        ? talk.voiceDurationMs
        : 0
    const timingVoiceMs = officialVoiceMs > 0 ? officialVoiceMs : ttsDurationMs
    const existingSettleFrames =
      existingMotionSettleMs > 0 ? framesForSeconds(existingMotionSettleMs / 1000) : 0
    const base = calculateTalkDurationMs(talk.content, timingVoiceMs, talk.ttsText, {
      voiceDurationMs: officialVoiceMs,
      typingText: talk.typingText,
      windowOpenMs,
      layoutRunningMs,
      motionSettleFrames: existingSettleFrames,
      silentHoldMs
    })
    let settleFrames = Math.max(existingSettleFrames, this.talkOwnMotionSettleFrames(talk, base))
    const snippets = this.app.storyManager?.snippets ?? []
    const talkDelayFrames = framesForSeconds(talkDelayMs / 1000)
    let duration = base
    // 最多两轮：第一轮找到语音窗内启动的并发动作，第二轮把因动作延长后
    // 才落入窗口的后续动作也算进去。
    for (let pass = 0; pass < 2; pass++) {
      const concurrentFrames = this.concurrentMotionSettleFrames(
        snippets,
        snippetIndex,
        talkDelayFrames,
        framesForSeconds(duration / 1000)
      )
      if (concurrentFrames <= settleFrames) break
      settleFrames = concurrentFrames
      duration = calculateTalkDurationMs(talk.content, timingVoiceMs, talk.ttsText, {
        voiceDurationMs: officialVoiceMs,
        typingText: talk.typingText,
        motionSettleFrames: settleFrames,
        layoutRunningMs,
        windowOpenMs,
        silentHoldMs
      })
    }
    if (settleFrames > 0 && snippetIndex >= 0) {
      this.talkSettleFramesByIndex.set(snippetIndex, settleFrames)
    }
    return settleFrames > 0 || layoutRunningMs > 0
      ? calculateTalkDurationMs(talk.content, timingVoiceMs, talk.ttsText, {
          voiceDurationMs: officialVoiceMs,
          typingText: talk.typingText,
          motionSettleFrames: settleFrames,
          layoutRunningMs,
          windowOpenMs,
          silentHoldMs
        })
      : base
  }

  /**
   * 首个 Talk（或真正关闭后第一句）需要 0.2s 打开对话框。
   * `closeWindowOnFinish` 是台词结束后 0.2s 才关窗；下一句若在这之前开始，
   * 窗口仍按打开处理（参考 `end_talk` → `window_closes_at`）。
   */
  private talkWindowOpenMs(
    snippets: SnippetData[],
    index: number,
    timeline?: SnippetTimelineEntry[]
  ): number {
    let open = false
    let closesAtMs: number | null = null
    for (let i = 0; i <= index; i++) {
      const snippet = snippets[i]
      const entry = timeline?.[i]
      const startMs = entry?.startTimeMs ?? 0
      if (closesAtMs !== null && closesAtMs <= startMs) {
        open = false
        closesAtMs = null
      }
      if (snippet.type === 'Talk') {
        if (!open) {
          if (i === index) return TALK_WINDOW_OPEN_CLOSE_MS
          open = true
        }
        if (snippet.data.closeWindowOnFinish) {
          if (entry) {
            closesAtMs = entry.endTimeMs + TALK_WINDOW_OPEN_CLOSE_MS
          } else {
            open = false
          }
        }
      } else if (snippet.type === 'HideTalk') {
        open = false
        closesAtMs = null
      }
    }
    return 0
  }

  private resetState(): void {
    this.isAborted = false
    this.abortController = new AbortController()
    this.errorRecovery.reset()
    // 每次导出都从空日志/动作追踪开始；落盘时才能按本次导出复原。
    exportLogBus.reset()
    motionTrace.reset()
    exportTraceContext.reset()
    this.talkSettleFramesByIndex.clear()
    this.exportModelShown.clear()
    this.lipSync.reset()
    resetStageTiming(this.app)
    this.app.snippetStrategyManager?.resetBackgroundSnippets?.()
  }

  private attachDiagnostics(
    result: ExportResult,
    snippets: SnippetData[],
    timeline: SnippetTimelineEntry[],
    timestampRecorder: SnippetTimestampRecorder,
    ttsResults: Map<number, { durationMs: number; characterName: string; text: string }>,
    mode: string,
    options: VideoExportOptions,
    ttsEnabled: boolean,
    ttsOutcomes?: ReadonlyMap<
      number,
      { status?: 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'; error?: string }
    >,
    configuredVoices?: ReadonlyArray<string>
  ): ExportResult {
    const story = this.app.storyManager?.storyData
    const diagnostics: ExportDiagnostics = buildExportDiagnostics({
      snippets,
      timeline,
      timestamps: timestampRecorder,
      ttsResults,
      motion: motionTrace.snapshot(),
      logs: exportLogBus.snapshot(),
      exportMeta: {
        mode,
        width: options.width,
        height: options.height,
        fps: options.fps,
        // fast 模式按 fastFps 编码，与 options.fps 不同；诊断里的帧映射要写真实编码帧率。
        videoFps:
          mode === 'fast' ? Math.max(1, Math.min(options.fastFps ?? 30, options.fps)) : options.fps,
        frameCount: result.frameCount,
        // result.duration 是导出墙钟耗时；报告要的是成片时长。
        durationMs:
          result.timings?.videoDurationMs ??
          Math.round((result.frameCount / Math.max(1, options.fps)) * 1000),
        ...(result.outputSize !== undefined ? { outputSize: result.outputSize } : {}),
        ...(result.timings ? { timings: result.timings } : {}),
        encoder: this.lastEncoderLabel,
        segments: 1,
        convert: this.lastConvert,
        // 所有收尾路径都经过 BT.709/tv 滤镜或重编码；copy 分支只在源流本身已合规时使用
        color: 'bt709/tv'
      },
      provider: this.app.ttsManager?.getConfig().provider,
      ttsEnabled,
      ...(ttsOutcomes ? { ttsOutcomes } : {}),
      ...(configuredVoices
        ? { configuredVoices }
        : this.app.ttsManager?.getConfiguredCharacterNames
          ? { configuredVoices: this.app.ttsManager.getConfiguredCharacterNames() }
          : {}),
      storyCounts: story ? { models: story.models.length, images: story.images.length } : undefined,
      // 诊断沿用毫秒口径；内部计划用帧数（分段 frames_for 相加）。
      motionSettleMs: new Map(
        [...this.talkSettleFramesByIndex].map(([index, frames]) => [index, framesToMs(frames)])
      ),
      motionClipFrames: this.buildMotionClipFrames(snippets)
    })
    // 日志 data 里可能有 Map/Error/循环引用；必须在通过 WebSocket 回传宿主前拍平。
    result.diagnostics = sanitizeDiagnostics(diagnostics)
    this.logger.info('Export diagnostics attached', {
      snippets: diagnostics.summary.snippets,
      talks: diagnostics.summary.talks,
      anomalies: diagnostics.summary.anomalies,
      motionEvents: diagnostics.summary.motionEvents,
      logEntries: diagnostics.summary.logEntries
    })
    return result
  }

  private checkAborted(): void {
    if (this.isAborted) {
      throw ExportError.cancelled()
    }
  }

  private async yieldToBrowser(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
  }

  private createProgressAdapter(onProgress?: ProgressCallback): InternalProgressCallback {
    return (progress: ExtendedExportProgress) => {
      if (onProgress) {
        onProgress({
          stage: progress.stage as ExportProgress['stage'],
          current: progress.current,
          total: progress.total,
          message: progress.message
        })
      }
    }
  }

  async exportVideo(
    options: VideoExportOptions,
    onProgress?: ProgressCallback
  ): Promise<ExportResult> {
    this.resetState()

    const progressCallback = this.createProgressAdapter(onProgress)
    const isApiMode = options.apiMode === true

    try {
      this.logger.info('Starting video export', { ...options, apiMode: isApiMode })

      this.progressTracker.start()
      this.app.exporting = true

      await this.initializeExport(options, progressCallback)
      this.checkAborted()

      if (
        options.exportMode === 'record' ||
        options.exportMode === 'stream' ||
        options.exportMode === 'frames'
      ) {
        this.logger.warn(
          `exportMode="${options.exportMode}" is deprecated and will be removed; delegating to "fast"`
        )
      }

      return await this.exportVideoFast({ ...options, exportMode: 'fast' }, progressCallback)
    } catch (error) {
      return await this.handleExportError(error)
    } finally {
      this.cleanup()
    }
  }

  /** best-effort 删除导出临时文件/目录（不存在时静默） */
  private async removeTempPaths(paths: Array<string | null | undefined>): Promise<void> {
    for (const target of paths) {
      if (!target) continue
      try {
        await window.electron.ipcRenderer.invoke('electron:delete-temp-file', {
          filePath: target
        })
      } catch (error) {
        this.logger.warn(`Failed to remove temp path: ${target}`, error)
      }
    }
  }

  /**
   * fast 模式页内编码路径选择（含硬件探测与 5 帧测速）：
   * - 'frames'：直接走 JPEG 帧序列（image2pipe）
   * - 'webcodecs'：尽量走 WebCodecs
   * - 'auto'：拒绝软件 WebGL / Linux+NVIDIA 等软编路径，校验 prefer-hardware 并做 5 帧 <=150ms 测速；
   *           慢路径自动回落 image2pipe。结果按 app 实例缓存避免复用 worker 重复测速。
   */
  private async resolveFastUseWebCodecs(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    fps: number,
    bitrate: number,
    choice: 'auto' | 'webcodecs' | 'frames',
    gpuRenderer: 'auto' | 'nvidia' | 'amd' | 'intel' | 'cpu' = 'auto',
    codec: 'h264' | 'hevc' = 'h264'
  ): Promise<boolean> {
    this.lastWebCodecsProbeConfig = null
    if (choice === 'frames') return false
    if (typeof WebCodecsMp4Encoder?.probeConfig !== 'function') return false

    const cacheKey = `${width}x${height}@${fps}:${bitrate}:${choice}:${gpuRenderer}:${codec}`
    let appCache = VideoExportManager.webCodecsProbeCache.get(this.app)
    if (appCache?.has(cacheKey)) {
      const cached = appCache.get(cacheKey) ?? null
      this.lastWebCodecsProbeConfig = cached?.config ?? null
      return cached !== null
    }

    const probe = await WebCodecsMp4Encoder.probeConfig({
      width,
      height,
      fps,
      bitrate,
      codec,
      mode: choice,
      canvas,
      gpuRenderer,
      benchmark: choice === 'auto'
    })

    if (!appCache) {
      appCache = new Map()
      VideoExportManager.webCodecsProbeCache.set(this.app, appCache)
    }
    appCache.set(cacheKey, probe)

    if (!probe) {
      this.logger.info(
        `Fast export: WebCodecs probe fell back to image2pipe (choice=${choice}, gpu=${gpuRenderer})`
      )
      return false
    }

    this.lastWebCodecsProbeConfig = probe.config
    if (probe.elapsedMs > 0) {
      this.logger.info(
        `Fast export: WebCodecs ready (${probe.config.codec}, ${probe.elapsedMs.toFixed(1)}ms for 5 frames, gl=${probe.glRenderer || 'unknown'})`
      )
    }
    return true
  }

  /**
   * fast 导出模式：虚拟时钟逐帧渲染 + 页内 WebCodecs 直编（回退 image2pipe）。
   */
  private async exportVideoFast(
    options: VideoExportOptions,
    onProgressOrUnused?: InternalProgressCallback | unknown,
    _unusedExportStatus?: unknown,
    legacyOnProgress?: InternalProgressCallback
  ): Promise<ExportResult> {
    const onProgress: InternalProgressCallback =
      typeof onProgressOrUnused === 'function'
        ? (onProgressOrUnused as InternalProgressCallback)
        : typeof legacyOnProgress === 'function'
          ? legacyOnProgress
          : () => undefined
    const { canvas, snippets } = await this.prepareStreamRecording(options, onProgress)
    this.checkAborted()

    const fps = options.fps
    const outW = options.width
    const outH = options.height
    const bitrate = options.exportBitrate ?? 3_200_000
    // 编码帧率独立于时间轴：动画仍按 options.fps 的虚拟时间推进，
    // 但每帧 GPU 读回很贵。用 video.fastFps（默认 30）封顶，时长不变。
    const fastFpsCap = Math.max(1, Math.min(options.fastFps ?? 30, fps))
    const encodeFps = options.segmentRange?.encodeFps ?? fastFpsCap
    const frameMs = 1000 / encodeFps
    const segmentPrepareOnly = options.segmentPrepareOnly === true
    const segmentRange = options.segmentRange
    const isSegmentWorker = Boolean(segmentRange)
    const startFrame = segmentRange ? segmentRange.startFrame : 0
    const endFrame = segmentRange ? segmentRange.endFrame : -1
    const precomputedTts = segmentRange?.precomputedTts
    const sharedWriteId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const preparedTtsWavs: Record<number, { filePath: string; durationMs: number }> = {}
    const sharedTtsUploadTasks: Array<Promise<void>> = []
    const bridgeToken =
      typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? new URLSearchParams(window.location.search).get('token')
        : null
    const readBridgeTempFile = async (filePath: string): Promise<ArrayBuffer> => {
      const url =
        `/bridge/temp-file?path=${encodeURIComponent(filePath)}` +
        (bridgeToken ? `&token=${encodeURIComponent(bridgeToken)}` : '')
      const res = await fetch(url)
      if (!res.ok) {
        throw new Error(`Failed to fetch precomputed TTS file: HTTP ${res.status}`)
      }
      return res.arrayBuffer()
    }

    this.logger.info('Starting fast export (virtual clock)', {
      fps,
      encodeFps,
      width: outW,
      height: outH,
      bitrate,
      snippetCount: snippets.length
    })

    let ttsEnabled = this.app.ttsManager?.isTTSEnabled() ?? false
    if (ttsEnabled) {
      this.logger.info('Checking TTS service availability...')
      const available = await this.app.ttsManager!.checkTTSAvailability()
      if (!available) {
        this.logger.warn('TTS service not available. Disabling TTS for this export.')
        ttsEnabled = false
      }
    }

    const bgmConfig = this.app.ttsManager?.getBGMConfig()
    const bgmEnabled = bgmConfig?.enabled ?? false
    const bgmPlan = new BgmPlan(snippets)
    const sePlan = new SePlan(snippets)
    const audioMuxer = new AudioMuxer()
    const useGlobalBgm = bgmEnabled && !bgmPlan.hasStoryFiles

    const ttsAudioResults = new Map<
      number,
      {
        audioBuffer: ArrayBuffer
        pcmData?: { channel0: Float32Array; channel1: Float32Array; sampleRate: number }
        durationMs: number
        characterName: string
        text: string
        preDecoded: boolean
      }
    >()

    const timelineOptions: TimelineOptions = { exportFps: encodeFps, ttsEnabled }
    const timeline: SnippetTimelineEntry[] = (
      this.app.ttsManager.buildTimelineWithoutTTS as (
        s: SnippetData[],
        o?: TimelineOptions
      ) => SnippetTimelineEntry[]
    )(snippets, timelineOptions)
    this.app.ttsManager.setTimeline(timeline)
    // 以确定性帧计划预排 Talk 时长与整条时间线：运行时的 stageTiming settle 会带
    // 1–3 帧启动漂移，逐句累积后成片 act 会偏离计划（实测片尾早 68 帧）。
    // plan 帧号含 PlayCore 前 10 帧，时间线的 0 对应故事帧 10。
    const plannedTalkDurationMs = new Map<number, number>()
    const plannedEntries = bakeStoryPlan(snippets, timeline, {
      motionClipFrames: this.buildMotionClipFrames(snippets),
      exportFps: encodeFps,
      ttsEnabled
    }).entries
    for (const entry of plannedEntries) {
      if (entry.type === 'Talk') {
        plannedTalkDurationMs.set(entry.index, framesToMs(entry.durationFrames))
      }
      const t = timeline[entry.index]
      if (!t) continue
      const startMs = Math.max(0, (entry.startFrame - PLAYCORE_WARMUP_FRAMES) * (1000 / STORY_FPS))
      const delayStartMs = Math.max(
        0,
        (entry.delayStartFrame - PLAYCORE_WARMUP_FRAMES) * (1000 / STORY_FPS)
      )
      const durationMs = entry.durationFrames * (1000 / STORY_FPS)
      if (t.delayStartTimeMs !== undefined) t.delayStartTimeMs = delayStartMs
      t.startTimeMs = startMs
      t.durationMs = durationMs
      t.endTimeMs = startMs + durationMs
    }

    const virtualClock = new VirtualClockController()
    const timestampRecorder = new SnippetTimestampRecorder()
    const configuredTtsTimeoutMs = this.app.ttsManager?.getConfig?.().timeoutMs ?? 120_000
    const concurrentPipeline = new ConcurrentExportPipeline({
      ttsLookahead: 4,
      ttsTimeoutMs: Math.max(30_000, configuredTtsTimeoutMs),
      targetFps: fps,
      maxConcurrentTts: 4,
      waitMs: (ms) => virtualClock.realSleep(ms),
      nowMs: () => virtualClock.realTimeMs(),
      onTtsReady: ttsEnabled
        ? (snippetIndex, res) => {
            if (res.success && res.duration > 0) {
              const buf = this.app.ttsManager?.getAudioBufferForSnippet(snippetIndex)
              if (buf) {
                this.lipSync.predecode(
                  snippetIndex,
                  buf,
                  this.lipScaleForSnippet(snippets, snippetIndex)
                )
                if (segmentPrepareOnly && options.segmentSharedDir) {
                  const wavPath = `${options.segmentSharedDir}/tts-${snippetIndex}-${sharedWriteId}.wav`
                  const upload = window.electron.ipcRenderer
                    .invoke('electron:append-to-file', {
                      filePath: wavPath,
                      data: new Uint8Array(buf)
                    })
                    .then(() => {
                      preparedTtsWavs[snippetIndex] = {
                        filePath: wavPath,
                        durationMs: res.duration
                      }
                    })
                  sharedTtsUploadTasks.push(upload)
                }
              }
            }
          }
        : undefined
    })

    const serialTts = (options.ttsMode ?? 'concurrent') === 'serial'
    if (ttsEnabled && !isSegmentWorker) {
      this.logger.info(
        serialTts
          ? 'Serial mode: Synthesizing all TTS before fast rendering'
          : 'Concurrent mode: Starting TTS pipeline (maxConcurrentTts=4) alongside rendering'
      )
      // 尽早启动 TTS 管线，使其网络合成与 BGM/SE 加载、WebCodecs 探测完全重叠
      concurrentPipeline.startTTSPipeline(
        snippets,
        this.app.ttsManager,
        (current, total, message) => {
          this.logger.info(`[TTS Pipeline] ${current}/${total}: ${message}`)
        }
      )
    }

    const [useWebCodecs, rustAudioProbe] = await Promise.all([
      segmentPrepareOnly
        ? Promise.resolve(false)
        : this.resolveFastUseWebCodecs(
            canvas,
            outW,
            outH,
            encodeFps,
            bitrate,
            options.exportFastEncoder ?? 'auto',
            options.gpuRenderer ?? 'auto',
            normalizeExportVideoCodec(options.codec) ?? 'h264'
          ),
      isSegmentWorker ? Promise.resolve(false) : this.probeRustBackendAvailable()
    ])
    this.checkAborted()

    const useRustAudio = rustAudioProbe
    const loadFallbackJsAudio = async (): Promise<AudioBuffer | null> => {
      await Promise.all([
        bgmEnabled && bgmPlan.hasStoryFiles ? bgmPlan.load(audioMuxer) : Promise.resolve(),
        sePlan.hasChanges ? sePlan.load(audioMuxer) : Promise.resolve()
      ])
      if (bgmEnabled && bgmConfig) {
        audioMuxer.setBGMConfig(bgmConfig)
        if (useGlobalBgm && bgmConfig.path) {
          try {
            return await audioMuxer.loadBGMBuffer(resolveBgmUrl(bgmConfig.path))
          } catch (error) {
            this.logger.warn(`Failed to load BGM: ${error}`)
          }
        }
      }
      return null
    }
    let bgmBuffer: AudioBuffer | null =
      isSegmentWorker || useRustAudio ? null : await loadFallbackJsAudio()
    this.checkAborted()

    const bgmActive =
      bgmEnabled &&
      (useRustAudio
        ? bgmPlan.hasStoryFiles || Boolean(bgmConfig?.path)
        : bgmPlan.hasLoadedFiles || bgmBuffer !== null)

    let ttsSetupMs = 0
    if (ttsEnabled && !isSegmentWorker && serialTts) {
      const serialTtsStart = virtualClock.realTimeMs()
      onProgress({
        stage: 'loading',
        current: 0,
        total: 1,
        message: '正在合成语音…',
        percentage: 20
      })
      await concurrentPipeline.waitForTTSPipeline()
      this.checkAborted()
      for (let idx = 0; idx < snippets.length; idx++) {
        if (snippets[idx].type !== 'Talk') continue
        const res = await concurrentPipeline.waitForTTSReady(idx)
        if (res?.success && res.duration > 0) {
          const buf = this.app.ttsManager.getAudioBufferForSnippet(idx)
          if (buf) this.lipSync.predecode(idx, buf, this.lipScaleForSnippet(snippets, idx))
        }
      }
      await this.lipSync.waitPending()
      ttsSetupMs = virtualClock.realTimeMs() - serialTtsStart
    }

    // sink 由 createSink 异步创建；放进对象属性可避免 TS 控制流把裸 let
    // 收窄成 never（异步赋值不参与收窄）。
    const sinks: {
      encoder: WebCodecsMp4Encoder | null
      jpegSink: JpegFrameSink | null
      framesDir: string | null
      tempBaseDir: string | null
      audioFilePath: string | null
      pipeTempDir: string | null
      sceneRT: RenderTexture | null
      sharedGl: WebGL2RenderingContext | null
      contextUid: number
    } = {
      encoder: null,
      jpegSink: null,
      framesDir: null,
      tempBaseDir: null,
      audioFilePath: null,
      pipeTempDir: null,
      sceneRT: null,
      sharedGl: null,
      contextUid: -1
    }

    const createJpegSink = async (): Promise<void> => {
      const jpegSink = new JpegFrameSink({
        width: outW,
        height: outH,
        quality: Math.max(this.getJpegQuality(options.quality), 0.92),
        fps: encodeFps,
        crf: options.apiCrf ?? options.crf ?? 23
      })
      const pixiRenderer = this.app.pixiApplication.renderer as unknown as {
        gl?: unknown
        CONTEXT_UID?: number
        render?: (
          displayObject: unknown,
          options?: { renderTexture?: RenderTexture; clear?: boolean }
        ) => void
      }
      const screen = this.app.pixiApplication.screen
      const aspectMatches =
        screen &&
        screen.width > 0 &&
        screen.height > 0 &&
        Math.abs(screen.width / screen.height - outW / outH) < 0.01
      const canShareGl =
        aspectMatches &&
        typeof WebGL2RenderingContext !== 'undefined' &&
        pixiRenderer?.gl instanceof WebGL2RenderingContext &&
        typeof pixiRenderer.render === 'function' &&
        typeof pixiRenderer.CONTEXT_UID === 'number'
      const sharedGl = canShareGl ? (pixiRenderer.gl as WebGL2RenderingContext) : null
      await jpegSink.initialize(canvas, sharedGl)
      sinks.jpegSink = jpegSink
      sinks.framesDir = jpegSink.framesDirectory || null
      if (jpegSink.isSharedContext && sharedGl && screen) {
        sinks.sharedGl = sharedGl
        sinks.contextUid = pixiRenderer.CONTEXT_UID!
        sinks.sceneRT = RenderTexture.create({
          width: screen.width,
          height: screen.height,
          resolution: outW / screen.width
        })
        this.logger.info(
          `Fast export: same-context RenderTexture active (${outW}x${outH}, fmt=${jpegSink.rawPixelFormat})`
        )
      }
    }

    const createSink = async (): Promise<void> => {
      if (segmentPrepareOnly) return
      if (sinks.encoder || sinks.jpegSink) return
      const encoderChoice = options.exportFastEncoder ?? 'auto'
      if (useWebCodecs) {
        let videoFilePath: string
        if (isSegmentWorker && segmentRange) {
          videoFilePath = `${segmentRange.outputPath}.raw.mp4`
        } else {
          const tempDir = await window.electron.ipcRenderer.invoke('electron:get-temp-base-dir')
          sinks.tempBaseDir = tempDir
          const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          videoFilePath = `${tempDir}/mss-fast-${uniqueSuffix}.mp4`
        }
        const encoder = new WebCodecsMp4Encoder({
          width: outW,
          height: outH,
          fps: encodeFps,
          bitrate,
          encoderConfig: this.lastWebCodecsProbeConfig,
          useGpuYuvReadback: true
        })
        try {
          await encoder.initialize(videoFilePath)
          sinks.encoder = encoder
          this.logger.info(`Fast export: WebCodecs MP4 → ${videoFilePath}`)
          return
        } catch (initErr) {
          encoder.dispose()
          if (encoderChoice === 'webcodecs') {
            throw initErr
          }
          this.logger.warn(
            'WebCodecs runtime initialization failed, falling back to JPEG pipe:',
            initErr
          )
        }
      }
      await createJpegSink()
    }

    await createSink()
    this.lastSinkKind = sinks.encoder ? 'webcodecs' : 'image2pipe'
    this.lastEncoderLabel = sinks.encoder
      ? sinks.encoder.encoderCodecKind === 'hevc'
        ? 'webcodecs-hevc'
        : 'webcodecs-h264'
      : 'ffmpeg'
    this.lastConvert = 'ffmpeg'

    const realStart = virtualClock.realTimeMs()

    // fast 模式每帧只渲染一次：停掉应用私有 ticker，由帧泵在故事步推进后显式 render；
    // Ticker.shared 在导出期间不启动（VirtualClockController 会 autoStart=false + stop），
    // 每个 1/60 故事步由帧泵显式 update 一次，不再由 16ms rAF 驱动。
    this.app.pixiApplication.ticker.stop()
    this.logger.info('Fast export: app render ticker stopped, rendering once per frame')

    AnimationManager.exportTargetFPS = STORY_FPS
    AnimationManager.exportEncodeFPS = encodeFps
    const prevTickerMaxFps = Ticker.shared.maxFPS
    Ticker.shared.maxFPS = 0
    // 测试里的 AnimationManager 可能被替换成精简 mock；导出步进接口允许缺席
    const animationSteps = AnimationManager as unknown as {
      dispatchExportStep?: (ticker: Ticker) => void
      resetExportStepHandlers?: () => void
      setExportStepDriver?: (active: boolean) => void
      exportStepHandlers?: Set<unknown>
    }
    animationSteps.setExportStepDriver?.(true)
    // 非整除帧率（24/25fps）的连续量插值；30/60fps 余量为 0，不参与任何绘制覆盖
    const frameInterpolator = new FrameInterpolator(this.app, this.logger)

    virtualClock.install()
    // 成片帧 n 对应故事帧 n（sse-export `Clock::base`：`table.frames[n*60/fps]`）。
    // PlayCore 前 10 个故事帧（first_frame=10）也是成片的一部分：参考导出默认
    // `--from 0`，前 10 帧只有开场黑幕/空舞台。`virtualRenderStartMs` 是成片帧 0，
    // `timelineStartMs` 是 TimelineCalculator 的 0（故事帧 10），两者相差预热帧。
    const virtualRenderStartMs = virtualClock.now()
    const timelineStartMs = virtualRenderStartMs + PLAYCORE_WARMUP_FRAMES * (1000 / STORY_FPS)

    // 分段计时（真实墙钟；虚拟时钟下 performance.now 是虚拟时间）
    let pumpMs = 0
    let tickMs = 0
    let renderMs = 0
    let snapshotMs = 0
    let ttsWaitMs = 0
    let encodeMs = 0
    let audioMs = 0
    let invokeMs = 0

    let pumpPaused = false
    let pumpDone = false
    let pumpResumeResolve: (() => void) | null = null
    // 片段循环每次 await 都会把控制权交回帧泵。准备阶段每帧都让出宏任务，
    // 帧泵会在片段还没记下起点时把虚拟时钟往前推，音轨就按这个晚了的起点放，
    // 画面仍按计划帧截。只有片段循环自己在跑时才允许推进。
    let snippetDrivesClock = false
    // 渲染池会复用页面：上一单取消/异常遗留的悬挂加载计数不能污染本轮帧泵，
    // 否则本单会在第一帧前就永远等一个永远不会归零的动作加载。
    resetExportMotionLoads()
    this.logger.info('msst-clock-gate installed')
    const setPumpPaused = (paused: boolean): void => {
      pumpPaused = paused
      if (!paused && pumpResumeResolve) {
        const wake = pumpResumeResolve
        pumpResumeResolve = null
        wake()
      }
    }
    const waitPumpResumed = (): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if ((!pumpPaused && snippetDrivesClock) || pumpDone || this.isAborted) {
          resolve()
          return
        }
        // 片段循环若在放行前挂死（任何未覆盖的 await），泵不能无限等：
        // 到点以明确错误中止导出，避免整单永久空转。
        const timer = setTimeout(() => {
          pumpResumeResolve = null
          reject(
            new Error(
              `[Export] 帧泵等待片段循环放行超过 ${EXPORT_STALL_LIMIT_MS / 1000}s——导出已中止，请重试`
            )
          )
        }, EXPORT_STALL_LIMIT_MS)
        pumpResumeResolve = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    // 片段循环在 await 之前把时钟交给帧泵，await 回来后立刻收回。
    // 两次调用之间帧泵只能把已经记下的起点推到计划时刻，不能再往前空转。
    const runWhileDrivingClock = async (step: () => Promise<void>): Promise<void> => {
      snippetDrivesClock = true
      setPumpPaused(false)
      try {
        await step()
      } finally {
        snippetDrivesClock = false
        setPumpPaused(true)
      }
    }

    // 帧 0 允许在第一个片段应用之前渲染：参考成片的前 10 帧本来就是 PlayCore 预热
    // （开场黑幕/空舞台）。帧泵只等舞台初始化（开场黑幕已挂上）就放行，不再等片段开工。
    let signalStageReady: (() => void) | null = null
    const stageReady = new Promise<void>((resolve) => {
      signalStageReady = resolve
    })
    const markStageReady = (): void => {
      const resolve = signalStageReady
      signalStageReady = null
      resolve?.()
    }

    const abortFastWait = (): void => {
      concurrentPipeline.abort()
      markStageReady()
      animationSteps.resetExportStepHandlers?.()
      animationSteps.setExportStepDriver?.(false)
      resetExportMotionLoads()
      snippetDrivesClock = true
      setPumpPaused(false)
      pumpDone = true
    }
    this.signal?.addEventListener('abort', abortFastWait)

    /** 尾部追帧目标（虚拟毫秒）：片段循环结束后让帧泵跑到这个虚拟时间再停 */
    let pumpTargetVirtualMs = -1
    /** 尾部目标故事帧（plan 的 end_frame）；成片只拍到它前 1 帧。 */
    let tailStorySteps = -1
    /** 片尾封包是否还在等虚拟时钟：成片拍完后要继续推进故事步让它收尾。 */
    let endingEnvelopePending = false
    let endingEnvelopeDone = false
    let snippetLoopDone = false
    let pumpError: Error | null = null
    let blackFrameValidationCount = 0
    frameValidator.reset()
    let frameIndex = 0
    /** 已执行的固定 1/60 故事步数 */
    let storyStep = 0

    // !shouldRenderFrame（如 segmentPrepareOnly 或分段 worker 跳过前序帧）时不会经过
    // encodeFrame / PBO 异步等待；若不在每帧让出宏任务，framePump 会在微任务循环里把
    // 浏览器网络回调、IPC 与片段协程彻底饿死。用 MessageChannel 实现亚毫秒级宏任务让出。
    const yieldMacrotask = (() => {
      if (typeof MessageChannel !== 'undefined') {
        const channel = new MessageChannel()
        const queue: Array<() => void> = []
        channel.port1.onmessage = () => {
          const resolve = queue.shift()
          resolve?.()
        }
        return () =>
          new Promise<void>((resolve) => {
            queue.push(resolve)
            channel.port2.postMessage(null)
          })
      }
      return () => virtualClock.realSleep(0)
    })()

    /** 输出帧 k 对应的故事帧：floor(k×60/fps)；步数差按 floor 差分，非整除帧率不放大剧情。 */
    const storyStepForFrame = (frame: number): number => storyFrameForVideoFrame(frame, encodeFps)

    const advanceToStoryStep = async (target: number): Promise<void> => {
      if (target <= storyStep) return
      const tickStart = virtualClock.realTimeMs()
      await virtualClock.advanceStorySteps(target - storyStep, () => {
        const handlers = animationSteps.exportStepHandlers
        const prevSize = handlers ? handlers.size : -1
        animationSteps.dispatchExportStep?.(Ticker.shared)
        const nextSize = handlers ? handlers.size : -1
        // 仅当有动画订阅结束（集合缩减）或 mock 未暴露集合时才触发 64 轮微任务冲刷
        return prevSize < 0 || nextSize !== prevSize
      })
      storyStep = target
      tickMs += virtualClock.realTimeMs() - tickStart
    }

    let skippedStaticFrames = 0
    /** 帧泵最近一次真实进展（通过门检查、推进了故事步）的时刻；停滞守卫据此判死。 */
    let lastProgressAtMs = virtualClock.realTimeMs()
    const framePump = (async (): Promise<void> => {
      try {
        // 舞台就绪信令丢失（页面侧初始化异常）时不能无限等：超时放行进入帧泵，
        // 由停滞守卫在 EXPORT_STALL_LIMIT_MS 内显式失败。
        await Promise.race([
          stageReady,
          new Promise<void>((resolve) =>
            setTimeout(() => {
              this.logger.warn(
                `[Export] 舞台就绪等待超过 ${EXPORT_STAGE_READY_TIMEOUT_MS / 1000}s，继续进入帧泵`
              )
              resolve()
            }, EXPORT_STAGE_READY_TIMEOUT_MS)
          )
        ])
        let hasRenderedFrame = false
        let prevWasVisuallyActive = true
        let prevSceneSig = ''
        let lastEncodedLocalFrame = -encodeFps * 4
        const shouldStop = (): boolean => {
          if (isSegmentWorker && endFrame >= 0 && snippetLoopDone && frameIndex >= endFrame) {
            return true
          }
          if (!pumpDone) return false
          if (isSegmentWorker && endFrame >= 0) {
            return frameIndex >= endFrame
          }
          if (pumpTargetVirtualMs < 0) return true
          if (frameIndex === 0) return false
          // pumpTargetVirtualMs 是绝对虚拟时刻；成片帧 0 就是 renderStartMs。
          return virtualRenderStartMs + frameIndex * frameMs >= pumpTargetVirtualMs - 1e-6
        }
        while (!shouldStop()) {
          this.checkAborted()
          const stalledForMs = virtualClock.realTimeMs() - lastProgressAtMs
          if (stalledForMs > EXPORT_STALL_LIMIT_MS) {
            throw new Error(
              `[Export] 帧泵停滞 ${(stalledForMs / 1000).toFixed(0)}s 无进展` +
                `（prepareOnly=${segmentPrepareOnly}, paused=${pumpPaused},` +
                ` snippetDrivesClock=${snippetDrivesClock},` +
                ` motionLoadPending=${isExportMotionLoadPending()}）——导出已中止，请重试`
            )
          }
          if ((pumpPaused || !snippetDrivesClock) && !pumpDone) {
            await waitPumpResumed()
            continue
          }
          // 准备阶段不渲染，但必须让出宏任务，否则片段循环挂上的 setTimeout
          // 永远排不进假时钟。让出发生在步进之前：片段循环可能就在这一次让出里
          // 收回时钟（瞬时 ChangeBgm / 换布局没有自己的计时器）。若仍先步进，
          // 每次让出都会白走一帧，开场 4 个瞬时片段就是 8 个故事帧（133ms）。
          const prepareOnlyFrame =
            segmentPrepareOnly ||
            frameIndex < startFrame ||
            (endFrame >= 0 && frameIndex >= endFrame)
          if (prepareOnlyFrame) {
            await yieldMacrotask()
            if ((pumpPaused || !snippetDrivesClock) && !pumpDone) {
              continue
            }
          }
          // 未缓存的动作文件走真实 XHR。虚拟时间在下载完成前继续走，会把等待写进
          // 片段时间戳；准备阶段按这个时间戳混音，画面仍按计划帧数截断，音画就分开了。
          if (isExportMotionLoadPending()) {
            const loadWaitStart = virtualClock.realTimeMs()
            const released = await waitForExportMotionLoads(EXPORT_MOTION_LOAD_TIMEOUT_MS)
            ttsWaitMs += virtualClock.realTimeMs() - loadWaitStart
            if (!released) {
              this.logger.warn(
                `[Export] 动作加载等待超过 ${EXPORT_MOTION_LOAD_TIMEOUT_MS / 1000}s，已强制放行帧泵；个别片段的时间戳可能失真`
              )
            }
            continue
          }
          const frameStart = virtualClock.realTimeMs()
          lastProgressAtMs = frameStart

          // 本帧是否真的要出图：prepareOnly 与分段快进只推进模拟、不绘制，
          // 这些步骤里 Cubism 重算顶点缓冲是纯浪费，抑制掉（渲染帧之前自动恢复）。
          const shouldRenderFrame =
            !segmentPrepareOnly &&
            frameIndex >= startFrame &&
            (endFrame < 0 || frameIndex < endFrame)
          ;(
            this.app as unknown as { setExportVertexUpdateSuppressed?: (v: boolean) => void }
          ).setExportVertexUpdateSuppressed?.(!shouldRenderFrame)

          // 成片帧 n 就是故事帧 n：先推进到 floor(n×60/fps)，再渲染该帧的模拟结果。
          // 60fps 时帧 0 在 0 个故事步之后渲染（PlayCore 预热帧也在成片里）。
          const videoStoryStep = storyStepForFrame(frameIndex)
          const baseStoryStep = videoStoryStep
          const storyTween = storyFrameTweenForVideoFrame(frameIndex, encodeFps)
          await advanceToStoryStep(baseStoryStep)

          if (shouldRenderFrame) {
            const localFrame = frameIndex - startFrame
            const nextFrameVirtualMs = virtualRenderStartMs + (frameIndex + 1) * frameMs
            const tailFrames = Math.ceil(encodeFps * 0.6)
            const inEndingTail =
              pumpTargetVirtualMs >= 0 &&
              nextFrameVirtualMs > pumpTargetVirtualMs - 600 &&
              frameIndex >
                Math.max(
                  0,
                  Math.ceil((pumpTargetVirtualMs - virtualRenderStartMs) / frameMs) - tailFrames
                )
            const isEdgeFrame =
              localFrame === 0 ||
              (endFrame > 0 && frameIndex >= endFrame - 1) ||
              (pumpDone &&
                pumpTargetVirtualMs >= 0 &&
                nextFrameVirtualMs >= pumpTargetVirtualMs - 1e-6)
            const extendedStageApp = this.app as unknown as {
              isFrameVisuallyActive?: () => boolean
              getStaticSceneSignature?: () => string
            }
            const isVisuallyActive =
              storyTween > 1e-9 || Boolean(extendedStageApp.isFrameVisuallyActive?.())
            const sceneSig =
              !isVisuallyActive && typeof extendedStageApp.getStaticSceneSignature === 'function'
                ? extendedStageApp.getStaticSceneSignature()
                : ''
            const canSkipStatic =
              Boolean(sinks.encoder || sinks.jpegSink?.canRepeatLastFrame) &&
              !isEdgeFrame &&
              !isVisuallyActive &&
              !prevWasVisuallyActive &&
              hasRenderedFrame &&
              sceneSig !== '' &&
              sceneSig === prevSceneSig

            const timestampUs = Math.round(localFrame * (1_000_000 / encodeFps))
            const durationUs = Math.round(1_000_000 / encodeFps)
            // 片尾淡出至黑时 4 秒一个关键帧会把近黑渐变做成大块。
            // 最后约 0.6s 改为每 4 帧一个关键帧，硬件编码器也能跟上暗部变化。
            const framesSinceEncoded = localFrame - lastEncodedLocalFrame
            const keyFrame =
              localFrame === 0 ||
              framesSinceEncoded >= encodeFps * 4 ||
              (inEndingTail ? frameIndex % 4 === 0 : localFrame % (encodeFps * 4) === 0)

            let handledStaticRepeat = false
            if (canSkipStatic) {
              const captureStart = virtualClock.realTimeMs()
              if (sinks.encoder?.repeatLastFrame) {
                handledStaticRepeat = await sinks.encoder.repeatLastFrame(
                  timestampUs,
                  durationUs,
                  keyFrame
                )
              } else if (sinks.jpegSink?.repeatLastFrame) {
                handledStaticRepeat = await sinks.jpegSink.repeatLastFrame()
              }
              snapshotMs += virtualClock.realTimeMs() - captureStart
              if (handledStaticRepeat) {
                skippedStaticFrames++
                lastEncodedLocalFrame = localFrame
                if (skippedStaticFrames % 16 === 0) {
                  await yieldMacrotask()
                }
              }
            }

            if (!handledStaticRepeat) {
              let interpolatedTo: FrameSnapshot | null = null
              if (storyTween > 1e-9) {
                if (frameInterpolator.active) {
                  // base 与 base+1 两个故事步之间按余量 lerp 连续量，阶梯量保持 base
                  const fromSnapshot = frameInterpolator.snapshot()
                  await advanceToStoryStep(baseStoryStep + 1)
                  const toSnapshot = frameInterpolator.snapshot()
                  frameInterpolator.apply(fromSnapshot, toSnapshot, storyTween)
                  interpolatedTo = toSnapshot
                } else {
                  frameInterpolator.logUnavailableOnce()
                }
              }

              const needsCanvasValidation =
                localFrame === 0 ||
                (blackFrameValidationCount > 0 && localFrame % encodeFps === 0) ||
                localFrame % (encodeFps * 60) === 0
              const useSharedSceneRT = Boolean(sinks.sceneRT && sinks.jpegSink?.isSharedContext)

              const renderStart = virtualClock.realTimeMs()
              if (useSharedSceneRT && sinks.sceneRT) {
                const pixiRenderer = this.app.pixiApplication.renderer as unknown as {
                  render: (
                    displayObject: unknown,
                    options: { renderTexture: RenderTexture; clear: boolean }
                  ) => void
                }
                pixiRenderer.render(this.app.pixiApplication.stage, {
                  renderTexture: sinks.sceneRT,
                  clear: true
                })
                if (needsCanvasValidation) {
                  this.app.pixiApplication.render()
                }
              } else {
                this.app.pixiApplication.render()
              }
              renderMs += virtualClock.realTimeMs() - renderStart
              if (interpolatedTo) {
                // 插值只影响本帧绘制；恢复 base+1，保证后续模拟连续
                frameInterpolator.restore(interpolatedTo)
              }
              hasRenderedFrame = true
              prevWasVisuallyActive = isVisuallyActive
              prevSceneSig = sceneSig
              lastEncodedLocalFrame = localFrame

              const captureStart = virtualClock.realTimeMs()
              if (sinks.encoder) {
                await sinks.encoder.encodeFrame(canvas, timestampUs, durationUs, keyFrame)
              } else if (sinks.jpegSink) {
                if (useSharedSceneRT && sinks.sceneRT) {
                  const glTexObj = (
                    sinks.sceneRT.baseTexture as unknown as {
                      _glTextures?: Record<number, { texture?: WebGLTexture }>
                    }
                  )._glTextures?.[sinks.contextUid]?.texture
                  if (glTexObj) {
                    await sinks.jpegSink.captureTexture(glTexObj, false)
                  } else {
                    // Safety fallback if PixiJS didn't expose the underlying WebGLTexture handle
                    this.app.pixiApplication.render()
                    await sinks.jpegSink.captureFrame(canvas)
                  }
                } else {
                  await sinks.jpegSink.captureFrame(canvas)
                }
              }
              snapshotMs += virtualClock.realTimeMs() - captureStart

              if (needsCanvasValidation) {
                const intentionalBlackCurtain =
                  inEndingTail ||
                  Boolean(
                    (
                      this.app.layerSpecialEffect as
                        | { isBlackCurtainOpaque?: () => boolean }
                        | undefined
                    )?.isBlackCurtainOpaque?.()
                  )
                const v = frameValidator.validateFrame(canvas, frameIndex)
                if (!v.isValid && v.error) {
                  WebGLValidationProbe.invalidate(this.app)
                  throw new Error(
                    `Rendering validation failed at frame ${frameIndex}: ${v.error}. ` +
                      `Brightness: ${v.brightness.toFixed(2)}%`
                  )
                }
                if (v.isBlackScreen && !intentionalBlackCurtain) {
                  blackFrameValidationCount++
                  if (blackFrameValidationCount >= 5) {
                    WebGLValidationProbe.invalidate(this.app)
                    throw new Error(
                      `Detected ${blackFrameValidationCount} black frames during fast export. ` +
                        `Models are not rendering.`
                    )
                  }
                } else {
                  blackFrameValidationCount = 0
                }
              }
            }
          }

          frameIndex++
          pumpMs += virtualClock.realTimeMs() - frameStart
        }
        // 成片只拍到 end_frame 前 1 帧；end_frame 上的收尾回调（片尾淡出到黑、
        // 音频分块）还需要虚拟时钟继续走。这里只推进模拟、不再渲染/采集，
        // 否则帧泵先停会把收尾封包永久挂起（假时钟下没有别的 tick 来源）。
        let flushGuard = 0
        while (
          !pumpError &&
          pumpDone &&
          endingEnvelopePending &&
          !endingEnvelopeDone &&
          flushGuard < 600
        ) {
          await advanceToStoryStep(storyStep + 1)
          flushGuard++
        }
        if (!pumpError && pumpDone && tailStorySteps > storyStep) {
          await advanceToStoryStep(tailStorySteps)
        }
      } catch (e) {
        pumpError = e instanceof Error ? e : new Error(String(e))
      }
    })()

    try {
      // 成片帧 0 = 故事帧 0 = 视频时间 0；timeline 的 0 点在故事帧 10。
      // 时间戳按两个原点各记一份：音频相对成片 0，诊断漂移相对 timeline 0。
      timestampRecorder.markRenderStart(virtualRenderStartMs, timelineStartMs)
      concurrentPipeline.markRenderStart()

      const totalSnippets = snippets.length

      const extendedApp = this.app as unknown as ExtendedApp
      const openingCurtainColor = this.getOpeningCurtainColor(snippets)
      if (openingCurtainColor) {
        const sfxLayer = (
          this.app as {
            layerSpecialEffect?: {
              fadeOut?: (duration: number, color?: 'black' | 'white') => Promise<void>
            }
          }
        ).layerSpecialEffect
        await sfxLayer?.fadeOut?.(0, openingCurtainColor)
      }
      const openingCoverTask = openingCurtainColor
        ? undefined
        : extendedApp.setOpeningCover?.(OPENING_COVER_FADE_MS)
      void openingCoverTask?.catch(() => undefined)
      // 舞台（开场黑幕/空背景）就绪后才让帧泵渲染帧 0；片段本身还在 delay 里，
      // 它的 act 由故事帧推进触发，帧泵不会等片段结束。
      markStageReady()

      const appSpeechHooks = this.app as unknown as {
        onTalkSpeechStart?: (snippetIndex: number, wallMs: number) => void
      }
      const recorderSpeechHooks = timestampRecorder as unknown as {
        markTalkSpeechStart?: (snippetIndex: number, startWallMs: number) => void
      }
      appSpeechHooks.onTalkSpeechStart = (talkSnippetIndex, wallMs) => {
        recorderSpeechHooks.markTalkSpeechStart?.(talkSnippetIndex, wallMs)
      }

      const pendingTimestampTasks: Promise<void>[] = []
      const flushPendingTimestamps = async (): Promise<void> => {
        if (pendingTimestampTasks.length === 0) return
        const batch = [...pendingTimestampTasks]
        pendingTimestampTasks.length = 0
        await Promise.allSettled(batch)
      }

      const segStartMs = (startFrame / Math.max(1, encodeFps)) * 1000
      const segEndMs =
        endFrame >= 0 ? (endFrame / Math.max(1, encodeFps)) * 1000 : Number.POSITIVE_INFINITY
      const segEndTimelineMs =
        isSegmentWorker && endFrame >= 0
          ? Math.max(0, (storyStepForFrame(endFrame) - PLAYCORE_WARMUP_FRAMES) * (1000 / STORY_FPS))
          : Number.POSITIVE_INFINITY

      for (let i = 0; i < totalSnippets; i++) {
        this.checkAborted()
        if (pumpError) throw pumpError

        const snippet = snippets[i]
        if (isSegmentWorker && timeline[i]) {
          const preDelayStartMs =
            timeline[i].delayStartTimeMs ??
            Math.max(0, timeline[i].startTimeMs - Math.round((snippet.delay || 0) * 1000))
          if (preDelayStartMs >= segEndTimelineMs) {
            break
          }
        }
        if (snippetHasPreFence(snippet)) {
          await runWhileDrivingClock(async () => {
            await this.app.snippetStrategyManager?.waitForPreFence?.(snippet)
          })
          await flushPendingTimestamps()
        }

        exportTraceContext.setSnippet(i, snippet.type)
        // 参考 `CurrentDisplayStatus`：布局片段的 shown 在 act 生效，不等淡入结束。
        // 计划层按剧本顺序记状态，避免 Now Appear 与 Talk 同帧时运行时状态滞后。
        {
          const layoutModelId =
            Number(((snippet as { data?: { modelId?: number } }).data ?? {}).modelId) || -1
          if (layoutModelId >= 0) {
            if (snippet.type === 'LayoutAppear') this.exportModelShown.set(layoutModelId, true)
            else if (snippet.type === 'LayoutClear') this.exportModelShown.set(layoutModelId, false)
          }
        }
        const isTalk = snippet.type === 'Talk'
        const talkData = snippet.type === 'Talk' ? snippet.data : undefined
        const nowMs = performance.now()
        // 片段 delay 从当前时刻开始，Talk 的 act 在 delay 之后；gate 用的是相对 act
        // 的剩余时间，必须先把 delay 帧减掉。否则 delay=2s 的 Talk 会把上一段动作
        // 的剩余时间多算 121 帧（片尾 HideTalk 前的两句实测多出 97 帧）。
        const snippetDelayMs = Math.max(0, Number(snippet.delay) || 0) * 1000
        const actOffsetMs = framesForSeconds(snippetDelayMs / 1000) * FRAME_MS
        const layoutRunningMs = isTalk
          ? Math.max(0, getLayoutRunningEndMs(this.app) - nowMs - actOffsetMs)
          : 0
        const existingMotionSettleMs = isTalk
          ? Math.max(0, getMotionSettledEndMs(this.app) - nowMs - actOffsetMs)
          : 0

        let resolvedTalkDurationMs: number | undefined
        // 自身动作的收尾与 TTS 是否开启无关：官方 `talk_start` 同帧 set_body，
        // 计划层的 Talk gate 必须等它结束（否则动作会被提前掐断）。
        if (talkData) {
          const ownSettleFrames = this.talkOwnMotionSettleFrames(
            talkData as unknown as TalkSnippetLike
          )
          if (ownSettleFrames > 0) {
            this.talkSettleFramesByIndex.set(
              i,
              Math.max(this.talkSettleFramesByIndex.get(i) ?? 0, ownSettleFrames)
            )
          }
        }
        if (ttsEnabled && isSegmentWorker && talkData) {
          const pre = precomputedTts?.[i]
          const ttsDurationMs = pre && pre.durationMs > 0 ? pre.durationMs : 0
          const silentHoldMs =
            ttsDurationMs <= 0 &&
            !(talkData as { voice?: string }).voice &&
            !hasSpeakableSpeechText(talkData.ttsText ?? '') &&
            !hasSpeakableSpeechText(talkData.content ?? '')
              ? SILENT_PUNCTUATION_HOLD_MS
              : undefined
          const officialVoiceMs =
            Number((talkData as { voiceDurationMs?: number }).voiceDurationMs) || 0
          const plannedMs = officialVoiceMs > 0 ? plannedTalkDurationMs.get(i) : undefined
          resolvedTalkDurationMs = applyTalkPatch(
            timeline,
            i,
            ttsDurationMs,
            plannedMs ??
              this.talkDurationWithMotionGate(
                talkData as unknown as TalkSnippetLike,
                ttsDurationMs,
                this.talkWindowOpenMs(snippets, i, timeline),
                i,
                layoutRunningMs,
                existingMotionSettleMs,
                silentHoldMs,
                (snippet.delay || 0) * 1000
              )
          )
          this.app.ttsManager.setTimeline(timeline)
          const patchedEntry = timeline[i]
          const overlapsSegment =
            patchedEntry &&
            patchedEntry.endTimeMs >= Math.max(0, segStartMs - 5000) &&
            patchedEntry.startTimeMs <= segEndMs + 500
          if (ttsDurationMs > 0 && pre?.filePath && overlapsSegment) {
            const wavBuf = await readBridgeTempFile(pre.filePath)
            await this.lipSync.prepareForTalk(wavBuf, i, this.lipScaleForSnippet(snippets, i))
          } else {
            this.app.currentTalkLipSync = null
          }
        } else if (ttsEnabled && talkData) {
          const ttsReadyNow = concurrentPipeline.isTTSReady(i)
          if (!ttsReadyNow) {
            snippetDrivesClock = false
            setPumpPaused(true)
          }
          const ttsWaitStart = virtualClock.realTimeMs()
          let ttsWaitTimedOut = false
          const ttsResult =
            ttsReadyNow && typeof concurrentPipeline.getTTSResult === 'function'
              ? concurrentPipeline.getTTSResult(i)
              : await Promise.race([
                  concurrentPipeline.waitForTTSReady(i),
                  // 就绪信令丢失（竞态/页面复用）时不能无限等：按无语音继续，
                  // 时间线回落到官方计划时长，导出保持可完成。
                  new Promise<null>((resolve) =>
                    setTimeout(() => {
                      ttsWaitTimedOut = true
                      resolve(null)
                    }, EXPORT_TTS_READY_TIMEOUT_MS)
                  )
                ])
          if (ttsWaitTimedOut) {
            this.logger.warn(
              `[Export] snippets[${i}] TTS 就绪等待超过 ${EXPORT_TTS_READY_TIMEOUT_MS / 1000}s，按无语音继续`
            )
          }
          if (!ttsReadyNow) {
            ttsWaitMs += virtualClock.realTimeMs() - ttsWaitStart
          }

          const ttsDurationMs =
            ttsResult?.success && Number.isFinite(ttsResult.duration) && ttsResult.duration > 0
              ? ttsResult.duration
              : 0
          const silentHoldMs =
            ttsDurationMs <= 0 &&
            !(talkData as { voice?: string }).voice &&
            !hasSpeakableSpeechText(talkData.ttsText ?? '') &&
            !hasSpeakableSpeechText(talkData.content ?? '')
              ? SILENT_PUNCTUATION_HOLD_MS
              : undefined
          const officialVoiceMs =
            Number((talkData as { voiceDurationMs?: number }).voiceDurationMs) || 0
          const plannedMs = officialVoiceMs > 0 ? plannedTalkDurationMs.get(i) : undefined
          resolvedTalkDurationMs = applyTalkPatch(
            timeline,
            i,
            ttsDurationMs,
            plannedMs ??
              this.talkDurationWithMotionGate(
                talkData as unknown as TalkSnippetLike,
                ttsDurationMs,
                this.talkWindowOpenMs(snippets, i, timeline),
                i,
                layoutRunningMs,
                existingMotionSettleMs,
                silentHoldMs,
                (snippet.delay || 0) * 1000
              )
          )
          if (ttsDurationMs > 0) {
            const rawAudioBuffer = this.app.ttsManager.getAudioBufferForSnippet(i)
            if (rawAudioBuffer) {
              ttsAudioResults.set(i, {
                audioBuffer: rawAudioBuffer,
                pcmData: this.lipSync.getCachedPcm(i),
                durationMs: ttsDurationMs,
                characterName: talkData.speaker,
                text: talkData.content,
                preDecoded: false
              })
            }
          }
          this.app.ttsManager.setTimeline(timeline)
          if (!segmentPrepareOnly) {
            this.lipSync.prewarmReady(snippets, concurrentPipeline, i + 1, 3)
          }

          if (pumpError) {
            snippetDrivesClock = true
            setPumpPaused(false)
            throw pumpError
          }

          if (!segmentPrepareOnly) {
            const audioEntry = ttsAudioResults.get(i)
            const needsDecodeWait =
              !this.lipSync.hasCachedEnvelope(i) && Boolean(audioEntry?.audioBuffer)
            if (needsDecodeWait && !pumpPaused) {
              snippetDrivesClock = false
              setPumpPaused(true)
            }
            await this.lipSync.prepareForTalk(
              audioEntry?.audioBuffer,
              i,
              this.lipScaleForSnippet(snippets, i)
            )
            const decodedPcm = this.lipSync.getCachedPcm(i)
            if (decodedPcm && audioEntry && !audioEntry.pcmData) {
              audioEntry.pcmData = decodedPcm
            }
          }
          if (pumpPaused) {
            snippetDrivesClock = true
            setPumpPaused(false)
          }
        } else if (isTalk && talkData) {
          this.app.currentTalkLipSync = null
          // 没有 TTS 时也要按官方 gate 时长播放（含官方 voiceDurationMs 与动作收尾），
          // 并把后续时间线一起平移，否则运行时比计划早结束、动作被掐断。
          const silentHoldMs =
            !(talkData as { voice?: string }).voice &&
            !hasSpeakableSpeechText(talkData.ttsText ?? '') &&
            !hasSpeakableSpeechText(talkData.content ?? '')
              ? SILENT_PUNCTUATION_HOLD_MS
              : undefined
          const officialVoiceMs =
            Number((talkData as { voiceDurationMs?: number }).voiceDurationMs) || 0
          const plannedMs = officialVoiceMs > 0 ? plannedTalkDurationMs.get(i) : undefined
          resolvedTalkDurationMs = applyTalkPatch(
            timeline,
            i,
            0,
            plannedMs ??
              this.talkDurationWithMotionGate(
                talkData as unknown as TalkSnippetLike,
                0,
                this.talkWindowOpenMs(snippets, i, timeline),
                i,
                layoutRunningMs,
                existingMotionSettleMs,
                silentHoldMs,
                (snippet.delay || 0) * 1000
              )
          )
          this.app.ttsManager.setTimeline(timeline)
        }

        const timelineEntry = timeline[i]
        const pct = 30 + Math.round(((i + 1) / totalSnippets) * 60)
        onProgress({
          stage: 'capturing',
          current: i + 1,
          total: totalSnippets,
          message: `处理片段 ${i + 1}/${totalSnippets}`,
          percentage: pct
        })

        this.app.lastSnippetActualDurationMs =
          resolvedTalkDurationMs ??
          timelineEntry?.durationMs ??
          (snippet.type === 'Talk'
            ? this.talkDurationWithMotionGate(
                snippet.data as unknown as TalkSnippetLike,
                0,
                this.talkWindowOpenMs(snippets, i, timeline),
                i,
                layoutRunningMs,
                existingMotionSettleMs,
                undefined,
                (snippet.delay || 0) * 1000
              )
            : Math.max(Math.round((snippet.delay || 0) * 1000), estimateSnippetDuration(snippet)))

        // 片段实际启动必须落在时间线的 delayStart/act 上，而不是上一片段一 resolve
        // 就立刻启动。plan 在每个 blocking 片段后留了 1 帧栅栏；旧循环把这帧吃掉，
        // 49 条 Talk 的实际起点因此累积早约 332ms。
        const plannedDelayStartMs =
          timelineEntry?.delayStartTimeMs ??
          Math.max(0, (timelineEntry?.startTimeMs ?? 0) - Math.round((snippet.delay || 0) * 1000))
        if (isSegmentWorker && plannedDelayStartMs >= segEndTimelineMs) {
          break
        }
        if (isTalk) {
          this.app.currentTalkStartedAtMs = 0
          timestampRecorder.markSnippetStart(i, snippet.type, {
            speaker: talkData?.speaker,
            content: talkData?.content
          })
        }
        const snippetStartedAtMs = performance.now()
        const waitForPlannedStartMs = timelineStartMs + plannedDelayStartMs - virtualClock.now()
        this.logger.info('snippet cursor before', {
          index: i,
          type: snippet.type,
          virtualMs: Math.round(snippetStartedAtMs),
          plannedDelayStartMs: Math.round(plannedDelayStartMs),
          waitMs: Math.round(waitForPlannedStartMs),
          storyStep
        })
        if (waitForPlannedStartMs > 0.5 && !this.isAborted) {
          await runWhileDrivingClock(() =>
            AnimationManager.delay(Math.max(0, waitForPlannedStartMs - 0.001))
          )
        }
        // 启动若晚于 plan 的 delayStart，BaseSnippet 只补到 plan act 的剩余 delay，
        // 防止开场初始化/上一片段抖动把 act 整体推后。timeline 的 0 点是故事帧 10，
        // 所以这里用 timeline 坐标系（可能为负，不能 clamp 掉预热帧）。
        const plannedActMs = timelineEntry?.startTimeMs
        const currentTimelineMs = virtualClock.now() - timelineStartMs
        const delayOverrideMs =
          plannedActMs !== undefined ? Math.max(0, plannedActMs - currentTimelineMs) : undefined
        // 绝对 act 墙钟：handleSnippetForExport 内部还要过 WaitFinished 前置栅栏，
        // 若栅栏耗时一帧，delayOverride 的起点会整体后移。BaseSnippet 用绝对时刻
        // 重算剩余 delay，保证 fade/sidefade 等从 plan act 帧起步。
        const actWallMs = plannedActMs !== undefined ? timelineStartMs + plannedActMs : undefined
        const snippetSetup = this.app.snippetStrategyManager.handleSnippetForExport(
          snippet,
          i,
          delayOverrideMs,
          actWallMs
        )
        await runWhileDrivingClock(() => snippetSetup)
        this.logger.info('snippet cursor after', {
          index: i,
          type: snippet.type,
          virtualMs: Math.round(performance.now()),
          storyStep
        })
        const hasAsyncTaskTracker =
          typeof this.app.snippetStrategyManager?.getLastLaunchedTask === 'function'
        const launchedTask = hasAsyncTaskTracker
          ? this.app.snippetStrategyManager.getLastLaunchedTask()
          : null

        const ttsDur = ttsAudioResults.get(i)?.durationMs
        if (isTalk) {
          // speechOffset 必须在定义处立即捕获：launchedTask 可能跨句 resolve，
          // 届时 currentTalkStartedAtMs 已被下一句 Talk 覆盖，闭包惰性求值会记错口型起点。
          const speechOffsetMs =
            this.app.currentTalkStartedAtMs > 0
              ? this.app.currentTalkStartedAtMs - snippetStartedAtMs
              : 0
          const recordEnd = (): void => {
            ;(
              timestampRecorder as unknown as {
                markSnippetEnd: (
                  ttsDurationMs?: number,
                  speechOffsetMs?: number,
                  snippetIndex?: number
                ) => void
              }
            ).markSnippetEnd(ttsDur, speechOffsetMs, i)
          }
          if (launchedTask) {
            pendingTimestampTasks.push(launchedTask.then(recordEnd, () => {}))
          } else {
            recordEnd()
          }
        } else if (launchedTask) {
          pendingTimestampTasks.push(
            launchedTask.then(
              () => {
                timestampRecorder.recordSnippet(
                  i,
                  snippet.type,
                  snippetStartedAtMs,
                  performance.now()
                )
              },
              () => {}
            )
          )
        } else {
          timestampRecorder.recordSnippet(i, snippet.type, snippetStartedAtMs, performance.now())
        }
      }

      snippetLoopDone = true

      if (isSegmentWorker && segmentRange) {
        snippetDrivesClock = true
        setPumpPaused(false)
        pumpDone = true
        await framePump
        if (pumpError) throw pumpError

        virtualClock.uninstall()
        const finishStart = virtualClock.realTimeMs()
        const segVideoRaw = sinks.encoder
          ? await sinks.encoder.finish()
          : await sinks.jpegSink!.finish()
        if (sinks.jpegSink?.isPipeMode) {
          sinks.pipeTempDir = segVideoRaw.replace(/[\\/][^\\/]*$/, '')
        }
        encodeMs = virtualClock.realTimeMs() - finishStart

        const segFrames = Math.max(1, segmentRange.endFrame - segmentRange.startFrame)
        const segDurationSec = segFrames / Math.max(1, encodeFps)
        const maxOutputMbps = options.maxOutputMbps ?? 3.5
        const invokeStart = virtualClock.realTimeMs()
        let finalSegmentPath = segVideoRaw
        let segmentConvert: 'browser' | 'ffmpeg' = 'browser'
        const segPlan = resolveRemuxCodecPlan(options.codec, sinks.encoder)
        let segCodec: 'h264' | 'hevc' = sinks.encoder
          ? segPlan.encoderCodec
          : options.codec === 'h264'
            ? 'h264'
            : 'hevc'

        if (sinks.encoder) {
          const actualMbps =
            segDurationSec >= 2
              ? (sinks.encoder.writtenBytes * 8) / (segDurationSec * 1_000_000)
              : 0
          const needsRemux = segPlan.transcode || (maxOutputMbps > 0 && actualMbps > maxOutputMbps)
          if (needsRemux) {
            const remuxRes = await window.electron.ipcRenderer.invoke(
              'electron:api-remux-video-from-files',
              {
                videoPath: segVideoRaw,
                outputPath: segmentRange.outputPath,
                audioBitrate: options.apiAudioBitrate ?? '128k',
                frameCount: segFrames,
                fps: encodeFps,
                ...(segPlan.targetCodec ? { codec: segPlan.targetCodec } : {}),
                transcode: segPlan.transcode,
                inputWidth: outW,
                inputHeight: outH,
                crf: options.apiCrf ?? options.crf ?? 23,
                recordedBitrate: bitrate,
                inputCodec: segPlan.encoderCodec
              }
            )
            if (!remuxRes?.success) {
              throw new Error(remuxRes?.error || 'Segment video remux failed')
            }
            finalSegmentPath = segmentRange.outputPath
            segCodec = segPlan.finalCodec
            segmentConvert = segPlan.needsColorConversion ? 'ffmpeg' : 'browser'
          }
        } else if (sinks.jpegSink?.isPipeMode) {
          const remuxRes = await window.electron.ipcRenderer.invoke(
            'electron:api-remux-video-from-files',
            {
              videoPath: segVideoRaw,
              outputPath: segmentRange.outputPath,
              audioBitrate: options.apiAudioBitrate ?? '128k',
              frameCount: segFrames,
              fps: encodeFps
            }
          )
          if (!remuxRes?.success) {
            throw new Error(remuxRes?.error || 'Segment pipe video remux failed')
          }
          finalSegmentPath = segmentRange.outputPath
          segmentConvert = 'ffmpeg'
        } else {
          const framesDir = sinks.framesDir || segVideoRaw
          const encRes = await window.electron.ipcRenderer.invoke(
            'electron:api-encode-frames-video',
            {
              framesDir,
              outputPath: segmentRange.outputPath,
              fps: encodeFps,
              audioBitrate: options.apiAudioBitrate ?? '128k',
              inputWidth: outW,
              inputHeight: outH
            }
          )
          if (!encRes?.success) {
            throw new Error(encRes?.error || 'Segment frames encode failed')
          }
          finalSegmentPath = segmentRange.outputPath
          segmentConvert = 'ffmpeg'
        }
        invokeMs = virtualClock.realTimeMs() - invokeStart
        WebGLValidationProbe.markWarm(this.app)

        const timings: Record<string, number> = {
          pumpMs: Math.round(pumpMs),
          tickMs: Math.round(tickMs),
          renderMs: Math.round(renderMs),
          snapshotMs: Math.round(snapshotMs),
          ttsSetupMs: 0,
          ttsWaitMs: 0,
          encodeMs: Math.round(encodeMs),
          audioMs: 0,
          invokeMs: Math.round(invokeMs),
          frames: segFrames,
          encodedFrames: segFrames,
          videoDurationMs: Math.round(segDurationSec * 1000),
          wallMs: Math.round(virtualClock.realTimeMs() - realStart),
          avgPumpFps: pumpMs > 0 ? Math.round((segFrames / (pumpMs / 1000)) * 10) / 10 : 0
        }
        const segmentResult: ExportResult = {
          success: true,
          duration: segDurationSec,
          frameCount: segFrames,
          videoPath: finalSegmentPath,
          segmentCodec: segCodec,
          segmentConvert,
          timings
        }
        // Attach this segment's real post-render motionTrace/logs diagnostics so host segment merge
        // receives segment-specific motions instead of only the empty prepare-phase snapshot.
        this.attachDiagnostics(
          segmentResult,
          snippets,
          timeline,
          timestampRecorder,
          ttsAudioResults,
          'fast',
          options,
          ttsEnabled
        )
        return segmentResult
      }

      // 官方 WaitAllFinished + 开场黑幕收尾 + 0.25s 停留 + 0.25s BGM/黑幕淡出。
      await runWhileDrivingClock(async () => {
        await this.app.snippetStrategyManager?.settleBackgroundSnippets?.()
      })
      await flushPendingTimestamps()
      // 开场黑幕与片尾黑幕可以并行：在这里等它会把片尾起点推迟到 0.5s，
      // 短剧本的 ending envelope 因此被多算若干帧。让帧泵继续推进即可。

      // 以最终烘焙的 plan 为唯一帧数依据：plan.totalFrames 已包含 10 帧预热与
      // playedWaitTime + 1 + BGM fade 的 31 帧尾长。不能只用 timeline.endTimeMs，
      // 因为前置栅栏会让 plan 的最后一个片段排在 timeline 末尾之后（effects 实测
      // 753 vs 814 帧），帧泵会提前停、收尾黑幕计时器再也得不到步进。
      const finalPlan = bakeStoryPlan(snippets, timeline, {
        motionSettleFrames: this.talkSettleFramesByIndex,
        motionClipFrames: this.buildMotionClipFrames(snippets),
        exportFps: encodeFps,
        ttsEnabled
      })
      // 官方 end_frame = cleanup + playedWaitTime(15) + 1 + BGM fade(15) = +31 帧。
      // 没有 setEndingEnvelope 的宿主不会补这段尾长，目标停在最后一个片段帧。
      const hasEndingEnvelope = typeof extendedApp.setEndingEnvelope === 'function'
      // plan 的故事帧号就是成片帧号（含 PlayCore 前 10 帧），成片帧数不再 −10。
      const plannedStoryFrames = Math.max(
        1,
        hasEndingEnvelope ? finalPlan.totalFrames : finalPlan.entries.at(-1)!.endFrame
      )
      const endingEnvelopeMs = hasEndingEnvelope
        ? PLAYED_WAIT_TIME_MS + FRAME_MS + SCENARIO_EXIT_BGM_FADE_MS
        : 0
      // plan 的帧号是 60fps 故事帧；编码帧率可能是 30fps，不能直接乘 frameMs。
      const storyFrameMs = 1000 / STORY_FPS
      const envelopeFrames = hasEndingEnvelope
        ? // 250ms + 1 帧 + 250ms 都是帧量化值（15+1+15=31）；
          // 直接用 ceil 会把 31.000000000000004 收成 32，额外多拍 1 帧。
          Math.max(1, Math.round(endingEnvelopeMs / storyFrameMs))
        : 0
      const currentStoryFrame = storyStepForFrame(frameIndex)
      // 若运行时最后一条片段晚 1~2 帧，收尾黑幕的 hold/fade 相应缩短，
      // 而不是延长目标帧并在成片尾部多拍。
      const envelopeOverrunFrames = Math.max(
        0,
        currentStoryFrame + envelopeFrames - plannedStoryFrames
      )
      const targetFrames = plannedStoryFrames
      // 成片帧数由 plan 直接换算（`Clock::frames`）：ceil(storyFrames × fps / 60)。
      // 帧泵按「输出帧」计时，不能把 60Hz 故事时长四舍五入到最近的输出帧：
      // 25fps、plan=77 故事帧时 1283.33ms / 40ms = 32.08，四舍五入只拍 32 帧，
      // 而参考 `Clock.frames(0..77)` 是 33 帧。目标时刻必须是 finalFrameCount 帧。
      const finalFrameCount = videoFrameCountForStoryFrames(targetFrames, encodeFps)
      const rawPumpTargetMs = virtualRenderStartMs + targetFrames * storyFrameMs
      pumpTargetVirtualMs = virtualRenderStartMs + finalFrameCount * frameMs
      const holdFrames = Math.max(
        0,
        Math.round(PLAYED_WAIT_TIME_MS / storyFrameMs) - envelopeOverrunFrames
      )
      const fadeFrames = Math.max(
        0,
        Math.round(SCENARIO_EXIT_BGM_FADE_MS / storyFrameMs) -
          Math.max(0, envelopeOverrunFrames - Math.round(PLAYED_WAIT_TIME_MS / storyFrameMs))
      )
      const endingHoldMs = holdFrames * storyFrameMs
      const endingFadeMs = fadeFrames * storyFrameMs
      this.logger.info('Fast export tail target', {
        renderStartMs: virtualRenderStartMs,
        timelineStartMs,
        planTotalFrames: finalPlan.totalFrames,
        plannedStoryFrames,
        currentFrame: frameIndex,
        envelopeFrames,
        envelopeOverrunFrames,
        endingHoldMs,
        endingFadeMs,
        rawPumpTargetMs,
        finalFrameCount,
        pumpTargetVirtualMs,
        targetFrames: finalFrameCount
      })
      // 收尾黑幕从片段循环结束的当前虚拟时刻启动；目标帧已为它预留完整尾长。
      tailStorySteps = targetFrames
      endingEnvelopePending = hasEndingEnvelope
      const endingEnvelopeTask = hasEndingEnvelope
        ? extendedApp.setEndingEnvelope!(endingHoldMs, endingFadeMs)
        : Promise.resolve()
      void endingEnvelopeTask.then(
        () => {
          endingEnvelopeDone = true
        },
        () => {
          endingEnvelopeDone = true
        }
      )
      // 先解除暂停并标记片段播放完毕，帧泵看到目标帧就停；否则收尾黑幕
      // 结束时帧泵会多拍 1 帧。
      snippetDrivesClock = true
      setPumpPaused(false)
      pumpDone = true

      // 收尾并行：帧泵还在追尾帧时就开始混音/流式写 WAV。
      // 时长在片段全部落定后即可精确推出（帧数 = ceil(target/frameMs)）。
      const hasTtsTracks = ttsEnabled && ttsAudioResults.size > 0
      const actualVideoDurationMs = timestampRecorder.getTotalVideoDurationMs()
      // targetFrames 是 60Hz 故事帧数；成片帧 n 覆盖故事帧 n，按编码帧率换算：
      // ceil(storyFrames × fps / 60)。用浮点 ceil 会把 835.0000004 收成 836，
      // 所以交给 videoFrameCountForStoryFrames 做整数换算（也用于上面的帧泵目标）。
      const totalDurationMs = Math.max(
        actualVideoDurationMs + endingEnvelopeMs,
        Math.round((finalFrameCount / encodeFps) * 1000)
      )
      const actualStartTimesMs = snippets.map((_, index) =>
        timestampRecorder.getVideoRelativeStartTimeMs(index)
      )
      const audioTask = (async (): Promise<string | undefined> => {
        if (isSegmentWorker) return undefined
        if (!(hasTtsTracks || bgmActive || sePlan.hasChanges)) return undefined

        const audioPlacements = hasTtsTracks
          ? timestampRecorder.buildAudioTrackPlacements(ttsAudioResults)
          : []
        const useSharedMixFile = segmentPrepareOnly && Boolean(options.segmentSharedDir)
        const targetMixPath = useSharedMixFile
          ? `${options.segmentSharedDir}/mixed-${sharedWriteId}.wav`
          : undefined

        if (useRustAudio) {
          try {
            const rustBgm = bgmPlan.hasChanges
              ? bgmPlan.getRustCues(actualStartTimesMs)
              : { cues: [], volumeTweens: [] }
            const rustSeCues = sePlan.hasChanges ? sePlan.getRustCues(actualStartTimesMs) : []
            const voices = audioPlacements.map((placement) => ({
              startMs: placement.startTimeMs,
              endMs: placement.endTimeMs,
              audioBase64: this.arrayBufferToBase64(placement.audioBuffer)
            }))
            const resp = await fetch('/bridge/rust/mix-audio-plan', {
              method: 'POST',
              headers: this.bridgeFetchHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({
                durationMs: totalDurationMs,
                ...(targetMixPath ? { outputPath: targetMixPath } : {}),
                ...(!segmentPrepareOnly
                  ? {
                      encodeAac: true,
                      audioBitrate: options.apiAudioBitrate ?? '128k'
                    }
                  : {}),
                ...(bgmActive || bgmPlan.hasChanges
                  ? {
                      bgm: {
                        enabled: bgmEnabled,
                        volume: bgmConfig?.volume ?? 0.35,
                        ...(useGlobalBgm && bgmConfig?.path
                          ? { globalPath: resolveBgmUrl(bgmConfig.path) }
                          : {}),
                        cues: rustBgm.cues,
                        volumeTweens: rustBgm.volumeTweens
                      }
                    }
                  : {}),
                ...(rustSeCues.length > 0 ? { se: { cues: rustSeCues } } : {}),
                ...(voices.length > 0 ? { voices } : {})
              })
            })
            if (resp.ok) {
              const resJson = (await resp.json()) as {
                ok?: boolean
                outputPath?: string
                elapsedMs?: number
              }
              if (resJson?.ok && resJson.outputPath) {
                this.logger.info(
                  `Rust mixAudioPlan finished in ${resJson.elapsedMs ?? 0}ms → ${resJson.outputPath}`
                )
                this.lipSync.clearDecodedCaches()
                return resJson.outputPath
              }
            } else if (resp.status === 503) {
              this.rustAudioUnavailable = true
            }
          } catch (rustMixErr) {
            this.logger.warn('Rust mix-audio-plan failed, falling back to AudioMuxer:', rustMixErr)
          }
          bgmBuffer = await loadFallbackJsAudio()
        }

        if (bgmPlan.hasChanges) {
          audioMuxer.setBgmCues(bgmPlan.build(actualStartTimesMs, useGlobalBgm ? bgmBuffer : null))
        }
        if (sePlan.hasChanges) {
          audioMuxer.setSeCues(sePlan.build(actualStartTimesMs))
        }
        if (hasTtsTracks) {
          for (const placement of audioPlacements) {
            audioMuxer.addAudioTrack({
              audioBuffer: placement.audioBuffer,
              pcmData: placement.pcmData,
              startTime: placement.startTimeMs,
              endTime: placement.endTimeMs,
              characterName: placement.characterName,
              text: placement.text
            })
          }
        }

        const mixInputBgm = bgmBuffer || undefined
        const muxer = audioMuxer as unknown as {
          mixToInt16Chunks?: (durationMs: number, bgm?: AudioBuffer) => AsyncGenerator<Int16Array>
          createWavHeader?: (durationMs: number) => ArrayBuffer
          mixToInt16Interleaved?: (durationMs: number, bgm?: AudioBuffer) => Promise<Int16Array>
          encodeWavFromInt16?: (pcm: Int16Array) => ArrayBuffer
          mixAudioTracks?: (durationMs: number, bgm?: AudioBuffer) => Promise<AudioBuffer>
          audioBufferToWav?: (buffer: AudioBuffer) => Promise<ArrayBuffer>
        }

        let path: string
        if (
          typeof muxer.mixToInt16Chunks === 'function' &&
          typeof muxer.createWavHeader === 'function'
        ) {
          // 流式：先写 44 字节头，再按块追加 Int16 PCM；不再分配整段 Int16 + WAV
          path = useSharedMixFile
            ? `${options.segmentSharedDir}/mixed-${sharedWriteId}.wav`
            : await window.electron.ipcRenderer.invoke('electron:write-temp-file', {
                data: new ArrayBuffer(0),
                prefix: 'mss-audio',
                extension: 'wav'
              })
          try {
            await window.electron.ipcRenderer.invoke('electron:append-to-file', {
              filePath: path,
              data: new Uint8Array(muxer.createWavHeader(totalDurationMs))
            })
            for await (const chunk of muxer.mixToInt16Chunks(totalDurationMs, mixInputBgm)) {
              await window.electron.ipcRenderer.invoke('electron:append-to-file', {
                filePath: path,
                // bridge 客户端只把 ArrayBuffer/Uint8Array 识别为二进制参数
                data: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              })
            }
          } catch (error) {
            if (!useSharedMixFile) {
              await window.electron.ipcRenderer
                .invoke('electron:delete-temp-file', { filePath: path })
                .catch(() => undefined)
            }
            throw error
          }
        } else {
          let wavBuffer: ArrayBuffer
          if (
            typeof muxer.mixToInt16Interleaved === 'function' &&
            typeof muxer.encodeWavFromInt16 === 'function'
          ) {
            const pcm = await muxer.mixToInt16Interleaved(totalDurationMs, mixInputBgm)
            wavBuffer = muxer.encodeWavFromInt16(pcm)
          } else {
            const mixedAudioBuffer = await muxer.mixAudioTracks!(totalDurationMs, mixInputBgm)
            wavBuffer = await muxer.audioBufferToWav!(mixedAudioBuffer)
          }
          if (useSharedMixFile) {
            path = `${options.segmentSharedDir}/mixed-${sharedWriteId}.wav`
            await window.electron.ipcRenderer.invoke('electron:append-to-file', {
              filePath: path,
              data: new Uint8Array(wavBuffer)
            })
          } else {
            path = await window.electron.ipcRenderer.invoke('electron:write-temp-file', {
              data: wavBuffer,
              prefix: 'mss-audio',
              extension: 'wav'
            })
          }
        }
        this.lipSync.clearDecodedCaches()
        return path
      })()

      await endingEnvelopeTask
      await framePump
      if (pumpError) throw pumpError

      concurrentPipeline.markRenderEnd()
      timestampRecorder.logSummary()

      // 帧泵/收尾封包都已结束；编码冲刷和最终 MP4 定位写必须回到真实时钟。
      // 假时钟下最后一块 muxer 数据可能一直等不到下一次 tick，长片会卡在
      // 片尾分块写入直到客户端超时。
      virtualClock.uninstall()

      const finishStart = virtualClock.realTimeMs()
      if (segmentPrepareOnly) {
        const [audioFilePath] = await Promise.all([
          audioTask.then((res) => {
            audioMs = virtualClock.realTimeMs() - finishStart
            return res
          }),
          Promise.allSettled(sharedTtsUploadTasks)
        ])
        sinks.audioFilePath = null
        const videoDurationMs = (finalFrameCount / Math.max(1, encodeFps)) * 1000
        const timings: Record<string, number> = {
          pumpMs: Math.round(pumpMs),
          tickMs: Math.round(tickMs),
          renderMs: 0,
          snapshotMs: 0,
          ttsSetupMs: Math.round(ttsSetupMs),
          ttsWaitMs: Math.round(ttsWaitMs),
          encodeMs: 0,
          audioMs: Math.round(audioMs),
          invokeMs: 0,
          frames: finalFrameCount,
          encodedFrames: finalFrameCount,
          videoDurationMs: Math.round(videoDurationMs),
          wallMs: Math.round(virtualClock.realTimeMs() - realStart),
          avgPumpFps: 0
        }
        // prepare 阶段耗时分解：ticker.update（Live2D 模拟）/ 定时器 / 同帧续体 / 微任务冲刷 / 步进订阅
        const stepProfile = virtualClock.takeStepProfile?.()
        if (stepProfile) {
          timings.steps = stepProfile.steps
          timings.stepTickerMs = Math.round(stepProfile.tickerMs)
          timings.stepTimerMs = Math.round(stepProfile.timerMs)
          timings.stepAwaitMs = Math.round(stepProfile.sameFrameAwaitMs)
          timings.stepFlushMs = Math.round(stepProfile.flushMs)
          timings.stepOnStepMs = Math.round(stepProfile.onStepMs)
          timings.stepScanMs = Math.round(stepProfile.scanMs)
          timings.stepClockTickMs = Math.round(stepProfile.clockTickMs)
          timings.stepCallbackMs = Math.round(stepProfile.callbackMs)
          timings.stepTimerFires = stepProfile.timerFires
          timings.stepMaxPendingTimers = stepProfile.maxPendingTimers
        }
        const vertexStats = (
          await import('../model/AdvancedModel')
        ).default.takeVertexUpdateStats?.()
        if (vertexStats) {
          timings.coreUpdateRan = vertexStats.ran
          timings.coreUpdateSkipped = vertexStats.skipped
        }
        this.logger.info(
          `[Export] prep 分解：steps=${stepProfile?.steps ?? 0} ticker=${Math.round(stepProfile?.tickerMs ?? 0)}ms ` +
            `timer=${Math.round(stepProfile?.timerMs ?? 0)}ms await=${Math.round(stepProfile?.sameFrameAwaitMs ?? 0)}ms ` +
            `flush=${Math.round(stepProfile?.flushMs ?? 0)}ms onStep=${Math.round(stepProfile?.onStepMs ?? 0)}ms ` +
            `coreUpdate ran=${vertexStats?.ran ?? 0} skipped=${vertexStats?.skipped ?? 0}`
        )
        const prepResult: ExportResult = {
          success: true,
          duration: videoDurationMs / 1000,
          frameCount: finalFrameCount,
          timings
        }
        const prepTtsOutcomes = new Map<
          number,
          { status?: 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'; error?: string }
        >()
        if (ttsEnabled) {
          for (let idx = 0; idx < snippets.length; idx++) {
            if (snippets[idx].type !== 'Talk') continue
            const outcome = concurrentPipeline.getTTSResult?.(idx)
            if (outcome) {
              prepTtsOutcomes.set(idx, {
                ...(outcome.status ? { status: outcome.status } : {}),
                ...(outcome.error ? { error: outcome.error } : {})
              })
            }
          }
        }
        this.attachDiagnostics(
          prepResult,
          snippets,
          timeline,
          timestampRecorder,
          ttsAudioResults,
          'fast',
          options,
          ttsEnabled,
          prepTtsOutcomes
        )
        prepResult.prepared = {
          totalFrames: finalFrameCount,
          encodeFps,
          audioFilePath,
          ttsWavs: preparedTtsWavs,
          diagnostics: prepResult.diagnostics,
          timings
        }
        return prepResult
      }

      const finishVideoSink = async (): Promise<string> => {
        if (sinks.encoder) {
          return sinks.encoder.finish()
        }
        const path = await sinks.jpegSink!.finish()
        if (sinks.jpegSink!.isPipeMode) {
          sinks.pipeTempDir = path.replace(/[\\/][^\\/]*$/, '')
        }
        return path
      }

      const [audioFilePath, videoFilePath] = await Promise.all([
        audioTask.then((res) => {
          audioMs = virtualClock.realTimeMs() - finishStart
          return res
        }),
        finishVideoSink().then((res) => {
          encodeMs = virtualClock.realTimeMs() - finishStart
          return res
        })
      ])
      sinks.audioFilePath = audioFilePath ?? null

      onProgress({
        stage: 'saving',
        current: 1,
        total: 1,
        message: '正在合成视频...',
        percentage: 95
      })

      const outputPath = options.apiOutputPath ?? ''
      const audioBitrate = options.apiAudioBitrate ?? '128k'

      let saveResult: { success: boolean; error?: string; fileSize?: number }
      const invokeStart = virtualClock.realTimeMs()
      if (sinks.encoder || sinks.jpegSink?.isPipeMode) {
        // WebCodecs 的硬件编码器经常输出 full-range/yuvj420p 且带 sRGB TRC；
        // 此时必须让宿主按统一 BT.709/tv 滤镜链重编码，不能直接 copy 容器。
        const codecPlan = resolveRemuxCodecPlan(options.codec, sinks.encoder)
        saveResult = await window.electron.ipcRenderer.invoke(
          'electron:api-remux-video-from-files',
          {
            videoPath: videoFilePath,
            audioPath: audioFilePath,
            outputPath,
            audioBitrate,
            frameCount: finalFrameCount,
            fps: encodeFps,
            ...(codecPlan.targetCodec ? { codec: codecPlan.targetCodec } : {}),
            ...(sinks.encoder
              ? {
                  transcode: codecPlan.transcode,
                  inputWidth: outW,
                  inputHeight: outH,
                  crf: options.apiCrf ?? options.crf ?? 23,
                  recordedBitrate: bitrate,
                  inputCodec: codecPlan.encoderCodec
                }
              : {})
          }
        )
        if (sinks.encoder) {
          this.lastEncoderLabel = codecPlan.transcode
            ? `webcodecs-${codecPlan.encoderCodec}+${codecPlan.finalCodec === 'hevc' ? 'hevc_qsv' : 'ffmpeg'}`
            : `webcodecs-${codecPlan.encoderCodec}`
          this.lastConvert = codecPlan.needsColorConversion ? 'ffmpeg' : 'browser'
        }
      } else {
        const framesDir = sinks.framesDir || videoFilePath
        if (!framesDir) throw new Error('JPEG frame sink produced no frames directory')
        saveResult = await window.electron.ipcRenderer.invoke('electron:api-encode-frames-video', {
          framesDir,
          audioPath: audioFilePath,
          outputPath,
          fps: encodeFps,
          audioBitrate,
          inputWidth: outW,
          inputHeight: outH
        })
      }
      invokeMs = virtualClock.realTimeMs() - invokeStart

      if (!saveResult?.success) {
        throw new Error(saveResult?.error || 'Video assembly failed on host')
      }

      WebGLValidationProbe.markWarm(this.app)

      // API 的 duration 必须描述成片本身（frameCount / fps），不是渲染墙钟耗时。
      // encodedFrames 是 WebCodecs 实际编码帧数；多出的一帧只用于冲刷编码器，
      // 由宿主按 frameCount 截断，避免写成片尾多一帧。
      const videoDurationMs = (finalFrameCount / Math.max(1, encodeFps)) * 1000
      const timings: Record<string, number> = {
        pumpMs: Math.round(pumpMs),
        tickMs: Math.round(tickMs),
        renderMs: Math.round(renderMs),
        snapshotMs: Math.round(snapshotMs),
        ttsSetupMs: Math.round(ttsSetupMs),
        ttsWaitMs: Math.round(ttsWaitMs),
        encodeMs: Math.round(encodeMs),
        audioMs: Math.round(audioMs),
        invokeMs: Math.round(invokeMs),
        frames: finalFrameCount,
        encodedFrames: frameIndex,
        skippedStaticFrames,
        videoDurationMs: Math.round(videoDurationMs),
        // 墙钟耗时保留在 timings，供性能排查；不再冒充 API 的 duration
        wallMs: Math.round(virtualClock.realTimeMs() - realStart),
        avgPumpFps: pumpMs > 0 ? Math.round((frameIndex / (pumpMs / 1000)) * 10) / 10 : 0
      }
      {
        const stepProfile = virtualClock.takeStepProfile?.()
        if (stepProfile) {
          timings.steps = stepProfile.steps
          timings.stepTickerMs = Math.round(stepProfile.tickerMs)
          timings.stepTimerMs = Math.round(stepProfile.timerMs)
          timings.stepAwaitMs = Math.round(stepProfile.sameFrameAwaitMs)
          timings.stepFlushMs = Math.round(stepProfile.flushMs)
          timings.stepOnStepMs = Math.round(stepProfile.onStepMs)
          timings.stepScanMs = Math.round(stepProfile.scanMs)
          timings.stepClockTickMs = Math.round(stepProfile.clockTickMs)
          timings.stepCallbackMs = Math.round(stepProfile.callbackMs)
          timings.stepTimerFires = stepProfile.timerFires
          timings.stepMaxPendingTimers = stepProfile.maxPendingTimers
          this.logger.info(
            `[Export] 步进分解：steps=${stepProfile.steps} ticker=${Math.round(stepProfile.tickerMs)}ms ` +
              `timer=${Math.round(stepProfile.timerMs)}ms（scan=${Math.round(stepProfile.scanMs)} ` +
              `clockTick=${Math.round(stepProfile.clockTickMs)} callback=${Math.round(stepProfile.callbackMs)} ` +
              `await=${Math.round(stepProfile.sameFrameAwaitMs)}）flush=${Math.round(stepProfile.flushMs)}ms ` +
              `onStep=${Math.round(stepProfile.onStepMs)}ms fires=${stepProfile.timerFires} maxTimers=${stepProfile.maxPendingTimers}`
          )
        }
      }

      const result = {
        success: true,
        duration: videoDurationMs / 1000,
        frameCount: finalFrameCount,
        outputSize: saveResult.fileSize,
        timings
      }

      this.logger.info(
        `Fast export phase timings: pump=${pumpMs.toFixed(0)}ms ` +
          `(tick=${tickMs.toFixed(0)}ms render=${renderMs.toFixed(0)}ms ` +
          `capture=${snapshotMs.toFixed(0)}ms skippedStatic=${skippedStaticFrames}) ` +
          `ttsWait=${ttsWaitMs.toFixed(0)}ms encode=${encodeMs.toFixed(0)}ms ` +
          `audio=${audioMs.toFixed(0)}ms invoke=${invokeMs.toFixed(0)}ms ` +
          `frames=${frameIndex} ` +
          `avgPumpFps=${pumpMs > 0 ? (frameIndex / (pumpMs / 1000)).toFixed(1) : '0'}`
      )
      this.logger.info('Fast export completed', result)
      const fastTtsOutcomes = new Map<
        number,
        { status?: 'ok' | 'unconfigured_voice' | 'non_verbal_skip' | 'error'; error?: string }
      >()
      if (ttsEnabled) {
        for (let idx = 0; idx < snippets.length; idx++) {
          if (snippets[idx].type !== 'Talk') continue
          const outcome = concurrentPipeline.getTTSResult?.(idx)
          if (outcome) {
            fastTtsOutcomes.set(idx, {
              ...(outcome.status ? { status: outcome.status } : {}),
              ...(outcome.error ? { error: outcome.error } : {})
            })
          }
        }
      }
      this.attachDiagnostics(
        result,
        snippets,
        timeline,
        timestampRecorder,
        ttsAudioResults,
        'fast',
        options,
        ttsEnabled,
        fastTtsOutcomes
      )
      return result
    } catch (error) {
      WebGLValidationProbe.invalidate(this.app)
      markStageReady()
      animationSteps.resetExportStepHandlers?.()
      animationSteps.setExportStepDriver?.(false)
      resetExportMotionLoads()
      snippetDrivesClock = true
      setPumpPaused(false)
      pumpDone = true
      sinks.encoder?.dispose()
      if (sinks.jpegSink) {
        await sinks.jpegSink.dispose().catch(() => undefined)
      }
      await framePump.catch(() => undefined)
      this.logger.error('Fast export failed', error)
      throw error
    } finally {
      this.signal?.removeEventListener('abort', abortFastWait)
      // 顶点更新抑制只属于导出快进；无论成功/失败/取消都必须恢复，避免空闲页面的模型永久不更新顶点。
      try {
        ;(
          this.app as unknown as { setExportVertexUpdateSuppressed?: (v: boolean) => void }
        ).setExportVertexUpdateSuppressed?.(false)
      } catch {
        /* app may already be destroyed */
      }
      ;(
        this.app as unknown as {
          onTalkSpeechStart?: ((snippetIndex: number, wallMs: number) => void) | null
        }
      ).onTalkSpeechStart = null
      animationSteps.resetExportStepHandlers?.()
      animationSteps.setExportStepDriver?.(false)
      try {
        const strategy = this.app.snippetStrategyManager as unknown as {
          onSnippetStarted?: ((snippetIndex: number) => void) | null
        }
        if (strategy) strategy.onSnippetStarted = null
      } catch {
        /* app may already be destroyed */
      }
      Ticker.shared.maxFPS = prevTickerMaxFps
      try {
        virtualClock.uninstall()
      } catch {
        /* already uninstalled */
      }
      try {
        this.app.pixiApplication.ticker.start()
        this.logger.info('Fast export: app render ticker restored')
      } catch {
        /* renderer may already be destroyed */
      }
      sinks.encoder?.dispose()
      if (sinks.jpegSink) await sinks.jpegSink.dispose()
      try {
        sinks.sceneRT?.destroy(true)
      } catch {
        /* texture may already be destroyed */
      }
      sinks.sceneRT = null
      this.lipSync.reset()
      const framesRootDir =
        typeof sinks.framesDir === 'string' ? sinks.framesDir.replace(/[\\/]+frames$/, '') : null
      await this.removeTempPaths([
        sinks.tempBaseDir,
        framesRootDir,
        sinks.audioFilePath,
        sinks.pipeTempDir
      ])
      await concurrentPipeline.dispose()
      audioMuxer.dispose()
      this.app.ttsManager?.clearAudioTracks()
    }
  }

  private async prepareStreamRecording(
    options: VideoExportOptions,
    _onProgress: InternalProgressCallback
  ): Promise<{ canvas: HTMLCanvasElement; snippets: SnippetData[]; captureFps: number }> {
    const isApiMode = options.apiMode === true

    AnimationManager.setExportMode(true)
    AnimationManager.exportSpeedMultiplier = 1
    const fastFpsCap = Math.max(1, Math.min(options.fastFps ?? 30, options.fps))
    AnimationManager.exportTargetFPS = Math.max(STORY_FPS, fastFpsCap)
    AnimationManager.exportEncodeFPS = fastFpsCap

    const captureFps = options.fps

    if (isApiMode) {
      this.logger.info('API mode: skipping story reload, using pre-initialized story data')
    }

    const canvas = this.app.pixiApplication.view as HTMLCanvasElement
    this.logger.info(`Canvas size: ${canvas.width}x${canvas.height}`)

    if (canvas.width === 0 || canvas.height === 0) {
      throw ExportError.invalidCanvas(canvas.width, canvas.height)
    }

    const snippets = this.app.storyManager.snippets

    await this.validationProbe.validateBeforeExport(canvas, {
      segmentPrepareOnly: options.segmentPrepareOnly
    })

    if (!options.segmentPrepareOnly) {
      await this.validationProbe.prewarmStoryModels()
    }

    return { canvas, snippets, captureFps }
  }

  private async initializeExport(
    _options: VideoExportOptions,
    onProgress: InternalProgressCallback
  ): Promise<void> {
    this.logger.info('Initializing export')

    onProgress({
      stage: 'initializing',
      current: 0,
      total: 1,
      message: '正在初始化渲染器…',
      percentage: 0
    })

    await this.yieldToBrowser()
  }

  private getJpegQuality(quality: 'draft' | 'standard' | 'high'): number {
    switch (quality) {
      case 'draft':
        return 0.7
      case 'standard':
        return 0.8
      case 'high':
      default:
        return 0.85
    }
  }

  private async handleExportError(error: unknown): Promise<ExportResult> {
    this.logger.error('Export failed', error)
    throw error
  }

  private cleanup(): void {
    AnimationManager.setExportMode(false)
    AnimationManager.exportSpeedMultiplier = 1
    this.app.exporting = false
    this.app.lastSnippetActualDurationMs = 0

    this.app.ttsManager?.clearAudioTracks()
    ;(Ticker.shared as { stop?: () => void })?.stop?.()

    this.logger.info('Export cleanup completed, Ticker stopped to reduce GPU idle usage')
  }

  destroy(): void {
    this.abort()
    this.logger.info('VideoExportManager destroyed')
  }
}
