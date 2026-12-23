import { resolvePersonaByName, type PersonaEntry } from './personas'
import type { StagedCastPlan, StagedDialogue, StagedDialogueLine } from './staged'
import { hasZeroWidthChars, stripZeroWidthChars } from './ttsText'
import { CHARACTERS } from '../assets/names'

export type DialogueLintCode =
  | 'therapy_cliche'
  | 'ai_slop_phrasing'
  | 'stage_direction_leak'
  | 'inner_monologue_spoken'
  | 'moralizing_ending'
  | 'uniform_cadence'
  | 'exclamation_overload'
  | 'ellipsis_overload'
  | 'address_mismatch'
  | 'gender_label_violation'
  | 'persona_ooc'
  | 'prompt_coverage_gap'
  | 'prompt_quote_missing'
  | 'prompt_plot_order'
  | 'prompt_avoid_violation'
  | 'prompt_secret_leak'
  | 'monologue_overload'
  | 'speaker_imbalance'
  | 'repetitive_opener'
  | 'antithesis_tick'
  | 'zero_width_char'
  | 'adjacent_repeat'
  | 'non_cast_character'
  | 'cast_silent'
  | 'phrase_repetition'
  | 'prompt_length_violation'

export interface DialogueLintIssue {
  lineId: string
  code: DialogueLintCode
  severity: 'high' | 'medium'
  message: string
}

export interface DialogueLintReport {
  issues: DialogueLintIssue[]
  flaggedLineIds: string[]
  shouldPolish: boolean
}

/** Linter 只需要称呼表、意图理解、角色表与可选人设，避免把整个 plan 耦合进来。 */
export type DialogueLintContext = Partial<
  Pick<StagedCastPlan, 'pairwiseAddress' | 'understanding' | 'cast'>
> & {
  personas?: PersonaEntry[]
}

const THERAPY_CLICHE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /其实我一直想说/, label: '心理咨询式直白剖白「其实我一直想说」' },
  { re: /谢谢你总是这么温柔/, label: '套路化感谢「谢谢你总是这么温柔」' },
  { re: /不管发生什么.{0,12}都在一起/, label: '套路誓言「不管发生什么……都在一起」' },
  { re: /今天的经历让我明白/, label: '说教式总结「今天的经历让我明白」' },
  { re: /经过今天/, label: '说教式总结「经过今天……」' },
  { re: /让我们更加明白/, label: '说教式总结「让我们更加明白」' },
  { re: /我终于明白了/, label: '直白自我解释「我终于明白了」' },
  { re: /真正的意义/, label: '抽象说教词「真正的意义」' },
  { re: /内心深处/, label: '书面抒情套话「内心深处」' },
  { re: /温柔地包容/, label: 'AI 治愈套话「温柔地包容」' },
  { re: /心里暖暖的/, label: 'AI 治愈套话「心里暖暖的」' },
  { re: /心里涌起一股/, label: 'AI 抒情套话「心里涌起一股」' },
  { re: /谢谢你的理解/, label: '套路化感谢「谢谢你的理解」' },
  { re: /有你在真好/, label: '套路化依赖「有你在真好」' },
  { re: /我们会一直走下去/, label: '套路誓言「我们会一直走下去」' },
  { re: /只要不放弃/, label: '励志口号「只要不放弃」' },
  { re: /这正是我们的/, label: '升华总结「这正是我们的……」' },
  { re: /脸上露出了笑容/, label: '旁白式表情描写「脸上露出了笑容」' },
  { re: /敞开心扉|不再迷茫|共同成长/, label: 'AI 心理成长套话' },
  { re: /治愈了我的心|我们之间的羁绊|今后也要携手|心意相通/, label: 'AI 鸡汤抒情套话' },
  { re: /提线木偶|伪善辞令|令人作呕|粉身碎骨|窒息的地狱/, label: '网文/AI 大词' },
  { re: /自导自演|自我感动|罪魁祸首|大逆不道|居心叵测|一具空壳|冠冕堂皇/, label: '舞台腔/AI 大词' },
  { re: /无声风暴|终极对决|救赎|羁绊/, label: '网文/AI 抒情大词' },
  { re: /我们(?:都|不妨|可以)?(?:先)?冷静(?:一下)?|换位思考|各有各的道理|各有道理/, label: 'AI 劝和/端水套话' },
  { re: /让我们(?:好好)?(?:谈谈|沟通|聊聊)|或许我们可以|作为(?:一个|一名)?(?:朋友|旁观者|局外人)[，,]?我(?:建议|觉得)/, label: 'AI 调解/建议腔' }
]

/** 重写人设「用词语感与反AI约束 / 会说与绝不会说」中明确禁用的 AI 客服/公众号/元叙述腔。 */
const AI_SLOP_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /总的来说|综上所述|总而言之|归根结底/, label: '公众号/AI 总结腔' },
  { re: /不得不说|值得一提的是/, label: '公众号点评过渡词' },
  { re: /我(?:非常|完全)?理解你(?:此刻)?的(?:感受|心情|困扰|焦虑|痛苦)/, label: 'AI 共情客服模板' },
  { re: /很高兴为您(?:服务|解答)|请问还有什么我可以帮您/, label: 'AI 客服礼貌模板' },
  { re: /希望这能帮到你|希望能帮到您|祝您今天愉快/, label: 'AI 客服收尾模板' },
  { re: /(?:从以下|提供以下)(?:几|三)[个条](?:方面|建议|方案|维度)/, label: 'AI 分点建议腔' },
  { re: /这个问题很有(?:深度|探讨价值)|值得我们好好探讨/, label: 'AI 访谈总结腔' },
  {
    re: /作为(?:你的朋友，我觉得|一名.{1,10}(?:虚拟歌手|偶像|演员|高中生|画家))/,
    label: 'AI 元身份自述腔'
  },
  { re: /每个人的经历都是宝贵的|人生总有低谷|学会接纳(?:真实|自己)的情绪/, label: 'AI 心灵鸡汤腔' },
  { re: /在数字世界陪伴你|身处不同的次元/, label: 'AI 破壁元叙事模板' },
  { re: /从心理学角度来看|这背后反映出/, label: 'AI 论文分析腔' },
  { re: /首先[，,].{0,24}其次/, label: 'AI 分点排比腔' },
  { re: /这并不是你的错|那不是你的错|你不需要一直坚强/, label: 'AI 心理咨询模板' }
]

const STAGE_ACTION_CORE_RE =
  /^(?:轻笑|大笑|微笑|苦笑|冷笑|坏笑|干笑|嗤笑|偷笑|尴尬地笑|笑着|笑|叹气|轻叹|长叹|叹息|叹了口气|深吸一口气|沉默|沉默片刻|顿了顿|停顿|稍作停顿|点头|点点头|微微点头|摇头|摇摇头|低头|低下头|垂眸|抬头|抬起头|歪头|歪了歪头|脸红|耳根微红|红着脸|撇嘴|鼓脸|嘟嘴|转身|转过身|转过头|背过身|挥手|招手|摆手|挠头|挠了挠头|摸头|抓头发|耸肩|摊手|握拳|攥紧拳头|咬唇|咬住下唇|眨眼|眨眨眼|瞪眼|瞪大眼睛|揉眼睛|擦眼泪|抽泣|哽咽|移开视线|别过视线|别开视线|环顾四周|走近|走上前|后退|退后一步|站起身|起身|坐下|俯身|前倾|抱臂|双手抱胸|摊开双手|伸懒腰|打哈欠|拍拍肩|拍了拍|敲了敲|竖起食指|捂脸|捂嘴|捂住嘴|托腮|叉腰|小声|轻声|低声|压低声音|喃喃|自言自语|干咳|咳嗽|清了清嗓子|深呼吸|耸耸肩|摊摊手|摸摸鼻子|鼓起腮帮|皱眉|皱起眉|瞪了一眼|跳起来|挂上营业微笑|礼貌地欠身|叉起腰笑|抱起吉他|端起茶杯|翻开草图本)$/

const STAGE_ACTION_MODIFIED_RE =
  /^(?:微微|轻轻|无奈地?|苦笑着?|笑着|冷冷地?|温柔地?|认真地?|小声地?|轻声地?|低声地?|慌忙地?|犹豫地?|平静地?|若有所思地?|尴尬地?|俏皮地?|突然|停下来|忍不住|悄悄)?(?:一笑|笑了一声|笑了笑|笑出声|露出微笑|露出受伤的表情|叹了口气|叹了声|点点头|摇摇头|低下头|抬起头|歪了歪头|转过头|转过身|挠了挠头|摸了摸鼻子|耸了耸肩|摊了摊手|眨了眨眼|吐了吐舌头|移开了?视线|别过头|别过脸去|擦了擦眼角|咬了咬嘴唇|皱了皱眉|皱起眉头抱着手臂|双手合十|冷哼一声转过头去|揉了揉眼睛|端起茶杯微微皱眉|笑着拍了拍[^，。！？]{1,8}|看向[^，。！？]{1,8}|望向[^，。！？]{1,8}|盯向[^，。！？]{1,8}|看着[^，。！？]{1,8}|举起[^，。！？]{1,8}|递出[^，。！？]{1,8}|伸出手|缩回手|握紧[^，。！？]{1,8}|压低声音|拉了拉[^，。！？]{1,8}|跺了跺脚|拍了拍[^，。！？]{1,8})$/

const STAGE_DIRECTION_BODY_CUE_RE =
  /^(?:眼神|目光|视线|声音|嘴角|脸上|耳根|双手|手指|眉头)(?:微动|一顿|闪烁|飘向别处|躲闪|柔和下来|冷了下来|暗了一瞬|暗了一下|压低|上扬|微扬|微红|紧握|交叠|紧锁|微蹙)|^心里(?:一紧|暗暗啧了一声)/

const STAGE_DIRECTION_LEAK_PATTERNS: RegExp[] = [
  /(?:^|[，。！？\s])(?:她|他)(?:转过头|低下头|笑了笑|叹了口气|轻声说道|小声嘀咕|沉默了片刻|移开视线|摇了摇头|点了点头)/
]

/** 判断括号或星号内部文本是否属于舞台动作/神态提示，而非角色心里话。 */
export function isStageDirectionParenthetical(inner: string): boolean {
  const clean = inner
    .trim()
    .replace(/[。，、,.！!？?~～…]+$/g, '')
    .trim()
  if (!clean || clean.length > 22) return false
  // 含明显内心独白口吻/疑问/第一人称思考时保留为心里话
  if (
    /[？?]|^(?:……|难道|怎么|为什么|还是|要是|如果|糟了|不对|算了|真是|该不会|果然|我|她|他|这|那|好想|真希望|不会吧|居然|原来|总觉得|好像|明明|可是|刚才|说不定|至少|也许|希望)/.test(
      clean
    )
  ) {
    return false
  }
  return (
    STAGE_ACTION_CORE_RE.test(clean) ||
    STAGE_ACTION_MODIFIED_RE.test(clean) ||
    STAGE_DIRECTION_BODY_CUE_RE.test(clean)
  )
}

/** 检测台词中是否夹带括号动作提示、星号动作描写（如 *叹了口气*）或第三人称动作旁白。 */
export function hasSpokenStageDirectionLeak(content: string): boolean {
  if (STAGE_DIRECTION_LEAK_PATTERNS.some((re) => re.test(content))) return true
  const parenRe = /[（(]([^（）()]+)[）)]/g
  let match: RegExpExecArray | null
  while ((match = parenRe.exec(content)) !== null) {
    if (isStageDirectionParenthetical(match[1])) return true
  }
  const starRe = /\*([^*\n]{1,24})\*/g
  while ((match = starRe.exec(content)) !== null) {
    if (isStageDirectionParenthetical(match[1])) return true
  }
  return false
}

/** 清理台词中的零宽字符（\u200b/\ufeff 等），保留换行与常规标点。 */
export function sanitizeDialogueContent(content: string): string {
  if (!content) return content
  return stripZeroWidthChars(content)
}

/**
 * 台词里夹带的内心独白：括号 / 星号内不属于舞台动作提示的片段。
 *
 * 每句台词都会被角色语音念出来，内心独白一经念出就穿帮（「咲希：（……是在说我吗？）」
 * 会变成咲希亲口把疑问说出来），所以它们和 `（微笑）` 一样不能留在 content 里。
 */
export function findSpokenInnerMonologue(content: string): string[] {
  const out: string[] = []
  const collect = (text: string): void => {
    const trimmed = text.trim()
    if (trimmed && !isStageDirectionParenthetical(trimmed) && !out.includes(trimmed)) {
      out.push(trimmed)
    }
  }
  for (const match of content.matchAll(/[（(]([^（）()]+)[）)]/g)) collect(match[1])
  for (const match of content.matchAll(/\*([^*\n]{1,40})\*/g)) collect(match[1])
  return out
}

/**
 * 把一句台词拆成「说出口的话」与「没说出口的内心」。
 * 括号 / 星号里的内容一律不念出来：舞台动作提示直接丢弃，内心独白收进 inner。
 */
export function splitSpokenContent(content: string): { spoken: string; inner: string[] } {
  const inner: string[] = []
  const take = (text: string): string => {
    const trimmed = text.trim()
    if (trimmed && !isStageDirectionParenthetical(trimmed)) inner.push(trimmed)
    return ''
  }
  const stripped = stripZeroWidthChars(content)
    .replace(/[（(]([^（）()]+)[）)]/g, (_full: string, text: string) => take(text))
    .replace(/\*([^*\n]{1,40})\*/g, (_full: string, text: string) => take(text))
  const spoken = stripped
    .split('\n')
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[，,、\s]+/, '')
        .replace(/[ \t]+$/g, '')
        .trim()
    )
    .filter(Boolean)
    .join('\n')
    .trim()
  return { spoken, inner }
}

/**
 * 故事层面的兜底（single / chat 一次成稿）：每句 Talk 都会被角色语音念出来，
 * 括号里的内心独白、动作与旁白不能留在 content 里；整句都是括号的改成无声的「……」。
 * 就地修改并返回改写了多少句。
 */
export function stripStorySpokenParentheticals(story: {
  snippets: Array<{ type?: string; data?: Record<string, unknown> | unknown }>
}): number {
  let changed = 0
  for (const snippet of story.snippets) {
    if (snippet.type !== 'Talk' || !snippet.data || typeof snippet.data !== 'object') continue
    const data = snippet.data as { content?: unknown }
    const content = typeof data.content === 'string' ? data.content : ''
    if (!/[（()*]/.test(content)) continue
    const original = content.trim()
    const { spoken } = splitSpokenContent(original)
    if (!/[\p{L}\p{N}]/u.test(original)) continue
    const next = /[\p{L}\p{N}]/u.test(spoken) ? spoken : '……'
    if (next !== data.content) {
      data.content = next
      changed += 1
    }
  }
  return changed
}

/** 清理台词中的括号/星号动作提示（如 (微笑)、*叹了口气*）与零宽字符，同时保留真正的心里话括号独白。 */
export function repairSpokenStageDirections(content: string): string {
  if (!content) return content
  const withoutZwc = stripZeroWidthChars(content)
  let changed = withoutZwc !== content
  let replaced = withoutZwc.replace(/[（(]([^（）()]+)[）)]/g, (full, inner: string) => {
    if (!isStageDirectionParenthetical(inner)) return full
    changed = true
    return ''
  })
  replaced = replaced.replace(/\*([^*\n]{1,24})\*/g, (full, inner: string) => {
    if (!isStageDirectionParenthetical(inner)) return full
    changed = true
    return ''
  })
  if (!changed) return content
  const cleaned = replaced
    .split('\n')
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[，,、]\s*/, '')
        .trim()
    )
    .filter((line, idx, arr) => line.length > 0 || (arr.length === 1 && idx === 0))
    .join('\n')
    .trim()
  return cleaned || '……'
}

const MORALIZING_ENDING_PATTERNS: RegExp[] = [
  /只要.{0,10}(?:大家|我们|你).{0,8}在一起/,
  /一定会(?:越来越好|变得更好|没问题的)/,
  /今天真是.{0,8}(?:难忘|美好|充实|有意义)的一天/,
  /无论未来.{0,12}都会/,
  /这就是.{0,8}的意义/,
  /以后也要一直/,
  /(?:一定|肯定)能(?:做到|成功|克服)/
]

/** Stage 2 常见的句首填充词：同一个人反复用同一种开场，会像 AI 在轮播模板。 */
const REPETITIVE_OPENERS = ['其实', '不过', '说起来', '那个', '话说'] as const

const REQUEST_FUNCTION_CHARS = new Set([
  '的',
  '了',
  '着',
  '过',
  '吧',
  '呢',
  '吗',
  '啊',
  '呀',
  '哦',
  '嘛',
  '把',
  '被',
  '给',
  '和',
  '与',
  '及',
  '或',
  '是',
  '在',
  '从',
  '到',
  '向',
  '对',
  '为',
  '也',
  '都',
  '就',
  '还',
  '又',
  '很',
  '太',
  '更',
  '最',
  '不',
  '没',
  '要',
  '会',
  '能',
  '可',
  '让',
  '使',
  '请',
  '想',
  '一',
  '些',
  '点',
  '个',
  '这',
  '那',
  '们',
  '两',
  '二',
  '人',
  '场',
  '次',
  '段'
])

function visibleLength(text: string): number {
  return Array.from(text.replace(/[\s\n]/g, '')).length
}

function distinctiveChars(text: string, castNames: string[]): string[] {
  let rest = text
  for (const name of castNames) {
    if (name.length >= 2) rest = rest.split(name).join(' ')
  }
  const chars = new Set<string>()
  for (const char of rest) {
    if (REQUEST_FUNCTION_CHARS.has(char)) continue
    if (/[\s，。；、！？,.;!?…—～「」『』【】（）()\d]/.test(char)) continue
    chars.add(char)
  }
  return [...chars]
}

function isCovered(chars: string[], fullText: string): boolean {
  if (chars.length === 0) return true
  const hits = chars.filter((char) => fullText.includes(char)).length
  return hits >= 2 || hits === chars.length
}

function leadingOpener(content: string): string | null {
  const text = content.replace(/^[「『“"'（(…—\s]+/, '')
  for (const opener of REPETITIVE_OPENERS) {
    if (text.startsWith(opener)) return opener
  }
  return null
}

/**
 * 用户在提示词里用引号给出的台词，必须逐字逐标点连续出现在某一句台词里。
 * 缺句、改标点、改非标点字符或拆到多句都不算原样出现，直接点名 prompt_quote_missing。
 */
function promptQuoteIssues(
  dialogue: StagedDialogue,
  understanding: NonNullable<StagedCastPlan['understanding']>
): DialogueLintIssue[] {
  const quotes = (understanding.quotedLines ?? [])
    .map((quote) => quote.trim())
    .filter((quote) => quote.length >= 4)
  if (quotes.length === 0) return []
  const spokenLines = dialogue.lines.map((line) => line.content)
  const issues: DialogueLintIssue[] = []
  for (const quote of quotes) {
    if (spokenLines.some((content) => content.includes(quote))) continue
    issues.push({
      lineId: dialogue.lines[0]?.id ?? 'l1',
      code: 'prompt_quote_missing',
      severity: 'medium',
      message: `用户在提示词里给出的台词「${quote}」必须逐字逐标点原样出现在某一句台词里；当前台词稿里没有完全一致的连续文本，请原样补回`
    })
  }
  return issues
}

/** 省略号开头占比超过三成、或含省略号的句子超过三成时，把超出常量的那部分句子逐条点名。 */
function ellipsisOverloadIssues(dialogue: StagedDialogue): DialogueLintIssue[] {
  const lines = dialogue.lines
  if (lines.length < 6) return []
  const leading = lines.filter((line) => /^[「『“"']?…/.test(line.content.trim()))
  const anyLines = lines.filter((line) => /…/.test(line.content))
  const leadingShare = leading.length / lines.length
  const anyShare = anyLines.length / lines.length
  if (leadingShare <= 0.3 && anyShare <= 0.3) return []
  const tolerated = Math.ceil(lines.length * 0.2)
  const toleratedAny = Math.floor(lines.length * 0.25)
  const issues: DialogueLintIssue[] = []
  const seen = new Set<string>()
  const push = (line: (typeof lines)[number]): void => {
    if (seen.has(line.id)) return
    seen.add(line.id)
    issues.push({
      lineId: line.id,
      code: 'ellipsis_overload',
      severity: 'medium',
      message: `全场 ${Math.round(leadingShare * 100)}% 的台词以省略号开头（${Math.round(anyShare * 100)}% 含省略号，超过 30% 阈值），所有人都像在同一种欲言又止的腔调里；请去掉多余的「……」，把普通陈述句改回句号/逗号或这个角色平时的语气`
    })
  }
  for (const line of leading.slice(tolerated, tolerated + 10)) push(line)
  if (anyShare > 0.3) {
    for (const line of anyLines.slice(toleratedAny, toleratedAny + 12)) push(line)
  }
  return issues
}

/**
 * 确定性压降省略号过载（不删台词正文）：超过 20% 的开头省略号与超过 25% 的含省略号句子
 * 逐句去掉多余的「……」，给 LLM 精修后仍原样通过的情况兜底。返回改写的句数。
 */
export function reduceEllipsisOverload(
  dialogue: StagedDialogue,
  protectedQuotes: readonly string[] = []
): number {
  const lines = dialogue.lines
  if (lines.length < 6) return 0
  const isProtected = (line: { content: string }): boolean =>
    protectedQuotes.some((quote) => quote.trim() && line.content.includes(quote.trim()))
  let changed = 0
  const leadingLines = lines.filter((line) => /^[「『“"']?…/.test(line.content.trim()))
  const toleratedLeading = Math.ceil(lines.length * 0.2)
  if (leadingLines.length > toleratedLeading) {
    const toFix = new Set(
      leadingLines.slice(toleratedLeading).map((line) => line.id)
    )
    for (const line of lines) {
      if (!toFix.has(line.id) || isProtected(line)) continue
      const next = line.content
        .replace(/^([「『“"']?)(?:…+|\.{3,})+/u, '$1')
        .replace(/^[，,、\s]+/, '')
        .trim()
      if (next && next !== line.content) {
        line.content = next
        changed += 1
      }
    }
  }
  const anyLines = lines.filter((line) => /…/.test(line.content))
  if (anyLines.length / lines.length > 0.3) {
    const toleratedAny = Math.floor(lines.length * 0.25)
    let excess = anyLines.length - toleratedAny
    for (let i = anyLines.length - 1; i >= 0 && excess > 0; i--) {
      const line = anyLines[i]
      if (isProtected(line)) continue
      if (!/[\p{L}\p{N}]/u.test(line.content)) continue
      const next = line.content
        .replace(/…+/gu, '')
        .replace(/[，,]{2,}/g, '，')
        .replace(/^[，,、\s]+/, '')
        .trim()
      if (next && next !== line.content) {
        line.content = next
        changed += 1
        excess -= 1
      }
    }
  }
  return changed
}

/** 「不是A，是B」式解释句：AI 最爱的升华结构，全片出现两次以上就把多出来的逐条点名。 */
const ANTITHESIS_RE = /(?:并)?不是[^。！？!?\n]{1,28}[，,；;。]\s*(?:而)?(?:是|只是)/

function antithesisTickIssues(dialogue: StagedDialogue): DialogueLintIssue[] {
  const hits = dialogue.lines.filter((line) => ANTITHESIS_RE.test(line.content))
  if (hits.length < 2) return []
  return hits.slice(1).map((line) => ({
    lineId: line.id,
    code: 'antithesis_tick' as const,
    severity: 'medium' as const,
    message: `全场「不是A，是B」式解释句出现 ${hits.length} 次，像同一种 AI 升华腔；这一句改成具体细节、举例、答非所问，或干脆删掉对比`
  }))
}

const REPEATED_RELATIONSHIP_PHRASES: Array<{ re: RegExp; label: string }> = [
  { re: /我(?:也)?爱你/g, label: '我爱你' },
  { re: /我(?:也)?喜欢你/g, label: '我喜欢你' },
  { re: /最喜欢你/g, label: '最喜欢你' },
  { re: /只属于你/g, label: '只属于你' },
  { re: /我会一直陪着你/g, label: '我会一直陪着你' },
  { re: /我们是伙伴/g, label: '我们是伙伴' },
  { re: /永远在一起/g, label: '永远在一起' }
]

/** 关系标签/短句在非相邻句里反复出现（「我爱你」×4）或相邻两句连续复读：AI 复读，不是真人对话。 */
function phraseRepetitionIssues(
  dialogue: StagedDialogue,
  understanding?: DialogueLintContext['understanding']
): DialogueLintIssue[] {
  const issues: DialogueLintIssue[] = []
  const protectedQuotes = (understanding?.quotedLines ?? [])
    .map((quote) => quote.trim())
    .filter(Boolean)
  const isProtected = (line: StagedDialogueLine): boolean =>
    protectedQuotes.some((quote) => line.content.includes(quote))
  for (const { re, label } of REPEATED_RELATIONSHIP_PHRASES) {
    const hits = dialogue.lines.filter((line) => new RegExp(re.source).test(line.content))
    if (hits.length >= 3) {
      for (const line of hits.slice(1)) {
        if (isProtected(line)) continue
        issues.push({
          lineId: line.id,
          code: 'phrase_repetition',
          severity: 'medium',
          message: `「${label}」在 ${hits.length} 句里反复出现，像 AI 在复读关系标签；保留一次，其余改成具体的小动作、习惯或称呼，或直接删掉`
        })
      }
      continue
    }
    if (hits.length === 2) {
      const firstIndex = dialogue.lines.indexOf(hits[0])
      const secondIndex = dialogue.lines.indexOf(hits[1])
      if (secondIndex === firstIndex + 1 && !isProtected(hits[1])) {
        issues.push({
          lineId: hits[1].id,
          code: 'phrase_repetition',
          severity: 'medium',
          message: `「${label}」在相邻两句里连续出现，像 AI 在复读关系标签；保留一次，另一句改成具体的小动作、习惯或回应`
        })
      }
    }
  }
  const byContent = new Map<string, StagedDialogueLine[]>()
  for (const line of dialogue.lines) {
    const key = line.content.replace(/[\s，。！？!?、,.…—~～「」『』“”"']/g, '')
    if (key.length < 4) continue
    const list = byContent.get(key) ?? []
    list.push(line)
    byContent.set(key, list)
  }
  for (const lines of byContent.values()) {
    if (lines.length < 3) continue
    for (const line of lines.slice(1)) {
      issues.push({
        lineId: line.id,
        code: 'phrase_repetition',
        severity: 'medium',
        message: `同一句台词重复出现 ${lines.length} 次，请删去重复或换成推进剧情的新内容`
      })
    }
  }
  return issues
}

/** 出场角色一句话都没说：不能把别人的台词并进一个人的独白，也不能对着空气说话。 */
function castSilentIssues(
  dialogue: StagedDialogue,
  plan?: DialogueLintContext
): DialogueLintIssue[] {
  const cast = plan?.cast ?? []
  if (cast.length < 2) return []
  if (plan?.understanding?.singleLineRequest) return []
  const speakers = new Set(dialogue.lines.map((line) => line.speaker))
  const silent = cast.filter(
    (member) => !speakers.has(member.name) && !speakers.has(member.fullName)
  )
  const anchorId = dialogue.lines[0]?.id ?? 'l1'
  return silent.map((member) => ({
    lineId: anchorId,
    code: 'cast_silent' as const,
    severity: 'high' as const,
    message: `出场角色「${member.name}」一句台词都没有；用户/剧情需要他参与时不能把戏并进别人的独白，请补回他的台词`
  }))
}

function promptLengthViolationIssues(
  dialogue: StagedDialogue,
  understanding: NonNullable<StagedCastPlan['understanding']>
): DialogueLintIssue[] {
  if (!understanding.singleLineRequest) return []
  if (dialogue.lines.length <= 3) return []
  return [
    {
      lineId: dialogue.lines[0]?.id ?? 'l1',
      code: 'prompt_length_violation',
      severity: 'high',
      message: `用户明确要求只演一句/短句，当前有 ${dialogue.lines.length} 句；请压缩回 1~3 句并保留用户指定的原句`
    }
  ]
}

function promptCoverageIssues(
  dialogue: StagedDialogue,
  understanding: NonNullable<StagedCastPlan['understanding']>,
  castNames: string[]
): DialogueLintIssue[] {
  const issues: DialogueLintIssue[] = []
  const anchorId = dialogue.lines[0]?.id ?? 'l1'
  const fullText = dialogue.lines.map((line) => line.content).join('\n')

  for (const request of (understanding.explicitRequests ?? []).slice(0, 4)) {
    // 负面/秘密约束不是要在台词里出现的词，跳过覆盖检查，避免反过来逼角色说破秘密。
    if (SECRET_PROHIBITION_RE.test(request)) continue
    const chars = distinctiveChars(request, castNames)
    if (chars.length === 0) continue
    if (isCovered(chars, fullText)) continue
    issues.push({
      lineId: anchorId,
      code: 'prompt_coverage_gap',
      severity: 'medium',
      message: `用户明确要求「${request}」没有在任何台词里落地，请让人物在对话中自然提到相关的人/物/事`
    })
  }

  const hooks = understanding.canonHooks ?? []
  if (hooks.length > 0) {
    const hookChars = distinctiveChars(hooks.join('、'), castNames)
    if (hookChars.length > 0 && !isCovered(hookChars, fullText)) {
      issues.push({
        lineId: anchorId,
        code: 'prompt_coverage_gap',
        severity: 'medium',
        message: `官方钩子（${hooks.join('；')}）一个都没在台词里出现，请挑一个不突兀地自然带进对话`
      })
    }
  }

  // 用户点名的扮演/剧中剧分配：连黑衣人、旁白这类小角色也不能在台词里消失
  const rolePart = (assignment: string): string => {
    const arrow = /(?:→|->|=>|—>)\s*(.+)$/.exec(assignment)
    if (arrow) return arrow[1].trim()
    const verb = /(?:饰演|扮演|出演|饰|演)\s*(.+)$/.exec(assignment)
    return verb ? verb[1].trim() : ''
  }
  for (const assignment of (understanding.roleAssignments ?? []).slice(0, 8)) {
    const role = rolePart(assignment)
    if (!role) continue
    const chars = distinctiveChars(role, castNames)
    if (chars.length === 0 || isCovered(chars, fullText)) continue
    issues.push({
      lineId: anchorId,
      code: 'prompt_coverage_gap',
      severity: 'medium',
      message: `用户点名的扮演关系「${assignment}」没有在台词里被说出来（缺少「${role}」），请让角色自然提到`
    })
  }
  return issues
}

/**
 * 情节点顺序检查：每个 plotBeat 的独有字词应按顺序在台词里出现。
 * 只做近似覆盖判断（至少命中 2 个独有字，或全部命中），用于发现漏演/明显倒序，
 * 不要求逐字复述，避免把自然改写的台词误判成走样。
 */
function promptPlotOrderIssues(
  dialogue: StagedDialogue,
  understanding: NonNullable<StagedCastPlan['understanding']>,
  castNames: string[]
): DialogueLintIssue[] {
  const beats = (understanding.plotBeats ?? [])
    .map((beat) => beat.trim())
    .filter(Boolean)
    .slice(0, 16)
  if (beats.length < 2 || dialogue.lines.length === 0) return []
  const lines = dialogue.lines
  const entries = beats
    .map((beat, index) => ({ beat, index, chars: distinctiveChars(beat, castNames) }))
    .filter((entry) => entry.chars.length >= 2)
  if (entries.length < 2) return []

  const issues: DialogueLintIssue[] = []
  let lastCompletion = -1
  for (const entry of entries) {
    let cumulative = ''
    let completion = -1
    for (let index = 0; index < lines.length; index++) {
      cumulative += `\n${lines[index].content}`
      if (isCovered(entry.chars, cumulative)) {
        completion = index
        break
      }
    }
    const anchorIndex = Math.min(
      lines.length - 1,
      Math.floor((entry.index / Math.max(1, beats.length)) * lines.length)
    )
    if (completion < 0) {
      issues.push({
        lineId: lines[anchorIndex]?.id ?? lines[0].id,
        code: 'prompt_plot_order',
        severity: 'medium',
        message: `第 ${entry.index + 1} 个情节点「${entry.beat}」在台词里没有演到，请按提示词情节点顺序补上`
      })
      continue
    }
    if (completion < lastCompletion) {
      issues.push({
        lineId: lines[completion]?.id ?? lines[0].id,
        code: 'prompt_plot_order',
        severity: 'medium',
        message: `情节点顺序走样：第 ${entry.index + 1} 个情节点「${entry.beat}」在台词里出现得比前一个情节点更早，请按提示词顺序重排`
      })
    }
    lastCompletion = Math.max(lastCompletion, completion)
  }
  return issues
}

/** 把用户避坑清单里的常见约束映射到确定性 Linter 问题码，避免只写在提示词里没人校验。 */
const PROMPT_AVOID_RULES: Array<{
  re: RegExp
  codes: DialogueLintCode[]
  label: string
}> = [
  {
    re: /说教|总结|升华|鸡汤|大道理|主题|感悟/,
    codes: ['moralizing_ending', 'therapy_cliche', 'ai_slop_phrasing'],
    label: '说教总结/升华'
  },
  {
    re: /OOC|崩人设|出戏|人设/i,
    codes: ['persona_ooc'],
    label: 'OOC 或人设红线'
  },
  {
    re: /动作|旁白|括号|神态|舞台提示/,
    codes: ['stage_direction_leak'],
    label: '动作/旁白描写'
  },
  {
    re: /内心独白|心理描写|心理活动|心声/,
    codes: ['inner_monologue_spoken'],
    label: '念出内心独白'
  },
  {
    re: /套路|AI|客服|公众号|模板|排比|升华腔|不是A/i,
    codes: ['therapy_cliche', 'ai_slop_phrasing', 'antithesis_tick', 'repetitive_opener'],
    label: 'AI 套路腔'
  },
  {
    re: /称呼|敬语|名字|性别/,
    codes: ['address_mismatch', 'gender_label_violation', 'non_cast_character'],
    label: '称呼/性别标签'
  }
]

function promptAvoidIssues(
  understanding: NonNullable<StagedCastPlan['understanding']>,
  existingIssues: DialogueLintIssue[]
): DialogueLintIssue[] {
  const avoidText = (understanding.avoidList ?? []).join('；').trim()
  if (!avoidText) return []
  const issues: DialogueLintIssue[] = []
  const seen = new Set<string>()
  for (const rule of PROMPT_AVOID_RULES) {
    if (!rule.re.test(avoidText)) continue
    const hit = existingIssues.find((issue) => rule.codes.includes(issue.code))
    if (!hit) continue
    const key = `${hit.lineId}:${hit.code}`
    if (seen.has(key)) continue
    seen.add(key)
    issues.push({
      lineId: hit.lineId,
      code: 'prompt_avoid_violation',
      severity: hit.severity,
      message: `用户明确要求避开「${avoidText.slice(0, 80)}」中的${rule.label}，但本句仍命中 ${hit.code}：${hit.message}`
    })
  }
  return issues
}

const SECRET_PROHIBITION_RE =
  /(?:不能|不要|不得|不许|禁止|不可以|别让|千万别|绝不能让?|不能被?|避免)[^，。；\n]{0,24}(?:发现|知道|察觉|看出|识破|明白|暴露|说破|揭穿)/

const SECRET_GENERIC_BIGRAMS = new Set([
  '自己',
  '对方',
  '别人',
  '大家',
  '事情',
  '东西',
  '什么',
  '怎么',
  '这个',
  '那个',
  '已经',
  '原来',
  '其实',
  '真的',
  '根本',
  '秘密',
  '隐瞒',
  '发现',
  '知道',
  '察觉',
  '明白',
  '时候',
  '问题',
  '地方',
  '原因',
  '心情',
  '想法',
  '计划',
  '未来',
  '过去',
  '现在',
  '关系',
  '身体',
  '样子',
  '声音',
  '眼神',
  '世界',
  '学校',
  '房间',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们'
])

/** 从「不能让 X 发现/知道 [秘密]」里抽出秘密部分的可比对双字词。 */
function secretTermsFromBoundary(boundary: string, castNames: string[]): string[] {
  let rest = boundary
    .replace(/(?:不能|不要|不得|不许|禁止|不可以|别让|千万别|绝不能让?|不能被?|避免)/g, '')
    .replace(/(?:发现|知道|察觉|看出|识破|明白|暴露|说破|揭穿|秘密|隐瞒|瞒着)/g, '')
    .replace(
      /(?:已经|原来|其实|真的|根本|还是|只是|不是|自己|对方|别人|大家|什么|怎么|为什么)/g,
      ''
    )
  for (const name of castNames) {
    if (!name) continue
    if (name.length >= 2) {
      rest = rest.split(name).join(' ')
      continue
    }
    // 单字名只在独立成词时剔除，避免把「人类」里的「类」误删。
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    rest = rest.replace(
      new RegExp(
        `(^|[\\s，。；、,.;:和与跟对向把给让被是了也都又还])${escaped}(?=$|[\\s，。；、,.;:和与跟对向把给让被是了也都又还])`,
        'g'
      ),
      '$1 '
    )
  }
  rest = rest.replace(/[^\u4e00-\u9fff]/g, ' ')
  const terms = new Set<string>()
  for (const rawRun of rest.split(/\s+/)) {
    if (!rawRun) continue
    const run = rawRun.replace(
      /[的了是在有和与及或就都也又还很不没被把给让对向从到为着过吗呢吧啊呀哦嘛我你他她它这那们]/g,
      ''
    )
    for (let index = 0; index + 1 < run.length; index++) {
      const bigram = run.slice(index, index + 2)
      if (!SECRET_GENERIC_BIGRAMS.has(bigram)) terms.add(bigram)
    }
  }
  return [...terms]
}

/**
 * 用户明确写了「不能让 X 发现/知道某秘密」时，任何台词都不该把秘密关键词直白说出口。
 * 只对带明确禁止语义的知识边界生效，不检查「X 不知道 Y」这类普通知识状态，避免误报。
 */
function promptSecretLeakIssues(
  dialogue: StagedDialogue,
  understanding: NonNullable<StagedCastPlan['understanding']>,
  castNames: string[]
): DialogueLintIssue[] {
  const boundaries = (understanding.knowledgeBoundaries ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
  if (boundaries.length === 0) return []
  const requiredQuotes = (understanding.quotedLines ?? [])
    .map((quote) => quote.trim())
    .filter(Boolean)
  const issues: DialogueLintIssue[] = []
  const seen = new Set<string>()
  for (const boundary of boundaries) {
    if (!SECRET_PROHIBITION_RE.test(boundary)) continue
    const terms = secretTermsFromBoundary(boundary, castNames)
    if (terms.length === 0) continue
    for (const line of dialogue.lines) {
      if (requiredQuotes.some((quote) => line.content.includes(quote))) continue
      const hit = terms.find((term) => line.content.includes(term))
      if (!hit) continue
      const key = `${line.id}:${boundary}`
      if (seen.has(key)) continue
      seen.add(key)
      issues.push({
        lineId: line.id,
        code: 'prompt_secret_leak',
        severity: 'high',
        message: `用户明确要求「${boundary.slice(0, 80)}」，但本句直接说出了隐藏信息「${hit}」；秘密必须靠回避、改口、转移话题、沉默或试探演出来，不能让角色直白说破，也不能让不知情的人发现`
      })
    }
  }
  return issues
}

function distributionIssues(dialogue: StagedDialogue): DialogueLintIssue[] {
  const issues: DialogueLintIssue[] = []
  const lines = dialogue.lines

  let wallRun = 0
  for (const line of lines) {
    if (visibleLength(line.content) > 26) {
      wallRun += 1
      if (wallRun === 6) {
        issues.push({
          lineId: line.id,
          code: 'monologue_overload',
          severity: 'medium',
          message: '连续 6 句以上都是长句，形成说教墙；请把其中几句拆成短反应、抢话或停顿'
        })
      }
    } else {
      wallRun = 0
    }
  }

  if (lines.length >= 10) {
    const perSpeaker = new Map<string, number>()
    for (const line of lines) perSpeaker.set(line.speaker, (perSpeaker.get(line.speaker) ?? 0) + 1)
    if (perSpeaker.size === 2) {
      const [dominant] = [...perSpeaker.entries()].sort((a, b) => b[1] - a[1])
      if (dominant[1] / lines.length > 0.72) {
        const target = lines.find((line) => line.speaker === dominant[0])
        issues.push({
          lineId: target?.id ?? lines[0].id,
          code: 'speaker_imbalance',
          severity: 'medium',
          message: `双人场景里 ${dominant[0]} 占了 ${dominant[1]}/${lines.length} 句，另一人几乎没接上；请把部分解释性长句让给对方用短反应或反问接住`
        })
      }
    }
  }
  return issues
}

function repetitiveOpenerIssues(dialogue: StagedDialogue): DialogueLintIssue[] {
  const lines = dialogue.lines
  if (lines.length < 6) return []
  const issues: DialogueLintIssue[] = []
  const occurrences = new Map<string, typeof lines>()
  for (const line of lines) {
    const opener = leadingOpener(line.content)
    if (!opener) continue
    const list = occurrences.get(opener) ?? []
    list.push(line)
    occurrences.set(opener, list)
  }
  for (const [opener, list] of occurrences) {
    if (list.length < 3) continue
    const last = list[list.length - 1]
    issues.push({
      lineId: last.id,
      code: 'repetitive_opener',
      severity: 'medium',
      message: `「${opener}……」这类句首填充词出现 ${list.length} 次，过于模板化；请换掉这一句的开头，直接从具体内容说起`
    })
  }
  return issues
}

const MIZUKI_SPEAKER_RE = /^(?:晓山)?瑞希$|^Amia$/i
const MIZUKI_SELF_GENDER_LABEL_RE =
  /(?:其实)?我是(?:个)?(?:男孩子|男生|女孩子|女生|男孩|女孩|男的|女的)|作为(?:一个)?(?:男孩子|男生|女孩子|女生)|跨性别|伪娘|男娘/
const MIZUKI_THIRD_PARTY_GENDER_RE =
  /(?:瑞希|晓山|Amia)[^。！？\n]{0,8}(?:是个?|本来就是|其实是|毕竟是)(?:男孩子|男生|女孩子|女生|男孩|女孩|男的|女的)|(?:男孩子|男生|女孩子|女生|伪娘|男娘)[^。！？\n]{0,6}(?:瑞希|晓山|Amia)|(?:瑞希|晓山|Amia)[^。！？\n]{0,12}(?:跨性别|伪娘|男娘)/

function genderLabelIssues(
  dialogue: StagedDialogue,
  plan?: DialogueLintContext
): DialogueLintIssue[] {
  const hasMizuki =
    dialogue.lines.some((l) => MIZUKI_SPEAKER_RE.test(l.speaker.trim())) ||
    (plan?.cast ?? []).some((m) => /瑞希|mizuki/i.test(`${m.name} ${m.fullName} ${m.path}`))
  if (!hasMizuki) return []

  const issues: DialogueLintIssue[] = []
  for (const line of dialogue.lines) {
    const isMizukiSpeaker = MIZUKI_SPEAKER_RE.test(line.speaker.trim())
    if (
      (isMizukiSpeaker && MIZUKI_SELF_GENDER_LABEL_RE.test(line.content)) ||
      MIZUKI_THIRD_PARTY_GENDER_RE.test(line.content)
    ) {
      issues.push({
        lineId: line.id,
        code: 'gender_label_violation',
        severity: 'high',
        message: '违反「晓山瑞希」人设留白红线：严禁替瑞希下性别认同定论或贴任何性别标签'
      })
    }
  }
  return issues
}

function personaOocIssues(
  dialogue: StagedDialogue,
  plan?: DialogueLintContext
): DialogueLintIssue[] {
  const issues: DialogueLintIssue[] = []
  const cast = plan?.cast ?? []
  const personas = plan?.personas ?? []
  const understanding = plan?.understanding
  const contextText = understanding
    ? [
        ...(understanding.explicitRequests ?? []),
        understanding.implicitSubtext ?? '',
        understanding.relationshipDynamic ?? '',
        understanding.emotionalArc ?? '',
        ...(understanding.canonHooks ?? [])
      ]
        .filter(Boolean)
        .join('\n')
    : ''

  const isModeActive = (speaker: string, keywordRe: RegExp, roleKeywordRe: RegExp): boolean => {
    if (keywordRe.test(speaker)) return true
    const member = cast.find(
      (m) => m.name === speaker || m.fullName === speaker || (m.role && m.role.includes(speaker))
    )
    if (member && roleKeywordRe.test(`${member.name} ${member.fullName} ${member.role}`)) {
      return true
    }

    // 当传入全量 personas（同时含基础形态与变体形态）时，绝不能用 canonicalName 回退误激活变体规则；
    // 仅当解析出的目标人设本身是该变体（无基础形态或上下文明确触发变体模式）时才激活。
    const resolved = resolvePersonaByName(
      personas,
      speaker,
      contextText ? { contextText } : undefined
    )
    if (resolved?.isVariant && keywordRe.test(resolved.name)) {
      return true
    }
    if (!resolved) {
      const matchingVariants = personas.filter(
        (p) =>
          p.isVariant &&
          keywordRe.test(p.name) &&
          (p.name === speaker ||
            p.canonicalName === speaker ||
            p.canonicalName?.includes(speaker) ||
            (member ? p.canonicalName === member.fullName : false))
      )
      if (matchingVariants.length > 0) {
        const hasBaseCanonical = matchingVariants.some((v) =>
          personas.some(
            (other) =>
              !other.isVariant &&
              (other.name === v.canonicalName ||
                other.canonicalName === v.canonicalName ||
                other.name === speaker)
          )
        )
        if (!hasBaseCanonical) return true
      }
    }
    return false
  }

  for (const line of dialogue.lines) {
    const sp = line.speaker.trim()
    // 宵崎奏 / 东云慎英：人设严禁波浪号「～」与音符「♪」
    if (/^(?:宵崎)?奏$|^东云慎英$|^慎英$/.test(sp) && /[～~♪]/.test(line.content)) {
      issues.push({
        lineId: line.id,
        code: 'persona_ooc',
        severity: 'high',
        message: `${sp} 的语感克制平淡，人设明确禁用波浪号「～」与音符「♪」`
      })
    }

    // 优男彰人形态：严禁窜戏到私下毒舌腔
    if (
      isModeActive(sp, /优男彰人|优男模式/, /优男彰人|优男模式/) &&
      /(?:……啧|啰里啰唆|狂什么啊|别胡说八道)/.test(line.content)
    ) {
      issues.push({
        lineId: line.id,
        code: 'persona_ooc',
        severity: 'high',
        message: '「优男彰人」营业模式下严禁混入私下粗口或毒舌腔，请改用礼貌却暗藏疏离的措辞'
      })
    }

    // 优等生真冬形态：严禁泄露 25时 / Nightcord / OWN / 深夜称呼
    if (
      isModeActive(sp, /优等生真冬|班长真冬/, /优等生真冬|班长真冬|优等生模式|班长模式/) &&
      /(?:25时|Nightcord|\bOWN\b|绘绘|Amia)/i.test(line.content)
    ) {
      issues.push({
        lineId: line.id,
        code: 'persona_ooc',
        severity: 'high',
        message: '「优等生真冬」白天营业模式下严禁泄露 25时 / Nightcord / OWN / 深夜网名等机密'
      })
    }
  }
  return issues
}

function matchesSpeakerName(
  speaker: string,
  target: string,
  cast: StagedCastPlan['cast']
): boolean {
  if (speaker === target) return true
  const member = cast.find((m) => m.name === speaker || m.fullName === speaker)
  return Boolean(member && (member.name === target || member.fullName === target))
}

const ADDRESS_HONORIFIC_SUFFIX = '君|酱|桑|亲|同学|前辈|学长|学姐|先生|小姐|老师'

/**
 * 称呼确定性修复：LLM 精修后仍可能把「类先生」写成「类桑」、把「小宁宁」写成
 * 「宁宁酱」。这里只替换**称呼位置**上的错误形式（带敬称，或后面紧跟句读），
 * 不碰「绘名的画」「天马家的」这类普通名词，避免把台词改坏。
 */
export function repairDialogueAddresses(
  dialogue: StagedDialogue,
  context: DialogueLintContext
): number {
  const addresses = context.pairwiseAddress ?? []
  const cast = context.cast ?? []
  if (addresses.length === 0 || cast.length === 0) return 0
  const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let repaired = 0
  const protectedQuotes = (context.understanding?.quotedLines ?? [])
    .map((quote) => quote.trim())
    .filter(Boolean)
  const placeholder = '\u0000ADDR_ZH\u0000'

  for (const rule of addresses) {
    const zh = rule.zh?.trim()
    const to = rule.to?.trim()
    const from = rule.from?.trim()
    if (!from || !to || !zh) continue
    const member = cast.find((entry) => entry.name === to || entry.fullName === to)
    const toShort = member?.name ?? to
    const toFull = member?.fullName ?? to
    // 长形式优先，避免「天马司君」先被「司君」拆坏；即使 zh === toShort（如约定直呼「司」）
    // 也必须继续修复「司君」这类多出来的敬称后缀。
    const wrongForms = [...new Set([toFull, toShort].filter(Boolean))].sort(
      (a, b) => b.length - a.length
    )

    for (const line of dialogue.lines) {
      if (!matchesSpeakerName(line.speaker, from, cast)) continue
      // 句子里包含用户必引原句时不改称呼，避免确定性兜底把原样引用改坏。
      if (protectedQuotes.some((quote) => line.content.includes(quote))) continue
      let next = line.content
      // 1) 带敬称的错误形式：类桑 / 宁宁酱 / 司君（即使本句已经出现过正确称呼 zh 也要修）。
      //    用「错误形式+敬称 | 正确称呼」的合并正则一次扫完：长错误形式优先，
      //    避免 zh 含目标短名（如「小宁宁」包含「宁宁」）时把「小宁宁酱」二次替换成「小小宁宁」。
      const honorificForms = wrongForms.map(
        (wrong) => `${escapeRe(wrong)}(?:${ADDRESS_HONORIFIC_SUFFIX})`
      )
      const addressFormRe = new RegExp(
        `(?:${honorificForms.join('|')}|${escapeRe(zh)})`,
        'g'
      )
      next = next.replace(addressFormRe, (match) => (match === zh ? match : zh))
      // 2) 独立的错误称呼形式：先保护已存在的正确称呼，避免在 zh 内部二次替换
      const protectedNext = next.split(zh).join(placeholder)
      let replaced = protectedNext
      for (const wrong of wrongForms) {
        if (wrong === zh) continue
        const escaped = escapeRe(wrong)
        replaced = replaced.replace(
          new RegExp(
            `(^|[，,。！!？?…、；;：:\\s「『“"—–\\-～~])${escaped}(?=[，,。！!？?…、；;：:\\s」』”"—–\\-～~]|$)`,
            'g'
          ),
          `$1${placeholder}`
        )
      }
      next = replaced.split(placeholder).join(zh)
      if (next !== line.content) {
        line.content = next
        repaired += 1
      }
    }
  }
  return repaired
}

function normalizeForRepeat(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, '')
}

function longestCommonSubstringLength(a: string, b: string): number {
  if (!a || !b) return 0
  const prev = new Array<number>(b.length + 1).fill(0)
  let best = 0
  for (let i = 1; i <= a.length; i++) {
    let diag = 0
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j]
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag + 1
        if (prev[j] > best) best = prev[j]
      } else {
        prev[j] = 0
      }
      diag = temp
    }
  }
  return best
}

/** 同说话人相邻两句的高重叠/逐字复读检测（如「九个章。所以，你常来。而且还差一个。」接「所以，你常来。而且还差一个。」）。 */
function adjacentRepeatIssues(dialogue: StagedDialogue): DialogueLintIssue[] {
  const lines = dialogue.lines
  if (lines.length < 2) return []
  const issues: DialogueLintIssue[] = []
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1]
    const curr = lines[i]
    if (prev.speaker !== curr.speaker) continue
    const a = normalizeForRepeat(prev.content)
    const b = normalizeForRepeat(curr.content)
    if (!a || !b) continue
    const shorter = Math.min(a.length, b.length)
    const contained = shorter >= 8 && (a.includes(b) || b.includes(a))
    const exactShort = a === b && a.length >= 4
    const lcs = contained || exactShort ? shorter : longestCommonSubstringLength(a, b)
    if (!exactShort && !contained && lcs < 8) continue
    issues.push({
      lineId: curr.id,
      code: 'adjacent_repeat',
      severity: 'high',
      message: `${curr.speaker} 相邻两句（${prev.id} / ${curr.id}）逐字复读或高重叠（重复约 ${Math.min(lcs, shorter)} 字），请合并成一句或删去重复半句，只保留一次表达`
    })
  }
  return issues
}

/**
 * 确定性修复相邻同说话人的逐字/包含复读（如精修后一句短句被下一句完整复读并扩写）。
 * 只处理 exact/contained 这种不会丢失独有信息的重复；高重叠但互不包含的交给 LLM 润色。
 */
export function repairAdjacentRepeatedLines(
  dialogue: StagedDialogue,
  protectedQuotes: string[] = []
): { dialogue: StagedDialogue; removed: number } {
  const quotes = protectedQuotes.map((quote) => quote.trim()).filter(Boolean)
  const hasProtected = (line: StagedDialogueLine): boolean =>
    quotes.some((quote) => line.content.includes(quote))
  const out: StagedDialogueLine[] = []
  let removed = 0
  for (const line of dialogue.lines) {
    const prev = out[out.length - 1]
    if (!prev || prev.speaker !== line.speaker) {
      out.push(line)
      continue
    }
    const a = normalizeForRepeat(prev.content)
    const b = normalizeForRepeat(line.content)
    if (!a || !b) {
      out.push(line)
      continue
    }
    const shorter = Math.min(a.length, b.length)
    const contained = shorter >= 8 && (a.includes(b) || b.includes(a))
    const exactShort = a === b && a.length >= 4
    if (!contained && !exactShort) {
      out.push(line)
      continue
    }
    if (exactShort) {
      if (!hasProtected(prev) && hasProtected(line)) out[out.length - 1] = line
      removed += 1
      continue
    }
    if (a.includes(b)) {
      // 上一句更长且包含当前句：丢当前句（若当前句独有必引台词则保留当前句）。
      if (hasProtected(line) && !hasProtected(prev)) out[out.length - 1] = line
      removed += 1
      continue
    }
    // 当前句更长且包含上一句：保留信息更完整的当前句。
    if (hasProtected(prev) && !hasProtected(line)) {
      removed += 1
      continue
    }
    out[out.length - 1] = line
    removed += 1
  }
  return { dialogue: { ...dialogue, lines: out }, removed }
}

const NON_CAST_CALL_PREFIX_RE = /(?:喂|哎|嘿|那个|等等|我说|听好|叫|喊|找|对|向|跟|和|请|让)[，,、\s]*$/
const NON_CAST_FOLLOW_RE =
  /^(?:[，,。！!？?、…~～\s」』”"）)]|你|您|快|别|这|那|过来|等等|听|看|怎么|干|也|还|呀|啊|呢|吧|说|道|问|来|去|走|君|酱|桑|亲|同学|前辈|学长|学姐|先生|小姐|老师)/

/**
 * 未参演角色直接呼唤/对戏检测：本场 Cast 不含某个系列角色，但台词以「喂，绘名」「司君」
 * 这类直接称呼/对戏口吻点名他，说明说话人或在场角色串角，标为高危触发局部重写。
 * 普通背景提及（「听说绘名最近……」）不算，避免误伤。
 */
function nonCastCharacterIssues(
  dialogue: StagedDialogue,
  plan?: DialogueLintContext
): DialogueLintIssue[] {
  const cast = plan?.cast ?? []
  if (cast.length === 0) return []
  const castTokens = new Set<string>()
  for (const member of cast) {
    for (const value of [member.name, member.fullName]) {
      if (typeof value === 'string' && value.trim()) castTokens.add(value.trim())
    }
  }
  const isInCast = (entry: (typeof CHARACTERS)[number]): boolean =>
    [...castTokens].some(
      (name) =>
        name === entry.name ||
        name === entry.shortName ||
        name.includes(entry.name) ||
        entry.name.includes(name)
    )
  const nonCast = CHARACTERS.filter((entry) => !isInCast(entry))
  if (nonCast.length === 0) return []
  const issues: DialogueLintIssue[] = []
  const seen = new Set<string>()
  for (const line of dialogue.lines) {
    const content = line.content
    if (!content) continue
    for (const entry of nonCast) {
      const variants = [...new Set([entry.name, entry.shortName].filter(Boolean))]
      let hit: string | null = null
      for (const variant of variants) {
        const single = Array.from(variant).length === 1
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(escaped, 'g')
        let m: RegExpExecArray | null
        while ((m = re.exec(content)) !== null) {
          const start = m.index
          const end = start + m[0].length
          const before = content.slice(0, start)
          const after = content.slice(end)
          const prevChar = start > 0 ? content[start - 1] : ''
          const nextChar = after.length > 0 ? after[0] : ''
          const atBoundaryBefore =
            start === 0 || /[，,。！!？?、…—\s「『“"'（(：:]/.test(prevChar) || NON_CAST_CALL_PREFIX_RE.test(before)
          if (single) {
            const honorificAfter = /^(?:君|酱|桑|亲|同学|前辈|学长|学姐|先生|小姐|老师|姐|哥)/.test(after)
            const directCall =
              atBoundaryBefore &&
              (honorificAfter || /^[，,。！!？?、…~～\s」』”"）)]/.test(after) || /^[你您快别这那过听看]/.test(after))
            if (!directCall) continue
          } else {
            if (!atBoundaryBefore) continue
            const followsDirectly = NON_CAST_FOLLOW_RE.test(after)
            const calledByName = NON_CAST_CALL_PREFIX_RE.test(before)
            if (!followsDirectly && !calledByName) continue
          }
          hit = m[0]
          break
        }
        if (hit) break
      }
      if (!hit) continue
      const key = `${line.id}:${entry.name}`
      if (seen.has(key)) continue
      seen.add(key)
      issues.push({
        lineId: line.id,
        code: 'non_cast_character',
        severity: 'high',
        message: `本场 Cast 不含「${entry.name}」，但 ${line.speaker} 的台词在直接呼唤/对戏「${hit}」；疑似说话人串角或场外角色幻觉，请改为在场角色之间的对话`
      })
      break
    }
  }
  return issues
}

/**
 * 零延迟、确定性官方质感反套路对白 Linter。
 *
 * 检查高频 AI 写作痕迹与人设红线：
 * 1. 心理咨询式直白剖白与套话（therapy_cliche）
 * 2. AI 客服/公众号总结/元叙事禁语（ai_slop_phrasing）
 * 3. 夹带括号/星号动作或第三人称动作旁白泄露（stage_direction_leak）
 * 4. 结尾最后两句升华说教总结（moralizing_ending）
 * 5. 连续齐整句长或感叹号过载（uniform_cadence / exclamation_overload）
 * 6. 违背 Stage 1 / 人设称呼表的两两官方称呼（address_mismatch，含姓氏误称）
 * 7. 晓山瑞希性别认同留白红线（gender_label_violation）与确定性 OOC 红线（persona_ooc）
 * 8. 用户明示诉求/官方钩子没有落地（prompt_coverage_gap）、情节点缺失/倒序（prompt_plot_order）、
 *    引号里的指定台词没有逐字逐标点原样出现（prompt_quote_missing）、
 *    违反避坑清单（prompt_avoid_violation）
 * 9. 长句说教墙与双人戏份失衡（monologue_overload / speaker_imbalance）
 * 10. 句首填充词模板化重复（repetitive_opener）、零宽字符（zero_width_char）与省略号单调（ellipsis_overload）
 * 11. 内心独白留在说出口的话里（inner_monologue_spoken）：每句都会被语音念出来
 * 12. 「不是A，是B」式解释句反复出现（antithesis_tick）：AI 升华腔，多出来的逐条点名
 */
export function lintDialogueFidelity(
  dialogue: StagedDialogue,
  plan?: DialogueLintContext
): DialogueLintReport {
  const issues: DialogueLintIssue[] = []
  const lines = dialogue.lines
  if (lines.length === 0) {
    return { issues, flaggedLineIds: [], shouldPolish: false }
  }

  for (const line of lines) {
    const content = line.content
    for (const rule of THERAPY_CLICHE_PATTERNS) {
      if (rule.re.test(content)) {
        issues.push({
          lineId: line.id,
          code: 'therapy_cliche',
          severity: 'high',
          message: `${rule.label}，请改用具体细节、停顿或侧面回应表现情绪`
        })
        break
      }
    }
    for (const rule of AI_SLOP_PATTERNS) {
      if (rule.re.test(content)) {
        issues.push({
          lineId: line.id,
          code: 'ai_slop_phrasing',
          severity: 'high',
          message: `命中人设禁用的${rule.label}，请改为符合角色口语与年龄的真实对话`
        })
        break
      }
    }
    if (hasSpokenStageDirectionLeak(content)) {
      issues.push({
        lineId: line.id,
        code: 'stage_direction_leak',
        severity: 'high',
        message: '台词内夹带了动作/神态描写，请删除括号/星号动作或第三人称叙述，只保留说出口的话'
      })
    }
    const inner = findSpokenInnerMonologue(content)
    if (inner.length > 0) {
      issues.push({
        lineId: line.id,
        code: 'inner_monologue_spoken',
        severity: 'high',
        message: `台词里夹了内心独白「${inner[0]}」，会被角色语音原样念出来；请改成说出口的话，或改成纯「……」的无声反应并把心理活动写进该行的 inner`
      })
    }
    if (hasZeroWidthChars(content)) {
      issues.push({
        lineId: line.id,
        code: 'zero_width_char',
        severity: 'high',
        message: '台词内混入了零宽字符（如 \\u200b/\\ufeff），请清理为纯文本对白'
      })
    }
  }

  // 结尾反说教总结（仅检查最后 2 句）
  const tailStart = Math.max(0, lines.length - 2)
  for (let i = tailStart; i < lines.length; i++) {
    const line = lines[i]
    if (MORALIZING_ENDING_PATTERNS.some((re) => re.test(line.content))) {
      issues.push({
        lineId: line.id,
        code: 'moralizing_ending',
        severity: 'high',
        message: '结尾出现升华/总结式台词，请改收在安静余韵、日常小约定或轻描淡写的打趣里'
      })
    }
  }

  // 连续齐整句长检查（连续 >= 5 句长度几乎一致且均 >= 10 字）
  let uniformRun = 1
  for (let i = 1; i < lines.length; i++) {
    const prevLen = visibleLength(lines[i - 1].content)
    const currLen = visibleLength(lines[i].content)
    if (prevLen >= 10 && currLen >= 10 && Math.abs(currLen - prevLen) <= 3) {
      uniformRun += 1
      if (uniformRun === 5) {
        issues.push({
          lineId: lines[i].id,
          code: 'uniform_cadence',
          severity: 'medium',
          message: '连续多句字数过于齐整，建议将本句拉短成自然短反应或打断节奏'
        })
      }
    } else {
      uniformRun = 1
    }
  }

  // 感叹号过载检查（>= 6 句且含叹号句占比 > 28%）
  if (lines.length >= 6) {
    const exclLines = lines.filter((l) => /[!！]/.test(l.content))
    if (exclLines.length / lines.length > 0.28) {
      const target = exclLines[exclLines.length - 1]
      issues.push({
        lineId: target.id,
        code: 'exclamation_overload',
        severity: 'medium',
        message: `全场感叹号密度偏高（${exclLines.length}/${lines.length}），请柔化语气改用句号或省略号`
      })
    }
  }

  // 两两称呼一致性检查（昵称偏离 + 姓氏/两字误称）
  const addresses = plan?.pairwiseAddress ?? []
  if (addresses.length > 0) {
    const cast = plan?.cast ?? []
    for (const rule of addresses) {
      const zh = rule.zh?.trim()
      const to = rule.to?.trim()
      const from = rule.from?.trim()
      // 约定称呼恰好就是名字的规则也要跑：同姓亲属之间用姓氏称呼（「天马」「日野森」）同样算误称
      if (!from || !to || !zh) continue
      const member = cast.find((entry) => entry.name === to || entry.fullName === to)
      const toShort = member?.name ?? to
      const toFull = member?.fullName ?? to
      const familyName = member ? member.fullName.replace(member.name, '').trim() : ''
      // 同姓亲属共用的姓氏：只有后面不接「家/兄妹/父母」这类家族词时才算在称呼这个人
      const familyAsAddress =
        familyName.length >= 2
          ? new RegExp(
              `${familyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!家|一|兄|姐|弟|妹|集团|父|母|爸|妈)`
            )
          : null
      // 约定称呼本身之外，名字后面多出来的敬称（「司君」「宁宁酱」）都是误称：
      // 无论 zh 是否等于 toShort、也无论本句是否同时出现正确称呼 zh，都要检测。
      const suffixForms = [...new Set([toFull, toShort].filter(Boolean))].sort(
        (a, b) => b.length - a.length
      )
      const findWrongSuffix = (content: string): string | undefined => {
        // 只保护「完整正确称呼」：若 zh 本身不带敬称（如「司」），不能把「司君」里的「司」也保护掉。
        const zhEndsWithHonorific = new RegExp(`(?:${ADDRESS_HONORIFIC_SUFFIX})$`).test(zh)
        const zhEsc = zh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const protectRe = new RegExp(
          zhEndsWithHonorific ? zhEsc : `${zhEsc}(?!${ADDRESS_HONORIFIC_SUFFIX})`,
          'g'
        )
        const withoutZh = zh ? content.replace(protectRe, ' ') : content
        for (const wrong of suffixForms) {
          const escaped = wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const match = new RegExp(
            `${escaped}(?:${ADDRESS_HONORIFIC_SUFFIX})`
          ).exec(withoutZh)
          if (match && match[0] !== zh) return match[0]
        }
        return undefined
      }
      for (const line of lines) {
        if (!matchesSpeakerName(line.speaker, from, cast)) continue
        const suffixed = findWrongSuffix(line.content)
        if (suffixed) {
          issues.push({
            lineId: line.id,
            code: 'address_mismatch',
            severity: 'high',
            message: `${from} 对 ${to} 的约定称呼为「${zh}」，句中却叫成了「${suffixed}」`
          })
          continue
        }
        if (line.content.includes(zh)) continue
        const wrongForm =
          zh !== toShort && line.content.includes(toShort)
            ? toShort
            : toFull !== toShort && toFull !== zh && line.content.includes(toFull)
              ? toFull
              : ''
        if (wrongForm) {
          issues.push({
            lineId: line.id,
            code: 'address_mismatch',
            severity: 'high',
            message: `${from} 对 ${to} 的约定称呼为「${zh}」，句中误用了「${wrongForm}」`
          })
          continue
        }
        if (familyAsAddress?.test(line.content)) {
          issues.push({
            lineId: line.id,
            code: 'address_mismatch',
            severity: 'high',
            message: `${from} 对 ${to} 的约定称呼为「${zh}」，句中误用了姓氏「${familyName}」`
          })
        }
      }
    }
  }

  issues.push(...genderLabelIssues(dialogue, plan))
  issues.push(...personaOocIssues(dialogue, plan))

  const understanding = plan?.understanding
  if (understanding) {
    const castNames = (plan?.cast ?? []).flatMap((member) =>
      [member.name, member.fullName].filter(
        (value) => typeof value === 'string' && value.length >= 2
      )
    )
    issues.push(...promptCoverageIssues(dialogue, understanding, castNames))
    issues.push(...promptQuoteIssues(dialogue, understanding))
    issues.push(...promptPlotOrderIssues(dialogue, understanding, castNames))
    issues.push(...promptSecretLeakIssues(dialogue, understanding, castNames))
    issues.push(...promptLengthViolationIssues(dialogue, understanding))
  }

  issues.push(...castSilentIssues(dialogue, plan))
  issues.push(...nonCastCharacterIssues(dialogue, plan))
  issues.push(...distributionIssues(dialogue))
  issues.push(...repetitiveOpenerIssues(dialogue))
  issues.push(...adjacentRepeatIssues(dialogue))
  issues.push(...phraseRepetitionIssues(dialogue, understanding))
  issues.push(...ellipsisOverloadIssues(dialogue))
  issues.push(...antithesisTickIssues(dialogue))
  if (understanding) {
    issues.push(...promptAvoidIssues(understanding, issues))
  }

  const flaggedLineIds = Array.from(new Set(issues.map((item) => item.lineId)))
  const hasHigh = issues.some((item) => item.severity === 'high')
  return {
    issues,
    flaggedLineIds,
    shouldPolish: hasHigh || issues.length >= 2
  }
}
