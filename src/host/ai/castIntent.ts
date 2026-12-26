import { CHARACTERS } from '../assets/names'
import type { CatalogModel } from '../resources/resourceCatalog'
import type { PersonaEntry } from './personas'
import { inferUnitFromText, personaFor } from './personas'
import type { CatalogView } from './prompt'

export type CastUnitKey =
  | '25时'
  | 'Leo/need'
  | 'MORE MORE JUMP!'
  | 'Vivid BAD SQUAD'
  | 'Wonderlands x Showtime'

const UNIT_CANON: Record<CastUnitKey, CastUnitKey> = {
  '25时': '25时',
  'Leo/need': 'Leo/need',
  'MORE MORE JUMP!': 'MORE MORE JUMP!',
  'Vivid BAD SQUAD': 'Vivid BAD SQUAD',
  'Wonderlands x Showtime': 'Wonderlands x Showtime'
}

interface ExplicitUnitRule {
  unit: CastUnitKey
  pattern: RegExp
}

const EXPLICIT_UNIT_RULES: ExplicitUnitRule[] = [
  {
    unit: '25时',
    pattern:
      /25时|25点|25時|nightcord|ニーゴ|无人[的]?世界|没有人的世界|空无[人]?世界|空无一人的世界|空白世界|无人「世界」|空白「世界」|誰もいないセカイ|(?:^|[^0-9a-z])25(?=\s*(?:的|所有|全部|全员|全团|团|线|成员|虚拟|歌姬|无人))|(?:^|[_\s-])night(?:$|[_\s-])/i
  },
  {
    unit: 'Leo/need',
    pattern:
      /leo[\s/_-]*need|leoneed|l\/n|レオニ|雷欧尼|雷奥尼|教室[的]?「?世界」?|教室のセカイ|(?:^|[_\s-])band(?:$|[_\s-])|(?:^|[^a-z])ln(?:[^a-z]|$)|^ln[\u4e00-\u9fa5]/i
  },
  {
    unit: 'MORE MORE JUMP!',
    pattern:
      /more[\s_-]*more[\s_-]*jump|mmj|モモジャン|舞台[的]?「?世界」?|ステージのセカイ|(?:^|[_\s-])idol(?:$|[_\s-])/i
  },
  {
    unit: 'Vivid BAD SQUAD',
    pattern:
      /vivid[\s_-]*bad[\s_-]*squad|vbs|ビビバス|街头[的]?「?世界」?|ストリートのセカイ|炫狂小队|(?:^|[_\s-])street(?:$|[_\s-])/i
  },
  {
    unit: 'Wonderlands x Showtime',
    pattern:
      /wonderlands|w[×x]\s*s(?:[^a-z]|$)|(?:^|[^a-z])wxs(?:[^a-z]|$)|(?:^|[^a-z])ws(?:[^a-z]|$)|^ws[\u4e00-\u9fa5]|ワンダショ|乐园[的]?「?世界」?|奇幻[的]?「?世界」?|奇幻乐园|ワンダーランドのセカイ|(?:^|[_\s-])wonder(?:$|[_\s-])/i
  }
]

/** 只从明确写出的团名 / SEKAI 名关键词推断组合（不用成员名字投票，避免 5 人里 2 个 VBS 就把整场锁成 VBS）。 */
export function inferExplicitUnitsFromText(text: string): CastUnitKey[] {
  const source = String(text ?? '')
  if (!source) return []
  const hits: Array<{ unit: CastUnitKey; index: number }> = []
  for (const rule of EXPLICIT_UNIT_RULES) {
    const m = rule.pattern.exec(source)
    if (m && m.index !== undefined) hits.push({ unit: rule.unit, index: m.index })
  }
  hits.sort((a, b) => a.index - b.index)
  const out: CastUnitKey[] = []
  for (const hit of hits) {
    if (!out.includes(hit.unit)) out.push(hit.unit)
  }
  return out
}

export function toCastUnitKey(text: string | undefined): CastUnitKey | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed || /^(?:虚拟歌手|虚拟歌姬|virtual\s*singer|vs|piapro)$/i.test(trimmed))
    return undefined
  return inferExplicitUnitsFromText(trimmed)[0]
}

const VS_CHARACTER_IDS = new Set([21, 22, 23, 24, 25, 26])
const VS_NAMES = new Set(['初音未来', '镜音铃', '镜音连', '巡音流歌', 'MEIKO', 'KAITO'])

export function isVsCharacterModel(model: CatalogModel | null | undefined): boolean {
  if (!model) return false
  if (typeof model.characterId === 'number' && VS_CHARACTER_IDS.has(model.characterId)) return true
  if (model.isSubCharacter) return false
  const cloud = (model.cloudId ?? '').toLowerCase()
  const folder = (model.path ?? '').split('/').find((s) => /^(?:v2_)?\d{2}/i.test(s)) ?? ''
  if (/^(?:v2_)?\d{2}_?(?:miku|rin|len|luka|meiko|kaito)(?:_|$)/i.test(cloud)) return true
  if (/^(?:v2_)?\d{2}_?(?:miku|rin|len|luka|meiko|kaito)(?:_|$)/i.test(folder)) return true
  if (VS_NAMES.has((model.name ?? '').trim()) || (model.name ?? '').trim().toUpperCase() === 'MIKU')
    return true
  return false
}

/** 团版虚拟歌姬所属的 SEKAI 组合；原皮常服(_normal)不绑定特定团。注意不看 model3 文件名（愚人节皮常借用 night 素体文件名）。 */
export function vsUnitKeyOf(model: CatalogModel): CastUnitKey | undefined {
  const cloud = (model.cloudId ?? '').trim().toLowerCase()
  const pathSegs = (model.path ?? '').split('/').filter(Boolean)
  const folderSeg =
    pathSegs.find((s) => /^(?:v2_)?\d{2}[a-z]/i.test(s) || /^(?:v2_)?sub_/i.test(s)) ?? ''
  const idPart = cloud || folderSeg.toLowerCase()
  const label = model.outfitLabel ?? ''
  if (
    /(?:^|[_-])night(?:$|[_-])/i.test(idPart) ||
    (!cloud && /night_/i.test(folderSeg)) ||
    /无人世界|25时风/i.test(label)
  ) {
    return '25时'
  }
  if (/(?:^|[_-])band(?:$|[_-])/i.test(idPart) || /教室世界|L\/n风/i.test(label)) return 'Leo/need'
  if (/(?:^|[_-])idol(?:$|[_-])/i.test(idPart) || /舞台世界|MMJ风/i.test(label))
    return 'MORE MORE JUMP!'
  if (/(?:^|[_-])street(?:$|[_-])/i.test(idPart) || /街头世界|VBS风/i.test(label))
    return 'Vivid BAD SQUAD'
  if (/(?:^|[_-])wonder(?:$|[_-])/i.test(idPart) || /奇幻世界|乐园世界|WxS风/i.test(label)) {
    return 'Wonderlands x Showtime'
  }
  return undefined
}

/** 模型所属组合键：普通角色看 unit 字段，团版虚拟歌姬按模型本身的世界线归属（而非泛标签「虚拟歌手」）。 */
export function modelUnitKey(model: CatalogModel | null | undefined): CastUnitKey | undefined {
  if (!model) return undefined
  if (isVsCharacterModel(model)) return vsUnitKeyOf(model)
  return (
    toCastUnitKey(model.unit) ??
    toCastUnitKey(model.path ?? '') ??
    toCastUnitKey(model.outfitLabel) ??
    (inferUnitFromText(`${model.name ?? ''} ${model.path ?? ''}`) as CastUnitKey | undefined)
  )
}

function compareModelIds(a: CatalogModel, b: CatalogModel): number {
  const ca = typeof a.characterId === 'number' ? a.characterId : 999
  const cb = typeof b.characterId === 'number' ? b.characterId : 999
  return ca - cb || a.id - b.id
}

export function unitMainModels(view: CatalogView, unit: CastUnitKey): CatalogModel[] {
  return view
    .primaryModels()
    .filter((m) => !m.isSubCharacter && !isVsCharacterModel(m) && modelUnitKey(m) === unit)
    .sort(compareModelIds)
}

/** 某组合 SEKAI 的 6 名团版虚拟歌姬模型（25night / Ln band / MMJ idol / VBS street / WS wonder）。 */
export function unitVirtualSingers(view: CatalogView, unit: CastUnitKey): CatalogModel[] {
  const out: CatalogModel[] = []
  for (const base of view.primaryModels().filter(isVsCharacterModel)) {
    const variant = resolveUnitVsVariant(view, base, unit)
    if (variant && !out.some((m) => m.id === variant.id)) out.push(variant)
  }
  return out.sort(compareModelIds)
}

export function resolveUnitVsVariant(
  view: CatalogView,
  baseVsModel: CatalogModel,
  unit: CastUnitKey
): CatalogModel | undefined {
  const isAprilBase = /april|愚人节/i.test(
    `${baseVsModel.cloudId ?? ''} ${baseVsModel.outfitLabel ?? ''}`
  )
  const all = view.outfitsFor(baseVsModel).filter((m) => vsUnitKeyOf(m) === unit)
  const nonApril = all.filter(
    (m) => !/april|愚人节/i.test(`${m.cloudId ?? ''} ${m.outfitLabel ?? ''}`)
  )
  const variants = !isAprilBase && nonApril.length > 0 ? nonApril : all
  if (variants.length === 0) return undefined
  const nonBack = variants.filter((m) => !/(?:^|[_-])back(?:\d*)$/i.test(m.cloudId ?? ''))
  const pool = nonBack.length > 0 ? nonBack : variants
  const score = (m: CatalogModel): number => {
    const cloud = m.cloudId ?? ''
    // 优先官方基础团版命名（如 21miku_night），其次普通云模型，再其次 v2 派生立绘
    const canonicalSimple = /^\d{2}[a-z]+_(?:night|band|idol|street|wonder)$/i.test(cloud) ? 0 : 1
    const v2Penalty = /^v2_/i.test(cloud) ? 10 : 0
    return canonicalSimple * 20 + v2Penalty + m.id / 100000
  }
  return [...pool].sort((a, b) => score(a) - score(b))[0]
}

// ---------------------------------------------------------------------------
// 点名与别名词表
// ---------------------------------------------------------------------------

/** 粉丝常用的拼音首字母缩写（CHARACTERS.keys 之外的补充）。 */
const EXTRA_FAN_ROMAN: Record<number, string[]> = {
  1: ['ick'],
  3: ['hnm'],
  5: ['mnr'],
  6: ['hrk'],
  8: ['szk'],
  9: ['khn'],
  11: ['akt'],
  13: ['tks'],
  17: ['knd'],
  18: ['mfy'],
  20: ['mzk']
}

const JP_GIVEN_NAMES: Record<number, string[]> = {
  1: ['一歌', 'いちか'],
  2: ['咲希', 'さき'],
  3: ['穂波', '穗波', 'ほなみ'],
  4: ['志歩', '志步', 'しほ'],
  5: ['みのり', '实乃里'],
  6: ['はるか'],
  7: ['爱莉', '愛莉', 'あいり'],
  8: ['雫', 'しずく'],
  9: ['こはね', '心羽'],
  10: [],
  11: ['彰人', 'あきと'],
  12: ['冬弥', 'とうや'],
  13: ['つかさ'],
  14: ['えむ'],
  15: ['宁宁', '寧々', 'ねね'],
  16: ['类', '類', 'るい'],
  17: ['かなで'],
  18: ['まふゆ'],
  19: ['絵名', 'えな', '绘绘'],
  20: ['みずき'],
  21: ['みく', 'ミク'],
  22: ['りん'],
  23: ['れん'],
  24: ['るか'],
  25: ['めいこ'],
  26: ['かいと']
}

/** 中文译名容易写岔的配角补充别名（目录原名 + 英文 + 常见错字译名）。 */
const EXTRA_SUB_NAME_ALIASES: Record<string, string[]> = {
  sub_rivalsisters_elena: ['埃琳娜'],
  sub_rivalsisters_rebecca: ['蕾贝卡'],
  sub_rivaltwins_slade: ['斯雷德'],
  sub_anfather: ['谦叔', '白石店长'],
  sub_mafuyumother: ['真冬妈妈', '真冬的母亲'],
  sub_mafuyufather: ['真冬爸爸', '真冬的父亲'],
  sub_kanadefather: ['奏的父亲', '奏爸爸'],
  sub_kanademother: ['奏的母亲', '奏妈妈'],
  sub_touyafather: ['冬弥的父亲', '冬弥爸爸']
}

/** 泛角色称谓：用户写这些词通常指身份/职业/歌姬类别，而不是某个同名 NPC 的专有名字。 */
const GENERIC_SUB_NAME_WORDS = new Set([
  '歌姬',
  '虚拟歌姬',
  '公主',
  '店长',
  '老师',
  '同学',
  '学长',
  '学姐',
  '前辈',
  '爸爸',
  '妈妈',
  '父亲',
  '母亲',
  '姐姐',
  '哥哥',
  '妹妹',
  '弟弟',
  '爷爷',
  '奶奶',
  '国王',
  '王子',
  '骑士',
  '魔王',
  '反派',
  '搭档',
  '路人',
  '旁白',
  '观众',
  '粉丝',
  '制作人',
  '经纪人'
])

const SINGLE_CHAR_COMPOUND_GUARDS: Record<string, RegExp> = {
  类: /类型|类似|种类|分类|人类|同类|这类|那类|此类|另类|肉类|酒类|鱼类|鸟类|门类|之类|各类|全类|品类|大类/,
  司: /公司|司机|上司|司令|司仪|司法|司空|司职|司马|有司/,
  遥: /遥远|遥望|遥控|逍遥|遥想|遥感|遥测|遥相|路遥/,
  奏: /演奏|合奏|伴奏|前奏|间奏|节奏|独奏|重奏|奏效|奏响|奏鸣|奏章|奏折|先斩后奏/,
  杏: /银杏|杏仁|杏花|杏色|杏黄|杏子|青杏/,
  铃: /铃声|铃铛|门铃|电铃|响铃|风铃|闹铃|哑铃|铃兰/,
  连: /连续|连线|连夜|连日|连同|连连|牵连|接连|连接|连带|连累|连衣|连忙|连载|连贯|连锁|连胜|连任|连长|连队|相连|流连/,
  新: /新宿|新年|新歌|新闻|新的|新春|新生|新手|新娘|新星|新曲|新衣|翻新|更新|重新|最新|清新|新奇|新鲜|重新/,
  谦: /谦虚|谦逊|谦和|谦让|谦辞|谦卑/,
  凪: /凪光/,
  澪: /澪音/,
  悠: /悠久|悠然|悠闲|悠扬|悠哉|悠远|悠闲/
}

const HONORIFIC_AFTER_RE =
  /^(?:前辈|学长|学姐|同学|君|桑|小姐|先生|老师|姐|哥|酱|亲|叔|婶|阿姨|さん|ちゃん|くん)/
const LEFT_DELIM_RE = /[与和跟找对向把给连比让请由被、，。！？（）()“”"‘’'「」『』：:/\s]/
const RIGHT_DELIM_RE = /[与和跟对向把给、，。！？（）()“”"‘’'「」『』：:/\s]|$/

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isAsciiToken(text: string): boolean {
  return /^[a-z0-9_]+$/i.test(text)
}

function asciiBoundaryRegex(token: string): RegExp {
  const lower = token.toLowerCase()
  // 两字母极易撞英文单词的别名（如 an）要求紧邻中文或明确顿号/括号边界
  if (lower === 'an') {
    return new RegExp(
      `(?:^|[\\u4e00-\\u9fa5、，,（）()\\s]|^)an(?=[\\u4e00-\\u9fa5、，,（）()/\\s]|$)`,
      'i'
    )
  }
  return new RegExp(`(?:^|[^a-z])${escapeRegExp(lower)}(?![a-z])`, 'i')
}

function findTokenIndexes(text: string, token: string): number[] {
  const out: number[] = []
  if (!token) return out
  if (isAsciiToken(token)) {
    const re = asciiBoundaryRegex(token)
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
    const globalRe = new RegExp(re.source, flags)
    let m: RegExpExecArray | null
    while ((m = globalRe.exec(text)) !== null) {
      // 边界前缀若是非字母字符，start 要落在 token 本身上
      const full = m[0]
      const offset = full.toLowerCase().lastIndexOf(token.toLowerCase())
      const start = m.index + Math.max(0, offset)
      out.push(start)
      globalRe.lastIndex = Math.max(start + token.length, globalRe.lastIndex)
      if (token.length === 0) break
    }
    return out
  }
  let idx = text.indexOf(token)
  while (idx !== -1) {
    out.push(idx)
    idx = text.indexOf(token, idx + Math.max(1, token.length))
  }
  return out
}

function isSingleCharPersonMention(
  scene: string,
  index: number,
  ch: string,
  isSub: boolean
): boolean {
  const prev = index > 0 ? scene[index - 1] : ''
  const next = index + 1 < scene.length ? scene[index + 1] : ''
  const leftOk = index === 0 || LEFT_DELIM_RE.test(prev)
  const rightSepOk = index + 1 === scene.length || RIGHT_DELIM_RE.test(next)
  const honorificOk = HONORIFIC_AFTER_RE.test(scene.slice(index + 1))
  if (ch === '连') {
    const particleOk =
      (prev === '' || /[与和跟对向把给、，：:「『（\s]/.test(prev)) &&
      !/^[我你他她它这那谁也都很再]/.test(next)
    if (!particleOk) return false
  }
  const guard = SINGLE_CHAR_COMPOUND_GUARDS[ch]
  if (guard) {
    const w2l = scene.slice(Math.max(0, index - 1), index + 1)
    const w2r = scene.slice(index, Math.min(scene.length, index + 2))
    const w3 = scene.slice(Math.max(0, index - 1), Math.min(scene.length, index + 2))
    const w4 = scene.slice(Math.max(0, index - 2), Math.min(scene.length, index + 3))
    if (guard.test(w2l) || guard.test(w2r) || guard.test(w3) || guard.test(w4)) return false
  }
  if (isSub) {
    // 配角单字简称（如「新」）必须两侧都有边界或紧跟敬称，绝不因「，新宿」的左侧逗号就命中
    return honorificOk || (leftOk && rightSepOk)
  }
  return leftOk || rightSepOk || honorificOk
}

function modelCharacterIdentity(model: CatalogModel): string {
  if (typeof model.characterId === 'number') return `char:${model.characterId}`
  return `subname:${model.name || model.cloudId || model.id}`
}

interface RawSpan {
  model: CatalogModel
  characterKey: string
  start: number
  end: number
  quality: number
}

const ABSENT_CUE_RE =
  /(?:提到|聊到|聊起|谈起|说起|谈论|议论|想起|想到|回想|回忆|思念|怀念|念叨)(?:了|起|过|着)*(?:[^，。！？\n]{0,8})$/
const PRESENCE_VERB_RE =
  /(?:碰到|遇到|遇见|撞见|看见|见到|来找|出现|站在|走来|跑了|进来|推门|找上门)/

function isAbsentOnlyOccurrence(scene: string, start: number): boolean {
  const before = scene.slice(Math.max(0, start - 14), start)
  if (!before || PRESENCE_VERB_RE.test(before.slice(-10))) return false
  return ABSENT_CUE_RE.test(before)
}

/** 模型点名的原始 span 列表（内部复用给 prompt 配角筛选与主选角意图抽取）。 */
export function collectModelMentionSpans(
  scene: string,
  model: CatalogModel,
  personas?: PersonaEntry[]
): RawSpan[] {
  const spans: RawSpan[] = []
  if (!scene || !model) return spans
  const characterKey = modelCharacterIdentity(model)
  const isSub = Boolean(model.isSubCharacter)
  const pushSpan = (start: number, length: number, quality: number): void => {
    if (length <= 0) return
    if (isAbsentOnlyOccurrence(scene, start)) return
    spans.push({ model, characterKey, start, end: start + length, quality })
  }

  // 1. 直接 modelId / cloudId 点名
  if (model.cloudId && model.cloudId.length >= 4) {
    for (const idx of findTokenIndexes(scene, model.cloudId)) {
      pushSpan(idx, model.cloudId.length, 5)
    }
  }

  // 2. 中文全名 / 简称
  const name = (model.name ?? '').trim()
  const short = (model.shortName ?? '').trim()
  const skipRawIdName = name.startsWith('sub_') || name.startsWith('v2_sub_')
  if (name && name.length >= 2 && (!isSub || !GENERIC_SUB_NAME_WORDS.has(name)) && !skipRawIdName) {
    for (const idx of findTokenIndexes(scene, name)) pushSpan(idx, name.length, 4)
  }
  if (
    short &&
    short !== name &&
    !skipRawIdName &&
    !(isSub && (GENERIC_SUB_NAME_WORDS.has(short) || short.startsWith('sub_')))
  ) {
    if (short.length >= 2) {
      for (const idx of findTokenIndexes(scene, short)) pushSpan(idx, short.length, 3)
    } else if (short.length === 1) {
      for (const idx of findTokenIndexes(scene, short)) {
        if (isSingleCharPersonMention(scene, idx, short, isSub)) pushSpan(idx, 1, 2)
      }
    }
  }

  // 3. 目录 aliases + 人设 aliases（过滤泛称谓词与纯技术 ID）
  const aliasPool = new Set<string>()
  for (const a of model.aliases ?? []) aliasPool.add(String(a))
  if (personas) {
    const p = personaFor(personas, model)
    for (const a of p?.aliases ?? []) aliasPool.add(String(a))
  }
  if (model.cloudId && EXTRA_SUB_NAME_ALIASES[model.cloudId]) {
    for (const a of EXTRA_SUB_NAME_ALIASES[model.cloudId]) aliasPool.add(a)
  }

  for (const rawAlias of aliasPool) {
    const alias = rawAlias.trim()
    if (!alias || alias === name || alias === short) continue
    if (isSub && GENERIC_SUB_NAME_WORDS.has(alias)) continue
    if (/^(?:sub_|v2_sub_)/i.test(alias)) continue
    if (isAsciiToken(alias)) {
      if (alias.length < 2 || alias.length > 20) continue
      // 团版人设别名带团前缀时只用于对应团版，避免 25时KAITO 别名触发原皮后再误配
      if (alias.length >= 3 || alias.toLowerCase() === 'an') {
        for (const idx of findTokenIndexes(scene, alias)) pushSpan(idx, alias.length, 2)
      }
      continue
    }
    if (alias.length < 2) continue
    for (const idx of findTokenIndexes(scene, alias)) pushSpan(idx, alias.length, 2)
  }

  // 4. 主角英文 key / 粉丝罗马缩写 / 日文名（仅在模型姓名与官方 characterId 对应一致时使用，防测试/自定义目录 id 错配）
  if (typeof model.characterId === 'number' && model.characterId >= 1 && model.characterId <= 26) {
    const cid = model.characterId
    const metaCheck = CHARACTERS.find((c) => c.characterId === cid)
    const idMatchesIdentity =
      metaCheck &&
      (model.name === metaCheck.name ||
        model.name === metaCheck.shortName ||
        short === metaCheck.shortName)
    if (idMatchesIdentity) {
      const meta = CHARACTERS.find((c) => c.characterId === cid)
      const romanPool = [
        ...(meta?.keys ?? []),
        ...(EXTRA_FAN_ROMAN[cid] ?? []),
        ...(meta?.shortName && /^[a-z]+$/i.test(meta.shortName) ? [meta.shortName] : [])
      ]
      for (const roman of romanPool) {
        const token = roman.trim()
        if (token.length < 2) continue
        for (const idx of findTokenIndexes(scene, token)) pushSpan(idx, token.length, 3)
      }
      for (const jp of JP_GIVEN_NAMES[cid] ?? []) {
        if (jp === short || jp === name || jp.length < 2) {
          if (jp.length === 1) {
            for (const idx of findTokenIndexes(scene, jp)) {
              if (isSingleCharPersonMention(scene, idx, jp, false)) pushSpan(idx, 1, 2)
            }
          }
          continue
        }
        for (const idx of findTokenIndexes(scene, jp)) pushSpan(idx, jp.length, 3)
      }
    }
  }

  // 去重同 model 同位置（取 quality 最高）
  const byRange = new Map<string, RawSpan>()
  for (const s of spans) {
    const k = `${s.start}:${s.end}`
    const prev = byRange.get(k)
    if (!prev || s.quality > prev.quality) byRange.set(k, s)
  }
  return [...byRange.values()]
}

/** 供 buildCastPrompt 筛选「点名的配角」：与主选角同一套规则（含别名、敬称、排除只提及与泛词）。 */
export function isCatalogModelMentioned(
  scene: string,
  model: CatalogModel,
  personas?: PersonaEntry[]
): boolean {
  return collectModelMentionSpans(scene, model, personas).length > 0
}

export interface PromptCastIntent {
  scene: string
  /** 按在原文中首次出现的顺序排列的点名角色（已解析到合适的团版/服装变体） */
  mentioned: CatalogModel[]
  /** 与 mentioned 一一对应的角色身份基准模型（primaryModel） */
  mentionedBase: CatalogModel[]
  /** 用户用了「歌姬 / 虚拟歌姬 / 虚拟歌手」这类类别词（不再错误匹配 NPC sub_diva） */
  wantsVirtualSingers: boolean
  wantsAllCharacters: boolean
  explicitUnits: CastUnitKey[]
  /** 单一显式团名作用域（只有 prompt 里明确只出现一个团/SEKAI 时才设置，用作硬过滤） */
  explicitUnitScope?: CastUnitKey
  /** 群像补全时的目标组合 */
  ensembleUnitScope?: CastUnitKey
  asksForGroupExpansion: boolean
  mentionsSekai: boolean
  singleLine: boolean
  multiVariantIntent: boolean
  wantsSekaiUnitVs: boolean
}

const STRONG_GROUP_EXPANSION_RE =
  /其他成员|其余成员|剩下的成员|剩下的大家|剩下的伙伴|全团|全员|全体|全体人员|所有成员|全部成员|队友们|大家|各位|众人|成员们|全員|みんな/

const MULTI_VARIANT_CONTEXT_RE =
  /另一个世界|另一个自己|另一世界|平行世界|不同世界|不同时间线|另一个版本|两套|两种造型|不同造型|小时候的自己|过去的自己|幼年.{0,4}和.{0,4}(?:成年|现在|长大)/

export const EXPLICIT_OUTFIT_WORD_RE =
  /练习服|練習服|校服|制服|队服|团体队服|后期队服|演出服|打歌服|私服|便服|新常服|常服|运动服|体操服|泳装|泳衣|浴衣|和服|睡衣|礼服|女仆|执事|打工服|工作服|新立绘/

const SEKAI_MENTION_RE =
  /sekai|「世界」|无人[的]?世界|空无[人]?世界|空白世界|空无一人的世界|教室[的]?世界|教室「世界」|舞台[的]?世界|舞台「世界」|街头[的]?世界|街头「世界」|奇幻[的]?世界|奇幻「世界」|乐园[的]?世界|奇幻乐园「世界」|去.{0,3}世界|进.{0,3}世界/i

/**
 * 为一个已识别角色挑选最贴合提示词的模型（团版歌姬优先对应 SEKAI 世界线的变体）。
 */
export function resolvePreferredMentionModel(
  view: CatalogView,
  baseModel: CatalogModel,
  scene: string,
  localWindow: string,
  defaultVsUnit: CastUnitKey | undefined
): CatalogModel {
  let model = baseModel
  if (isVsCharacterModel(baseModel)) {
    const localUnits = inferExplicitUnitsFromText(localWindow)
    const explicitPrefix = localUnits[localUnits.length - 1]
    // 「初音未来（这个初音未来是空白世界的初音未来）」这类后置限定括号也支持
    const unitFromLocal = explicitPrefix ?? defaultVsUnit
    if (unitFromLocal) {
      const variant = resolveUnitVsVariant(view, baseModel, unitFromLocal)
      if (variant) model = variant
    }
    return model
  }
  if (EXPLICIT_OUTFIT_WORD_RE.test(scene)) {
    const outfit = view.resolveOutfitVariant(baseModel, scene)
    if (outfit) model = outfit
  }
  return model
}

export function extractPromptCastIntent(
  view: CatalogView,
  scene: string,
  personas: PersonaEntry[] = []
): PromptCastIntent {
  const text = String(scene ?? '')
  const cleanedForGroup = text.replace(/活动风格|活动剧情|活动卡面|活动向|20\d\d\s*年活动/g, '')

  const explicitUnits = inferExplicitUnitsFromText(text)
  const explicitUnitScope = explicitUnits.length === 1 ? explicitUnits[0] : undefined

  const wantsVirtualSingers = /虚拟歌姬|虚拟歌手|歌姬|歌姫|(?<![a-z])vs(?![a-z])/i.test(
    cleanedForGroup
  )
  const wantsAllCharacters =
    /pjsk(?:全员|所有人|全部角色|全角色)|(?:全部|所有)(?:26|二十六)?(?:个)?(?:角色|人物)|全员大合集|全角色大集合/i.test(
      cleanedForGroup
    )
  const mentionsSekai =
    SEKAI_MENTION_RE.test(cleanedForGroup) || /世界里面|世界里|世界之中/.test(text)

  // 强群像词，或「团名 + 全员/各位」等；「三人/五人/live/聚会」本身不再算群像扩充指令
  const asksForGroupExpansion =
    STRONG_GROUP_EXPANSION_RE.test(cleanedForGroup) || (wantsAllCharacters && true)

  // 收集所有候选模型的提及 span，先做「长名覆盖短名」再筛掉只被提及而不在场的名字
  const candidates = view.primaryModels()
  const allSpans: RawSpan[] = []
  for (const model of candidates) {
    allSpans.push(...collectModelMentionSpans(text, model, personas))
  }
  // 姓氏 + 敬称（如「神代前辈」「白石君」）：仅当姓氏在同名前缀内唯一时归属该角色
  const familyCounts = new Map<string, number>()
  const familyOf = (m: CatalogModel): string => {
    const full = (m.name ?? '').trim()
    const short = (m.shortName ?? '').trim()
    return full && short && full.length > short.length && full.endsWith(short)
      ? full.slice(0, full.length - short.length)
      : ''
  }
  for (const m of candidates) {
    if (m.isSubCharacter) continue
    const f = familyOf(m)
    if (f.length >= 2) familyCounts.set(f, (familyCounts.get(f) ?? 0) + 1)
  }
  for (const m of candidates) {
    if (m.isSubCharacter) continue
    const f = familyOf(m)
    if (!f || (familyCounts.get(f) ?? 0) > 1) continue
    let idx = text.indexOf(f)
    while (idx !== -1) {
      const after = text.slice(idx + f.length)
      if (HONORIFIC_AFTER_RE.test(after)) {
        allSpans.push({
          model: m,
          characterKey: modelCharacterIdentity(m),
          start: idx,
          end: idx + f.length,
          quality: 3
        })
      }
      idx = text.indexOf(f, idx + 1)
    }
  }
  // 直接写 cloudId（如 21miku_night）时，primaryModels 不含该非默认变体，也允许按原样识别
  const primaryIds = new Set(candidates.map((m) => m.id))
  for (const model of view.models) {
    if (primaryIds.has(model.id) || !model.cloudId || model.cloudId.length < 6) continue
    const escaped = escapeRegExp(model.cloudId)
    const re = new RegExp(`(?:^|[^a-z0-9_])(${escaped})(?![a-z0-9_])`, 'i')
    const m = re.exec(text)
    if (m) {
      allSpans.push({
        model,
        characterKey: modelCharacterIdentity(model),
        start: m.index + (m[0].length - m[1].length),
        end: m.index + m[0].length,
        quality: 6
      })
    }
  }

  allSpans.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      b.quality - a.quality ||
      a.start - b.start ||
      a.end - b.end
  )
  const keptSpans: RawSpan[] = []
  for (const span of allSpans) {
    const overlapsDifferent = keptSpans.some(
      (k) => k.characterKey !== span.characterKey && span.start < k.end && span.end > k.start
    )
    if (overlapsDifferent) continue
    const sameCharOverlap = keptSpans.some(
      (k) => k.characterKey === span.characterKey && span.start < k.end && span.end > k.start
    )
    if (!sameCharOverlap) keptSpans.push(span)
  }

  const wantsSekaiUnitVs = Boolean(explicitUnitScope && (mentionsSekai || wantsVirtualSingers))

  // 按每个 characterKey 在原文首次出现的非遮蔽 span 排序；同一角色多次点名取第一个带限定词的位置
  const firstByChar = new Map<string, { span: RawSpan; model: CatalogModel }>()
  for (const span of keptSpans) {
    const existing = firstByChar.get(span.characterKey)
    if (!existing || span.start < existing.span.start) {
      firstByChar.set(span.characterKey, { span, model: span.model })
    }
  }
  const ordered = [...firstByChar.values()].sort((a, b) => a.span.start - b.span.start)

  // 团版歌姬的默认世界线：单团 SEKAI 语境，或「25时全员包括虚拟歌姬」这类带团 scope 的语境
  const defaultVsUnit = explicitUnitScope ?? undefined

  const mentionedBase: CatalogModel[] = []
  const mentioned: CatalogModel[] = []
  for (const item of ordered) {
    const m = item.span.model
    const base =
      view.primaryModels().find((p) => modelCharacterIdentity(p) === item.span.characterKey) ?? m
    // 局部窗口取名字前 14 字 + 名字后 28 字（覆盖「KAITO（25时）」「初音未来（这个初音未来是空白世界的初音未来）」）
    const localWindow =
      text.slice(Math.max(0, item.span.start - 14), item.span.start) +
      '|' +
      text.slice(item.span.end, item.span.end + 28)
    // 后置括号「这个初音未来是空白世界的初音未来」优先：提取括号内显式团
    const afterText = text.slice(item.span.end, item.span.end + 36)
    const parenUnitMatch = /[（(][^）)]{0,30}[）)]/.exec(afterText)
    let effectiveDefault = defaultVsUnit
    if (parenUnitMatch && isVsCharacterModel(base)) {
      const u = inferExplicitUnitsFromText(parenUnitMatch[0])[0]
      if (u) effectiveDefault = u
    }
    const preferred = resolvePreferredMentionModel(
      view,
      m,
      EXPLICIT_OUTFIT_WORD_RE.test(text) ? text : localWindow,
      localWindow,
      effectiveDefault
    )
    mentionedBase.push(base)
    mentioned.push(preferred ?? m)
  }

  // ensembleUnitScope：优先显式单团 scope；否则若用户明确要群像且点名角色同属一个组合，用点名角色的团
  let ensembleUnitScope = explicitUnitScope
  if (!ensembleUnitScope && asksForGroupExpansion && mentionedBase.length >= 1) {
    const firstUnit = modelUnitKey(mentionedBase[0])
    if (
      firstUnit &&
      mentionedBase.every((m) => {
        const u = modelUnitKey(m)
        return !u || u === firstUnit
      })
    ) {
      ensembleUnitScope = firstUnit
    }
  }

  const singleLine =
    /(?:只需要|只要|只需|仅需|仅要|只写|只说|只演|只讲|就)(?:这)?一句|一句话就行|一句就够|只来一句/.test(
      text
    ) ||
    (/^[^，。；\n]{1,12}(?:说|说道|独白)[：:][^\n]{1,90}$/.test(text.trim()) &&
      !/然后|接着|随后|再后来|转场|又/.test(text))

  return {
    scene: text,
    mentioned,
    mentionedBase,
    wantsVirtualSingers,
    wantsAllCharacters,
    explicitUnits,
    ...(explicitUnitScope ? { explicitUnitScope } : {}),
    ...(ensembleUnitScope ? { ensembleUnitScope } : {}),
    asksForGroupExpansion: asksForGroupExpansion && !singleLine,
    mentionsSekai,
    singleLine,
    multiVariantIntent: MULTI_VARIANT_CONTEXT_RE.test(text),
    wantsSekaiUnitVs
  }
}

export type CastCandidateRef =
  | number
  | string
  | { id?: number; characterId?: number | null; name?: string; shortName?: string }

export interface ResolveAliasModelOptions {
  /** 当前选角候选列表（cast 候选角色）：共享 alias 歧义时优先匹配属于当前 cast 的角色 */
  cast?: Iterable<CastCandidateRef>
}

function aliasOwnerCharacterKey(m: CatalogModel): string {
  if (typeof m.characterId === 'number' && Number.isFinite(m.characterId)) {
    return `char:${m.characterId}`
  }
  return `name:${(m.name ?? '').trim().toLowerCase()}`
}

function modelMatchesCastRef(m: CatalogModel, ref: CastCandidateRef): boolean {
  if (typeof ref === 'number') {
    return m.id === ref || m.characterId === ref
  }
  if (typeof ref === 'string') {
    const s = ref.trim().toLowerCase()
    if (!s) return false
    return (
      (m.name ?? '').toLowerCase() === s ||
      (m.shortName ?? '').toLowerCase() === s ||
      String(m.id) === s ||
      (m.characterId != null && String(m.characterId) === s)
    )
  }
  if (ref && typeof ref === 'object') {
    if (typeof ref.id === 'number' && m.id === ref.id) return true
    if (typeof ref.characterId === 'number' && m.characterId === ref.characterId) return true
    const names = [ref.name, ref.shortName]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim().toLowerCase())
    if (names.length === 0) return false
    const modelNames = [m.name, m.shortName]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.toLowerCase())
    return names.some((n) => modelNames.includes(n))
  }
  return false
}

const warnedSharedAliasKeys = new Set<string>()

function warnSharedAliasOnce(alias: string, detail: string): void {
  if (warnedSharedAliasKeys.has(alias)) return
  if (warnedSharedAliasKeys.size >= 256) {
    const oldest = warnedSharedAliasKeys.values().next().value
    if (oldest !== undefined) warnedSharedAliasKeys.delete(oldest)
  }
  warnedSharedAliasKeys.add(alias)
  console.warn(`[castIntent] Shared alias "${alias}" resolves to multiple characters: ${detail}`)
}

/** 同一 alias 属于多个不同角色时的收敛策略；单角色多服装仍走既有排序首位。 */
function chooseSharedAliasMatch(
  matches: CatalogModel[],
  options: ResolveAliasModelOptions | undefined,
  aliasDisplay: string
): CatalogModel | null {
  if (matches.length === 0) return null
  const distinctOwners = new Set(matches.map(aliasOwnerCharacterKey))
  if (distinctOwners.size <= 1) return matches[0]

  const castList = options?.cast ? Array.from(options.cast) : []
  if (castList.length > 0) {
    const inCast = matches.filter((m) => castList.some((ref) => modelMatchesCastRef(m, ref)))
    const inCastOwners = new Set(inCast.map(aliasOwnerCharacterKey))
    if (inCastOwners.size === 1) {
      return inCast[0]
    }
    warnSharedAliasOnce(
      aliasDisplay,
      `still ambiguous (${inCastOwners.size} owners in cast, ${inCast.length} models); returning null`
    )
    return null
  }

  warnSharedAliasOnce(
    aliasDisplay,
    `${distinctOwners.size} distinct owners (${Array.from(distinctOwners).join(', ')}); no cast context, using ranked first`
  )
  return matches[0]
}

/** 供 resolveModel / 快速选角按单个字符串精确解析角色别名（含罗马缩写、mzk/mfy/knd 等；歌姬等泛词不指 NPC）。 */
export function resolveAliasModelExact(
  view: CatalogView,
  text: string,
  personas?: PersonaEntry[],
  options?: ResolveAliasModelOptions
): CatalogModel | null {
  const q = String(text ?? '').trim()
  if (!q || q.length > 24) return null
  const lower = q.toLowerCase()
  if (GENERIC_SUB_NAME_WORDS.has(q)) return null

  // 带团前缀的歌姬名（如「25时KAITO」「空白世界的初音未来」）：先按普通名字解析再换对应团版
  const vsPrefix = inferExplicitUnitsFromText(q)[0]
  const candidates = view.models
  const exactMatches = candidates.filter((m) => {
    if (m.isSubCharacter && GENERIC_SUB_NAME_WORDS.has((m.name ?? '').trim())) return false
    const names = [m.name, m.shortName ?? '', ...(m.aliases ?? [])]
      .map((x) =>
        String(x ?? '')
          .trim()
          .toLowerCase()
      )
      .filter((x) => x && !GENERIC_SUB_NAME_WORDS.has(x) && !x.startsWith('sub_'))
    return names.includes(lower)
  })
  if (exactMatches.length > 0) {
    exactMatches.sort(
      (a, b) =>
        Number(Boolean(a.isSubCharacter)) - Number(Boolean(b.isSubCharacter)) ||
        Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
        a.id - b.id
    )
    const chosen = chooseSharedAliasMatch(exactMatches, options, q)
    if (!chosen) return null
    if (vsPrefix && isVsCharacterModel(chosen)) {
      return resolveUnitVsVariant(view, chosen, vsPrefix) ?? chosen
    }
    return chosen
  }

  // 罗马缩写（mzk / mfy / knd / ick / hnm 等）与角色 keys
  if (isAsciiToken(q)) {
    for (const meta of CHARACTERS) {
      const pool = new Set([...meta.keys, ...(EXTRA_FAN_ROMAN[meta.characterId] ?? [])])
      if (![...pool].some((t) => t.toLowerCase() === lower)) continue
      const base = view.primaryModels().find((m) => m.characterId === meta.characterId)
      if (!base) continue
      if (vsPrefix) return resolveUnitVsVariant(view, base, vsPrefix) ?? base
      return base
    }
    // 日文名/别名匹配（如「絵名」「まふゆ」）
    for (const model of view.primaryModels()) {
      if (!model.characterId) continue
      const jp = JP_GIVEN_NAMES[model.characterId] ?? []
      if (jp.some((n) => n.toLowerCase() === lower)) {
        if (vsPrefix) return resolveUnitVsVariant(view, model, vsPrefix) ?? model
        return model
      }
    }
  }

  // 非 ASCII 日文名 / 人设别名精确匹配（如「絵名」「真冬的母亲」）
  for (const model of view.primaryModels()) {
    if (model.characterId) {
      const jp = JP_GIVEN_NAMES[model.characterId] ?? []
      if (jp.some((n) => n === q)) {
        if (vsPrefix && isVsCharacterModel(model))
          return resolveUnitVsVariant(view, model, vsPrefix) ?? model
        return model
      }
    }
  }
  if (personas) {
    const personaMatches: CatalogModel[] = []
    for (const model of view.primaryModels()) {
      if (model.isSubCharacter) continue
      const p = personaFor(personas, model)
      const aliases = [p?.name ?? '', ...(p?.aliases ?? [])].map((s) => s.toLowerCase())
      if (p && aliases.includes(lower) && !GENERIC_SUB_NAME_WORDS.has(p.name)) {
        personaMatches.push(model)
      }
    }
    const chosen = chooseSharedAliasMatch(personaMatches, options, q)
    if (!chosen) return null
    if (vsPrefix && isVsCharacterModel(chosen)) {
      return resolveUnitVsVariant(view, chosen, vsPrefix) ?? chosen
    }
    return chosen
  }
  return null
}

export { UNIT_CANON }
