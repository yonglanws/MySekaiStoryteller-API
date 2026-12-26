/**
 * 剧本时长/延迟/规模的安全上限常量（纯 TS，零 host/DOM 依赖）。
 * AI 归一化（validate.ts）与原始 /export 归一化（normalizeStoryTiming.ts）共享同一来源。
 */

/** 非 Wait 片段 `snippet.delay`（单位秒）的安全上限。 */
export const SNIPPET_DELAY_MAX_SECONDS = 15

/** 故事帧数硬上限：15 分钟 @ 60Hz = 54,000 故事帧（含片尾 cleanup）。 */
export const MAX_STORY_FRAMES = 54_000

/** 与 `MAX_STORY_FRAMES` 对应的故事时长硬上限（毫秒，900s = 15 分钟）。 */
export const MAX_STORY_DURATION_MS = (MAX_STORY_FRAMES * 1000) / 60

/**
 * 原始 `/export` 单条 `Wait` 在合并 `snippet.delay`（秒→毫秒）后的 `data.duration`（毫秒）硬上限。
 * 官方缓存语料单条 Action 0 Delay 最大约 6s，30s 有约 5 倍余量；AI 路径由 `WAIT_MAX_DURATION_MS`（8s）收口。
 */
export const RAW_EXPORT_MAX_WAIT_DURATION_MS = 30_000

/**
 * Story 数组规模上限。官方单集实测最大约 552 条 snippet、51 个 model，
 * 上限仅拦截畸形/恶意超大 JSON，不影响合法官方长剧集或 AI 剧本。
 */
export const MAX_STORY_SNIPPETS = 20_000
export const MAX_STORY_MODELS = 2_000
export const MAX_STORY_IMAGES = 5_000
