import { extractQueryTimeHint } from './prompt'

export type AmbientMode = 'normal' | 'evening' | 'night'

/** 把 scene.ambient 转成背景匹配用的时段关键词。 */
export function ambientTimeHint(mode: AmbientMode): string {
  return mode === 'evening' ? '黄昏' : mode === 'night' ? '夜晚' : '白天'
}

/** 把 Telop/PlaceInfo 等文本里的时段关键词转成 ambient 模式。 */
export function ambientFromTimeText(text: string): AmbientMode | null {
  const hint = extractQueryTimeHint(String(text ?? ''))
  if (!hint) return null
  if (hint === '黄昏') return 'evening'
  if (hint === '夜晚' || hint === '深夜') return 'night'
  return 'normal'
}

/**
 * 对齐同幕 Telop/背景时段与 AmbientColor：
 * 1. Telop 明确写了清晨/早上/傍晚/夜晚时，以 Telop 时段为准（例如「第二天早上」不能配 night）；
 * 2. 白天背景 + evening 仍按官方观感收敛回 normal（既有行为）。
 */
export function alignSceneAmbient(
  ambient: AmbientMode,
  options: {
    telop?: string
    backgroundEntry?: { timeOfDay?: string } | null
    isFlashback?: boolean
  } = {}
): AmbientMode {
  let next = ambient
  if (!options.isFlashback && options.telop) {
    const telopAmbient = ambientFromTimeText(options.telop)
    if (telopAmbient) next = telopAmbient
  }
  if (
    !options.isFlashback &&
    options.backgroundEntry?.timeOfDay === '白天' &&
    next === 'evening'
  ) {
    next = 'normal'
  }
  return next
}
