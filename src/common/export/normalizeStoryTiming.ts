import type { StoryData } from '../types/Story'
import {
  MAX_STORY_DURATION_MS,
  MAX_STORY_FRAMES,
  MAX_STORY_IMAGES,
  MAX_STORY_MODELS,
  MAX_STORY_SNIPPETS,
  RAW_EXPORT_MAX_WAIT_DURATION_MS,
  SNIPPET_DELAY_MAX_SECONDS
} from './timingLimits'

export {
  MAX_STORY_DURATION_MS,
  MAX_STORY_FRAMES,
  RAW_EXPORT_MAX_WAIT_DURATION_MS,
  SNIPPET_DELAY_MAX_SECONDS
}

export type StoryTimingErrorCode =
  | 'SNIPPETS_LIMIT_EXCEEDED'
  | 'MODELS_LIMIT_EXCEEDED'
  | 'IMAGES_LIMIT_EXCEEDED'
  | 'INVALID_SNIPPET_DELAY'
  | 'INVALID_WAIT_DURATION'
  | 'WAIT_DURATION_LIMIT_EXCEEDED'

/** 原始 /export 时间/规模硬上限违例：在 HTTP 边界映射为 400。 */
export class StoryTimingLimitError extends Error {
  readonly code: StoryTimingErrorCode
  readonly statusCode = 400

  constructor(code: StoryTimingErrorCode, message: string) {
    super(message)
    this.name = 'StoryTimingLimitError'
    this.code = code
  }
}

export interface StoryTimingWarning {
  code: 'DELAY_CLAMPED' | 'WAIT_DELAY_MERGED'
  snippetIndex: number
  message: string
}

export interface NormalizeRawExportTimingResult {
  story: StoryData
  warnings: StoryTimingWarning[]
}

/**
 * 原始 `/export`（非 AI）时间安全归一化：
 * - 严格按 Story schema 声明的单位，不做任何秒/毫秒启发式猜测；
 * - `snippet.delay` 在 schema 中是秒（BaseSnippet.runDelay 的 `delay * 1000`、storyPlan 的 `framesForSeconds(delay)`）：
 *   - 非 `Wait` 片段：夹断到 `[0, SNIPPET_DELAY_MAX_SECONDS]`（15s）并给出结构化 warning；
 *   - `Wait` 片段：将正 `delay`（秒）换算为毫秒合并进 `data.duration`（毫秒）并把 `delay` 归零，
 *     避免 `BaseSnippet.runDelay` 与 `WaitSnippet` 双重计时；
 * - 单条 `Wait` 合并后的 `data.duration` 超过 `RAW_EXPORT_MAX_WAIT_DURATION_MS`（30_000ms）或
 *   负延迟/非有限值/超数组上限直接抛 `StoryTimingLimitError`（HTTP 400）。
 */
export function normalizeRawExportTiming(story: StoryData): NormalizeRawExportTimingResult {
  const snippets = Array.isArray(story.snippets) ? story.snippets : []
  const models = Array.isArray(story.models) ? story.models : []
  const images = Array.isArray(story.images) ? story.images : []

  if (snippets.length > MAX_STORY_SNIPPETS) {
    throw new StoryTimingLimitError(
      'SNIPPETS_LIMIT_EXCEEDED',
      `Story snippets count ${snippets.length} exceeds limit of ${MAX_STORY_SNIPPETS}`
    )
  }
  if (models.length > MAX_STORY_MODELS) {
    throw new StoryTimingLimitError(
      'MODELS_LIMIT_EXCEEDED',
      `Story models count ${models.length} exceeds limit of ${MAX_STORY_MODELS}`
    )
  }
  if (images.length > MAX_STORY_IMAGES) {
    throw new StoryTimingLimitError(
      'IMAGES_LIMIT_EXCEEDED',
      `Story images count ${images.length} exceeds limit of ${MAX_STORY_IMAGES}`
    )
  }

  const warnings: StoryTimingWarning[] = []
  const nextSnippets = snippets.map((snippet, index) => {
    const rawDelay = typeof snippet.delay === 'number' ? snippet.delay : Number(snippet.delay ?? 0)
    if (!Number.isFinite(rawDelay) || rawDelay < 0) {
      throw new StoryTimingLimitError(
        'INVALID_SNIPPET_DELAY',
        `snippets[${index}] (${snippet.type}) delay must be a non-negative finite number (seconds), got ${String(snippet.delay)}`
      )
    }

    if (snippet.type === 'Wait') {
      const rawDuration = Number(snippet.data?.duration)
      if (!Number.isFinite(rawDuration) || rawDuration < 0) {
        throw new StoryTimingLimitError(
          'INVALID_WAIT_DURATION',
          `snippets[${index}] Wait data.duration must be a non-negative finite number (ms), got ${String(snippet.data?.duration)}`
        )
      }
      const delayMs = Math.round(rawDelay * 1000)
      const mergedDurationMs = rawDuration + delayMs
      if (mergedDurationMs > RAW_EXPORT_MAX_WAIT_DURATION_MS) {
        throw new StoryTimingLimitError(
          'WAIT_DURATION_LIMIT_EXCEEDED',
          `snippets[${index}] Wait total duration ${mergedDurationMs}ms (data.duration ${rawDuration}ms + delay ${rawDelay}s) exceeds the raw export single-Wait limit of ${RAW_EXPORT_MAX_WAIT_DURATION_MS}ms`
        )
      }
      if (rawDelay > 0) {
        warnings.push({
          code: 'WAIT_DELAY_MERGED',
          snippetIndex: index,
          message: `snippets[${index}] Wait delay ${rawDelay}s merged into data.duration (${mergedDurationMs}ms) and reset to 0`
        })
      }
      return {
        ...snippet,
        delay: 0,
        data: { ...snippet.data, duration: mergedDurationMs }
      }
    }

    const clampedDelay = Math.min(SNIPPET_DELAY_MAX_SECONDS, rawDelay)
    if (clampedDelay !== rawDelay) {
      warnings.push({
        code: 'DELAY_CLAMPED',
        snippetIndex: index,
        message: `snippets[${index}] ${snippet.type} delay ${rawDelay}s clamped to ${SNIPPET_DELAY_MAX_SECONDS}s`
      })
    }
    return clampedDelay === snippet.delay ? snippet : { ...snippet, delay: clampedDelay }
  })

  return {
    story: { ...story, models: [...models], images: [...images], snippets: nextSnippets },
    warnings
  }
}
