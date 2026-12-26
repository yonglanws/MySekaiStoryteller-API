import type { SnippetData } from '../../../../common/types/Story'
import type { SnippetTimelineEntry } from '../TTSManager'
import type { SnippetTimestampRecorder } from './SnippetTimestampRecorder'
import type { MotionTraceEvent } from './MotionTraceCollector'
import type { ExportLogRecord } from './ExportLogBus'
import { hasSpeakableSpeechText, isJapaneseSpeechText } from '../../../../common/tts/speechText'
import { isThinkingTalkSnippet } from '../../../../common/official/innerThought'
import { normalizeIrodoriSpeechText } from '../../../../common/tts/irodori'
import { bakeStoryPlan } from '../../../../common/export/storyPlan'
import {
  PLAYCORE_WARMUP_FRAMES,
  videoFrameCountForStoryFrames
} from '../../../../common/official/timing'
import type {
  DiagnosticAction,
  DiagnosticSnippet,
  DiagnosticTtsLine,
  DiagnosticTtsStatus,
  ExportDiagnostics
} from '../../../../common/types/ExportDiagnostics'

export type {
  DiagnosticAction,
  DiagnosticSnippet,
  DiagnosticTtsLine,
  DiagnosticTtsStatus,
  ExportDiagnostics
} from '../../../../common/types/ExportDiagnostics'

export interface ExportDiagnosticsInput {
  snippets: SnippetData[]
  timeline: SnippetTimelineEntry[]
  timestamps: SnippetTimestampRecorder
  ttsResults: Map<number, { durationMs: number; characterName: string; text: string }>
  motion: MotionTraceEvent[]
  logs: ExportLogRecord[]
  exportMeta: ExportDiagnostics['export']
  provider?: string
  ttsEnabled?: boolean
  storyCounts?: { models: number; images: number }
  motionSettleMs?: Map<number, number>
  /** 计划层确定性 gate：`modelId|motion` -> clip 帧数（优先于运行时 settle）。 */
  motionClipFrames?: ReadonlyMap<string, number>
  /** 每句 TTS 结果分类（无音色 / 非语言跳过 / 真实失败），用于消除伪告警。 */
  ttsOutcomes?: ReadonlyMap<
    number,
    {
      status?: DiagnosticTtsStatus | 'ok' | 'non_verbal_skip'
      error?: string
    }
  >
  /** tts.characters 里配置了音色的角色名列表（用于判断无音色角色）。 */
  configuredVoices?: ReadonlyArray<string>
}

const TTS_STATUS_LABELS: Record<DiagnosticTtsStatus, string> = {
  ok: '已合成',
  unconfigured_voice: '无配置音色（预期静默/按文案估算时长）',
  skipped_non_verbal: '非语言/纯标点行（主动跳过）',
  error: 'Irodori 合成失败',
  disabled: 'TTS 未启用'
}

function speakerHasConfiguredVoice(
  speaker: string,
  configuredVoices: ReadonlyArray<string> | undefined
): boolean | null {
  if (!configuredVoices) return null
  const name = speaker.trim()
  if (!name) return false
  return configuredVoices.some((configured) => {
    const c = configured.trim()
    if (!c) return false
    return c === name || c.includes(name) || name.includes(c)
  })
}

function isStandingPoseName(name: string | undefined): boolean {
  if (!name) return false
  return /(?:^|-)(?:default|stand)\d*$/i.test(name)
}

function snippetActions(snippet: SnippetData, durationMs: number): DiagnosticAction[] {
  const actions: DiagnosticAction[] = []
  const data = ((snippet as { data?: unknown }).data ?? {}) as {
    motion?: string
    facial?: string
    modelId?: number
    actions?: Array<{ at: number; modelId: number; motion?: string; facial?: string }>
  }
  if (data.motion || data.facial) {
    actions.push({
      at: 0,
      modelId: (data as { modelId?: number }).modelId ?? -1,
      ...(data.motion ? { motion: data.motion } : {}),
      ...(data.facial ? { facial: data.facial } : {}),
      cueAtMs: 0
    })
  }
  for (const action of data.actions ?? []) {
    actions.push({
      ...action,
      cueAtMs: Math.round(Math.max(0, action.at) * Math.max(0, durationMs))
    })
  }
  return actions
}

export {
  sanitizeDiagnostics,
  formatDiagnosticsText
} from '../../../../common/export/diagnosticsFormat'

export function buildExportDiagnostics(input: ExportDiagnosticsInput): ExportDiagnostics {
  const timelineByIndex = new Map(input.timeline.map((entry) => [entry.snippetIndex, entry]))
  const diagnostics: DiagnosticSnippet[] = []
  const tts: DiagnosticTtsLine[] = []
  const anomalies: string[] = []
  let plannedDurationMs = 0
  let actualDurationMs = 0
  let driftSum = 0
  let driftCount = 0
  let ttsTotalMs = 0
  let layoutAppears = 0
  let layoutClears = 0
  let previousDriftMs = 0
  let ttsOkLines = 0
  let ttsUnconfiguredVoiceLines = 0
  let ttsSkippedNonVerbalLines = 0
  let ttsFailedLines = 0

  input.snippets.forEach((snippet, index) => {
    const planned = timelineByIndex.get(index)
    const actual = input.timestamps.getSnippetTimestamp(index)
    const delayMs = Math.round(Math.max(0, Number(snippet.delay) || 0) * 1000)
    // TimelineCalculator 已把前置栅栏与 snippet.delay 烘焙进 startTimeMs；
    // VideoExportManager 的 timestampRecorder 在 runDelay 之前打起点标记，
    // 所以墙钟起点对应 delayStartTimeMs = startTimeMs - delayMs，墙钟时长包含 delayMs + durationMs。
    const rawDelayStart = (planned as { delayStartTimeMs?: number } | undefined)?.delayStartTimeMs
    const plannedStartMs =
      rawDelayStart !== undefined
        ? rawDelayStart
        : Math.max(0, (planned?.startTimeMs ?? 0) - delayMs)
    const plannedDuration = (planned?.durationMs ?? 0) + delayMs
    // 诊断的 0 点是 timeline 的 0（故事帧 10）；成片帧 0 比它早 PlayCore 预热帧，
    // 音频 placement 仍用成片原点（getVideoRelativeStartTimeMs）。
    const timelineStartWallMs =
      typeof input.timestamps.getTimelineStartWallMs === 'function'
        ? input.timestamps.getTimelineStartWallMs()
        : input.timestamps.getRenderStartWallMs()
    const actualStartMs = actual
      ? Math.round(Math.max(0, actual.wallStartMs - timelineStartWallMs))
      : null
    const actualDuration = actual ? Math.round(Math.max(0, actual.wallDurationMs)) : null
    const driftMs = actualStartMs === null ? null : Math.round(actualStartMs - plannedStartMs)
    const durationDriftMs =
      actualDuration === null ? null : Math.round(actualDuration - plannedDuration)
    plannedDurationMs += plannedDuration
    if (actualDuration !== null) actualDurationMs += actualDuration
    if (driftMs !== null) {
      driftSum += Math.abs(driftMs)
      driftCount++
      // 长片里 1~3ms/句的渲染开销会累积成 1~2s 的固定偏移，这不是“某句卡住”。
      // 只报突然新增的漂移，避免 10 分钟剧情在超过 1s 后每句都刷一条假异常。
      const driftJumpMs = Math.abs(driftMs - previousDriftMs)
      if (snippet.type !== 'ChangeBgm' && Math.abs(driftMs) > 250 && driftJumpMs > 100) {
        anomalies.push(
          `snippets[${index}] ${snippet.type} 时间线漂移 ${driftMs}ms（较上一句 +${driftJumpMs}ms，计划 ${plannedStartMs}ms，实际 ${actualStartMs}ms）`
        )
      }
      previousDriftMs = driftMs
    }
    if (
      durationDriftMs !== null &&
      Math.abs(durationDriftMs) > 500 &&
      snippet.type !== 'Talk' &&
      snippet.type !== 'ChangeBgm'
    ) {
      anomalies.push(
        `snippets[${index}] ${snippet.type} 实际时长 ${actualDuration}ms 与计划 ${plannedDuration}ms 相差 ${durationDriftMs}ms`
      )
    }

    const data = ((snippet as { data?: unknown }).data ?? {}) as {
      speaker?: string
      content?: string
      ttsText?: string
      motion?: string
      facial?: string
      modelId?: number
    }
    if (snippet.type === 'LayoutAppear') {
      // 官方语料里大量 Appear 本来就不带动作；生成端只在首句没有动作时才写入场
      // motion，其余交给紧随其后的 Talk，不能逐条报异常。
      layoutAppears++
    }
    if (snippet.type === 'LayoutClear') layoutClears++

    const actions = snippetActions(snippet, actualDuration ?? plannedDuration)
    if (snippet.type === 'Talk') {
      for (const action of actions) {
        if (!Number.isFinite(action.at) || action.at < 0 || action.at > 1) {
          anomalies.push(`snippets[${index}] Talk 动作 at=${action.at} 超出 [0, 1] 范围`)
        }
      }
    }

    const ttsDurationMs =
      snippet.type === 'Talk'
        ? (input.ttsResults.get(index)?.durationMs ?? planned?.ttsDurationMs ?? 0)
        : 0
    if (snippet.type === 'Talk') {
      ttsTotalMs += ttsDurationMs
      const ttsText = typeof data.ttsText === 'string' ? data.ttsText : ''
      const content = typeof data.content === 'string' ? data.content : ''
      const speaker = typeof data.speaker === 'string' ? data.speaker : ''
      const hasSpokenContent = /[\p{L}\p{N}]/u.test(content || ttsText)
      const japanese = isJapaneseSpeechText(ttsText)
      const ttsActive = input.ttsEnabled !== false
      const outcome = input.ttsOutcomes?.get(index)
      let status: DiagnosticTtsStatus
      if (!ttsActive) {
        status = 'disabled'
      } else if (isThinkingTalkSnippet(snippet)) {
        // 内心独白主动静默：计入 skipped_non_verbal，绝不记为合成失败或触发缺日文/无时长异常。
        status = 'skipped_non_verbal'
      } else if (ttsDurationMs > 0) {
        status = 'ok'
      } else if (outcome?.status) {
        status =
          outcome.status === 'ok'
            ? 'ok'
            : outcome.status === 'non_verbal_skip'
              ? 'skipped_non_verbal'
              : outcome.status
      } else if (!hasSpeakableSpeechText(content) && !hasSpeakableSpeechText(ttsText)) {
        status = 'skipped_non_verbal'
      } else if (
        input.provider === 'irodori' &&
        normalizeIrodoriSpeechText(ttsText || content).skip === true
      ) {
        status = 'skipped_non_verbal'
      } else if (input.provider === 'irodori') {
        const voiceConfigured = speakerHasConfiguredVoice(speaker, input.configuredVoices)
        status = voiceConfigured === false ? 'unconfigured_voice' : 'error'
      } else {
        status = 'error'
      }

      if (status === 'ok') ttsOkLines += 1
      else if (status === 'unconfigured_voice') ttsUnconfiguredVoiceLines += 1
      else if (status === 'skipped_non_verbal') ttsSkippedNonVerbalLines += 1
      else if (status === 'error') ttsFailedLines += 1

      if (
        ttsActive &&
        input.provider === 'irodori' &&
        hasSpokenContent &&
        !japanese &&
        status !== 'unconfigured_voice' &&
        status !== 'skipped_non_verbal'
      ) {
        anomalies.push(`snippets[${index}] Talk 缺少日文 ttsText，Irodori 会拒绝合成`)
      }
      if (
        ttsActive &&
        input.provider === 'irodori' &&
        hasSpokenContent &&
        ttsDurationMs <= 0 &&
        status === 'error'
      ) {
        anomalies.push(`snippets[${index}] Talk 没有 TTS 时长，Irodori 合成可能失败`)
      }
      tts.push({
        index,
        speaker,
        contentChars: (data.content ?? '').length,
        ttsTextChars: ttsText.length,
        japanese,
        durationMs: ttsDurationMs,
        plannedDurationMs: plannedDuration,
        synthesisText: (ttsText || data.content || '').slice(0, 120),
        status,
        statusLabel: TTS_STATUS_LABELS[status],
        ...(outcome?.error ? { error: outcome.error } : {})
      })
    }

    diagnostics.push({
      index,
      type: snippet.type,
      wait: Boolean(snippet.wait),
      delayMs: Math.round(Math.max(0, snippet.delay) * 1000),
      plannedStartMs,
      plannedDurationMs: plannedDuration,
      actualStartMs,
      actualDurationMs: actualDuration,
      driftMs,
      durationDriftMs,
      durationSource: planned?.durationSource,
      ...(data.speaker ? { speaker: data.speaker } : {}),
      ...(data.content ? { content: data.content.slice(0, 200) } : {}),
      ...(data.ttsText ? { ttsText: data.ttsText.slice(0, 200) } : {}),
      japaneseTts: snippet.type === 'Talk' ? isJapaneseSpeechText(data.ttsText ?? '') : null,
      ttsDurationMs,
      actions
    })
  })

  const plan = bakeStoryPlan(input.snippets, input.timeline, {
    motionSettleMs: input.motionSettleMs,
    motionClipFrames: input.motionClipFrames,
    exportFps: input.exportMeta.fps,
    ttsEnabled: input.ttsEnabled
  })
  const videoFps = input.exportMeta.videoFps ?? input.exportMeta.fps
  // 帧泵实际输出的帧数（fast 模式的 timings.encodedFrames）。plan 20268 故事帧、
  // 25fps 时应当是 ceil(20268×25/60)=8445 帧；差额说明帧泵/收尾没按输出帧数停。
  const pumpFrames = input.exportMeta.timings?.encodedFrames
  const expectedVideoFrames = videoFrameCountForStoryFrames(plan.totalFrames, videoFps)
  if (pumpFrames !== undefined) {
    if (input.exportMeta.frameCount !== expectedVideoFrames) {
      anomalies.push(
        `成片帧数 ${input.exportMeta.frameCount} 与 plan ${plan.totalFrames} 故事帧在 ` +
          `${videoFps}fps 下应有的 ${expectedVideoFrames} 帧不一致`
      )
    }
    if (pumpFrames !== input.exportMeta.frameCount) {
      anomalies.push(
        `帧泵实际输出 ${pumpFrames} 帧，与记录/截断用的 ${input.exportMeta.frameCount} 帧不一致`
      )
    }
  }
  const approximations = [
    'Pass 2 使用 PixiJS + pixi-live2d-display-advanced，不是 SSE 的原生 wgpu/Cubism Native 渲染器',
    `剧情时钟 60 fps，编码 ${input.exportMeta.fps} fps；导出仍是单浏览器实时录制/虚拟时钟，未实现 --jobs N 分段并行`,
    '未实现 3D MV、完整 UGUI 图集、S3 资产库与硬件编码选择',
    '动作收尾闸门按已预加载的非循环剪辑时长估算；循环动作不参与',
    'ProgressBehavior=0 的片段与前置任务同帧并发；Talk 与其它片段一样只看 ProgressBehavior',
    '物理摆动由依赖的 model3.json 驱动，未逐帧复刻 SSE 的确定性物理积分'
  ]

  const motionStarts = input.motion.filter((event) => event.event === 'started').length
  // 只有真实中途腰斩才计入 motionInterrupts：排除 LayoutAppear 静态兜底站姿
  // （startStandingPose）以及已播完 clipDurationMs 的正常换动作。
  const isRealMotionInterrupt = (event: (typeof input.motion)[number]): boolean => {
    if (event.event !== 'interrupted') return false
    if (event.standingPose === true) return false
    if (isStandingPoseName(event.previous ?? event.name)) return false
    if (
      typeof event.playedMs === 'number' &&
      typeof event.clipDurationMs === 'number' &&
      event.clipDurationMs > 0 &&
      event.playedMs >= event.clipDurationMs
    ) {
      return false
    }
    return true
  }
  const motionInterrupts = input.motion.filter(isRealMotionInterrupt)
  for (const event of motionInterrupts) {
    // 官方动作本来就是一整句一个 cue；短句/入场后第一句可能 500ms 就切换。
    // 只有 <400ms 才算“闪一下”（约 12 帧），值得写进 anomalies。
    // 入场动作被第一句台词接管是官方行为（Appear 只等淡入 7 帧），不算异常。
    const previousSnippet =
      event.snippetIndex > 0 ? input.snippets[event.snippetIndex - 1] : undefined
    if (previousSnippet?.type === 'LayoutAppear') continue
    if (event.playedMs !== undefined && event.playedMs < 400) {
      const interruptedName = event.previous ?? event.name
      anomalies.push(
        `snippets[${event.snippetIndex}] 动作 ${interruptedName} 播放 ${Math.round(event.playedMs)}ms 就被打断（<400ms）`
      )
    }
  }

  const summary = {
    models: input.storyCounts?.models ?? 0,
    images: input.storyCounts?.images ?? 0,
    snippets: input.snippets.length,
    talks: input.snippets.filter((snippet) => snippet.type === 'Talk').length,
    plannedDurationMs: Math.round(plannedDurationMs),
    actualDurationMs: Math.round(actualDurationMs),
    avgAbsDriftMs: driftCount > 0 ? Math.round(driftSum / driftCount) : 0,
    ttsLines: tts.length,
    ttsTotalMs: Math.round(ttsTotalMs),
    ttsOkLines,
    ttsUnconfiguredVoiceLines,
    ttsSkippedNonVerbalLines,
    ttsFailedLines,
    motionEvents: input.motion.length,
    motionStarts,
    motionInterrupts: motionInterrupts.length,
    layoutAppears,
    layoutClears,
    logEntries: input.logs.length,
    anomalies: anomalies.length
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    export: input.exportMeta,
    // 成片帧 n 显示故事帧 floor(n×60/videoFps)；60fps 时为 n。
    // PlayCore 预热帧（0..9）也在成片里，参考导出默认 --from 0。
    frameMap: {
      storyFps: plan.fps,
      videoFps,
      storyFrames: plan.totalFrames,
      videoFrames: input.exportMeta.frameCount,
      ...(pumpFrames !== undefined ? { pumpFrames } : {}),
      videoFrameToStoryFrame: videoFps === plan.fps ? 'n' : `floor(n*${plan.fps}/${videoFps})`,
      playcoreWarmupStoryFrames: PLAYCORE_WARMUP_FRAMES,
      timelineOriginStoryFrame: PLAYCORE_WARMUP_FRAMES
    },
    summary,
    snippets: diagnostics,
    tts,
    motions: input.motion,
    plan,
    approximations,
    anomalies,
    logs: input.logs
  }
}
