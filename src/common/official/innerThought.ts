/**
 * 内心独白（心声）纯判定工具：供 AI linter（host）与播放器/TTS（renderer）共享。
 * 纯 TS 模块：零 host、零 Node、零 DOM 依赖。
 */

export const STAGE_ACTION_CORE_RE =
  /^(?:轻笑|大笑|微笑|苦笑|冷笑|坏笑|干笑|嗤笑|偷笑|尴尬地笑|笑着|笑|叹气|轻叹|长叹|叹息|叹了口气|深吸一口气|沉默|沉默片刻|顿了顿|停顿|稍作停顿|点头|点点头|微微点头|摇头|摇摇头|低头|低下头|垂眸|抬头|抬起头|歪头|歪了歪头|脸红|耳根微红|红着脸|撇嘴|鼓脸|嘟嘴|转身|转过身|转过头|背过身|挥手|招手|摆手|挠头|挠了挠头|摸头|抓头发|耸肩|摊手|握拳|攥紧拳头|咬唇|咬住下唇|眨眼|眨眨眼|瞪眼|瞪大眼睛|揉眼睛|擦眼泪|抽泣|哽咽|移开视线|别过视线|别开视线|环顾四周|走近|走上前|后退|退后一步|站起身|起身|坐下|俯身|前倾|抱臂|双手抱胸|摊开双手|伸懒腰|打哈欠|拍拍肩|拍了拍|敲了敲|竖起食指|捂脸|捂嘴|捂住嘴|托腮|叉腰|小声|轻声|低声|压低声音|喃喃|自言自语|干咳|咳嗽|清了清嗓子|深呼吸|耸耸肩|摊摊手|摸摸鼻子|鼓起腮帮|皱眉|皱起眉|瞪了一眼|跳起来|挂上营业微笑|礼貌地欠身|叉起腰笑|抱起吉他|端起茶杯|翻开草图本)$/

export const STAGE_ACTION_MODIFIED_RE =
  /^(?:微微|轻轻|无奈地?|苦笑着?|笑着|冷冷地?|温柔地?|认真地?|小声地?|轻声地?|低声地?|慌忙地?|犹豫地?|平静地?|若有所思地?|尴尬地?|俏皮地?|突然|停下来|忍不住|悄悄)?(?:一笑|笑了一声|笑了笑|笑出声|露出微笑|露出受伤的表情|叹了口气|叹了声|点点头|摇摇头|低下头|抬起头|歪了歪头|转过头|转过身|挠了挠头|摸了摸鼻子|耸了耸肩|摊了摊手|眨了眨眼|吐了吐舌头|移开了?视线|别过头|别过脸去|擦了擦眼角|咬了咬嘴唇|皱了皱眉|皱起眉头抱着手臂|双手合十|冷哼一声转过头去|揉了揉眼睛|端起茶杯微微皱眉|笑着拍了拍[^，。！？]{1,8}|看向[^，。！？]{1,8}|望向[^，。！？]{1,8}|盯向[^，。！？]{1,8}|看着[^，。！？]{1,8}|举起[^，。！？]{1,8}|递出[^，。！？]{1,8}|伸出手|缩回手|握紧[^，。！？]{1,8}|压低声音|拉了拉[^，。！？]{1,8}|跺了跺脚|拍了拍[^，。！？]{1,8})$/

export const STAGE_DIRECTION_BODY_CUE_RE =
  /^(?:眼神|目光|视线|声音|嘴角|脸上|耳根|双手|手指|眉头)(?:微动|一顿|闪烁|飘向别处|躲闪|柔和下来|冷了下来|暗了一瞬|暗了一下|压低|上扬|微扬|微红|紧握|交叠|紧锁|微蹙)|^心里(?:一紧|暗暗啧了一声)/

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

/** 判断文本是否为整句括号内心独白（已排除舞台动作括号如「（微笑）」「（叹气）」）。 */
export function isInternalThoughtContent(content: string): boolean {
  const trimmed = String(content ?? '').trim()
  if (!trimmed || !/^[（(]/.test(trimmed) || !/[）)]$/.test(trimmed)) return false
  let depth = 0
  for (let idx = 0; idx < trimmed.length; idx++) {
    const ch = trimmed[idx]
    if (ch === '(' || ch === '（') depth += 1
    else if (ch === ')' || ch === '）') depth -= 1
    if (depth === 0 && idx < trimmed.length - 1) return false
    if (depth < 0) return false
  }
  if (depth !== 0) return false
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return false
  return !isStageDirectionParenthetical(inner)
}

/**
 * 结构化最小入参：兼容完整 Talk snippet（type + data）、扁平 Talk data
 * （content/effect/windowDisplayMode）与 linter 的 JsonRecord。
 * 若显式给出非 Talk 的 type，一律视为非心声 Talk 返回 false。
 */
export interface ThinkingTalkSnippetLike {
  type?: unknown
  content?: unknown
  effect?: unknown
  windowDisplayMode?: unknown
  data?: unknown
}

interface ThinkingFields {
  content: string
  effect: string
  windowDisplayMode: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const pickStr = (value: unknown): string => (typeof value === 'string' ? value : '')

function extractThinkingFields(
  snippet: ThinkingTalkSnippetLike | null | undefined
): ThinkingFields | null {
  if (!isRecord(snippet)) return null
  if (snippet.type !== undefined && snippet.type !== 'Talk') return null
  const data = isRecord(snippet.data) ? snippet.data : undefined
  return {
    content: pickStr(data?.content ?? snippet.content),
    effect: pickStr(data?.effect ?? snippet.effect),
    windowDisplayMode: pickStr(data?.windowDisplayMode ?? snippet.windowDisplayMode)
  }
}

/** 判断 Talk 片段是否显式标记了思考/内心独白模式（windowDisplayMode=Thinking 或 effect=Internal）。 */
export function isExplicitThinkingTalkSnippet(
  snippet: ThinkingTalkSnippetLike | null | undefined
): boolean {
  const fields = extractThinkingFields(snippet)
  if (!fields) return false
  return fields.windowDisplayMode === 'Thinking' || fields.effect === 'Internal'
}

/** 判断 Talk 片段是否为思考/内心独白（显式标记或过滤舞台动作括号后的整句括号心理描写）。 */
export function isThinkingTalkSnippet(
  snippet: ThinkingTalkSnippetLike | null | undefined
): boolean {
  const fields = extractThinkingFields(snippet)
  if (!fields) return false
  return (
    fields.windowDisplayMode === 'Thinking' ||
    fields.effect === 'Internal' ||
    isInternalThoughtContent(fields.content)
  )
}
