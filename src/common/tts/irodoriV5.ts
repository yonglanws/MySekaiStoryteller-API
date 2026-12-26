/**
 * Irodori-TTS v5（v5-mf MeanFlow / v5-rf 标准 RF）内联标签与变体辅助函数。
 *
 * 与 v4 的 caption/emoji 规则相互独立：v5 只用英文内联/作用域标签与英文 style_caption，
 * 台词（input/ttsText）中的 emoji 与 ♪ 音符全部剥除（模型不读 emoji，也禁止把 ♪ 转成 🎵）。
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

/**
 * 从 input/ttsText 中剥离全部 emoji 与音符符号（保留日文标点与 ASCII 数字 / # / *）。
 * 覆盖 Extended_Pictographic、Emoji_Presentation、区域指示符、肤色修饰符、FE0F、
 * 组合键帽 20E3、emoji tag 字符、ZWJ 残留以及 ♪♫♬♩ 音乐符号。
 */

/* eslint-disable no-misleading-character-class -- 有意逐码点清除 emoji 序列修饰符/FE0F/ZWJ/tag 残留 */
const V5_EMOJI_STRIP_RE =
  /(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}])(?:\uFE0F|\u{1F3FB}-\u{1F3FF}|\u{E0020}-\u{E007F}|\u200D(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]))*|[\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u20E3\u{E0020}-\u{E007F}\u200D\u266A\u266B\u266C\u2669]/gu
/* eslint-enable no-misleading-character-class */

export function stripIrodoriV5Emojis(input: string): string {
  return String(input ?? '')
    .replace(V5_EMOJI_STRIP_RE, '')
    .replace(/\u200D/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/** 默认情绪标签：全部使用上游 tags.csv tier-1 描述词，逗号分隔，全小写。 */
export const DEFAULT_EMOTION_V5_TAGS = {
  平静: '[calm, composed]',
  开心: '[cheerful, energetic]',
  生气: '[indignant, firm]',
  愤怒: '[furious, shouting]',
  伤心: '[dejected, breathy]',
  害羞: '[shy, hesitant]',
  惊讶: '[startled, breathy]',
  温柔: '[gentle, warm]',
  紧张: '[tense, nervous]',
  焦虑: '[anxious, urgent]',
  害怕: '[fearful, trembling]',
  恐惧: '[fearful, trembling]',
  担忧: '[worried, breathy]',
  担心: '[worried, concerned]',
  得意: '[smug, playful]',
  骄傲: '[proud, confident]',
  疲惫: '[weary, breathy]',
  累: '[weary, breathy]',
  激动: '[excited, animated]',
  兴奋: '[excited, energetic]',
  认真: '[serious, focused]',
  严肃: '[serious, firm]',
  调侃: '[teasing, playful]',
  戏谑: '[playful, teasing]',
  失落: '[dejected, breathy]',
  低落: '[dejected, weary]',
  困惑: '[confused, hesitant]',
  疑惑: '[puzzled, hesitant]',
  委屈: '[hurt, tearful]',
  calm: '[calm, composed]',
  neutral: '[calm, composed]',
  happy: '[cheerful, energetic]',
  cheerful: '[cheerful, energetic]',
  angry: '[indignant, firm]',
  mad: '[indignant, firm]',
  sad: '[dejected, breathy]',
  shy: '[shy, hesitant]',
  surprised: '[startled, breathy]',
  startled: '[startled, breathy]',
  gentle: '[gentle, warm]',
  tender: '[gentle, warm]',
  nervous: '[tense, nervous]',
  tense: '[tense, nervous]',
  anxious: '[anxious, urgent]',
  scared: '[fearful, trembling]',
  afraid: '[fearful, trembling]',
  fearful: '[fearful, trembling]',
  worried: '[worried, concerned]',
  smug: '[smug, playful]',
  proud: '[proud, confident]',
  tired: '[weary, breathy]',
  exhausted: '[weary, breathy]',
  'low-energy': '[weary, breathy]',
  'low energy': '[weary, breathy]',
  excited: '[excited, energetic]',
  thrilled: '[excited, animated]',
  serious: '[serious, focused]',
  stern: '[serious, firm]',
  teasing: '[teasing, playful]',
  playful: '[playful, teasing]',
  disappointed: '[dejected, breathy]',
  downcast: '[dejected, weary]',
  confused: '[confused, hesitant]',
  puzzled: '[puzzled, hesitant]',
  hurt: '[hurt, tearful]',
  aggrieved: '[hurt, tearful]'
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

/** 简短英文 style_caption（用于语音情绪对齐阶段按粗情绪补齐，避免日文模板泄漏进 v5）。 */
export function defaultV5StyleCaptionForEmotion(emotion?: string): string {
  const label = typeof emotion === 'string' ? emotion.trim().toLowerCase() : ''
  switch (label) {
    case '平静':
    case 'calm':
    case 'neutral':
      return 'calm, composed delivery at a steady pace'
    case '开心':
    case 'happy':
    case 'cheerful':
      return 'bright, cheerful delivery with lively energy'
    case '生气':
    case '愤怒':
    case 'angry':
    case 'mad':
      return 'tense, indignant delivery with firm intensity'
    case '伤心':
    case '难过':
    case 'sad':
      return 'dejected, breathy delivery with natural phrasing'
    case '害羞':
    case 'shy':
      return 'shy, hesitant delivery at a gentle pace'
    case '惊讶':
    case 'surprised':
    case 'startled':
      return 'startled, surprised delivery with quick energy'
    case '温柔':
    case 'gentle':
    case 'tender':
      return 'gentle, warm delivery at an unhurried pace'
    case '紧张':
    case 'nervous':
    case 'tense':
      return 'tense, nervous delivery'
    case '焦虑':
    case 'anxious':
      return 'anxious, urgent delivery'
    case '害怕':
    case '恐惧':
    case 'scared':
    case 'fearful':
      return 'fearful, trembling delivery'
    case '疲惫':
    case '累':
    case 'tired':
    case 'weary':
      return 'weary, breathy delivery'
    case '兴奋':
    case '激动':
    case 'excited':
      return 'excited, energetic delivery'
    case '认真':
    case 'serious':
      return 'serious, earnest delivery'
    default:
      return ''
  }
}

/** 判断 caption 是否为日文/纯汉字（非英文）文本，避免日文模板混入 v5 style_caption。 */
export function isNonEnglishStyleCaption(text: string): boolean {
  const value = String(text ?? '')
  if (/[\u3040-\u30ff]/u.test(value)) return true
  return /\p{Script=Han}/u.test(value) && !/[A-Za-z]/.test(value)
}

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
const SAFE_INLINE_V5_TAG_RE = /^[a-z][a-z ,'-]{0,79}$/
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** 明确的事件/音效标签（产生声音而非持续演绎方式）。 */
const V5_EVENT_TAG_SET = new Set([
  'pause',
  'silence',
  'soft inhalation',
  'soft exhalation',
  'sharp inhalation',
  'sharp inhalation sound',
  'soft breathy sigh',
  'breathy sigh',
  'soft sigh',
  'sigh',
  'sighing',
  'soft breathy giggle',
  'breathy giggle',
  'giggle',
  'giggling',
  'laughing',
  'chuckle',
  'coughing',
  'cough',
  'sobbing',
  'crying',
  'sniffing',
  'sniff',
  'sharp gasp',
  'sharp inhale',
  'soft inhale',
  'soft exhale',
  'soft breathy exhale',
  'breathy exhale',
  'breathy inhale',
  'quick gasp',
  'gasp',
  'inhale',
  'exhale',
  'inhaling',
  'exhaling',
  'yawn',
  'yawning',
  'hiccup'
])

const V5_EVENT_ADJECTIVE_NOUN_RE =
  /^(?:(?:soft|sharp|quick|long|shaky|breathy|short|quiet|loud|deep|sudden|slight)\s+)*(?:inhale|inhalation|inhaling|exhale|exhalation|exhaling|gasp|sigh|sighing|giggle|giggling|laugh|laughing|sob|sobbing|sniff|sniffing|cough|coughing|chuckle|chuckling|yawn|yawning|pause|breath)$/

/** 判断方括号标签正文是否为事件/音效标签（false 表示演绎/语气标签）。 */
export function isV5EventTag(tagBody: string): boolean {
  const clean = String(tagBody ?? '')
    .replace(/^\[|\]$/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
  if (!clean) return false
  // "[laughing through speech]" 等“边笑边说”是演绎方式标签，不是点状音效
  if (/\b(?:through speech|while speaking)\b/.test(clean)) return false
  if (V5_EVENT_TAG_SET.has(clean)) return true
  return V5_EVENT_ADJECTIVE_NOUN_RE.test(clean)
}

/**
 * 单栈严格配对清洗作用域标签：
 * - 只保留成对且白名单内、无属性的配对标签（名称统一小写）；
 * - 交叉嵌套（如 <soft><whisper>a</soft></whisper>）干净拒绝，剥掉失衡标签本身、保留正文；
 * - 未知/未闭合/多余闭合标签只移除标签本身。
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
      continue
    }
    let matchStackPos = -1
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (tokens[stack[i]].name === name) {
        matchStackPos = i
        break
      }
    }
    if (matchStackPos === -1) continue
    if (matchStackPos === stack.length - 1) {
      const top = stack.pop()
      if (top !== undefined) {
        tokens[top].paired = true
        tokens[index].paired = true
      }
    } else {
      // 交叉闭合：栈中匹配项之上的未闭合开标签与匹配开标签本身均作废，闭合标签也不保留。
      stack.length = matchStackPos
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
  return input.replace(/\[([^[\]]*)\]|\[|\]/g, (_whole, inner: string | undefined) => {
    if (inner === undefined) return ''
    const tagBody = inner
      .trim()
      .toLowerCase()
      .replace(/\s*,\s*/g, ', ')
      .replace(/\s+/g, ' ')
      .replace(/^[, ]+|[, ]+$/g, '')
    if (
      !SAFE_INLINE_V5_TAG_RE.test(tagBody) ||
      !/[a-z]/.test(tagBody) ||
      UNSAFE_V5_TAG_RE.test(tagBody) ||
      inlineTagCount >= maxTags
    ) {
      return ''
    }
    inlineTagCount += 1
    return `[${tagBody}]`
  })
}

/**
 * 规范化句首演绎/音效/作用域标签顺序：
 * - 仅演绎标签（非事件标签）满足 leading delivery tag；<slow>/<fast>/<forceful>/<emphasis>/<stress> 不满足；
 * - 声音/事件标签放在 <soft>/<whisper> 之外；演绎标签放在 <soft>/<whisper> 之内、且在 <slow>/<fast>/<forceful> 之前；
 * - 已合法时不重复前置；修正 <slow>[delivery] 倒序；兜底演绎标签插入规范位置。
 */
function normalizeLeadingV5Delivery(cleaned: string, emotion?: string): string {
  const tokenRe = /\[([^\]]*)\]|<(soft|whisper|slow|fast|forceful|emphasis|stress)>/gy
  let cursor = 0
  const inlineTags: string[] = []
  const scopeOpens: string[] = []

  while (true) {
    let nextPos = cursor
    while (nextPos < cleaned.length && /\s/.test(cleaned[nextPos])) nextPos += 1
    tokenRe.lastIndex = nextPos
    const m = tokenRe.exec(cleaned)
    if (!m || m.index !== nextPos) break
    cursor = tokenRe.lastIndex
    if (m[1] !== undefined) inlineTags.push(m[1])
    else if (m[2]) scopeOpens.push(m[2].toLowerCase())
  }

  const bodyRest = cleaned.slice(cursor)
  const eventTags = inlineTags.filter((t) => isV5EventTag(t))
  const deliveryTags = inlineTags.filter((t) => !isV5EventTag(t))
  const fallbackBody = defaultV5TagForEmotion(emotion).slice(1, -1)
  const deliveryPart =
    deliveryTags.length > 0 ? deliveryTags.map((t) => `[${t}]`).join('') : `[${fallbackBody}]`
  const eventPart = eventTags.map((t) => `[${t}]`).join('')

  let rebuilt: string
  if (scopeOpens.length > 0 && (scopeOpens[0] === 'soft' || scopeOpens[0] === 'whisper')) {
    const openTag = `<${scopeOpens[0]}>`
    const innerScopes = scopeOpens
      .slice(1)
      .map((t) => `<${t}>`)
      .join('')
    rebuilt = `${eventPart}${openTag}${deliveryPart}${innerScopes}${bodyRest}`
  } else {
    const scopesPart = scopeOpens.map((t) => `<${t}>`).join('')
    rebuilt = `${eventPart}${deliveryPart}${scopesPart}${bodyRest}`
  }
  return filterInlineV5Tags(rebuilt, 4).trim()
}

export function sanitizeV5TaggedText(
  text: string,
  opts?: { emotion?: string; ensureLeadingTag?: boolean }
): string {
  let cleaned = stripIrodoriV5Emojis(String(text ?? ''))
    .replace(/\r?\n+/g, ' ')
    // 中文/日文括号舞台说明（仅带汉字的括号块，普通拉丁内联标签另由下方处理）
    .replace(/[（(][^（）()\n]{0,40}[）)]/g, (whole) => (CJK_RE.test(whole) ? '' : whole))
    .replace(/【[^】]*】|〔[^〕]*〕|［[^］]*］/g, '')
    // 未闭合的 【... / 〔... 舞台说明
    .replace(/【[^】]*$|〔[^〕]*$/g, '')

  cleaned = sanitizeScopedV5Tags(cleaned)
    // 尾部未闭合的 <tag ... 片段
    .replace(/<\/?[A-Za-z][^<>]*$/g, (frag) =>
      /^<\/?(?:soft|whisper|emphasis|stress|slow|fast|forceful)>$/.test(frag) ? frag : ''
    )
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  // 先剥离不安全/非英文/纯数字方括号标签与落单括号，避免空内容被默认情绪标签重新填充。
  cleaned = filterInlineV5Tags(cleaned, Number.POSITIVE_INFINITY).trim()
  if (!cleaned) return ''

  const ensureLeadingTag = opts?.ensureLeadingTag ?? true
  if (!ensureLeadingTag) return filterInlineV5Tags(cleaned, 4).trim()

  return normalizeLeadingV5Delivery(cleaned, opts?.emotion)
}

export function resolveIrodoriVariantFromEnv(env: NodeJS.ProcessEnv = process.env): IrodoriVariant {
  const candidate = env.MSS_IRODORI_VARIANT ?? env.IRODORI_VARIANT
  if (isIrodoriV5Mf(candidate)) return 'v5-mf'
  if (isIrodoriV5Rf(candidate)) return 'v5-rf'
  return 'v4'
}

export const DEFAULT_V5_CLARITY_STYLE_CAPTION =
  'steady, even delivery at a moderate pace, clear articulation'

type V5ClarityBucket = 'high' | 'soft' | 'calm'

const HIGH_V5_BUCKET_RE =
  /(?:生气|愤怒|激动|兴奋|恐惧|害怕|紧张|焦虑|急躁|惊慌|惊恐|暴躁)|\b(?:angry|anger|furious|fury|mad|irate|irritated|indignant|exasperated|excited|excitement|fearful|fear|scared|afraid|terrified|panic|panicked|panicky|tense|tension|anxious|anxiety|urgent|urgency|nervous|shouting|yelling)\b/i
const SOFT_V5_BUCKET_RE =
  /(?:伤心|悲伤|难过|疲惫|累|低落|失落|温柔|轻声|耳语|虚弱|沮丧|萎靡|抽泣|哭泣)|\b(?:sad|sadness|tearful|teary|crying|cry|sobbing|weeping|weary|tired|exhausted|soft|softly|whisper|whispers|whispering|whispered|hushed|dejected|somber|sorrowful|gentle|tender)\b/i

function detectV5ClarityBucket(haystack: string): V5ClarityBucket {
  if (HIGH_V5_BUCKET_RE.test(haystack)) return 'high'
  if (SOFT_V5_BUCKET_RE.test(haystack)) return 'soft'
  return 'calm'
}

/** 剥离高能量/愤怒/恐惧桶里冲突的慢速/平稳/温柔语气短语（大小写不敏感）。 */
function stripHighBucketConflicts(raw: string): string {
  return raw
    .replace(/\bsteady\s*,\s*even\s+delivery(?:\s+at\s+a\s+moderate\s+pace)?/gi, ' ')
    .replace(/\bsteady\s+and\s+even\s+delivery\b/gi, ' ')
    .replace(/\beven\s+delivery\s+at\s+(?:a\s+)?moderate\s+pace/gi, ' ')
    .replace(/\b(?:delivered|spoken|performed)\s+(?:at\s+a\s+)?moderate\s+pace\b/gi, ' ')
    .replace(/\bat\s+a\s+moderate\s+pace\b/gi, ' ')
    .replace(/\bmoderate[-\s]pace(?:d)?\b/gi, ' ')
    .replace(/\bgentle\s+natural\s+tone\b/gi, ' ')
    .replace(/\bsteady\s+delivery\b/gi, ' ')
    .replace(/\beven\s+delivery\b/gi, ' ')
}

function cleanV5CaptionClauses(raw: string, bucket: V5ClarityBucket): string[] {
  const pre = bucket === 'high' ? stripHighBucketConflicts(raw) : raw
  const parts = pre.split(/\s*,\s*/u)
  const out: string[] = []
  for (const part of parts) {
    let c = part
    if (bucket === 'high') {
      c = c
        .replace(/\bsteady\b/gi, ' ')
        .replace(/\bmoderate\s+pace\b/gi, ' ')
        .replace(/\beven\s+delivery\b/gi, ' ')
    }
    c = c
      .replace(/\s+/g, ' ')
      .replace(/\s+(?:at|in|with|and|to|of)\s+(?:a\s*)?$/i, '')
      .replace(/\b(?:delivered|spoken|performed)\s*$/i, '')
      .replace(/^[\s,、;；:：—–\-・]+|[\s,、;；:：—–\-・]+$/g, '')
      .replace(/(?<!\.)\.$/u, '')
      .trim()
    if (!c) continue
    if (/^(?:a|an|the|at|with|and|to|of|in|by|delivery|tone|pace)$/i.test(c)) continue
    out.push(c)
  }
  return out
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function appendUniqueClauses(baseClauses: string[], extraClauses: string[]): string {
  const out: string[] = []
  const seen = new Set<string>()
  for (const clause of [...baseClauses, ...extraClauses]) {
    const norm = clause.toLowerCase().replace(/\s+/g, ' ').trim()
    if (!norm || seen.has(norm)) continue
    const acc = out.join(', ')
    if (norm === 'clear articulation' && acc.toLowerCase().includes('clear articulation')) continue
    if (norm.length >= 4) {
      const boundaryRe = new RegExp(`(?:^|[\\s,])${escapeRegExp(norm)}(?=$|[\\s,.!?。])`, 'i')
      if (boundaryRe.test(acc)) continue
    }
    seen.add(norm)
    out.push(clause)
  }
  return out.join(', ')
}

/** 估算 caption token 数（CJK 每字 1 token，非 CJK 取 ASCII/3.5 与 words*1.3 的较大值，保守不超限）。 */
export function estimateV5StyleTokens(text: string): number {
  const value = String(text ?? '')
  let cjk = 0
  let nonCjk = 0
  for (const ch of value) {
    if (/[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(ch)) cjk += 1
    else nonCjk += 1
  }
  const words = value.trim() ? value.trim().split(/\s+/).filter(Boolean).length : 0
  return cjk + Math.max(nonCjk / 3.5, words * 1.3)
}

/** 在 token <= maxTokens 且字符 <= maxChars 内按词/子句边界截断，绝不截半个单词，也绝不把 ... 改成 。 */
export function truncateV5StyleCaption(text: string, maxTokens = 256, maxChars = 1000): string {
  const value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!value) return ''
  if (value.length <= maxChars && estimateV5StyleTokens(value) <= maxTokens) return value

  let cjk = 0
  let nonCjk = 0
  let words = 0
  let utf16Len = 0
  let prevSpace = true
  let maxFitCut = 0
  let lastBoundaryCut = 0

  for (const ch of value) {
    const stepUtf16 = ch.length
    const isSpace = /\s/.test(ch)
    const isCjk = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(ch)
    const nextCjk = isCjk ? cjk + 1 : cjk
    const nextNonCjk = isCjk ? nonCjk : nonCjk + 1
    const nextWords = !isSpace && prevSpace ? words + 1 : words
    const nextUtf16 = utf16Len + stepUtf16
    const est = nextCjk + Math.max(nextNonCjk / 3.5, nextWords * 1.3)
    if (nextUtf16 > maxChars || est > maxTokens) break

    cjk = nextCjk
    nonCjk = nextNonCjk
    words = nextWords
    utf16Len = nextUtf16
    prevSpace = isSpace
    maxFitCut = utf16Len
    if (isSpace || /[,、。;!?…]/u.test(ch)) {
      lastBoundaryCut = utf16Len
    }
  }

  const cut = lastBoundaryCut >= Math.min(maxFitCut * 0.5, 40) ? lastBoundaryCut : maxFitCut
  const safeCut = cut > 0 ? cut : Math.min(maxFitCut, maxChars)
  return value
    .slice(0, safeCut)
    .replace(/[\s,、;；:：—–\-・]+$/gu, '')
    .trimEnd()
}

export function resolveV5StyleCaption(
  baseCaption?: string,
  opts?: { clarityEnabled?: boolean; defaultStyleCaption?: string; emotion?: string }
): string {
  const rawBase = typeof baseCaption === 'string' ? baseCaption.trim() : ''
  const customDefault =
    typeof opts?.defaultStyleCaption === 'string' ? opts.defaultStyleCaption.trim() : ''
  if (!opts?.clarityEnabled) return truncateV5StyleCaption(rawBase, 256, 1000)

  const bucket = detectV5ClarityBucket(`${opts?.emotion ?? ''} ${rawBase} ${customDefault}`)
  const cleanedBaseClauses = cleanV5CaptionClauses(rawBase, bucket)
  const cleanedCustomClauses = customDefault ? cleanV5CaptionClauses(customDefault, bucket) : null

  if (cleanedBaseClauses.length === 0) {
    if (customDefault && cleanedCustomClauses && cleanedCustomClauses.length > 0) {
      const withMandatory =
        bucket === 'high'
          ? appendUniqueClauses(cleanedCustomClauses, [
              'clear articulation',
              'intelligible diction'
            ])
          : cleanedCustomClauses.join(', ')
      return truncateV5StyleCaption(withMandatory, 256, 1000)
    }
    const bucketDefault =
      bucket === 'high'
        ? 'clear articulation, intelligible diction'
        : bucket === 'soft'
          ? 'clear articulation, natural phrasing'
          : DEFAULT_V5_CLARITY_STYLE_CAPTION
    return truncateV5StyleCaption(bucketDefault, 256, 1000)
  }

  const bucketClarity =
    bucket === 'high'
      ? ['clear articulation', 'intelligible diction']
      : bucket === 'soft'
        ? ['clear articulation', 'natural phrasing']
        : ['steady, even delivery at a moderate pace', 'clear articulation']

  const merged =
    bucket === 'high'
      ? appendUniqueClauses(
          cleanedBaseClauses,
          cleanedCustomClauses ? [...cleanedCustomClauses, ...bucketClarity] : bucketClarity
        )
      : cleanedCustomClauses
        ? appendUniqueClauses(cleanedBaseClauses, cleanedCustomClauses)
        : appendUniqueClauses(cleanedBaseClauses, bucketClarity)

  return truncateV5StyleCaption(merged, 256, 1000)
}

const V5_TRANSLATE_TAG_BULLETS = `- Start each spoken line with ONE leading English delivery tag in square brackets (two or three comma-separated lower-case descriptors), such as [calm, composed], [cheerful, energetic], [shy, hesitant] or [tearful, trembling]. Avoid bare single-emotion tags; never use the standalone word soft as a square-bracket tag (use <soft>...</soft> for soft delivery).
- Event/sound tags (for example [soft breathy sigh], [laughing], [soft breathy giggle], [soft inhalation], [sharp gasp], [pause]) are sounds at that point, NOT delivery tags. Put leading sound tags OUTSIDE <soft>/<whisper> and BEFORE the delivery tag (for example [soft breathy giggle][playful, teasing]ふふっ). A delivery tag goes BEFORE <slow>/<fast>/<forceful> (for example [furious, shouting]<forceful>…</forceful>) and INSIDE <soft>/<whisper> (for example <soft>[gentle, breathy]…</soft>). Never use plural-verb sound words in square brackets; use [soft breathy sigh] for a sigh or [laughing] for laughter. Use 3 tags per line at most (never exceed 4) and keep tag text short lower-case ASCII English (never numeric-only tags).`

export const V5_MF_TRANSLATE_RULES = `Irodori-TTS v5-Small-MF translation rules:
- Translate spoken dialogue into natural, concise spoken Japanese (ttsText); never output Chinese dialogue or Chinese stage directions. Split long lines into short, clearly articulated clauses and avoid tongue-twisting run-ons.
${V5_TRANSLATE_TAG_BULLETS}
- Scoped delivery tags are limited to balanced, properly nested pairs of all 7 supported names: soft, whisper, emphasis, stress, slow, fast, forceful (for example <soft>...</soft>, <whisper>...</whisper> or <stress>...</stress>). Never emit unknown, crossing/nested-broken, or unclosed XML tags.
- Never emit ASMR, NSFW, erotic, sexual, moaning, panting, kissing, licking, or other intimate/unsound tags. MeanFlow runs at 4 steps without CFG or LoRA, so do not write CFG/caption instructions into the spoken line.
- NO emoji in the spoken text (ttsText / input): emoji are not read by the model and are stripped before synthesis. Never emit mood emojis (😊/😭/🥺 etc.) or 🎵, never convert ♪ into 🎵 and never keep ♪/♫/♬ in the text. Express emotion with English inline tags such as [soft breathy giggle] and the English style_caption instead of mood emojis. Strip any mood emojis already present in the source dialogue.
- Clarity and readability rules: keep Japanese sentences short and natural; write tricky or rare kanji (難読漢字・当て字・生僻字) in kana so they cannot be misread; write the symbol '×' as かける (or ばつ only when the line explicitly means the cross mark ばつ); convert English acronyms and digits/numbers into their Japanese kana pronunciation (for example "TTS" -> ティーティーエス, "MV" -> エムブイ, "2回" -> にかい, "1人" -> ひとり).`

export const V5_RF_TRANSLATE_RULES = `Irodori-TTS v5 standard RF (v5-rf) translation rules:
- Translate spoken dialogue into natural, concise spoken Japanese (ttsText); never output Chinese dialogue or Chinese stage directions. Split long lines into short, clearly articulated clauses and avoid tongue-twisting run-ons.
${V5_TRANSLATE_TAG_BULLETS}
- Scoped delivery tags are limited to balanced, properly nested pairs of all 7 supported names: soft, whisper, emphasis, stress, slow, fast, forceful (for example <soft>...</soft>, <whisper>...</whisper> or <stress>...</stress>). Never emit unknown, crossing/nested-broken, or unclosed XML tags.
- Never emit ASMR, NSFW, erotic, sexual, moaning, panting, kissing, licking, or other intimate/unsound tags. Standard RF sampling uses num_steps=40 by default (nonuniform schedule default is 24 when t_schedule_mode is nonuniform), supports voice_caption (only when there is no reference audio) and optional cfg_scale_* guidance scales (cfg_scale_text, cfg_scale_speaker, cfg_scale_voice, cfg_scale_style, cfg_scale_tag) on the server; do not write CFG/caption instructions into the spoken line.
- NO emoji in the spoken text (ttsText / input): emoji are not read by the model and are stripped before synthesis. Never emit mood emojis (😊/😭/🥺 etc.) or 🎵, never convert ♪ into 🎵 and never keep ♪/♫/♬ in the text. Express emotion with English inline tags such as [soft breathy giggle] and the English style_caption instead of mood emojis. Strip any mood emojis already present in the source dialogue.
- Clarity and readability rules: keep Japanese sentences short and natural; write tricky or rare kanji (難読漢字・当て字・生僻字) in kana so they cannot be misread; write the symbol '×' as かける (or ばつ only when the line explicitly means the cross mark ばつ); convert English acronyms and digits/numbers into their Japanese kana pronunciation (for example "TTS" -> ティーティーエス, "MV" -> エムブイ, "2回" -> にかい, "1人" -> ひとり).`

export function resolveV5TranslateRules(variant?: string): string {
  return isIrodoriV5Mf(variant) ? V5_MF_TRANSLATE_RULES : V5_RF_TRANSLATE_RULES
}

const V5_VOICE_DIRECTION_COMMON_BULLETS = `- Write ttsCaption in natural English as a concise style_caption, NOT in Japanese. style_caption describes HOW this line is spoken (emotion, pace, energy, volume, breath, pauses, intonation, articulation), NOT who speaks.
- Keep it to one or two short phrases/sentences (roughly 4~20 words) with no period-heavy rambling. English examples: "gentle, warm delivery with clear articulation at an unhurried pace", "bright, energetic tone with crisp enunciation and lively pacing", "tearful, trembling delivery with a soft breathy edge".
- Prioritize clarity: for quiet, crying, hesitant, high-energy or fast lines, explicitly include clear articulation or crisp diction (for high-energy/angry/excited/panicked lines pair clear articulation with intelligible diction, never slow/moderate-pace instructions).
- Never include speaker age, gender, identity, or base timbre words (no "young female", "girl", "boyish voice", "low voice", etc.), no ASMR/NSFW/intimate words, no square-bracket or XML tags, NO emojis (never write emoji into ttsCaption), and no style instructions in Japanese.`

export const V5_MF_VOICE_DIRECTION_RULES = `Irodori-TTS v5-Small-MF voice direction rules (style_caption):
${V5_VOICE_DIRECTION_COMMON_BULLETS}
- Model context: v5-Small-MF is a 4-step MeanFlow distilled model. It has NO voice_caption input and NO adjustable CFG guidance scales or LoRA (guidance is distilled into weights); never mention voice_caption, CFG or LoRA as instructions inside ttsCaption. Use reference audio plus style_caption and inline English tags to shape delivery.`

export const V5_RF_VOICE_DIRECTION_RULES = `Irodori-TTS v5 standard RF (v5-rf) voice direction rules (style_caption):
${V5_VOICE_DIRECTION_COMMON_BULLETS}
- Model context: v5-rf is the standard Rectified Flow model with num_steps default 40 (24 only for nonuniform schedule). It supports voice_caption (voice timbre description when no reference audio is used, mutually exclusive with ref_wav/ref_wavs), optional cfg_scale_* guidance scales (cfg_scale_text, cfg_scale_speaker, cfg_scale_voice, cfg_scale_style, cfg_scale_tag), reference audio, style_caption, continuation and runtime LoRA on the server. Keep ttsCaption purely about performance/style_caption (emotion, pace, energy, delivery), never write model/CFG parameters into ttsCaption.`

export function resolveV5VoiceDirectionRules(variant?: string): string {
  return isIrodoriV5Mf(variant) ? V5_MF_VOICE_DIRECTION_RULES : V5_RF_VOICE_DIRECTION_RULES
}
