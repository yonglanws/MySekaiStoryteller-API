/**
 * Irodori-TTS v5-Small-MF（4-step MeanFlow）内联标签与变体辅助函数。
 *
 * 与 v4 的 caption/emoji 规则相互独立：这里只处理英文内联标签、安全作用域标签，
 * 不引入外部项目的 emoji 清洗规则，也不改写台词中的 emoji。
 */

export type IrodoriVariant = 'v4' | 'v5-mf' | 'v5-rf'

export function isIrodoriV5Mf(variant?: string): boolean {
  const normalized = typeof variant === 'string' ? variant.trim().toLowerCase() : ''
  return normalized === 'v5-mf' || normalized === 'v5_mf' || normalized === 'v5-small-mf'
}

export function isIrodoriV5Rf(variant?: string): boolean {
  const normalized = typeof variant === 'string' ? variant.trim().toLowerCase() : ''
  return (
    normalized === 'v5' ||
    normalized === 'v5-rf' ||
    normalized === 'v5_rf' ||
    normalized === 'v5-small'
  )
}

export function isIrodoriV5(variant?: string): boolean {
  return isIrodoriV5Mf(variant) || isIrodoriV5Rf(variant)
}

export const DEFAULT_EMOTION_V5_TAGS = {
  平静: '[calm, natural]',
  开心: '[cheerful, energetic]',
  生气: '[irritated, firm]',
  伤心: '[sad, soft]',
  害羞: '[shy, hesitant]',
  惊讶: '[startled, breathy]',
  温柔: '[gentle, warm]',
  紧张: '[tense, nervous]',
  焦虑: '[anxious, urgent]',
  害怕: '[scared, trembling]',
  恐惧: '[fearful, trembling]',
  担忧: '[worried, soft]',
  担心: '[worried, concerned]',
  得意: '[smug, playful]',
  骄傲: '[proud, confident]',
  疲惫: '[tired, weary]',
  累: '[tired, weary]',
  激动: '[excited, emotional]',
  兴奋: '[excited, energetic]',
  认真: '[serious, focused]',
  严肃: '[serious, firm]',
  调侃: '[teasing, playful]',
  戏谑: '[playful, teasing]',
  失落: '[disappointed, soft]',
  低落: '[subdued, low]',
  困惑: '[confused, hesitant]',
  疑惑: '[puzzled, hesitant]',
  委屈: '[hurt, soft]',
  calm: '[calm, natural]',
  neutral: '[calm, natural]',
  happy: '[cheerful, energetic]',
  cheerful: '[cheerful, energetic]',
  angry: '[irritated, firm]',
  mad: '[irritated, firm]',
  sad: '[sad, soft]',
  shy: '[shy, hesitant]',
  surprised: '[startled, breathy]',
  startled: '[startled, breathy]',
  gentle: '[gentle, warm]',
  tender: '[gentle, warm]',
  nervous: '[tense, nervous]',
  tense: '[tense, nervous]',
  anxious: '[anxious, urgent]',
  scared: '[scared, trembling]',
  afraid: '[scared, trembling]',
  fearful: '[fearful, trembling]',
  worried: '[worried, soft]',
  smug: '[smug, playful]',
  proud: '[proud, confident]',
  tired: '[tired, weary]',
  exhausted: '[tired, weary]',
  excited: '[excited, energetic]',
  thrilled: '[excited, emotional]',
  serious: '[serious, focused]',
  stern: '[serious, firm]',
  teasing: '[teasing, playful]',
  playful: '[playful, teasing]',
  disappointed: '[disappointed, soft]',
  downcast: '[subdued, low]',
  confused: '[confused, hesitant]',
  puzzled: '[puzzled, hesitant]',
  hurt: '[hurt, soft]',
  aggrieved: '[hurt, soft]'
} as const

const CHINESE_V5_EMOTION_KEYS = Object.keys(DEFAULT_EMOTION_V5_TAGS)
  .filter((key) => /[\u3400-\u9fff]/.test(key))
  .sort((a, b) => b.length - a.length)

const V5_EMOTION_LOOKUP: Record<string, string> = Object.fromEntries(
  Object.entries(DEFAULT_EMOTION_V5_TAGS).map(([key, value]) => [key.toLowerCase(), value])
)

const V5_NEGATION_RULES: Array<{ patterns: string[]; tag: string }> = [
  {
    patterns: ['不开心', '不高兴', '不開心', 'not happy', 'unhappy'],
    tag: DEFAULT_EMOTION_V5_TAGS['伤心']
  },
  {
    patterns: ['不生气', '不害羞', '不生氣', 'not angry', 'not shy'],
    tag: DEFAULT_EMOTION_V5_TAGS['平静']
  }
]

export const SAFE_SCOPED_V5_TAGS = [
  'soft',
  'whisper',
  'emphasis',
  'stress',
  'slow',
  'fast',
  'forceful'
] as const

const UNSAFE_V5_KEYWORDS = [
  'nsfw',
  'asmr',
  'erotic',
  'sexual',
  'sensual',
  'seductive',
  'aroused',
  'orgasm',
  'climax',
  'moan',
  'moaning',
  'groan',
  'groaning',
  'pant',
  'panting',
  'kiss',
  'kissing',
  'lick',
  'licking',
  'slurp',
  'slurping',
  'saliva',
  'wet',
  'mouth\\s+sound(?:s)?',
  'lip\\s+smack(?:s)?',
  'suck',
  'sucking',
  'ear\\s+clean(?:ing)?',
  'ear\\s+teasing',
  'ear\\s+blowing',
  'nibble',
  'nibbling',
  'coaxing',
  'intimate',
  'overwhelmed',
  'pleading',
  'fetish'
]

/** 匹配标签内容中的 ASMR / NSFW 关键词（不带 g 标志，便于重复 test）。 */
export const UNSAFE_V5_TAG_RE = new RegExp(
  `(?:^|[^a-z])(?:${UNSAFE_V5_KEYWORDS.join('|')})(?:$|[^a-z])`,
  'i'
)

const SAFE_SCOPED_V5_SET = new Set<string>(SAFE_SCOPED_V5_TAGS)
const SAFE_INLINE_V5_TAG_RE = /^[A-Za-z][A-Za-z ,'-]{0,79}$/
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

export function defaultV5TagForEmotion(emotion?: string): string {
  const label = typeof emotion === 'string' ? emotion.trim() : ''
  if (!label) return DEFAULT_EMOTION_V5_TAGS['平静']

  // 先处理否定，再做精确/子串匹配，避免「不开心」命中「开心」。
  const lowered = label.toLowerCase()
  for (const rule of V5_NEGATION_RULES) {
    if (rule.patterns.some((pattern) => lowered.includes(pattern.toLowerCase()))) {
      return rule.tag
    }
  }

  const exact = V5_EMOTION_LOOKUP[lowered]
  if (exact) return exact

  for (const key of CHINESE_V5_EMOTION_KEYS) {
    if (label.includes(key)) {
      return V5_EMOTION_LOOKUP[key]
    }
  }
  return DEFAULT_EMOTION_V5_TAGS['平静']
}

/**
 * 只保留成对且名称在白名单内的作用域标签（如 `<soft>...</soft>`）。
 * 未知标签、属性标签与未闭合/多余闭合标签仅移除标签本身，保留其中的台词。
 */
function sanitizeScopedV5Tags(input: string): string {
  const tokenRe = /<\s*(\/?)\s*([A-Za-z][A-Za-z0-9_-]*)([^>]*)>/g
  const tokens: Array<{
    start: number
    end: number
    name: string
    closing: boolean
    paired: boolean
  }> = []
  const stack: number[] = []
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(input)) !== null) {
    const name = match[2].toLowerCase()
    const closing = match[1] === '/'
    const hasAttributes = match[3].trim().length > 0
    const selfClosing = /\/\s*$/.test(match[3])
    const index = tokens.length
    tokens.push({
      start: match.index,
      end: tokenRe.lastIndex,
      name,
      closing,
      paired: false
    })
    if (!SAFE_SCOPED_V5_SET.has(name) || hasAttributes || selfClosing) continue
    if (!closing) {
      stack.push(index)
    } else {
      const top = stack[stack.length - 1]
      if (top !== undefined && tokens[top].name === name) {
        stack.pop()
        tokens[top].paired = true
        tokens[index].paired = true
      }
    }
  }

  let result = ''
  let cursor = 0
  for (const token of tokens) {
    result += input.slice(cursor, token.start)
    if (token.paired) {
      result += token.closing ? `</${token.name}>` : `<${token.name}>`
    }
    cursor = token.end
  }
  result += input.slice(cursor)
  return result
}

function filterInlineV5Tags(input: string, maxTags: number): string {
  let inlineTagCount = 0
  // 交替分支同时吃掉落单的 [ 或 ]，只保留成对且合法的方括号标签。
  return input.replace(/\[([^\[\]]*)\]|[\[\]]/g, (_whole, inner: string | undefined) => {
    if (inner === undefined) return ''
    const tagBody = inner.trim().replace(/\s+/g, ' ')
    if (
      !SAFE_INLINE_V5_TAG_RE.test(tagBody) ||
      UNSAFE_V5_TAG_RE.test(tagBody) ||
      inlineTagCount >= maxTags
    ) {
      return ''
    }
    inlineTagCount += 1
    return `[${tagBody}]`
  })
}

const V5_LEADING_TAG_RE = /^(?:\[[^\]]+\]|<(?:soft|whisper|slow|fast|forceful)>)/i

export function sanitizeV5TaggedText(
  text: string,
  opts?: { emotion?: string; ensureLeadingTag?: boolean }
): string {
  let cleaned = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    // 中文/日文括号舞台说明（仅带汉字的括号块，普通拉丁内联标签另由下方处理）
    .replace(/[（(][^（）()\n]{0,40}[）)]/g, (whole) => (CJK_RE.test(whole) ? '' : whole))
    .replace(/【[^】]*】|〔[^〕]*〕|［[^］]*］/g, '')

  cleaned = sanitizeScopedV5Tags(cleaned)
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  // 先剥离不安全/非英文方括号标签与落单括号，避免空内容被默认情绪标签重新填充。
  cleaned = filterInlineV5Tags(cleaned, Number.POSITIVE_INFINITY).trim()
  if (!cleaned) return ''

  const ensureLeadingTag = opts?.ensureLeadingTag ?? true
  if (ensureLeadingTag && !V5_LEADING_TAG_RE.test(cleaned)) {
    // 预留兜底标签的位置：正文最多保留 3 个内联标签，补全后总数 <= 4。
    cleaned = `${defaultV5TagForEmotion(opts?.emotion)}${filterInlineV5Tags(cleaned, 3).trim()}`
  }

  return filterInlineV5Tags(cleaned, 4).trim()
}

export function resolveIrodoriVariantFromEnv(env: NodeJS.ProcessEnv = process.env): IrodoriVariant {
  const candidate = env.MSS_IRODORI_VARIANT ?? env.IRODORI_VARIANT
  if (isIrodoriV5Mf(candidate)) return 'v5-mf'
  if (isIrodoriV5Rf(candidate)) return 'v5-rf'
  return 'v4'
}

export const DEFAULT_V5_CLARITY_STYLE_CAPTION =
  'steady, even delivery at a moderate pace, clear articulation, gentle natural tone'

export function resolveV5StyleCaption(
  baseCaption?: string,
  opts?: { clarityEnabled?: boolean; defaultStyleCaption?: string }
): string {
  const base = typeof baseCaption === 'string' ? baseCaption.trim() : ''
  if (!opts?.clarityEnabled) return base
  const fallback = opts.defaultStyleCaption?.trim() || DEFAULT_V5_CLARITY_STYLE_CAPTION
  if (!base) return fallback
  if (base.includes(fallback)) return base
  return `${base} ${fallback}`
}

export const V5_MF_TRANSLATE_RULES = `Irodori-TTS v5-Small-MF translation rules:
- Translate spoken dialogue into natural, concise spoken Japanese (ttsText); never output Chinese dialogue or Chinese stage directions. Split long lines into short, clearly articulated clauses and avoid tongue-twisting run-ons.
- Start each spoken line with a leading English emotion tag in square brackets, such as [calm, natural], [cheerful, energetic], or [soft]. Tier-1 English event/delivery tags (for example [sighs], [laughs], [breath], [pause]) may be used sparingly. Use 3 tags per line at most (never exceed 4) and keep tag text short ASCII English.
- Scoped delivery tags are limited to balanced pairs of all 7 supported names: soft, whisper, emphasis, stress, slow, fast, forceful (for example <soft>...</soft> or <stress>...</stress>). Never emit unknown, nested-broken, or unclosed XML tags.
- Never emit ASMR, NSFW, erotic, sexual, moaning, panting, kissing, licking, or other intimate/unsound tags. MeanFlow runs at 4 steps without CFG or LoRA, so do not write CFG/caption instructions into the spoken line.
- Do NOT rely on mood emojis to carry emotion: express emotion with English inline tags and the English style_caption instead of adding 😊/😭/🥺 or other mood emojis. Only preserve existing SekaiTheater emoji tokens already present in the dialogue; never invent new ones.
- Clarity and readability rules: keep Japanese sentences short and natural; write tricky or rare kanji (難読漢字・当て字・生僻字) in kana so they cannot be misread; write the symbol '×' as かける (or ばつ only when the line explicitly means the cross mark ばつ); convert English acronyms and digits/numbers into their Japanese kana pronunciation (for example "TTS" -> ティーティーエス, "MV" -> エムブイ, "2回" -> にかい, "1人" -> ひとり).`

export const V5_MF_VOICE_DIRECTION_RULES = `Irodori-TTS v5-Small-MF voice direction rules (style_caption):
- Write ttsCaption in natural English as a concise style_caption for v5-Small-MF, NOT in Japanese (for example: "gentle, warm delivery with clear articulation at an unhurried pace" or "bright, energetic tone, crisp enunciation, lively pacing").
- Describe only delivery and performance: emotion, tone, pacing, volume, breath control, pauses, and clear articulation / crisp enunciation. Keep it to one short phrase or sentence (roughly 4~16 words) with no period-heavy rambling.
- Prioritize clarity: for quiet, fast, crying, or hesitant lines, explicitly include clear articulation or crisp diction and a moderate/steady pace so words do not blur together.
- Never include speaker age, gender, identity, or base timbre words (no "young female", "girl", "boyish voice", "low voice", etc.), no ASMR/NSFW/intimate words, no square-bracket or XML tags, no emojis, and no CFG/LoRA/model-parameter instructions.`
