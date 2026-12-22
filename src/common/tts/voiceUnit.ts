/**
 * 虚拟歌手「团版声线」归属推断（Leo/need / MORE MORE JUMP! / Vivid BAD SQUAD /
 * Wonderlands×Showtime / 25时 Nightcord）。
 *
 * 团版虚拟歌姬在 MSST 剧本里的 speaker 都是同一个短名（初音 / 铃 / 连 / 流歌 / MEIKO / KAITO），
 * 但 TTS 参考音频按团区分。这里从剧本 models[].model 路径里推断团归属：
 * 1) 团专属服装路径带 `_band` / `_idol` / `_street` / `_wonder` / `_night`；
 * 2) 人类角色路径带角色编号+罗马音（`17kanade` 等），用于给 `_normal` 常服虚拟歌手兜底；
 * 3) 都没有时（纯虚拟歌手且全是常服），用全剧模型多数票；仍无则返回 undefined。
 */

export type VoiceUnit = 'ln' | 'mmj' | 'vbs' | 'wxs' | 'n25'

export const VOICE_UNITS: readonly VoiceUnit[] = ['ln', 'mmj', 'vbs', 'wxs', 'n25']

const UNIT_ALIASES: Record<VoiceUnit, RegExp> = {
  ln: /^(?:ln|l\/n|leoneed|leo\/need|band|教室世界|教室)$/i,
  mmj: /^(?:mmj|more\s*more\s*jump!?|idol|舞台世界)$/i,
  vbs: /^(?:vbs|vivid\s*bad\s*squad|street|街头世界)$/i,
  wxs: /^(?:wxs|ws|wonderlands?|wonderlands?\s*[×x]\s*showtime|wonder|乐园世界|奇幻世界)$/i,
  n25: /^(?:n25|25时|25时[，,]?\s*nightcord(?:\s*de\.?)?|nightcord|night|无人世界)$/i
}

export function normalizeVoiceUnit(value: unknown): VoiceUnit | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  for (const unit of VOICE_UNITS) {
    if (UNIT_ALIASES[unit].test(trimmed)) return unit
  }
  return undefined
}

const CHARACTER_UNIT: Array<[RegExp, VoiceUnit]> = [
  [/(?:^|[^a-z])(?:0?1ichika|0?2saki|0?3honami|0?4shiho)(?:[^a-z]|$)/i, 'ln'],
  [/(?:^|[^a-z])(?:0?5minori|0?6haruka|0?7airi|0?8shizuku)(?:[^a-z]|$)/i, 'mmj'],
  [/(?:^|[^a-z])(?:0?9kohane|10an|11akito|12toya)(?:[^a-z]|$)/i, 'vbs'],
  [/(?:^|[^a-z])(?:13tsukasa|14emu|15nene|16rui)(?:[^a-z]|$)/i, 'wxs'],
  [/(?:^|[^a-z])(?:17kanade|18mafuyu|19ena|20mizuki)(?:[^a-z]|$)/i, 'n25'],
  [/(?:sub_)?(?:kanadefather|kanademother|mafuyumother|mizukisister|shinonomefather)/i, 'n25'],
  [/(?:sub_)?nagi(?:[^a-z]|$)/i, 'vbs']
]

export function inferVoiceUnitFromPath(modelPath: string): VoiceUnit | undefined {
  const p = (modelPath || '').toLowerCase()
  if (!p) return undefined
  // 团专属服装优先（band / idol / street / wonder / night）
  if (/(?:^|[^a-z])(?:band|leoneed)(?:[^a-z]|$)/.test(p)) return 'ln'
  if (/(?:^|[^a-z])idol(?:[^a-z]|$)/.test(p)) return 'mmj'
  if (/(?:^|[^a-z])street(?:[^a-z]|$)/.test(p)) return 'vbs'
  if (/(?:^|[^a-z])wonder(?:[^a-z]|$)/.test(p)) return 'wxs'
  if (/(?:^|[^a-z])night(?:[^a-z]|$)/.test(p)) return 'n25'
  for (const [re, unit] of CHARACTER_UNIT) {
    if (re.test(p)) return unit
  }
  return undefined
}

/**
 * 为剧本里的每个 modelId 解析用于选 TTS 声线的团归属：
 * 自身模型路径可推断则用自身；否则用全剧模型多数票。
 */
export function buildStoryModelUnitMap(
  models: Array<{ id: number; model: string }> | undefined
): Map<number, VoiceUnit> {
  const result = new Map<number, VoiceUnit>()
  if (!Array.isArray(models) || models.length === 0) return result
  const own = new Map<number, VoiceUnit | undefined>()
  const counts = new Map<VoiceUnit, number>()
  for (const model of models) {
    if (!model || typeof model.id !== 'number') continue
    const unit = inferVoiceUnitFromPath(model.model ?? '')
    own.set(model.id, unit)
    if (unit) counts.set(unit, (counts.get(unit) ?? 0) + 1)
  }
  let storyUnit: VoiceUnit | undefined
  let bestCount = 0
  for (const unit of VOICE_UNITS) {
    const count = counts.get(unit) ?? 0
    if (count > bestCount) {
      bestCount = count
      storyUnit = unit
    }
  }
  for (const model of models) {
    if (!model || typeof model.id !== 'number') continue
    const unit = own.get(model.id) ?? storyUnit
    if (unit) result.set(model.id, unit)
  }
  return result
}
