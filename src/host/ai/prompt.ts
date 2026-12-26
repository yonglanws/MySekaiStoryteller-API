import type {
  CatalogBgm,
  CatalogImage,
  CatalogModel,
  ResourceCatalogData
} from '../resources/resourceCatalog'
import { normalizeBgmFile } from '../../common/audio/bgm'
import {
  GENERIC_PROFILE,
  actingPersonaPrompt,
  characterActingProfile,
  dialoguePersonaPrompt,
  extractPairwiseAddressBook,
  inferUnitFromText,
  normalizeUnit,
  personaFor,
  type PersonaEntry
} from './personas'
import {
  annotateFacialName,
  annotateMotionName,
  isSpecialOrStandingMotion,
  pickNeutralFacial,
  recommendActingForLine,
  type DramaticContextMood
} from './facialSemantics'
import { getOfficialActingGuidelines } from './corpusExamples'
import {
  classifyBgmSekaiScope,
  detectSceneSekaiContext,
  findUserRequestedBgm,
  formatSekaiBgmBadge,
  isBgmAllowedInScene,
  matchBgmDetailByName
} from './bgmGuard'
import { inferExplicitUnitsFromText, isVsCharacterModel } from './castIntent'
import { CURATED_SCENARIO_SES, isBannedGenerationSe, resolveScenarioSe } from './scenarioCues'
import { CHARACTERS } from '../assets/names'
import {
  OFFICIAL_FACIAL_PROMPT_KINDS,
  OFFICIAL_MOTION_PROMPT_KINDS,
  officialFacialWeight,
  officialMotionWeight
} from './officialPriors'

// 单个角色的动作/表情提示词上限。云端角色普遍有 240+ 动作、50~140 表情，
// 全量清单会占掉提示词绝大部分，而且长编号列表会诱导模型拼出不存在的名称。
// 名额按官方最新剧情的真实占比分配：歪头约一半、点头/摆姿各一成多，
// 其余情绪动作各留一个代表，既小又准，模型不必猜编号。
const MOTION_PROMPT_LIMIT = 34
const FACIAL_PROMPT_LIMIT = 32
const MOTION_PROMPT_KINDS: ReadonlyArray<readonly [string, number]> = OFFICIAL_MOTION_PROMPT_KINDS
const FACIAL_PROMPT_KINDS: ReadonlyArray<readonly [string, number]> = OFFICIAL_FACIAL_PROMPT_KINDS

function motionKind(name: string): string {
  const segment = name.split('-').pop() ?? name
  return segment
    .replace(/\d+[a-z]?$/i, '')
    .replace(/[A-Z]$/, '')
    .toLowerCase()
}

function facialKind(name: string): string {
  return name.replace(/_\d+$/, '').toLowerCase()
}

function motionStyle(name: string): string {
  const parts = name.split('-')
  return parts.length > 2 ? parts[1].toLowerCase() : ''
}

function comparePromptNames(a: string, b: string): number {
  const rank = (name: string): [number, number, number, number, number, string] => {
    // 官方最新剧情里真实高频出现的同名动作/表情优先；未收录的名字退回风格/编号排序。
    const official = -Math.max(officialMotionWeight(name), officialFacialWeight(name))
    const style = motionStyle(name)
    const styleRank = style.startsWith('normal')
      ? 0
      : style.startsWith('cute') || style.startsWith('happy')
        ? 1
        : 2
    const mirrored = /\d+[a-zA-Z]$/.test(name) ? 1 : 0
    const numberMatch = /(\d+)[a-z]?$/.exec(name)
    const number = numberMatch ? Number(numberMatch[1]) : 99
    return [official, styleRank, mirrored, number === 1 ? 0 : 1, name.length, name]
  }
  const left = rank(a)
  const right = rank(b)
  for (let index = 0; index < left.length; index++) {
    if (left[index] < right[index]) return -1
    if (left[index] > right[index]) return 1
  }
  return 0
}

function curateNames(
  names: string[],
  kindOf: (name: string) => string,
  priorities: ReadonlyArray<readonly [string, number]>,
  limit: number,
  defaultName = ''
): string[] {
  if (names.length === 0) return []
  const groups = new Map<string, string[]>()
  for (const name of names) {
    const kind = kindOf(name)
    const list = groups.get(kind)
    if (list) list.push(name)
    else groups.set(kind, [name])
  }

  const picked: string[] = []
  for (const [kind, wanted] of priorities) {
    const candidates = (groups.get(kind) ?? []).slice().sort(comparePromptNames)
    if (candidates.length === 0) continue
    // 优先取主风格（w-normal-* 等），当同词根需要多变体且主风格不足时，允许自然补充贴合的跨风格变体（如 adult/cool/cute/common，对应官方 30% 跨风格切换）
    const style = motionStyle(candidates[0])
    let count = 0
    for (const name of candidates) {
      if (count >= wanted) break
      if (motionStyle(name) !== style) continue
      if (!picked.includes(name)) {
        picked.push(name)
        count += 1
      }
    }
    if (count < wanted) {
      for (const name of candidates) {
        if (count >= wanted) break
        if (!picked.includes(name)) {
          picked.push(name)
          count += 1
        }
      }
    }
  }
  if (defaultName && names.includes(defaultName) && !picked.includes(defaultName)) {
    picked.push(defaultName)
  }
  return limit > 0 ? picked.slice(0, limit) : picked
}

/** 背景引用清洗：统一分隔符、去掉多余空白；空值返回空串。 */
function cleanPath(value: unknown): string {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\s*\/\s*/g, '/')
    .trim()
}

function fillTemplate(template: string, mapping: Record<string, string>): string {
  const keys = Object.keys(mapping).sort((a, b) => b.length - a.length)
  const pattern = new RegExp(
    keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    'g'
  )
  return template.replace(pattern, (match) => mapping[match] ?? match)
}

const expandSchoolAbbr = (value: string): string =>
  value.replace(/神高/g, '神山高校').replace(/宫女/g, '宫益坂')

const compactText = (value: string): string =>
  expandSchoolAbbr(value).toLowerCase().replace(/\s+/g, '')
const compactNoDe = (value: string): string =>
  expandSchoolAbbr(value)
    .toLowerCase()
    .replace(/[\s「」『』]/g, '')
    .replace(/的/g, '')

const ROOM_QUERY_RE = /房间|卧室|屋里|家中|家里|自家|客厅|(?<!大|人|国)家(?!庭餐厅|具)/

const UMBRELLA_BG_NAME_RE =
  /^(?:神山高校|神山高中|宫益坂女子学园|宮益坂女子學園|宫益坂女子高校|学校|校园|街道|涩谷|涩谷街景)$/

const SURNAME_MAP: ReadonlyArray<{ surname: string; unitHint?: string }> = [
  { surname: '天马', unitHint: 'Wonderlands×Showtime' },
  { surname: '朝比奈', unitHint: '25时，Nightcord de.' },
  { surname: '宵崎', unitHint: '25时，Nightcord de.' },
  { surname: '东云' },
  { surname: '日野森' },
  { surname: '草薙' },
  { surname: '神代' },
  { surname: '青柳' },
  { surname: '白石' },
  { surname: '小豆泽' },
  { surname: '星乃' },
  { surname: '望月' },
  { surname: '花里' },
  { surname: '桐谷' },
  { surname: '桃井' },
  { surname: '凤' },
  { surname: '晓山' }
]

const UNIT_ENTRY_MATCHERS: Record<string, RegExp> = {
  '25时': /25时|25時|nightcord|n25/i,
  'Leo/need': /leo\/need|leoneed|(?:^|[^a-z])ln(?:[^a-z]|$)/i,
  'MORE MORE JUMP!': /more\s*more\s*jump|mmj/i,
  'Vivid BAD SQUAD': /vivid\s*bad\s*squad|vbs/i,
  'Wonderlands x Showtime': /wonderlands|showtime|wxs/i
}

function entryMatchesUnit(entry: CatalogImage, unitHint: string | undefined): boolean {
  if (!unitHint) return false
  const matcher = UNIT_ENTRY_MATCHERS[unitHint]
  if (!matcher) return false
  const hay = `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')} ${entry.category ?? ''}`
  return matcher.test(hay)
}

/**
 * 剧情句里点名了具体地点时的硬匹配：角色房间（`绘名在房间里画画`、`奏的房间`、`宁宁的家`、`朝比奈家的客厅`）
 * 与目录里的完整背景名 / 别名（`家庭餐厅里吃薯条`、`国中天台`）。
 *
 * 这类线索必须先于「泛词 + 没有时段就白天优先」的语义兜底：泛词命中会让所有同类
 * 背景同分，再被白天优先判给别人的房间；只有深夜版本的名字（如「奏的房间」）更会
 * 被直接判出局，结果是司的卧室配上了奏的音乐工作室。
 */
function pickNamedBackgroundHit(
  query: string,
  details: CatalogImage[],
  timeHintOverride?: string | null,
  unitHintOverride?: string | null,
  schoolHintOverride?: string | null
): { entry: CatalogImage; ownerRoom: boolean } | null {
  if (query.length < 2) return null
  const timeHint = timeHintOverride ?? extractQueryTimeHint(query)
  const rank = (entry: CatalogImage): number => {
    if (timeHint) {
      if (entry.timeOfDay === timeHint) return 0
      if (
        (timeHint === '夜晚' && entry.timeOfDay === '深夜') ||
        (timeHint === '深夜' && entry.timeOfDay === '夜晚')
      )
        return 1
      if (entry.timeOfDay === '通用') return 2
      return 3
    }
    if (!entry.timeOfDay || entry.timeOfDay === '白天') return 0
    if (entry.timeOfDay === '通用') return 1
    if (entry.timeOfDay === '黄昏') return 2
    return 3
  }

  const hits: Array<{ entry: CatalogImage; weight: number; ownerRoom: boolean }> = []
  const queryNoDe = compactNoDe(query)
  const unitHint = unitHintOverride ?? inferUnitFromText(query)

  // 「自家世界 / 大家的家」里的「家」不是住宅房间线索，先剥掉再做房间归属匹配
  const roomQuery = query
    .replace(/自家(?!的?(?:房间|卧室|客厅|房|屋|宅))/g, '')
    .replace(/大家/g, '')
  if (ROOM_QUERY_RE.test(roomQuery)) {
    const wantsLivingRoom = /客厅|饭厅|厨房/.test(roomQuery)
    for (const character of CHARACTERS) {
      const full = compactText(character.name)
      const short = compactText(character.shortName)
      const escShort = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const escFull = full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const mentions =
        new RegExp(`${escFull}.{0,8}(?:房间|卧室|客厅|家)`).test(roomQuery) ||
        new RegExp(
          `${escShort}(?:的|夜晚的|深夜的|黄昏的|白天的)?.{0,6}(?:房间|卧室|客厅|家)`
        ).test(roomQuery) ||
        new RegExp(`(?:夜晚|深夜|黄昏|白天)的?${escShort}.{0,4}(?:房间|卧室|客厅|家)`).test(
          roomQuery
        ) ||
        new RegExp(`${escShort}在.{0,10}(?:房间|卧室|客厅|家)`).test(roomQuery)
      if (!mentions) continue
      for (const entry of details) {
        const name = compactText(entry.name ?? '')
        const ownedRoom =
          (name.startsWith(`${short}的`) || name.startsWith(`${full}的`)) && /房间|卧室/.test(name)
        const familyEntry = SURNAME_MAP.some(
          (s) => full.startsWith(s.surname) && name.startsWith(`${s.surname}家`)
        )
        if (wantsLivingRoom && familyEntry) {
          hits.push({ entry, weight: 110 + short.length, ownerRoom: true })
        } else if (ownedRoom) {
          hits.push({ entry, weight: (wantsLivingRoom ? 90 : 105) + short.length, ownerRoom: true })
        } else if (familyEntry && !wantsLivingRoom) {
          hits.push({ entry, weight: 95 + short.length, ownerRoom: true })
        }
      }
    }
    // 家族客厅/家（如「朝比奈家的客厅」「天马家」）
    for (const { surname } of SURNAME_MAP) {
      if (!roomQuery.includes(`${surname}家`)) continue
      for (const entry of details) {
        const name = compactText(entry.name ?? '')
        const aliases = (entry.aliases ?? []).map(compactText)
        if (name.startsWith(`${surname}家`) || aliases.some((a) => a.startsWith(`${surname}家`))) {
          hits.push({ entry, weight: 108 + surname.length, ownerRoom: true })
        }
      }
    }
  }

  // 学校名这类「伞状」名字（神山高校 / 宫益坂女子学园）以及是别的更具体名字前缀的条目
  // 交给语义兜底处理：查询里同时出现「神山高校 教室」时该选教室，不是学校外景。
  const allNames = details.map((entry) => compactText(entry.name ?? ''))
  for (const entry of details) {
    const rawNames = [entry.name ?? '', ...(entry.aliases ?? [])]
    const matched = rawNames.filter((rawName) => {
      const c = compactText(rawName)
      const cNoDe = compactNoDe(rawName)
      return (
        (c.length >= 2 && query.includes(c)) || (cNoDe.length >= 3 && queryNoDe.includes(cNoDe))
      )
    })
    if (matched.length === 0) continue
    const longest = matched.map(compactText).reduce((a, b) => (b.length > a.length ? b : a))
    if (UMBRELLA_BG_NAME_RE.test(longest)) continue
    if (allNames.some((other) => other.length > longest.length && other.startsWith(longest)))
      continue
    const isOwnName = matched.some(
      (rawName) => compactText(rawName) === compactText(entry.name ?? '')
    )
    hits.push({ entry, weight: longest.length + (isOwnName ? 1.5 : 0), ownerRoom: false })
  }

  // 国中天台 / 初中部天台显式匹配
  if (/(?:国中|初中|初中部).{0,6}(?:天台|屋顶|屋上)/.test(query)) {
    for (const entry of details) {
      const hay = `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')}`
      if (hay.includes('初中部') && hay.includes('天台')) {
        hits.push({ entry, weight: 90, ownerRoom: false })
      }
    }
  }

  if (hits.length === 0) return null
  const schoolHint =
    schoolHintOverride ??
    (/神山高校|神山高中|神高/.test(query)
      ? '神山高校'
      : /宫益坂|宮益坂|宫女/.test(query)
        ? '宫益坂女子学园'
        : null)
  const schoolOf = (entry: CatalogImage): string | null => {
    const hay = `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')}`
    if (/神山高校|神山高中/.test(hay)) return '神山高校'
    if (/宫益坂女子学园|宫益坂女子高校|宮益坂/.test(hay)) return '宫益坂女子学园'
    return null
  }
  const pool = schoolHint
    ? (() => {
        const exactSchool = hits.filter((h) => schoolOf(h.entry) === schoolHint)
        return exactSchool.length > 0 ? exactSchool : hits
      })()
    : hits
  pool.sort(
    (a, b) =>
      b.weight - a.weight ||
      Number(Boolean(unitHint && !entryMatchesUnit(a.entry, unitHint))) -
        Number(Boolean(unitHint && !entryMatchesUnit(b.entry, unitHint))) ||
      rank(a.entry) - rank(b.entry) ||
      (a.entry.id ?? a.entry.file).localeCompare(b.entry.id ?? b.entry.file)
  )
  return { entry: pool[0].entry, ownerRoom: pool[0].ownerRoom }
}

export interface CatalogSe {
  file: string
  id?: string
  name: string
  category?: string
  description: string
  tags?: string[]
}

interface ClothingOutfitRule {
  re: RegExp
  cats: string[]
  weight: number
  labelRe?: RegExp
  excludeLesson?: boolean
}

/** 只匹配明确的服装词，不把「放学 / 教室 / 逛街 / 舞台 / 排练」这类时间地点词当成换装指令。 */
const EXPLICIT_CLOTHING_OUTFIT_RULES: ClothingOutfitRule[] = [
  { re: /新常服|新立绘常服/, cats: ['私服', '常服'], weight: 50, labelRe: /新常服|私服|常服/ },
  { re: /后期队服|团体队服|队服/, cats: ['队服'], weight: 34 },
  { re: /演出服|打歌服|舞台服装/, cats: ['演出服', '队服'], weight: 32 },
  { re: /校服|制服|学生服/, cats: ['校服'], weight: 34 },
  { re: /私服|便服|休闲服/, cats: ['私服'], weight: 32 },
  { re: /(?<!新)常服/, cats: ['常服'], weight: 32 },
  { re: /运动服|体操服/, cats: ['运动服'], weight: 32, excludeLesson: true },
  { re: /泳装|泳衣/, cats: ['泳装'], weight: 36 },
  { re: /浴衣|和服/, cats: ['和服'], weight: 36 },
  { re: /睡衣/, cats: ['私服'], weight: 20, labelRe: /睡衣/ },
  { re: /女仆|执事/, cats: ['活动'], weight: 22, labelRe: /女仆|执事/ },
  { re: /打工服|工作服|店员服/, cats: ['打工服'], weight: 34 },
  { re: /礼服|婚纱/, cats: ['礼服'], weight: 36 },
  { re: /文化祭服装|活动服/, cats: ['活动'], weight: 30 }
]

const NON_VS_EVERYDAY_OUTFIT_RE =
  /校服|制服|学生服|泳装|泳衣|浴衣|和服|睡衣|练习服|練習服|运动服|体操服/

const VS_UNIT_OUTFIT_MATCHERS: Array<{
  unit: string
  queryRe: RegExp
  cloudRe: RegExp
  labelRe: RegExp
}> = [
  {
    unit: '25时',
    queryRe:
      /25时|25点|25時|nightcord|ニーゴ|无人世界|无人[的]?世界|空无[人]?世界|空白世界|25时风|_night\b/i,
    cloudRe: /(?:^|[_-])night(?:$|[_-])|niigo/i,
    labelRe: /无人世界|25时|nightcord/i
  },
  {
    unit: 'Wonderlands x Showtime',
    queryRe: /wonderlands|w[×x]?s(?:[^a-z]|$)|^ws|奇幻[的]?世界|乐园世界|奇幻乐园|_wonder\b/i,
    cloudRe: /(?:^|[_-])wonder(?:$|[_-])|wxs/i,
    labelRe: /奇幻|乐园|wonder|ws风/i
  },
  {
    unit: 'Leo/need',
    queryRe:
      /leo[\s/_-]*need|leoneed|雷欧尼|l\/n|(?:^|[^a-z])ln(?:[^a-z]|$)|教室世界|教室「世界」|_band\b/i,
    cloudRe: /(?:^|[_-])band(?:$|[_-])|(?:^|[_-])ln(?:$|[_-])/i,
    labelRe: /教室|leo/i
  },
  {
    unit: 'MORE MORE JUMP!',
    queryRe: /more[\s_-]*more[\s_-]*jump|mmj|舞台世界|舞台「世界」|_idol\b/i,
    cloudRe: /(?:^|[_-])idol(?:$|[_-])|mmj/i,
    labelRe: /舞台|mmj/i
  },
  {
    unit: 'Vivid BAD SQUAD',
    queryRe: /vivid[\s_-]*bad[\s_-]*squad|vbs|街头世界|街头「世界」|_street\b/i,
    cloudRe: /(?:^|[_-])street(?:$|[_-])|vbs/i,
    labelRe: /街头|vbs/i
  }
]

const UNIT_QUERY_KEYWORDS: Array<[RegExp, string]> = [
  [/一歌|咲希|穗波|志步|leo\/need|l\/n|神山|天台/i, 'Leo/need'],
  [/实乃理|遥|爱莉|雫|mmj|more more|偶像/i, 'MORE MORE JUMP!'],
  [/心羽|杏|彰人|冬弥|vbs|vivid|街头|咖啡/i, 'Vivid BAD SQUAD'],
  [/司|笑梦|宁宁|类|wxs|wonderlands|奇幻|乐园|剧团/i, 'Wonderlands×Showtime'],
  [/奏|真冬|绘名|瑞希|25时|nightcord|无人|深夜/i, '25时，Nightcord de.']
]

export function extractQueryTimeHint(query: string): string | null {
  if (/深夜|25点|凌晨|半夜|熬夜/.test(query)) return '深夜'
  if (/黄昏|傍晚|夕阳|晚霞|日落|落日|夕暮|夕焼け/.test(query)) return '黄昏'
  if (/夜晚|夜间|晚上|今晚|夜里|夜景|夜空|暗灯|关灯|黑夜|夜深|夜色/.test(query)) return '夜晚'
  if (/白天|上午|清晨|早上|中午|午休|早课|上午考|正午/.test(query)) return '白天'
  if (/放学后|放学/.test(query)) return '黄昏'
  return null
}

function extractQueryIndoorHint(query: string): string | null {
  if (
    /教室|考场|考试|补考|测验|课堂|上课|下课|课室|自习|房间|卧室|客厅|厨房|医院|病房|排练室|休息室|咖啡厅|咖啡店|餐厅|室内|家里|家中|语音|通话|电脑/.test(
      query
    )
  ) {
    return '室内'
  }
  if (
    /天台|屋顶|屋上|街头|十字路口|街道|中庭|校门|操场|公园|游乐园|乐园|海边|沙滩|广场|室外|户外|山上/.test(
      query
    )
  ) {
    return '室外'
  }
  return null
}

const SOLID_OR_CURTAIN_BG_ID_RE = /^(?:bg_a0000\d{2}|bg_black(?:_\w+)?|bg_white(?:_\w+)?)$/i
const SOLID_OR_CURTAIN_BG_NAME_RE = /(?:纯黑|纯白|过渡幕布|纯色\/光影|氛围幕布|黑屏|白屏)/

/**
 * 判断背景是否为纯黑/纯白/纯色转场幕布（如 bg_a000000..bg_a000099、bg_white、category="特效与纯色"）。
 * 正常剧情绝不允许把这类幕布当成默认背景或未命中兜底背景，避免成片整段黑底。
 */
export function isSolidOrCurtainBackground(
  detailOrRef: CatalogImage | string | null | undefined
): boolean {
  if (!detailOrRef) return false
  if (typeof detailOrRef === 'string') {
    const clean = detailOrRef.trim().replace(/\\/g, '/')
    if (!clean) return false
    const stem = (clean.split('/').pop() ?? clean).replace(/\.[^.]+$/, '')
    return SOLID_OR_CURTAIN_BG_ID_RE.test(stem) || SOLID_OR_CURTAIN_BG_NAME_RE.test(clean)
  }
  if (detailOrRef.category === '特效与纯色') return true
  const id = (detailOrRef.id ?? '').trim()
  const stem = (detailOrRef.file.split('/').pop() ?? detailOrRef.file).replace(/\.[^.]+$/, '')
  if (SOLID_OR_CURTAIN_BG_ID_RE.test(id) || SOLID_OR_CURTAIN_BG_ID_RE.test(stem)) return true
  if (SOLID_OR_CURTAIN_BG_NAME_RE.test(detailOrRef.name ?? '')) return true
  if (
    Array.isArray(detailOrRef.tags) &&
    detailOrRef.tags.some((t) => t === '黑屏' || t === '纯色' || t === '转场')
  ) {
    return true
  }
  return false
}

/** 判断上下文是否明确要求纯黑/虚无/纯色幕布（常规剧情一律返回 false；严禁用 bg_a000000 ID 自我放行）。 */
export function isExplicitDarkVoidContext(contextText: string): boolean {
  if (!contextText) return false
  return /纯黑背景|纯黑幕布|全黑画面|黑屏独白|漆黑一片|黑暗空间|虚无空间|纯色幕布|纯白幕布/i.test(
    contextText
  )
}

interface SemanticBgHintRule {
  pattern: RegExp
  tokens: string[]
  indoor?: '室内' | '室外'
}

const SEMANTIC_BG_HINT_RULES: SemanticBgHintRule[] = [
  {
    pattern:
      /考场|考试|补考|测验|期中|期末|随堂|课堂|上课|下课|课室|自习|讲台|黑板|课桌|抄答案|答卷|试卷|监考|教室|班里|班级|三年一班|二年一班|一年一班/,
    tokens: ['教室', '校园'],
    indoor: '室内'
  },
  { pattern: /空教室|放学后的教室/, tokens: ['空教室', '教室', '校园'], indoor: '室内' },
  { pattern: /神山高校|神山高中|神高|神山/, tokens: ['神山高校', '校园'] },
  { pattern: /宫益坂|宮益坂|宫女|女子学园|女子高校/, tokens: ['宫益坂女子学园', '校园'] },
  { pattern: /音乐教室|音乐室|部室|社团室/, tokens: ['音乐教室', '校园'], indoor: '室内' },
  { pattern: /天台|屋顶|屋上/, tokens: ['天台'], indoor: '室外' },
  { pattern: /走廊|楼道/, tokens: ['走廊', '校园'] },
  { pattern: /旧仓库|仓库|杂物间|储藏室/, tokens: ['仓库', '室内'], indoor: '室内' },
  { pattern: /操场|运动场|体育课/, tokens: ['操场', '校园'], indoor: '室外' },
  { pattern: /中庭|校园中庭/, tokens: ['中庭', '校园'], indoor: '室外' },
  { pattern: /校门|学校门口/, tokens: ['校门', '校园'], indoor: '室外' },
  { pattern: /学校|校园|学园|高中|高校|校服|school/i, tokens: ['校园', '教室'] },
  {
    pattern: /卧室|房间|屋里|家里|家中|宿舍|床上|写字台|书桌/,
    tokens: ['房间', '住宅与房间'],
    indoor: '室内'
  },
  { pattern: /客厅|饭厅|厨房/, tokens: ['客厅', '住宅与房间'], indoor: '室内' },
  {
    pattern: /家庭餐厅|快餐店|汉堡店|餐厅|饭店|食堂/,
    tokens: ['餐厅', '商业与餐饮'],
    indoor: '室内'
  },
  {
    pattern:
      /咖啡厅|咖啡店|咖啡馆|喝咖啡|去喝咖啡|吃松饼|松饼|甜品店|蛋糕店|下午茶|weekend garage|crase cafe/i,
    tokens: ['咖啡', '商业与餐饮'],
    indoor: '室内'
  },
  { pattern: /医院|病房|诊所|保健室/, tokens: ['医院', '医院与公共'], indoor: '室内' },
  {
    pattern: /排练室|练习室|录音室|工作室|练歌房|后台|乐屋/,
    tokens: ['排练', '演出与排练'],
    indoor: '室内'
  },
  {
    pattern: /live\s*house|livehouse/i,
    tokens: ['livehouse', '演出与排练'],
    indoor: '室内'
  },
  { pattern: /舞台|演唱会|演出/i, tokens: ['舞台', '演出与排练'] },
  {
    pattern: /游乐园|奇幻乐园|凤凰奇幻乐园|乐园/,
    tokens: ['奇幻乐园', '游乐园与休闲'],
    indoor: '室外'
  },
  {
    pattern: /涩谷|渋谷|十字路口|街头|街道|商业街|大街|马路|路口/,
    tokens: ['涩谷', '街道', '涩谷街景'],
    indoor: '室外'
  },
  { pattern: /公园|广场/, tokens: ['公园'], indoor: '室外' },
  { pattern: /车站|电车站|月台|站台/, tokens: ['车站'] },
  { pattern: /海边|沙滩|海滩|海岸/, tokens: ['海', '自然与旅行'], indoor: '室外' },
  {
    pattern:
      /无人[的]?世界|空无[人]?世界|空白世界|空无一人的世界|无人「世界」|空白「世界」|无人sekai|空白sekai|空无sekai|空无一人/i,
    tokens: ['无人「世界」', 'SEKAI世界']
  },
  { pattern: /教室[的]?世界|教室「世界」|教室sekai/i, tokens: ['教室「世界」', 'SEKAI世界'] },
  { pattern: /舞台[的]?世界|舞台「世界」|舞台sekai/i, tokens: ['舞台「世界」', 'SEKAI世界'] },
  { pattern: /街头[的]?世界|街头「世界」|街头sekai/i, tokens: ['街头「世界」', 'SEKAI世界'] },
  {
    pattern: /奇幻[的]?世界|奇幻「世界」|乐园[的]?世界|奇幻乐园「世界」|奇幻sekai/i,
    tokens: ['奇幻乐园', 'SEKAI世界']
  }
]

const KAMIYAMA_SCHOOL_CAST_RE =
  /白石杏|东云彰人|青柳冬弥|小豆泽心羽|天马司|神代类|草薙宁宁|晓山瑞希|杏|彰人|冬弥|心羽|宁宁|瑞希|\b(?:10an|11akito|12toya|09kohane|13tsukasa|16rui|15nene|20mizuki)\b/i
const MIYAMASUZAKA_SCHOOL_CAST_RE =
  /星乃一歌|天马咲希|望月穗波|日野森志步|花里实乃理|桐谷遥|桃井爱莉|日野森雫|凤笑梦|朝比奈真冬|东云绘名|一歌|咲希|穗波|志步|实乃理|爱莉|笑梦|真冬|绘名|\b(?:01ichika|02saki|03honami|04shiho|05minori|06haruka|07airi|08shizuku|14emu|18mafuyu|19ena)\b/i

interface SemanticBgHints {
  tokens: string[]
  indoorHint: string | null
  timeHint: string | null
  schoolHint: '神山高校' | '宫益坂女子学园' | null
  wantSekai: boolean
  wantCall: boolean
  wantIllustration: boolean
}

function extractSemanticBgHints(query: string): SemanticBgHints {
  const tokens = new Set<string>()
  let indoorHint = extractQueryIndoorHint(query)
  const timeHint = extractQueryTimeHint(query)
  for (const rule of SEMANTIC_BG_HINT_RULES) {
    if (!rule.pattern.test(query)) continue
    for (const tok of rule.tokens) tokens.add(tok.toLowerCase())
    if (!indoorHint && rule.indoor) indoorHint = rule.indoor
  }
  const hasSchoolCue =
    tokens.has('教室') ||
    tokens.has('校园') ||
    tokens.has('神山高校') ||
    tokens.has('宫益坂女子学园') ||
    tokens.has('天台') ||
    tokens.has('走廊') ||
    tokens.has('仓库') ||
    tokens.has('操场') ||
    tokens.has('校门') ||
    tokens.has('中庭')
  let schoolHint: '神山高校' | '宫益坂女子学园' | null = null
  const wantsMiddleSchool = /国中|初中|初中部/.test(query)
  if (/神山高校|神山高中|神高|神山/.test(query)) {
    schoolHint = '神山高校'
  } else if (/宫益坂|宮益坂|宫女|女子学园|女子高校/.test(query)) {
    schoolHint = '宫益坂女子学园'
  } else if (wantsMiddleSchool && hasSchoolCue) {
    tokens.add('初中部')
    schoolHint = '宫益坂女子学园'
  } else if (hasSchoolCue) {
    const kami = KAMIYAMA_SCHOOL_CAST_RE.test(query)
    const miya = MIYAMASUZAKA_SCHOOL_CAST_RE.test(query)
    if (kami && !miya) schoolHint = '神山高校'
    else if (miya && !kami) schoolHint = '宫益坂女子学园'
  }
  return {
    tokens: [...tokens],
    indoorHint,
    timeHint,
    schoolHint,
    wantSekai:
      /sekai|「世界」|无人[的]?世界|空无[人]?世界|空白世界|空无一人的世界|教室[的]?世界|舞台[的]?世界|街头[的]?世界|奇幻[的]?世界|乐园[的]?世界/i.test(
        query
      ),
    wantCall: /通话|连线|语音通话|视频通话|nightcord通话/i.test(query),
    wantIllustration: /插画|cg|卡面/i.test(query)
  }
}

const PREFERRED_DAYTIME_DEFAULT_BG_IDS = [
  'bg_a000301', // 神山高校 三年一班（白天/室内）
  'bg_a000401', // 宫益坂女子学园 教室（白天/室内）
  'bg_a000101', // 神山高校 中庭（白天/室外）
  'bg_a000701', // 神山高校 天台（白天/室外）
  'bg_a000501', // 神山高校（白天）
  'bg00002', // 宫益坂女子高校（白天）
  'bg00026' // 通用街道背景（白天）
]

const EVERYDAY_SCENIC_CATEGORIES = new Set(['校园', '涩谷街景', '住宅与房间', '商业与餐饮'])

function extractQueryKeywords(query: string): string[] {
  const tokens = new Set<string>()
  const stopWords = new Set([
    '一个',
    '一起',
    '之后',
    '时候',
    '大家',
    '他们',
    '她们',
    '我们',
    '自己',
    '什么',
    '怎么',
    '因为',
    '所以'
  ])
  for (const part of query.split(/[\s,，。！？!?、：:；;（）()「」""''·/]+/).filter(Boolean)) {
    const clean = part.trim().toLowerCase()
    if (clean.length >= 2 && !stopWords.has(clean)) tokens.add(clean)
  }
  return [...tokens]
}

function stripImageTimeHint(text: string): string {
  return text
    .replace(/[·\s（(【[]*(白天|黄昏|傍晚|夜晚|夜间|深夜|通用|室内|室外)[）)】\]]*$/g, '')
    .trim()
}

/** 把用户口语里的 SEKAI 叫法映射到目录里官方登记的标准 SEKAI 背景名。 */
function canonicalSekaiBgName(text: string): string | null {
  const s = String(text ?? '')
  if (!s) return null
  if (
    /无人(?:的)?(?:世界|「世界」|sekai)|空无(?:人)?(?:的)?(?:世界|sekai)|空白(?:的)?(?:世界|「世界」|sekai)|空无一人的世界|没有人的世界/i.test(
      s
    )
  ) {
    return '无人「世界」'
  }
  if (/教室(?:的)?(?:世界|「世界」|sekai)/i.test(s)) return '教室「世界」'
  if (/舞台(?:的)?(?:世界|「世界」|sekai)/i.test(s)) return '舞台「世界」'
  if (/街头(?:的)?(?:世界|「世界」|sekai)/i.test(s)) return '街头「世界」'
  if (
    /(?:奇幻|乐园)(?:的)?(?:世界|「世界」|sekai)|奇幻乐园(?:的)?(?:世界|「世界」|sekai)/i.test(s)
  ) {
    return '奇幻乐园「世界」'
  }
  return null
}

function bgSchoolOf(entry: CatalogImage): '神山高校' | '宫益坂女子学园' | null {
  const hay = `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')}`
  if (/神山高校|神山高中/.test(hay)) return '神山高校'
  if (/宫益坂女子学园|宫益坂女子高校|宮益坂|宫女/.test(hay)) return '宫益坂女子学园'
  return null
}

/** 判断两个背景条目是否指向同一基础地点（忽略「练习室 / 内场」等子房间后缀或共享同一别名）。 */
export function entriesShareLocation(a: CatalogImage, b: CatalogImage): boolean {
  if (a.category === 'SEKAI世界' && b.category === 'SEKAI世界') {
    return compactNoDe(a.name) === compactNoDe(b.name)
  }
  const namesOf = (e: CatalogImage): string[] =>
    [e.name, ...(e.aliases ?? [])]
      .map((n) => compactNoDe(String(n ?? '')))
      .filter((n) => n.length >= 3)
  const na = namesOf(a)
  const nb = namesOf(b)
  for (const x of na) {
    for (const y of nb) {
      if (x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y)))
        return true
    }
  }
  return false
}

/** 判断两个背景是否属于同一类具体地点（用于「时段不符换同时段版本」时不把天台偷换成校门/外景）。 */
function sameLocationKind(a: CatalogImage, b: CatalogImage): boolean {
  const genericTags = new Set([
    '校园',
    '室外',
    '室内',
    '白天',
    '黄昏',
    '夜晚',
    '深夜',
    '通用',
    '神山高校',
    '宫益坂女子学园',
    '商业与餐饮',
    '演出与排练',
    '住宅与房间',
    'SEKAI世界',
    '世界'
  ])
  const ta = (a.tags ?? []).filter((t) => !genericTags.has(t) && !/^\d+月\d+日$/.test(t))
  const tb = new Set((b.tags ?? []).filter((t) => !genericTags.has(t)))
  if (ta.some((t) => tb.has(t))) return true
  const stripGeneric = (n: string): string =>
    compactNoDe(n)
      .replace(/神山高校|宫益坂女子学园|宫益坂/g, '')
      .replace(/三年一班|二年一班|一年一班/g, '')
      .trim()
  const na = stripGeneric(a.name)
  const nb = stripGeneric(b.name)
  return Boolean(
    na.length >= 2 && nb.length >= 2 && (na === nb || na.includes(nb) || nb.includes(na))
  )
}

/** 从带团前缀/括号备注的口语背景描述里提取干净的核心地点短语（如「VBS的livehouse」→「LiveHouse」）。 */
function extractCleanLocationPhrase(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  const wg = /weekend\s*garage/i.exec(s)
  if (wg && s.replace(/\s+/g, '').toLowerCase() !== 'weekendgarage') return 'WEEKEND GARAGE'
  const lh = /live\s*house|livehouse/i.exec(s)
  if (lh && !/^(?:小型)?live\s*house$/i.test(s.replace(/\s+/g, ' '))) return 'LiveHouse'
  const sch = /(?:神山高校|神山高中|神高)\s*(空教室|天台|教室|走廊|校门|中庭|操场|音乐教室)/.exec(s)
  if (sch && compactText(s) !== compactText(sch[0])) return `神山高校 ${sch[1]}`
  const miya =
    /(?:宫益坂女子学园|宫益坂女子高校|宫益坂|宮益坂|宫女)\s*(空教室|天台|教室|走廊|校门|中庭|操场)/.exec(
      s
    )
  if (miya && compactText(s) !== compactText(miya[0])) return `宫益坂女子学园 ${miya[1]}`
  return null
}

export function formatImagePromptLine(detail: CatalogImage): string {
  const name = detail.name || detail.file
  const ref = detail.id ?? detail.file
  const metaBits = [detail.category, detail.timeOfDay, detail.indoor].filter(Boolean)
  const metaTag = metaBits.length > 0 ? `[${metaBits.join('/')}]` : ''
  const aliasNote =
    detail.aliases?.length && detail.aliases.length > 0
      ? ` 别名:${detail.aliases.slice(0, 2).join('/')}`
      : ''
  if (metaTag) {
    return `- ${name}（${ref}）${metaTag}${aliasNote}`
  }
  return detail.description ? `- ${name}（${ref}）：${detail.description}` : `- ${name}（${ref}）`
}

export function formatBgmPromptLine(detail: CatalogBgm): string {
  const name = detail.name || detail.file
  const ref = detail.id ?? detail.file
  const moodTag = [detail.mood, detail.tempo].filter(Boolean).join('·')
  const sekaiBadge = formatSekaiBgmBadge(detail)
  const suffix = sekaiBadge ? ` ${sekaiBadge}` : ''
  if (moodTag) {
    return detail.description
      ? `- ${name}（${ref}）[${moodTag}]${suffix}：${detail.description}`
      : `- ${name}（${ref}）[${moodTag}]${suffix}`
  }
  return detail.description
    ? `- ${name}（${ref}）${suffix}：${detail.description}`
    : `- ${name}（${ref}）${suffix}`
}

/** 判断动作名是否为默认站姿（入场/后续连招会优先避开这类静态名）。 */
export function isStandingMotion(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.includes('default') || lower.includes('stand')
}

/** 判断模型是否为背影专用立绘（`_back`），默认对话选角应避开。 */
export const isBackViewModel = (model: CatalogModel): boolean =>
  /(?:^|[_-])back(?:\d*)$/i.test(model.cloudId ?? '') ||
  /(?:^|[_/-])back(?:\d*)(?:[_/-]|\.)/i.test(model.path ?? '')

const BACK_VIEW_QUERY_RE = /背影|背面|背对|back\s*view|\bback\b/i

/**
 * 资源目录的提示词视图：把 ResourceCatalog 的原始数据整理成模型/动作/表情/背景/BGM/SE 文本，
 * 并提供校验所需的精确名称与模糊修复。
 */
export class CatalogView {
  readonly models: CatalogModel[]
  readonly images: string[]
  readonly imageDetails: CatalogImage[]
  readonly bgmDetails: CatalogBgm[]
  readonly seDetails: CatalogSe[]
  readonly cloudOnly: boolean

  constructor(data: ResourceCatalogData & { seDetails?: CatalogSe[] }) {
    this.models = data.models.filter((model) => Boolean(model.path))
    this.images = data.images ?? []
    this.imageDetails = (data.imageDetails ?? []).filter((item) => Boolean(item.file))
    this.bgmDetails = (data.bgmDetails ?? []).filter((item) => Boolean(item.file))
    this.seDetails = (data.seDetails ?? []).filter((item) => Boolean(item.file))
    this.cloudOnly = Boolean(data.cloudOnly)
  }

  withModels(models: CatalogModel[]): CatalogView {
    return Object.assign(Object.create(CatalogView.prototype), this, { models }) as CatalogView
  }

  modelById(id: number): CatalogModel | null {
    return this.models.find((model) => model.id === id) ?? null
  }

  defaultModel(): CatalogModel | null {
    return (
      this.models.find((model) => !isBackViewModel(model) && model.isDefault !== false) ??
      this.models.find((model) => !isBackViewModel(model)) ??
      this.models.find((model) => model.isDefault !== false) ??
      this.models[0] ??
      null
    )
  }

  /**
   * 按角色去重的代表模型清单（26 主角 + 可选配角）：
   * 提示词展示台词人设、动作/表情清单时使用，避免同一角色 18 套服装把提示词刷屏。
   */
  primaryModels(): CatalogModel[] {
    const byChar = new Map<string, CatalogModel>()
    const rankOf = (m: CatalogModel): number =>
      (isBackViewModel(m) ? 100 : 0) +
      (m.source === 'local' ? 0 : 1) * 10 +
      (m.isDefault !== false ? 0 : 1)
    for (const model of this.models) {
      const key =
        typeof model.characterId === 'number'
          ? `char:${model.characterId}`
          : `name:${model.name.toLowerCase()}`
      const existing = byChar.get(key)
      if (!existing) {
        byChar.set(key, model)
        continue
      }
      if (rankOf(model) < rankOf(existing)) {
        byChar.set(key, model)
      }
    }
    return [...byChar.values()]
  }

  /** 查找同角色的全部服装变体（正面模型与默认服装优先排序）。 */
  outfitsFor(target: CatalogModel | string | number): CatalogModel[] {
    const refModel =
      typeof target === 'number'
        ? this.modelById(target)
        : typeof target === 'string'
          ? (this.models.find(
              (m) =>
                m.name.toLowerCase() === target.toLowerCase() ||
                (m.shortName ?? '').toLowerCase() === target.toLowerCase() ||
                (m.cloudId ?? '').toLowerCase() === target.toLowerCase()
            ) ?? null)
          : target
    if (!refModel) return []
    return this.models
      .filter((m) =>
        typeof refModel.characterId === 'number' && typeof m.characterId === 'number'
          ? m.characterId === refModel.characterId
          : m.name === refModel.name
      )
      .sort(
        (a, b) =>
          Number(isBackViewModel(a)) - Number(isBackViewModel(b)) ||
          Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) ||
          a.id - b.id
      )
  }

  /** 按服装关键词（如「校服」「私服」「队服」「泳装」）、VS 分队世界观或云端 id 解析同角色服装。 */
  resolveOutfitVariant(baseModel: CatalogModel, query: string): CatalogModel | null {
    const q = query.trim().toLowerCase()
    if (!q) return null
    const variants = this.outfitsFor(baseModel)
    if (variants.length === 0) return null
    const exact = variants.find(
      (m) =>
        String(m.id) === q ||
        (m.cloudId ?? '').toLowerCase() === q ||
        m.path.toLowerCase() === q ||
        (m.outfitLabel ?? '').toLowerCase() === q
    )
    if (exact && (!isBackViewModel(exact) || BACK_VIEW_QUERY_RE.test(query))) return exact
    const nonBack = variants.filter((m) => !isBackViewModel(m))
    const pool = BACK_VIEW_QUERY_RE.test(query) || nonBack.length === 0 ? variants : nonBack

    const isAprilQuery = /愚人节|april/i.test(query)
    const nonAprilPool = isAprilQuery
      ? pool
      : pool.filter(
          (m) =>
            !/april/i.test(m.cloudId ?? '') &&
            !/april/i.test(m.path) &&
            !/愚人节/.test(m.outfitLabel ?? '')
        )
    const effectivePool = nonAprilPool.length > 0 ? nonAprilPool : pool

    const isLessonModel = (m: CatalogModel): boolean =>
      /练习服|練習服|lesson/i.test(`${m.outfitLabel ?? ''} ${m.cloudId ?? ''} ${m.path}`)

    const wantsMiddleSchool = /国中|初中|初中部|junior/i.test(query)
    const isJcModel = (m: CatalogModel): boolean =>
      /(?:^|_)jc(?:$|_)/i.test(m.cloudId ?? '') ||
      /(?:^|[_/-])jc(?:[_/-]|\.)/i.test(m.path) ||
      /初中/.test(m.outfitLabel ?? '')
    if (wantsMiddleSchool) {
      const jcHit = effectivePool.find(isJcModel)
      if (jcHit) return jcHit
    }

    const scorePool =
      !wantsMiddleSchool && effectivePool.some((m) => !isJcModel(m))
        ? effectivePool.filter((m) => !isJcModel(m))
        : effectivePool

    // 1. 虚拟歌姬团版变体：优先用提示词里明确写出的团/SEKAI（不用成员投票），且用户没点名校服/泳装等日常服时才套团版
    const isVsPool =
      isVsCharacterModel(baseModel) ||
      (normalizeUnit(baseModel.unit) === undefined &&
        (/miku|rin|len|luka|meiko|kaito|初音|镜音|巡音/i.test(
          `${baseModel.name} ${baseModel.path}`
        ) ||
          effectivePool.some((m) =>
            /(?:_night|_wonder|_band|_idol|_street)\b/i.test(m.cloudId ?? '')
          )))
    if (isVsPool && !NON_VS_EVERYDAY_OUTFIT_RE.test(query)) {
      const explicitUnit = inferExplicitUnitsFromText(query)[0]
      const vsMatcher =
        (explicitUnit
          ? VS_UNIT_OUTFIT_MATCHERS.find((entry) => entry.unit === explicitUnit)
          : null) ?? VS_UNIT_OUTFIT_MATCHERS.find((entry) => entry.queryRe.test(query))
      if (vsMatcher) {
        const vsHit =
          scorePool.find(
            (m) =>
              vsMatcher.cloudRe.test(m.cloudId ?? '') || vsMatcher.labelRe.test(m.outfitLabel ?? '')
          ) ?? scorePool.find((m) => vsMatcher.cloudRe.test(m.path))
        if (vsHit) return vsHit
      }
    }

    // 2. 明确的服装词 + 场景服装线索加权打分（明确服装词权重大于练习室默认练习服）
    const queryTokens = Array.from(
      new Set(
        query
          .toLowerCase()
          .split(/[\s,，。！？!?、：:；;（）()「」""''·/|]+/)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2)
      )
    )
    const wantsLessonExplicit = /练习服|練習服/.test(query)
    const lessonSceneDefault = /练习室|排练室|排练服/.test(query)
    const matchedRules = EXPLICIT_CLOTHING_OUTFIT_RULES.filter((rule) => rule.re.test(query))

    let bestModel: CatalogModel | null = null
    let bestScore = 0
    for (const m of scorePool) {
      const cat = m.outfitCategory ?? ''
      const label = (m.outfitLabel ?? '').toLowerCase()
      const isLesson = isLessonModel(m)
      let score = 0
      for (const rule of matchedRules) {
        if (!rule.cats.includes(cat)) continue
        if (rule.excludeLesson && isLesson) continue
        let ruleScore = rule.weight
        // 泛「队服」优先标准「团体队服」，避免某个角色独自穿成暗色队服而其他人穿标准队服
        if (cat === '队服' && rule.cats.includes('队服') && label.includes('团体队服')) {
          ruleScore += 10
        }
        if (rule.labelRe && !rule.labelRe.test(label)) ruleScore = Math.round(rule.weight * 0.5)
        score += ruleScore
      }
      if (wantsLessonExplicit && isLesson) score += 48
      else if (lessonSceneDefault && isLesson) score += 24
      else if (lessonSceneDefault && !isLesson && !matchedRules.length && cat === '运动服') {
        // 没有练习服的角色在练习室场景退而选运动服，不拿无关队服/校服凑数
        score += 14
      }

      // 若提示词里直接写出了完整服装标签（如「团体队服」「日常常服」），额外加权
      if (m.outfitLabel && m.outfitLabel.length >= 2 && query.toLowerCase().includes(label)) {
        score += 25
      }

      for (const tok of queryTokens) {
        if (cat && cat === tok) score += 10
        else if (label && label.includes(tok) && tok.length >= 2) score += 3
      }

      if (
        score > bestScore ||
        (score === bestScore && score > 0 && bestModel && m.id < bestModel.id)
      ) {
        bestScore = score
        bestModel = m
      }
    }
    if (bestModel) return bestModel

    if (lessonSceneDefault && !matchedRules.length) {
      const lessonHit = scorePool.find(isLessonModel)
      if (lessonHit) return lessonHit
    }
    if (BACK_VIEW_QUERY_RE.test(query)) {
      const backHit = effectivePool.find((m) => isBackViewModel(m))
      if (backHit) return backHit
    }
    return null
  }

  defaultModelPath(): string {
    return this.defaultModel()?.path ?? ''
  }

  shortName(model: CatalogModel): string {
    return model.shortName || model.name || `model${model.id}`
  }

  nameById(id: number): string {
    const model = this.modelById(id)
    return model ? this.shortName(model) : `model${id}`
  }

  validModelPaths(): Set<string> {
    return new Set(this.models.map((model) => model.path))
  }

  imageDetailsList(): CatalogImage[] {
    if (this.imageDetails.length > 0) return this.imageDetails
    return this.images.map((file) => ({ file, name: file, description: '' }))
  }

  bgmDetailsList(): CatalogBgm[] {
    if (this.bgmDetails.length > 0) return this.bgmDetails
    return []
  }

  /**
   * 语义分桶筛选提示词背景候选：
   * - 保留全部本地背景 + 语义覆盖的云端背景（不含纯色幕布与剧情插画，除非查询明确要求）；
   * - 根据场景里的时段（白天/黄昏/夜晚/深夜）、室内外与地点/组合关键词精准打分，
   *   再按场景分类均衡分桶，确保 AI 一次选出准确时段与地点的背景（~1,400 张全量仍可在校验时精确解析）。
   */
  imagePromptChoices(limit = 120, query = ''): CatalogImage[] {
    const named = this.imageDetailsList().filter(
      (detail) => detail.source !== 'cloud' || (detail.name && detail.name !== detail.id)
    )
    const hints = extractSemanticBgHints(query)
    const allowSolid = isExplicitDarkVoidContext(query)
    const pool = named.filter((d) => {
      if (!allowSolid && isSolidOrCurtainBackground(d)) return false
      if (!hints.wantIllustration && d.category === '剧情插画') return false
      if (!hints.wantCall && d.category === '线上通话') return false
      return true
    })
    const effectivePool = pool.length > 0 ? pool : named
    const mergePinnedBg = (list: CatalogImage[]): CatalogImage[] => {
      if (!query.trim()) return list
      const pinned: CatalogImage[] = []
      const seen = new Set<string>()
      const push = (entry: CatalogImage | null | undefined): void => {
        if (!entry || isSolidOrCurtainBackground(entry)) return
        if (!hints.wantIllustration && entry.category === '剧情插画') return
        const key = entry.file.toLowerCase()
        if (seen.has(key)) return
        seen.add(key)
        pinned.push(entry)
      }
      for (const d of this.explicitBackgroundDirectives(query)) push(d.entry)
      const merged = [...pinned]
      for (const item of list) {
        if (limit > 0 && merged.length >= limit) break
        const key = item.file.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          merged.push(item)
        }
      }
      return merged
    }
    if (limit <= 0 || effectivePool.length <= limit) return mergePinnedBg(effectivePool)

    const timeHint = hints.timeHint
    const indoorHint = hints.indoorHint
    const rawKeywords = extractQueryKeywords(query)
    const keywords = [...new Set([...rawKeywords, ...hints.tokens])]
    const unitHints = UNIT_QUERY_KEYWORDS.filter(([re]) => re.test(query)).map(([, u]) => u)

    const scoreOf = (detail: CatalogImage): number => {
      let score = detail.source === 'local' ? 6 : 0
      const hay =
        `${detail.name} ${(detail.aliases ?? []).join(' ')} ${(detail.tags ?? []).join(' ')} ${detail.category ?? ''}`.toLowerCase()
      for (const kw of keywords) {
        if (detail.name.toLowerCase().includes(kw)) score += 12
        else if ((detail.tags ?? []).some((t) => t.toLowerCase() === kw)) score += 10
        else if (hay.includes(kw)) score += 6
      }
      if (hints.schoolHint) {
        if (hay.includes(hints.schoolHint.toLowerCase())) score += 12
      }
      if (!hints.wantSekai && detail.category === 'SEKAI世界') {
        score -= 14
      }
      if (timeHint && detail.timeOfDay) {
        if (detail.timeOfDay === timeHint) score += 6
        else if (
          (timeHint === '夜晚' && detail.timeOfDay === '深夜') ||
          (timeHint === '深夜' && detail.timeOfDay === '夜晚')
        ) {
          score += 3
        } else if (detail.timeOfDay !== '通用') {
          score -= 3
        }
      } else if (!timeHint && detail.timeOfDay) {
        if (detail.timeOfDay === '白天') score += 3
        else if (detail.timeOfDay === '夜晚' || detail.timeOfDay === '深夜') score -= 2
      }
      if (indoorHint && detail.indoor) {
        if (detail.indoor === indoorHint) score += 4
        else score -= 2
      }
      for (const u of unitHints) {
        if ((detail.tags ?? []).some((t) => t.includes(u)) || hay.includes(u.toLowerCase()))
          score += 4
      }
      if (detail.id && /^bg_[a-f]00\d{2}0[1-4]$/.test(detail.id)) score += 2
      if (!detail.name.includes('#') && !detail.name.includes('衍生场景')) score += 3
      return score
    }

    const scored = effectivePool
      .map((detail) => ({ detail, score: scoreOf(detail) }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          (a.detail.id ?? a.detail.file).localeCompare(b.detail.id ?? b.detail.file)
      )

    // 先拿高匹配度前 40%，再按 category 轮转补齐，兼顾贴题与多样性
    const picked: CatalogImage[] = []
    const pickedKeys = new Set<string>()
    const directQuota = Math.min(limit, Math.max(12, Math.floor(limit * 0.45)))
    for (const item of scored) {
      if (picked.length >= directQuota) break
      const key = item.detail.file.toLowerCase()
      if (!pickedKeys.has(key)) {
        pickedKeys.add(key)
        picked.push(item.detail)
      }
    }

    const buckets = new Map<string, CatalogImage[]>()
    for (const item of scored) {
      if (pickedKeys.has(item.detail.file.toLowerCase())) continue
      const cat = item.detail.category || '其他'
      if (!buckets.has(cat)) buckets.set(cat, [])
      buckets.get(cat)!.push(item.detail)
    }

    const bucketIterators = [...buckets.values()]
    let progressed = true
    while (picked.length < limit && progressed) {
      progressed = false
      for (const list of bucketIterators) {
        if (picked.length >= limit) break
        const next = list.shift()
        if (!next) continue
        progressed = true
        const key = next.file.toLowerCase()
        if (!pickedKeys.has(key)) {
          pickedKeys.add(key)
          picked.push(next)
        }
      }
    }

    return mergePinnedBg(picked)
  }

  /**
   * 语义分桶筛选 BGM 候选：
   * 覆盖「轻松日常 / 温暖治愈 / 感伤忧郁 / 紧张悬疑 / 热血激昂 / 元气欢快 / 奇幻活泼 / 律动街头 / 宁静深夜 / 神秘空灵」
   * 全部情绪族，优先贴合当前场景关键词与核心经典曲目；校验用的 canonicalBgm 仍接受全部 ~421 首。
   */
  bgmPromptChoices(limit = 0, query = ''): CatalogBgm[] {
    const allDescribed = this.bgmDetailsList().filter(
      (detail) => (detail.description ?? '').trim().length > 0
    )
    if (allDescribed.length === 0) return []
    const trimmedQuery = query.trim()
    if (limit <= 0 && !trimmedQuery) return allDescribed

    const querySceneCtx = detectSceneSekaiContext({ promptText: trimmedQuery })
    const allowedChoices = allDescribed.filter((detail) =>
      isBgmAllowedInScene(detail.file, querySceneCtx, detail)
    )
    const choices = allowedChoices.length > 0 ? allowedChoices : allDescribed
    const userBgmFile = trimmedQuery
      ? findUserRequestedBgm(this.bgmDetailsList(), trimmedQuery)
      : null
    const userBgmDetail =
      userBgmFile && userBgmFile !== 'silence'
        ? (this.bgmDetailsList().find((d) => d.file === userBgmFile) ?? null)
        : null
    const pinUserBgm = (list: CatalogBgm[]): CatalogBgm[] => {
      if (!userBgmDetail) return list
      return [userBgmDetail, ...list.filter((d) => d.file !== userBgmDetail.file)].slice(
        0,
        limit > 0 ? limit : undefined
      )
    }
    if (limit <= 0 || choices.length <= limit) return pinUserBgm(choices)

    const keywords = extractQueryKeywords(trimmedQuery)
    const unitHints = UNIT_QUERY_KEYWORDS.filter(([re]) => re.test(trimmedQuery)).map(([, u]) => u)
    const isTenseQuery =
      /追|逃|对峙|冲突|吵|哭|泪|道歉|告别|压抑|低沉|沉重|紧张|不安|严肃|秘密|隐瞒|害怕|悬疑|暗涌|夜晚|深夜|暴雨|雨|伤心|生气/.test(
        trimmedQuery
      )
    const isWarmQuery =
      /日常|轻松|温馨|闲聊|笑|搞笑|玩笑|派对|排练|零食|下午茶|阳光|早安|开心|欢快/.test(
        trimmedQuery
      ) && !isTenseQuery
    const scoreOf = (detail: CatalogBgm): number => {
      let score = detail.source === 'local' ? 6 : 0
      const hay =
        `${detail.name} ${detail.mood ?? ''} ${detail.category ?? ''} ${detail.unit ?? ''} ${detail.description} ${(detail.tags ?? []).join(' ')}`.toLowerCase()
      for (const kw of keywords) {
        if (hay.includes(kw)) score += 8
      }
      for (const u of unitHints) {
        if (detail.unit === u) score += 6
      }
      const sekaiCls = classifyBgmSekaiScope(detail.file, detail)
      if (!isBgmAllowedInScene(detail.file, querySceneCtx, detail)) {
        score -= 100
      } else if (
        querySceneCtx.isSekai &&
        querySceneCtx.sekaiUnit &&
        querySceneCtx.sekaiUnit !== 'generic' &&
        sekaiCls.sekaiUnit === querySceneCtx.sekaiUnit
      ) {
        score += 12
      }
      if (isTenseQuery) {
        if (
          /低沉|克制|压抑|悲伤|感伤|忧郁|紧绷|紧张|紧迫|暗涌|悬疑|冲突|告[白别]|沉重|严肃|dramatic|tense|sad|melanchol|thorns/i.test(
            hay
          )
        ) {
          score += 10
        }
        if (/日常|闲聊|温馨|轻松|欢快|搞笑|喜剧|轻缓|居家/i.test(hay)) {
          score -= 5
        }
      } else if (isWarmQuery) {
        if (/日常|轻松|温暖|温馨|欢快|元气|活泼|轻缓|居家|搞笑|slapstick/i.test(hay)) {
          score += 10
        }
        if (/压抑|低沉|悲伤|紧绷|冲突|告别/i.test(hay)) {
          score -= 5
        }
      }
      if (
        /经典|日常|温暖|泪|紧绷|暗涌|普通|平凡|宁静|slapstick|into deep/i.test(
          detail.name + detail.description
        )
      ) {
        score += 3
      }
      if (!/\(bgm\d+\)$/.test(detail.name)) score += 4
      return score
    }

    const scored = choices
      .map((detail) => ({ detail, score: scoreOf(detail) }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          (a.detail.id ?? a.detail.file).localeCompare(b.detail.id ?? b.detail.file)
      )

    const buckets = new Map<string, CatalogBgm[]>()
    for (const item of scored) {
      const mood = item.detail.mood || item.detail.category || '其他'
      if (!buckets.has(mood)) buckets.set(mood, [])
      buckets.get(mood)!.push(item.detail)
    }

    const picked: CatalogBgm[] = []
    const seen = new Set<string>()
    const bucketLists = [...buckets.values()]
    let progressed = true
    while (picked.length < limit && progressed) {
      progressed = false
      for (const list of bucketLists) {
        if (picked.length >= limit) break
        const next = list.shift()
        if (!next) continue
        progressed = true
        const key = next.file.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          picked.push(next)
        }
      }
    }
    return pinUserBgm(picked)
  }

  /**
   * 把 AI 写的 BGM 名收束到 bgm.yaml 登记的文件名；未登记返回 null。
   * 只接受 bgmDetails，不把磁盘上碰巧存在的音频暴露成候选。
   *
   * 云端条目可以只写 id（bgm00003）、曲名（Slapstick!!）或
   * `cloud/bgm00003.mp3`，都收束到登记项 file。
   */
  canonicalBgm(value: unknown): string | null {
    const raw = normalizeBgmFile(value)
    if (!raw) return null
    const details = this.bgmDetailsList()
    if (details.length === 0) return null

    const tryMatch = (candidate: string): string | null => {
      const trimmed = candidate.trim()
      if (!trimmed) return null
      const lower = trimmed.toLowerCase()
      const stem = lower.replace(/\.[^.]+$/, '')
      const exact = details.find((detail) => detail.file === trimmed || detail.id === trimmed)
      if (exact) return exact.file
      const byFile = details.find(
        (detail) =>
          detail.file.toLowerCase() === lower ||
          detail.id?.toLowerCase() === lower ||
          detail.id?.toLowerCase() === stem ||
          (detail.file.toLowerCase().split('/').pop() ?? '').replace(/\.[^.]+$/, '') === stem
      )
      if (byFile) return byFile.file

      const base = lower.split('/').pop() ?? lower
      const byBase = details.find(
        (detail) => (detail.file.toLowerCase().split('/').pop() ?? '') === base
      )
      if (byBase) return byBase.file

      const byName = details.filter(
        (detail) =>
          detail.name.trim().toLowerCase() === lower || detail.file.toLowerCase().includes(lower)
      )
      return byName.length === 1 ? byName[0].file : null
    }

    const direct = tryMatch(raw)
    if (direct) return direct

    // 模型常把提示词里的展示写法「曲名（bgm00006）」原样抄回来：拆出括号里的编号或外层曲名再匹配。
    const parenthetical = /^(.*?)[（(]\s*([^（）()]+?)\s*[）)]\s*$/.exec(raw)
    if (parenthetical) {
      const byInner = tryMatch(parenthetical[2] ?? '')
      if (byInner) return byInner
      const byOuter = tryMatch(parenthetical[1] ?? '')
      if (byOuter) return byOuter
    }

    const idMatch = /(?:^|[^a-z0-9_])((?:bgm)?\d{4,6})(?:[^a-z0-9_]|$)/i.exec(raw)
    if (idMatch) {
      const byId = tryMatch(idMatch[1] ?? '')
      if (byId) return byId
    }
    // 兜底：书名号、括号副标题（With Gratitude / Crystal Blessing）、无歧义子串曲名
    return matchBgmDetailByName(details, raw)
  }

  /**
   * 背景选择：本地文件、云端 id（bg_a000301）与可读名（教室）及带时段/语义变体（如「神山高校 天台·黄昏」「考场」「神山高校教室」）都接受。
   * 返回登记项本身，调用方可拿到 file 与展示名。
   */
  canonicalImageEntry(value: unknown, contextHint = '', _depth = 0): CatalogImage | null {
    const raw = cleanPath(value)
    if (!raw) return null
    const details = this.imageDetailsList()
    if (details.length === 0) return null

    const lower = raw.toLowerCase()
    const base = lower.split('/').pop() ?? lower
    const stem = base.replace(/\.[^.]+$/, '')
    const exactId = details.find(
      (detail) =>
        detail.file.toLowerCase() === lower ||
        detail.id?.toLowerCase() === lower ||
        detail.id?.toLowerCase() === stem ||
        (detail.file.toLowerCase().split('/').pop() ?? '').replace(/\.[^.]+$/, '') === stem
    )
    if (exactId) {
      // 模型有时会选成另一所学校的校门/教室（例如「宫女学校门口」选成神山高校校门）：
      // 场景里明确写了学校名且与精确命中的学校冲突时，不直接接受精确 ID，继续走语义匹配纠偏。
      const scopedSchool = (entry: CatalogImage): '神山高校' | '宫益坂女子学园' | null => {
        const hay =
          `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')}`.toLowerCase()
        if (/神山高校|神山高中/.test(hay)) return '神山高校'
        if (/宫益坂女子学园|宫益坂女子高校|宮益坂|宫女/.test(hay)) return '宫益坂女子学园'
        return null
      }
      const contextHints = extractSemanticBgHints(
        [raw, contextHint.trim()].filter(Boolean).join(' ')
      )
      const exactSchool = scopedSchool(exactId)
      if (!contextHints.schoolHint || !exactSchool || exactSchool === contextHints.schoolHint) {
        return exactId
      }
    }

    const combinedQuery = [raw, contextHint.trim()].filter(Boolean).join(' ')
    const hints = extractSemanticBgHints(combinedQuery)
    const allowSolid = isExplicitDarkVoidContext(raw) || /纯色|黑屏|白屏|幕布/i.test(raw)
    const scenicPool = details.filter((detail) => {
      if (!allowSolid && isSolidOrCurtainBackground(detail)) return false
      if (!hints.wantIllustration && detail.category === '剧情插画') return false
      return true
    })
    const effectiveDetails = scenicPool.length > 0 ? scenicPool : details

    const timeHint = hints.timeHint
    const unitHint = inferUnitFromText(contextHint) ?? inferUnitFromText(raw)
    const stripped = stripImageTimeHint(raw).toLowerCase()
    const compactLower = compactText(raw)
    const compactStripped = compactText(stripImageTimeHint(raw))

    const timeRank = (entry: CatalogImage): number => {
      if (timeHint) {
        if (entry.timeOfDay === timeHint) return 0
        if (
          (timeHint === '夜晚' && entry.timeOfDay === '深夜') ||
          (timeHint === '深夜' && entry.timeOfDay === '夜晚')
        )
          return 1
        if (entry.timeOfDay === '通用') return 2
        return 3
      }
      if (!entry.timeOfDay || entry.timeOfDay === '白天') return 0
      if (entry.timeOfDay === '通用') return 1
      if (entry.timeOfDay === '黄昏') return 2
      return 3
    }

    // 用户明确写了某个 SEKAI 世界名（含「街头的sekai」「空白世界」「空无世界」）：
    // 只在 category=SEKAI世界 的标准同名背景里选，绝不落到挂错别名的现实店铺/衍生图。
    if (_depth === 0 && raw.replace(/\s+/g, '').length <= 30) {
      const sekaiTarget = canonicalSekaiBgName(raw)
      if (sekaiTarget) {
        const targetCompact = sekaiTarget.replace(/\s+/g, '')
        const sekais = effectiveDetails.filter(
          (d) => d.category === 'SEKAI世界' && d.name.replace(/\s+/g, '') === targetCompact
        )
        const baseSekais = sekais.filter((d) => !d.name.includes('#') && !d.name.includes('衍生'))
        const poolS = baseSekais.length > 0 ? baseSekais : sekais
        if (poolS.length > 0) {
          return [...poolS].sort(
            (a, b) => timeRank(a) - timeRank(b) || (a.id ?? a.file).localeCompare(b.id ?? b.file)
          )[0]
        }
      }
    }

    // 带团前缀/修饰语的混杂写法（如「VBS的livehouse」）：提取核心地点短语后精确匹配
    if (_depth === 0) {
      const phrase = extractCleanLocationPhrase(raw)
      if (phrase) {
        const viaPhrase = this.canonicalImageEntry(phrase, `${raw} ${contextHint}`, _depth + 1)
        if (viaPhrase) return viaPhrase
      }
    }

    const namedHit = pickNamedBackgroundHit(
      compactStripped.length >= 2 ? compactStripped : compactLower,
      effectiveDetails,
      timeHint,
      unitHint,
      hints.schoolHint
    )
    // 角色房间是硬线索（只有这个角色的房间才对），不再回落语义兜底。
    if (namedHit?.ownerRoom) return namedHit.entry

    const entryHasSchool = (entry: CatalogImage, school: string): boolean => {
      const target = school.toLowerCase()
      const hay =
        `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')}`.toLowerCase()
      return hay.includes(target)
    }
    const wrongSchool = (entry: CatalogImage): boolean => {
      const s = bgSchoolOf(entry)
      return Boolean(hints.schoolHint && s && s !== hints.schoolHint)
    }

    const bestSemanticMatch = (): {
      entry: CatalogImage
      matchedTokens: number
      score: number
    } | null => {
      const rawKeywords = extractQueryKeywords(stripped || raw)
      const searchTokens = [...new Set([...hints.tokens, ...rawKeywords])]
      if (hints.schoolHint) {
        const sTok = hints.schoolHint.toLowerCase()
        if (!searchTokens.includes(sTok)) searchTokens.push(sTok)
      }
      if (searchTokens.length === 0) return null

      // 已经是目录通用标签的词（教室 / 天台 / 舞台 …）靠标签命中就能分出学校与时段，
      // 这时再给「名字里带这个词」加权重会把音乐教室顶到神山高校教室前面。
      const genericTagTokens = new Set<string>()
      for (const entry of effectiveDetails) {
        for (const tag of entry.tags ?? []) genericTagTokens.add(tag.toLowerCase())
      }

      let best: { entry: CatalogImage; matchedTokens: number; score: number } | null = null
      for (const entry of effectiveDetails) {
        const nameLower = entry.name.toLowerCase()
        const compactName = nameLower.replace(/\s+/g, '')
        const aliasesLower = (entry.aliases ?? []).map((a) => a.toLowerCase())
        const tagsLower = (entry.tags ?? []).map((t) => t.toLowerCase())
        const catLower = (entry.category ?? '').toLowerCase()

        let matchedTokens = 0
        let score = 0
        for (const tok of searchTokens) {
          const compactTok = tok.replace(/\s+/g, '')
          if (!compactTok) continue
          if (compactName === compactTok) {
            score += 18
            matchedTokens += 1
          } else if (tagsLower.includes(tok) || tagsLower.includes(compactTok)) {
            score += 15
            matchedTokens += 1
          } else if (nameLower.includes(tok) || compactName.includes(compactTok)) {
            score += 12
            matchedTokens += 1
            // 名字本身就是这个地点（「家庭餐厅」对「餐厅」）：比别名/分类里顺带出现的
            // 「咖啡餐厅」「商业与餐饮」更贴合，但不得压过精确标签命中。
            if (
              !genericTagTokens.has(tok) &&
              !genericTagTokens.has(compactTok) &&
              compactName.length <= compactTok.length + 4
            ) {
              score += 2
            }
          } else if (
            aliasesLower.some((a) => a.includes(tok) || a.replace(/\s+/g, '').includes(compactTok))
          ) {
            score += 11
            matchedTokens += 1
          } else if (catLower && catLower === tok) {
            score += 4
            matchedTokens += 1
          }
        }
        if (matchedTokens === 0) continue

        if (hints.schoolHint && entryHasSchool(entry, hints.schoolHint)) {
          score += 12
        }
        if (wrongSchool(entry)) {
          score -= 48
        }
        if (unitHint && entryMatchesUnit(entry, unitHint)) {
          score += 10
        }
        if (!hints.wantSekai && entry.category === 'SEKAI世界') {
          score -= 22
        } else if (
          hints.wantSekai &&
          entry.category &&
          entry.category !== 'SEKAI世界' &&
          entry.category !== '特效与纯色'
        ) {
          score -= 30
        }
        if (!hints.wantCall && entry.category === '线上通话') {
          score -= 22
        }
        const tr = timeRank(entry)
        if (tr === 0) score += 10
        else if (tr === 1) score += 5
        else if (tr >= 3) score -= 12

        if (hints.indoorHint && entry.indoor) {
          score += entry.indoor === hints.indoorHint ? 5 : -3
        }
        if (!entry.name.includes('#') && !entry.name.includes('衍生场景')) {
          score += 4
        }
        const entryStem = (entry.id ?? entry.file.split('/').pop() ?? '')
          .replace(/\.[^.]+$/, '')
          .toLowerCase()
        const prefIdx = PREFERRED_DAYTIME_DEFAULT_BG_IDS.indexOf(entryStem)
        if (prefIdx >= 0) score += 4 - Math.min(3, prefIdx)
        if (entry.source === 'local') score += 2

        if (
          !best ||
          score > best.score ||
          (score === best.score &&
            (entry.id ?? entry.file).localeCompare(best.entry.id ?? best.entry.file) < 0)
        ) {
          best = { entry, matchedTokens, score }
        }
      }
      return best
    }

    // 目录里的完整背景名直接出现在剧情句里：先按名字命中，但保留「名字只登记了
    // 夜晚版本时改用同地点白天语义命中」的既有兜底（神山高校教室 → 三年一班）。
    if (namedHit) {
      if (timeRank(namedHit.entry) >= 3) {
        const semanticAlt = bestSemanticMatch()
        if (
          semanticAlt &&
          sameLocationKind(semanticAlt.entry, namedHit.entry) &&
          timeRank(semanticAlt.entry) <= 1 &&
          semanticAlt.matchedTokens >= Math.min(2, Math.max(1, hints.tokens.length))
        ) {
          return semanticAlt.entry
        }
      }
      return namedHit.entry
    }

    const exactNames = effectiveDetails.filter((detail) => {
      const nameLower = detail.name.toLowerCase()
      const compactName = nameLower.replace(/\s+/g, '')
      const candidates = [
        nameLower,
        detail.timeOfDay ? `${detail.name}·${detail.timeOfDay}`.toLowerCase() : '',
        detail.timeOfDay ? `${detail.name}（${detail.timeOfDay}）`.toLowerCase() : '',
        detail.timeOfDay ? `${detail.name} ${detail.timeOfDay}`.toLowerCase() : '',
        ...(detail.aliases ?? []).map((a) => a.toLowerCase())
      ].filter(Boolean)
      return (
        candidates.includes(lower) ||
        (compactLower.length >= 2 && compactName === compactLower) ||
        (stripped.length > 0 &&
          (nameLower === stripped ||
            (compactStripped.length >= 2 && compactName === compactStripped) ||
            (detail.aliases ?? []).some(
              (a) =>
                a.toLowerCase() === stripped ||
                (compactStripped.length >= 2 &&
                  a.toLowerCase().replace(/\s+/g, '') === compactStripped)
            )))
      )
    })
    if (exactNames.length > 0) {
      const sortedExact = exactNames.sort(
        (a, b) =>
          Number(Boolean(unitHint && !entryMatchesUnit(a, unitHint))) -
            Number(Boolean(unitHint && !entryMatchesUnit(b, unitHint))) ||
          timeRank(a) - timeRank(b) ||
          (a.id ?? a.file).localeCompare(b.id ?? b.file)
      )
      const topExact = sortedExact[0]
      // 若精确名称只命中了时段明显不符的条目（如「神山高校 教室」仅登记了夜晚 bg_a000304，而场景需要白天/默认白天），
      // 优先采用同地点的白天语义命中（如 bg_a000301 神山高校 三年一班）。
      if (timeRank(topExact) >= 3) {
        const semanticAlt = bestSemanticMatch()
        if (
          semanticAlt &&
          sameLocationKind(semanticAlt.entry, topExact) &&
          timeRank(semanticAlt.entry) <= 1 &&
          semanticAlt.matchedTokens >= Math.min(2, Math.max(1, hints.tokens.length))
        ) {
          return semanticAlt.entry
        }
      }
      return topExact
    }

    const fuzzyQuery = stripped || lower
    const compactFuzzy = fuzzyQuery.replace(/\s+/g, '')
    const nameHitRank = (detail: CatalogImage): number => {
      const nameLower = detail.name.toLowerCase()
      const compactName = nameLower.replace(/\s+/g, '')
      if (
        nameLower.includes(fuzzyQuery) ||
        (compactFuzzy.length >= 2 && compactName.includes(compactFuzzy))
      )
        return 0
      if (
        (detail.aliases ?? []).some(
          (alias) =>
            alias.toLowerCase().includes(fuzzyQuery) ||
            (compactFuzzy.length >= 2 &&
              alias.toLowerCase().replace(/\s+/g, '').includes(compactFuzzy))
        )
      )
        return 1
      return 2
    }
    const genericSchoolQuery =
      /^(?:学校|校园|校内)?(?:走廊|楼道|教室|旧仓库|仓库|天台|操场|中庭|校门)$/.test(stripped)
    const byName = effectiveDetails
      .filter((detail) => {
        const nameLower = detail.name.toLowerCase()
        const compactName = nameLower.replace(/\s+/g, '')
        return (
          nameLower.includes(fuzzyQuery) ||
          (compactFuzzy.length >= 2 && compactName.includes(compactFuzzy)) ||
          (detail.aliases ?? []).some(
            (alias) =>
              alias.toLowerCase().includes(fuzzyQuery) ||
              (compactFuzzy.length >= 2 &&
                alias.toLowerCase().replace(/\s+/g, '').includes(compactFuzzy))
          ) ||
          (detail.tags ?? []).some((tag) => tag.toLowerCase() === fuzzyQuery)
        )
      })
      .sort(
        (a, b) =>
          Number(wrongSchool(a)) - Number(wrongSchool(b)) ||
          Number(!hints.wantSekai && a.category === 'SEKAI世界') -
            Number(!hints.wantSekai && b.category === 'SEKAI世界') ||
          Number(hints.wantSekai && a.category !== 'SEKAI世界' && a.category !== '特效与纯色') -
            Number(hints.wantSekai && b.category !== 'SEKAI世界' && b.category !== '特效与纯色') ||
          Number(!hints.wantCall && a.category === '线上通话') -
            Number(!hints.wantCall && b.category === '线上通话') ||
          Number(genericSchoolQuery && a.category !== '校园') -
            Number(genericSchoolQuery && b.category !== '校园') ||
          // 校园人物场景优先命中所属学校（泛词「走廊」不能因为电视台走廊名字里也带「走廊」就抢赢校舍）。
          Number(Boolean(hints.schoolHint && !entryHasSchool(a, hints.schoolHint))) -
            Number(Boolean(hints.schoolHint && !entryHasSchool(b, hints.schoolHint))) ||
          // 同团角色场景优先命中带本团标签的舞台/后台/练习室背景。
          Number(Boolean(unitHint && !entryMatchesUnit(a, unitHint))) -
            Number(Boolean(unitHint && !entryMatchesUnit(b, unitHint))) ||
          // 名字命中优先于别名命中：泛词「餐厅」不该因为某条别名里带「咖啡餐厅」就配到纽约小巷。
          nameHitRank(a) - nameHitRank(b) ||
          timeRank(a) - timeRank(b) ||
          Number(Boolean(hints.indoorHint && a.indoor && a.indoor !== hints.indoorHint)) -
            Number(Boolean(hints.indoorHint && b.indoor && b.indoor !== hints.indoorHint)) ||
          Number(a.name.includes('#') || a.name.includes('衍生场景')) -
            Number(b.name.includes('#') || b.name.includes('衍生场景')) ||
          a.name.length - b.name.length ||
          (a.id ?? a.file).localeCompare(b.id ?? b.file)
      )
    if (byName.length > 0) {
      const topName = byName[0]
      if (timeRank(topName) >= 3) {
        const semanticAlt = bestSemanticMatch()
        if (
          semanticAlt &&
          sameLocationKind(semanticAlt.entry, topName) &&
          timeRank(semanticAlt.entry) <= 1 &&
          semanticAlt.matchedTokens >= Math.min(2, Math.max(1, hints.tokens.length))
        ) {
          return semanticAlt.entry
        }
      }
      // 校园人物场景里泛词「仓库」只靠别名命中江户影视村时，优先改用同校舍/室内语义命中。
      if (hints.schoolHint && !entryHasSchool(topName, hints.schoolHint)) {
        const semanticAlt = bestSemanticMatch()
        if (semanticAlt && entryHasSchool(semanticAlt.entry, hints.schoolHint)) {
          return semanticAlt.entry
        }
      }
      return topName
    }

    const semantic = bestSemanticMatch()
    if (semantic && semantic.matchedTokens > 0 && semantic.score > 0) {
      return semantic.entry
    }

    const byFile = effectiveDetails.filter(
      (detail) =>
        detail.file.toLowerCase().includes(lower) || lower.includes(detail.file.toLowerCase())
    )
    return byFile.length === 1 ? byFile[0] : null
  }

  canonicalImage(value: unknown, contextHint = ''): string | null {
    return this.canonicalImageEntry(value, contextHint)?.file ?? null
  }

  /**
   * 用户提示词里明确点名的背景：`背景：咖啡厅` / `场景：天台` / `地点：教室`，
   * 或直接写出目录里的完整背景名。命中时返回登记文件，生成端据此锁定背景，
   * 不再让模型改成别的场景。
   *
   * 只有「一个明确地点」才锁：用户写了多个不同地点（先…然后…）时返回 null，
   * 交给分幕规划逐幕选背景，避免把多场景剧情硬锁成一张图。
   */
  explicitBackgroundLock(text: string): string | null {
    const raw = String(text ?? '').trim()
    if (!raw) return null
    const compactRaw = raw.replace(/\s+/g, '')

    // 多场景 / 时间跨度跳切提示词不应硬锁成单张背景
    if (
      /先.{1,16}(?:再|然后|接着|随后)去|第二天|次日|隔天|后来(?:又|去|来到)|最后一起到/.test(
        compactRaw
      )
    ) {
      return null
    }

    const usable = (entry: CatalogImage | null): CatalogImage | null =>
      entry && !isSolidOrCurtainBackground(entry) ? entry : null

    // 单 SEKAI 世界名提示词（含「ln全员在教室的世界」「空白世界」）：直接锁定官方同名主 SEKAI 背景，
    // 不被「教室「世界」 天台」之类同前缀衍生名触发「多地点」拒锁。
    const clauses = raw.split(/[，。；,;\n]/)
    const sekaiTargets = new Set<string>()
    for (const cl of clauses) {
      const t = canonicalSekaiBgName(cl)
      if (t) sekaiTargets.add(t)
    }
    if (sekaiTargets.size === 1 && clauses.length <= 2) {
      const target = [...sekaiTargets][0]
      const targetCompact = target.replace(/\s+/g, '')
      const allSekai = this.imageDetailsList().filter(
        (d) => d.category === 'SEKAI世界' && d.name.replace(/\s+/g, '') === targetCompact
      )
      const cleanMain = allSekai.filter(
        (d) => !d.name.includes('#') && !d.name.includes('衍生') && !d.name.includes(' ')
      )
      const pool = cleanMain.length > 0 ? cleanMain : allSekai
      if (pool.length > 0) {
        const timeHint = extractQueryTimeHint(raw)
        const rankT = (e: CatalogImage): number => {
          if (!timeHint)
            return e.timeOfDay === '通用'
              ? 0
              : e.timeOfDay === '深夜' || e.timeOfDay === '夜晚'
                ? 1
                : 2
          return e.timeOfDay === timeHint ? 0 : 2
        }
        return [...pool].sort((a, b) => rankT(a) - rankT(b) || a.file.localeCompare(b.file))[0].file
      }
    }

    const rawHints = extractSemanticBgHints(raw)
    const lockTimeRank = (entry: CatalogImage, timeHint: string | null): number => {
      if (timeHint) {
        if (entry.timeOfDay === timeHint) return 0
        if (
          (timeHint === '夜晚' && entry.timeOfDay === '深夜') ||
          (timeHint === '深夜' && entry.timeOfDay === '夜晚')
        )
          return 1
        if (entry.timeOfDay === '通用') return 2
        return 3
      }
      if (!entry.timeOfDay || entry.timeOfDay === '白天') return 0
      if (entry.timeOfDay === '通用') return 1
      if (entry.timeOfDay === '黄昏') return 2
      if (entry.timeOfDay === '夜晚') return 3
      return 4
    }

    // 1) 显式标签/指令优先：背景：/场景：/地点：/要求背景是.../设定背景为...
    const labelled: CatalogImage[] = []
    const cleanLabelSlice = (slice: string): string =>
      slice
        .replace(/（[^）]*(?:引用|图片|如图|这个)[^）]*）/g, '')
        .replace(/\([^)]*(?:引用|图片|如图|这个)[^)]*\)/g, '')
        .trim()
        .replace(/(?:的场景|场景|的画面|画面|里面|里|中)+$/, '')
        .replace(/^(?:在|的)+/, '')
        .trim()
    const labelRe =
      /(?:要求|设定)?(?:背景|场景|地点|场所|舞台背景)(?:\s*[:：]|\s*(?:也是|还是|同样是|同样为|是|为|用|选(?:用|择)?|定在|设在))\s*([^\n，。；;！？!?）)]{2,40})/g
    for (const match of raw.matchAll(labelRe)) {
      const cleaned = cleanLabelSlice(match[1] ?? '')
      if (!cleaned) continue
      const sliceTimeHint = extractQueryTimeHint(cleaned) ?? rawHints.timeHint
      const queryWithTime =
        sliceTimeHint && !extractQueryTimeHint(cleaned) ? `${sliceTimeHint} ${cleaned}` : cleaned
      const entry = usable(this.canonicalImageEntry(queryWithTime, raw))
      if (entry && !labelled.some((item) => item.file === entry.file)) labelled.push(entry)
    }
    // 1b) 无连接词的简短背景指令（如「背景神高天台」）：仅在精确/别名/SEKAI 名命中时采纳，避免「背景故事」误锁
    const bareBgRe = /背景\s*(?!故事|设定|音乐|配乐)([^\s，。；;！？!?\n：:]{2,20})/g
    for (const match of raw.matchAll(bareBgRe)) {
      const cleaned = cleanLabelSlice(match[1] ?? '')
      if (!cleaned || !/^(?:背景)/.test(match[0])) continue
      // 已由 labelRe 覆盖的「背景：/背景是…」跳过
      const afterWord = match[0].slice(2)
      if (/^(?:[:：]|是|在|为|用)/.test(afterWord)) continue
      const entry = usable(this.canonicalImageEntry(cleaned, raw))
      if (!entry) continue
      const hayCompact = compactText(cleaned)
      const names = [entry.name, ...(entry.aliases ?? [])]
      const directHit =
        names.some((n) => {
          const c = compactText(String(n))
          return c.length >= 2 && hayCompact.includes(c)
        }) || Boolean(canonicalSekaiBgName(cleaned))
      if (directHit && !labelled.some((item) => item.file === entry.file)) labelled.push(entry)
    }
    if (labelled.length > 0) {
      const unique = [...new Set(labelled.map((item) => item.file))]
      return unique.length === 1 ? unique[0] : null
    }

    // 2) 目录里的完整名字 / 别名直接出现（至少 3 个字，避免「教室」这种泛词误锁）
    const genericNameRe =
      /^(?:神山高校|神山高中|宫益坂女子学园|宮益坂女子学園|宫益坂女子高校|学校|校园|教室|街道|房间|菲尼克斯奇幻乐园)$/
    const compactRawNoDe = compactNoDe(raw)
    const direct: Array<{ entry: CatalogImage; hitLength: number }> = []
    for (const detail of this.imageDetailsList()) {
      if (isSolidOrCurtainBackground(detail)) continue
      const names = [detail.name, ...(detail.aliases ?? [])]
        .map((name) => String(name ?? '').replace(/\s+/g, ''))
        .filter((name) => name.length >= 3 && !genericNameRe.test(name))
      for (const name of names) {
        const nameNoDe = compactNoDe(name)
        if (
          compactRaw.includes(name) ||
          (nameNoDe.length >= 3 && compactRawNoDe.includes(nameNoDe))
        ) {
          direct.push({ entry: detail, hitLength: name.length })
          break
        }
      }
    }
    if (direct.length > 0) {
      const timeHint = rawHints.timeHint
      direct.sort(
        (a, b) =>
          b.hitLength - a.hitLength ||
          lockTimeRank(a.entry, timeHint) - lockTimeRank(b.entry, timeHint) ||
          a.entry.file.localeCompare(b.entry.file)
      )
      const baseName = (entry: CatalogImage): string => entry.name.replace(/\s+/g, '')
      const uniqueBases = new Set(direct.map((item) => baseName(item.entry)))
      // 多个不同地点：用户可能在描述换场，不锁
      if (uniqueBases.size > 1) return null
      return direct[0].entry.file
    }

    // 3) 只写了单一场所的明确地点框（如「在日落的神高学校门口」「在天马司夜晚的房间里」）：
    //    不把「喝咖啡」「吃松饼」「在房间打游戏」等日常动作误当成硬锁。
    const strongPlaces = new Set([
      '教室',
      '空教室',
      '音乐教室',
      '天台',
      '走廊',
      '操场',
      '中庭',
      '校门',
      '校门口',
      '学校门口',
      '医院',
      '排练室',
      '游乐园',
      '奇幻乐园',
      '摩天轮',
      '涩谷',
      '街道',
      '公园',
      '车站',
      '海边',
      '无人世界',
      '无人的世界',
      '空白世界',
      '空无世界',
      '空无一人的世界',
      '教室世界',
      '舞台世界',
      '街头世界',
      '奇幻世界'
    ])
    const compactNoDeAll = compactRaw.replace(/的/g, '')
    const places = new Set(
      [...strongPlaces].filter(
        (token) =>
          compactRaw.includes(token.replace(/\s+/g, '')) ||
          compactNoDeAll.includes(token.replace(/\s+/g, ''))
      )
    )
    if (places.size === 0) return null
    // 多事件/长剧情提示词里出现的地名（如「臭晕进了医院」）是剧情目的地而非整场唯一背景：
    // 只在短小的单场景提示词里才把 strongPlaces 当作整场硬锁，否则交给分幕规划逐幕选背景。
    const multiBeat =
      /然后|接着|随后|之后|后来|第二天|次日|隔天|最后|结果|突然|进了|送到|回到|先去|再去|又去/.test(
        compactRaw
      ) || compactRaw.length > 90
    if (multiBeat) return null
    // 消除包含子串重叠（如「校门口」包含「校门」，「空教室」包含「教室」，「学校门口」包含「校门口」）；
    // 同义 SEKAI 叫法（如 空无世界 / 无人世界）归并成同一地点
    const placeKey = (p: string): string => canonicalSekaiBgName(p) ?? p
    const placeKeys = new Set([...places].map(placeKey))
    const topPlaces = [...places].filter(
      (p) => ![...places].some((other) => other.length > p.length && other.includes(p))
    )
    if (topPlaces.length !== 1 && placeKeys.size !== 1) return null
    const solePlace = [...topPlaces].sort((a, b) => b.length - a.length)[0] ?? [...places][0]

    // 泛词「房间/卧室」只有在同时点明了具体归属人（如「司的房间」）时才硬锁；
    // 否则「在房间打游戏」交由分幕场景自然选角主房间，避免强行锁到无关角色卧室。
    if (solePlace === '房间' || solePlace === '卧室') {
      const named = pickNamedBackgroundHit(compactRaw, this.imageDetailsList(), rawHints.timeHint)
      return named?.ownerRoom ? (usable(named.entry)?.file ?? null) : null
    }

    // 若唯一地点是 SEKAI 世界名（含「教室的世界」「空白世界」），直接锁到官方同名 SEKAI 背景
    if (canonicalSekaiBgName(solePlace)) {
      return usable(this.canonicalImageEntry(solePlace, raw))?.file ?? null
    }
    // 保留完整上下文（含学校、考试、国中、时段语义），让语义打分与学校过滤共同决定最贴合的背景
    return (
      usable(this.canonicalImageEntry(raw))?.file ??
      usable(this.canonicalImageEntry(solePlace, raw))?.file ??
      null
    )
  }

  /**
   * 提取用户在提示词里逐处写明的背景指令（如「要求背景是WEEKEND GARAGE」「要求背景是街头的sekai」），
   * 保留原文出现顺序供多场景逐幕对应；返回空数组表示用户没有逐处点背景。
   */
  explicitBackgroundDirectives(
    text: string
  ): Array<{ label: string; entry: CatalogImage; index: number }> {
    const raw = String(text ?? '').trim()
    if (!raw) return []
    const out: Array<{ label: string; entry: CatalogImage; index: number }> = []
    const seenFiles = new Set<string>()
    const labelRe =
      /(?:要求|设定)?(?:背景|场景|地点|舞台背景)(?:\s*[:：]|\s*(?:也是|还是|同样是|同样为|是|为|用|选(?:用|择)?|定在|设在))\s*([^\n，。；;！？!?）)]{2,40})/g
    for (const match of raw.matchAll(labelRe)) {
      const cleaned = (match[1] ?? '')
        .replace(/（[^）]*(?:引用|图片|如图|这个)[^）]*）/g, '')
        .trim()
        .replace(/(?:的场景|场景|的画面|画面|里面|里|中)+$/, '')
        .replace(/^(?:在|的)+/, '')
        .trim()
      if (!cleaned) continue
      const entry = this.canonicalImageEntry(cleaned, raw)
      if (!entry || isSolidOrCurtainBackground(entry) || entry.category === '剧情插画') continue
      if (seenFiles.has(entry.file)) continue
      seenFiles.add(entry.file)
      out.push({ label: cleaned, entry, index: match.index ?? 0 })
    }
    return out
  }

  /**
   * 语义兜底背景：按场景上下文（地点/考场/时段/出场角色所属学校等）挑选最贴合的非纯色场景图；
   * 永远排除纯黑/纯色转场幕布（如 bg_a000000）与剧情插画，未命中时回落至安全的日常默认背景。
   */
  pickScenicFallbackImage(contextHint = ''): string {
    const trimmed = contextHint.trim()
    if (trimmed) {
      const hints = extractSemanticBgHints(trimmed)
      const direct = this.canonicalImageEntry(trimmed)
      if (
        direct &&
        !isSolidOrCurtainBackground(direct) &&
        (hints.wantIllustration || direct.category !== '剧情插画') &&
        (hints.wantCall || direct.category !== '线上通话')
      ) {
        return direct.file
      }

      const scenicPool = this.imageDetailsList().filter((detail) => {
        if (isSolidOrCurtainBackground(detail)) return false
        if (!hints.wantIllustration && detail.category === '剧情插画') return false
        if (!hints.wantCall && detail.category === '线上通话') return false
        if (detail.source === 'cloud' && (!detail.name || detail.name === detail.id)) return false
        return true
      })
      const keywords = [...new Set([...hints.tokens, ...extractQueryKeywords(trimmed)])]
      if (scenicPool.length > 0 && (keywords.length > 0 || hints.schoolHint)) {
        let best: { entry: CatalogImage; score: number; matched: number } | null = null
        for (const entry of scenicPool) {
          const hay =
            `${entry.name} ${(entry.aliases ?? []).join(' ')} ${(entry.tags ?? []).join(' ')} ${entry.category ?? ''}`.toLowerCase()
          let matched = 0
          let score = entry.source === 'local' ? 4 : 0
          for (const kw of keywords) {
            if (entry.name.toLowerCase().includes(kw)) {
              score += 12
              matched += 1
            } else if ((entry.tags ?? []).some((t) => t.toLowerCase() === kw)) {
              score += 14
              matched += 1
            } else if (hay.includes(kw)) {
              score += 6
              matched += 1
            }
          }
          if (hints.schoolHint && hay.includes(hints.schoolHint.toLowerCase())) {
            score += 12
            matched += 1
          }
          if (matched === 0) continue
          if (!hints.wantSekai && entry.category === 'SEKAI世界') score -= 22
          if (hints.timeHint && entry.timeOfDay) {
            if (entry.timeOfDay === hints.timeHint) score += 8
            else if (
              (hints.timeHint === '夜晚' && entry.timeOfDay === '深夜') ||
              (hints.timeHint === '深夜' && entry.timeOfDay === '夜晚')
            ) {
              score += 4
            } else if (entry.timeOfDay !== '通用') {
              score -= 8
            }
          } else if (!hints.timeHint && entry.timeOfDay) {
            if (entry.timeOfDay === '白天') score += 6
            else if (entry.timeOfDay === '夜晚' || entry.timeOfDay === '深夜') score -= 6
          }
          if (hints.indoorHint && entry.indoor) {
            score += entry.indoor === hints.indoorHint ? 5 : -3
          }
          if (!entry.name.includes('#') && !entry.name.includes('衍生场景')) score += 4
          const entryStem = (entry.id ?? entry.file.split('/').pop() ?? '')
            .replace(/\.[^.]+$/, '')
            .toLowerCase()
          const prefIdx = PREFERRED_DAYTIME_DEFAULT_BG_IDS.indexOf(entryStem)
          if (prefIdx >= 0) score += 4 - Math.min(3, prefIdx)

          if (
            !best ||
            score > best.score ||
            (score === best.score &&
              (entry.id ?? entry.file).localeCompare(best.entry.id ?? best.entry.file) < 0)
          ) {
            best = { entry, score, matched }
          }
        }
        if (best && best.score > 0) return best.entry.file
      }
    }
    return this.defaultImage()
  }

  /**
   * 默认兜底背景：严禁返回 bg_a000000 等纯黑/纯色转场幕布（云端字母序第 0 项即 bg_a000000），
   * 优先选择本地非纯色场景图，其次选择白天常规校园/街景背景。
   */
  defaultImage(): string {
    const details = this.imageDetailsList()
    const scenic = details.filter(
      (detail) =>
        !isSolidOrCurtainBackground(detail) &&
        detail.category !== '剧情插画' &&
        detail.category !== '线上通话' &&
        (detail.source !== 'cloud' || Boolean(detail.name && detail.name !== detail.id))
    )
    const localScenic = scenic.find((detail) => detail.source !== 'cloud')
    if (localScenic) return localScenic.file

    if (scenic.length > 0) {
      for (const preferredId of PREFERRED_DAYTIME_DEFAULT_BG_IDS) {
        const hit = scenic.find((detail) => {
          const stem = (detail.id ?? detail.file.split('/').pop() ?? '')
            .replace(/\.[^.]+$/, '')
            .toLowerCase()
          return stem === preferredId
        })
        if (hit) return hit.file
      }
      const everydayDaytime = scenic.find(
        (detail) =>
          detail.timeOfDay === '白天' &&
          EVERYDAY_SCENIC_CATEGORIES.has(detail.category ?? '') &&
          !detail.name.includes('#') &&
          !detail.name.includes('衍生场景')
      )
      if (everydayDaytime) return everydayDaytime.file

      const anyDaytime = scenic.find((detail) => !detail.timeOfDay || detail.timeOfDay === '白天')
      if (anyDaytime) return anyDaytime.file
      return scenic[0].file
    }

    const anyNonSolid = details.find((detail) => !isSolidOrCurtainBackground(detail))
    if (anyNonSolid) return anyNonSolid.file

    const anyNonSolidRaw = this.images.find((file) => !isSolidOrCurtainBackground(file))
    if (anyNonSolidRaw) return anyNonSolidRaw

    return details[0]?.file ?? this.images[0] ?? ''
  }

  validImages(): Set<string> {
    const files = new Set(this.images)
    for (const detail of this.imageDetails) files.add(detail.file)
    return files
  }

  validMotions(modelId: number): Set<string> {
    return new Set(this.modelById(modelId)?.motions ?? [])
  }

  validFacials(modelId: number): Set<string> {
    return new Set(this.modelById(modelId)?.facials ?? [])
  }

  defaultMotion(modelId: number): string {
    const model = this.modelById(modelId)
    return model?.defaultMotion || 'w-normal-default01'
  }

  defaultFacial(modelId: number): string {
    const model = this.modelById(modelId)
    return model?.defaultFacial || 'face_smile_01'
  }

  /** 不带明显笑意的默认中性表情，供严肃/负向情绪兜底。 */
  neutralFacial(modelId: number): string {
    const model = this.modelById(modelId)
    const facials = model ? this.promptFacials(model) : []
    return pickNeutralFacial(facials, model?.defaultFacial, model?.path)
  }

  animationChoices(modelId: number, field: 'motion' | 'facial'): Set<string> {
    return field === 'motion' ? this.validMotions(modelId) : this.validFacials(modelId)
  }

  /**
   * 把 AI 写的动作/表情名尽量修正成目录里的完整名；修不了返回 null。
   * 顺序：精确 → 忽略大小写 → 忽略空白 → 唯一尾号归一 → 唯一前缀。
   */
  canonicalAnimation(modelId: number, field: 'motion' | 'facial', value: unknown): string | null {
    if (typeof value !== 'string') return null
    const raw = value.trim()
    if (!raw) return null
    const names = this.animationChoices(modelId, field)
    if (names.size === 0) return null
    if (names.has(raw)) return raw

    const uniqueHit = (key: (name: string) => string): string | null => {
      const counts = new Map<string, number>()
      for (const name of names) {
        const k = key(name)
        counts.set(k, (counts.get(k) ?? 0) + 1)
      }
      const hit = [...[...names].sort()].find(
        (name) => counts.get(key(name)) === 1 && key(name) === key(raw)
      )
      return hit ?? null
    }

    const lower = uniqueHit((name) => name.toLowerCase())
    if (lower) return lower
    const noSpace = uniqueHit((name) => name.replace(/\s+/g, '').toLowerCase())
    if (noSpace) return noSpace
    // face smile 01 / face-smile-01 → face_smile_01；只接受唯一命中
    const compact = uniqueHit((name) => name.replace(/[\s_-]+/g, '').toLowerCase())
    if (compact) return compact

    const stripNumber = (name: string): string => name.replace(/\d+$/, '').toLowerCase()
    const stem = stripNumber(raw)
    const stemHits = [...names].sort().filter((name) => stripNumber(name) === stem)
    if (stemHits.length === 1) return stemHits[0]

    const prefixHits = [...names]
      .sort()
      .filter((name) => name.toLowerCase().startsWith(raw.toLowerCase()))
    if (prefixHits.length === 1) return prefixHits[0]
    return null
  }

  private promptScopeModels(): CatalogModel[] {
    if (this.models.length > 35) return this.primaryModels()
    const charsWithFront = new Set(
      this.models
        .filter((m) => !isBackViewModel(m))
        .map((m) =>
          typeof m.characterId === 'number'
            ? `char:${m.characterId}`
            : `name:${m.name.toLowerCase()}`
        )
    )
    return this.models.filter((m) => {
      if (!isBackViewModel(m)) return true
      const key =
        typeof m.characterId === 'number' ? `char:${m.characterId}` : `name:${m.name.toLowerCase()}`
      return !charsWithFront.has(key)
    })
  }

  modelTable(): string {
    return this.promptScopeModels()
      .map((model) => {
        const backTag = isBackViewModel(model) ? '[背面视角]' : ''
        const outfitNote = model.outfitLabel
          ? ` [${model.outfitLabel}${backTag ? '·背面视角' : ''}]`
          : backTag
            ? ` ${backTag}`
            : ''
        return `- ${this.shortName(model)}${outfitNote} → modelId=${model.id}, model路径=${model.path}`
      })
      .join('\n')
  }

  idMapping(): string {
    return this.promptScopeModels()
      .map((model) => `${this.shortName(model)}=${model.id}`)
      .join(', ')
  }

  promptMotions(model: CatalogModel, limit = MOTION_PROMPT_LIMIT): string[] {
    const filtered = (model.motions ?? []).filter(
      (name) => !isSpecialOrStandingMotion(name) || motionKind(name) === 'default'
    )
    const source = filtered.length > 0 ? filtered : (model.motions ?? [])
    return curateNames(source, motionKind, MOTION_PROMPT_KINDS, limit, model.defaultMotion ?? '')
  }

  promptFacials(model: CatalogModel): string[] {
    return curateNames(
      model.facials ?? [],
      facialKind,
      FACIAL_PROMPT_KINDS,
      FACIAL_PROMPT_LIMIT,
      model.defaultFacial ?? ''
    )
  }

  /** 示例/入场兜底动作：优先语义明确的小动作，绝不选 default 站姿或清场特殊动作。 */
  exampleMotion(modelId: number): string {
    const model = this.modelById(modelId) ?? this.defaultModel()
    if (!model) return ''
    const names = this.promptMotions(model)
    for (const kind of ['nod', 'tilthead', 'glad']) {
      for (const name of names) {
        if (motionKind(name) === kind && !isSpecialOrStandingMotion(name)) return name
      }
    }
    return names.find((name) => !isSpecialOrStandingMotion(name)) ?? this.defaultMotion(modelId)
  }

  /** 示例表情：优先温和微笑或自然神情，避免开场全员死板挂着面无表情的 face_normal_01。 */
  exampleFacial(modelId: number): string {
    const model = this.modelById(modelId) ?? this.defaultModel()
    if (!model) return ''
    const names = this.promptFacials(model)
    for (const kind of ['face_smile', 'face_smallmouth', 'face_normal']) {
      for (const name of names) {
        if (facialKind(name) === kind) return name
      }
    }
    return names[0] ?? this.defaultFacial(modelId)
  }

  motionList(): string {
    return this.promptScopeModels()
      .map((model) => {
        const names = this.promptMotions(model)
        return `${this.shortName(model)}(${model.id})：${names.length ? names.join('，') : '（目录暂未提供）'}`
      })
      .join('\n')
  }

  facialList(): string {
    return this.promptScopeModels()
      .map((model) => {
        const names = this.promptFacials(model)
        return `${this.shortName(model)}(${model.id})：${names.length ? names.join('，') : '（目录暂未提供）'}`
      })
      .join('\n')
  }

  /** 带本地 motion3 参数/语义简注的表情清单，帮助模型分清苦笑/真笑/闭眼/阴暗表情。 */
  annotatedFacialList(modelIds?: number[]): string {
    const scope = modelIds?.length
      ? modelIds
          .map((id) => this.modelById(id))
          .filter((model): model is CatalogModel => Boolean(model))
      : this.promptScopeModels()
    return scope
      .map((model) => {
        const names = this.promptFacials(model)
        const annotated = names.map((name) => annotateFacialName(model.path, name))
        return `${this.shortName(model)}(${model.id})：${annotated.length ? annotated.join('，') : '（目录暂未提供）'}`
      })
      .join('\n')
  }

  /** 带剧情语义简注的身体动作清单，帮助模型按情境选出点头/叹气/前倾/害羞/思索等动作。 */
  annotatedMotionList(modelIds?: number[], limit = 44): string {
    const scope = modelIds?.length
      ? modelIds
          .map((id) => this.modelById(id))
          .filter((model): model is CatalogModel => Boolean(model))
      : this.promptScopeModels()
    return scope
      .map((model) => {
        const names = this.promptMotions(model, limit)
        const annotated = names.map((name) => annotateMotionName(model.path, name))
        return `${this.shortName(model)}(${model.id})：${annotated.length ? annotated.join('，') : '（目录暂未提供）'}`
      })
      .join('\n')
  }

  /** 按具体台词情绪、说话/倾听身份与历史动作，从全量目录推荐最贴合的表情与身体动作候选。 */
  recommendActingChoices(
    modelId: number,
    params: {
      content: string
      emotion?: string
      isListener?: boolean
      prevFacial?: string
      prevMotion?: string
      restrainedRole?: boolean
    }
  ): { mood: DramaticContextMood; facials: string[]; motions: string[] } {
    const model = this.modelById(modelId)
    if (!model) return { mood: 'neutral', facials: [], motions: [] }
    const profile = characterActingProfile(`${this.shortName(model)} ${model.path}`)
    const facials = model.facials?.length ? model.facials : this.promptFacials(model)
    const motions = model.motions?.length ? model.motions : this.promptMotions(model)
    return recommendActingForLine({
      facials,
      motions,
      modelPath: model.path,
      content: params.content,
      emotion: params.emotion,
      isListener: params.isListener,
      prevFacial: params.prevFacial,
      prevMotion: params.prevMotion,
      restrainedRole: params.restrainedRole ?? profile.restrained
    })
  }

  imageList(limit = 80, query = ''): string {
    const details = this.imagePromptChoices(limit, query)
    if (details.length === 0) return '（目录暂未提供背景）'
    return details.map((detail) => formatImagePromptLine(detail)).join('\n')
  }

  bgmList(limit = 40, query = ''): string {
    const details = this.bgmPromptChoices(limit, query)
    if (details.length === 0) return '（目录暂未提供带描述或官方曲名的 BGM）'
    return details.map((detail) => formatBgmPromptLine(detail)).join('\n')
  }

  private normalizeFallbackSeFile(file: string): string {
    if (!this.cloudOnly || !file) return file
    return file.toLowerCase().startsWith('cloud/') ? file : `cloud/${file}`
  }

  seDetailsList(): CatalogSe[] {
    if (this.seDetails.length > 0) {
      return this.seDetails.filter((detail) => !isBannedGenerationSe(detail.id ?? detail.file))
    }
    return CURATED_SCENARIO_SES.filter((cue) => !isBannedGenerationSe(cue.id)).map((cue) => ({
      file: this.normalizeFallbackSeFile(cue.file),
      id: cue.id,
      name: cue.id,
      category: cue.category,
      description: cue.description
    }))
  }

  canonicalSe(value: unknown): string | null {
    const raw = cleanPath(value)
    if (!raw || isBannedGenerationSe(raw)) return null
    const lower = raw.toLowerCase()
    const base = lower.split('/').pop() ?? lower
    const stem = base.replace(/\.[^.]+$/, '')

    for (const entry of this.seDetails) {
      const eFile = entry.file.toLowerCase()
      const eId = (entry.id ?? '').toLowerCase()
      const eStem = (eFile.split('/').pop() ?? eFile).replace(/\.[^.]+$/, '')
      if (eFile === lower || eId === lower || eId === stem || eStem === stem) {
        return entry.file
      }
    }
    const curated = resolveScenarioSe(raw)
    return curated ? this.normalizeFallbackSeFile(curated.file) : null
  }

  seList(query = '', limit = 30): string {
    if (this.seDetails.length === 0) {
      return this.seDetailsList()
        .slice(0, limit)
        .map((detail) => `- ${detail.file}（${detail.category ?? 'se'}）：${detail.description}`)
        .join('\n')
    }
    const keywords = extractQueryKeywords(query)
    const curatedIds = new Set(
      CURATED_SCENARIO_SES.filter((c) => !isBannedGenerationSe(c.id)).map((c) => c.id.toLowerCase())
    )
    const scored = this.seDetails
      .filter((detail) => !isBannedGenerationSe(detail.id ?? detail.file))
      .map((detail) => {
        const stem = (
          detail.id ??
          detail.file
            .split('/')
            .pop()
            ?.replace(/\.[^.]+$/, '') ??
          ''
        ).toLowerCase()
        const hay =
          `${detail.id ?? ''} ${detail.file} ${detail.category ?? ''} ${detail.description} ${(detail.tags ?? []).join(' ')}`.toLowerCase()
        let score = curatedIds.has(stem) ? 6 : 0
        for (const kw of keywords) {
          if (hay.includes(kw)) score += 12
        }
        if (/^(?:剧情环境与动作音效|本地音效)（/.test(detail.description ?? '')) {
          score -= 4
        }
        return { detail, score }
      })
      .sort((a, b) => b.score - a.score || a.detail.file.localeCompare(b.detail.file))

    return scored
      .slice(0, limit)
      .map(({ detail }) => `- ${detail.file}（${detail.category ?? 'se'}）：${detail.description}`)
      .join('\n')
  }

  /**
   * 角色档案。剧本只带核心段落；聊天保留完整人设（共情/交互协议对角色回复有用），
   * 但调用方已先做快速选角，池子里通常只有 1~2 人。
   * 支持 unit-aware `personaFor`、重写人设 11000 字完整对白段及云端 576+ 模型去重与场景服装优选。
   */
  characterPool(personas: PersonaEntry[], compact = true, sceneContext = ''): string {
    const scope = this.promptScopeModels()
    if (scope.length === 0) return '（资源目录为空，请检查渲染宿主）'
    const unitHint = inferUnitFromText(sceneContext)
    const entries = scope
      .map((model) => {
        const persona = personaFor(personas, model, {
          unitHint: unitHint ?? normalizeUnit(model.unit),
          contextText: sceneContext
        })
        const prompt = compact
          ? dialoguePersonaPrompt(persona, 11000, {
              participatingCast: scope.map((m) => m.name)
            })
          : (persona?.prompt?.trim() ?? '')
        const allOutfits = this.outfitsFor(model)
        const frontOutfits = allOutfits.filter((m) => !isBackViewModel(m))
        const poolOutfits = frontOutfits.length > 0 ? frontOutfits : allOutfits
        const preferredOutfit = sceneContext ? this.resolveOutfitVariant(model, sceneContext) : null
        const shownOutfits = preferredOutfit
          ? [preferredOutfit, ...poolOutfits.filter((m) => m.id !== preferredOutfit.id)]
          : poolOutfits
        const outfitSummary = shownOutfits
          .slice(0, 6)
          .map((m) => `${m.outfitLabel || m.outfitCategory || m.cloudId || m.id}=${m.id}`)
          .join('、')
        const outfitLine =
          shownOutfits.length > 1 ? `\n可选服装（直接写对应 modelId）：${outfitSummary}` : ''
        const actingNote = persona ? actingPersonaPrompt(persona, 800) : ''
        return `**${this.shortName(model)}** — modelId:${model.id}, model:${model.path}${outfitLine}\n${
          prompt || GENERIC_PROFILE
        }${!compact && actingNote ? '' : actingNote ? `\n【演技基调】${actingNote.split('\n').slice(0, 2).join(' ')}` : ''}`
      })
      .join('\n\n')
    const addressBook =
      scope.length >= 2 && scope.length <= 6
        ? extractPairwiseAddressBook(
            personas,
            scope.map((m) => this.shortName(m)),
            {
              ...(unitHint ? { unitHint } : {}),
              ...(sceneContext ? { contextText: sceneContext } : {})
            }
          )
        : []
    if (addressBook.length === 0) return entries
    const addrLines = addressBook
      .map((r) => `- ${r.from} → ${r.to}：「${r.zh}」${r.note ? `（${r.note}）` : ''}`)
      .join('\n')
    return `${entries}\n\n### 角色称呼规范（必须遵守）\n${addrLines}`
  }
}

const STORY_SYSTEM_PROMPT =
  '你是 Project SEKAI 风格视觉小说导演。只输出合法 JSON（仅含 models、images、snippets，可选 bgm），不要 markdown 或解释。写成约 3 分钟（约 28~36 句 Talk，按约 7 秒/句换算）的紧凑短戏，禁止超长剧情；对话多少按角色人设自行把握。所有入场/退场与切镜（包括单人 Center 思考模式切换）一律采用槽位原地渐变淡入淡出（from == to，offset=0，moveSpeed Normal），严禁使用 LeftOver/RightOver 或 Move 横向滑动；93% 台词 delay 为 0。'

const CHAT_SYSTEM_PROMPT =
  '你是 Project SEKAI 风格视觉小说角色扮演导演。只输出合法 JSON（仅含 models、images、snippets，可选 bgm），不要 markdown 或解释。对话多少按角色人设自行把握。表演克制：一句台词一个自然小动作，所有入场/退场一律采用槽位原地渐变淡入淡出（from == to，offset=0，moveSpeed Normal），严禁滑动入出场。'

/** 用当前目录里真实存在的模型/动作/背景生成一段可执行的示例。 */
export function buildActingExample(view: CatalogView): string {
  const models = view.models.slice(0, 2)
  if (models.length === 0) return '{}'
  const ids = models.map((model) => model.id)

  const stageMotion = (modelId: number): string => view.exampleMotion(modelId)

  const facialOnly = (modelId: number, at: number): Record<string, unknown> => ({
    at,
    modelId,
    facial: view.exampleFacial(modelId)
  })

  const paired = (modelId: number, at: number): Record<string, unknown> => ({
    at,
    modelId,
    motion: view.exampleMotion(modelId),
    facial: view.exampleFacial(modelId)
  })

  const talk = (
    modelId: number,
    content: string,
    actions: Array<Record<string, unknown>>,
    options: { delay?: number; closeWindowOnFinish?: boolean } = {}
  ): Record<string, unknown> => ({
    type: 'Talk',
    wait: true,
    progressBehavior: 'WaitFinished',
    delay: options.delay ?? 0,
    data: {
      speaker: view.shortName(view.modelById(modelId) ?? models[0]),
      content,
      modelId,
      ...(options.closeWindowOnFinish ? { closeWindowOnFinish: true } : {}),
      actions
    }
  })

  const snippets: Array<Record<string, unknown>> = [
    {
      type: 'ChangeLayoutMode',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { mode: 'Normal' }
    },
    {
      type: 'BlackOut',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { duration: 500 }
    },
    {
      type: 'ChangeBackgroundImage',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { imageId: 1 }
    },
    {
      type: 'BlackIn',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: { duration: 600 }
    },
    {
      type: 'PlaceInfo',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: { text: '放学后的教室' }
    }
  ]

  if (ids.length === 1) {
    const id = ids[0]
    snippets.push({
      type: 'LayoutAppear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: id,
        from: { side: 'Center', offset: 0 },
        to: { side: 'Center', offset: 0 },
        motion: stageMotion(id),
        facial: view.exampleFacial(id),
        facialFirst: true,
        moveSpeed: 'Normal'
      }
    })
    snippets.push(
      talk(id, '今天也想和你多聊一会儿。', [facialOnly(id, 0)], { closeWindowOnFinish: true })
    )
    snippets.push({
      type: 'LayoutClear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: id,
        from: { side: 'Center', offset: 0 },
        to: { side: 'Center', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
      }
    })
  } else {
    const [first, second] = ids
    snippets.push({
      type: 'LayoutAppear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: first,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
        motion: stageMotion(first),
        facial: view.exampleFacial(first),
        facialFirst: true,
        moveSpeed: 'Normal'
      }
    })
    snippets.push({
      type: 'LayoutAppear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: second,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 0 },
        motion: stageMotion(second),
        facial: view.exampleFacial(second),
        facialFirst: true,
        moveSpeed: 'Normal'
      }
    })
    snippets.push(talk(first, '今天也想和你多聊一会儿。', [facialOnly(first, 0)]))
    snippets.push(
      talk(second, '嗯，今天也请多指教。', [paired(second, 0)], { closeWindowOnFinish: true })
    )
    snippets.push({
      type: 'LayoutClear',
      wait: true,
      progressBehavior: 'WaitFinished',
      delay: 0,
      data: {
        modelId: first,
        from: { side: 'Left', offset: 0 },
        to: { side: 'Left', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
      }
    })
    snippets.push({
      type: 'LayoutClear',
      wait: false,
      progressBehavior: 'Now',
      delay: 0,
      data: {
        modelId: second,
        from: { side: 'Right', offset: 0 },
        to: { side: 'Right', offset: 0 },
        motion: '',
        facial: '',
        moveSpeed: 'Normal'
      }
    })
  }

  snippets.push({
    type: 'BlackOut',
    wait: true,
    progressBehavior: 'WaitFinished',
    delay: 0,
    data: { duration: 600 }
  })

  const exampleBgm = view.bgmPromptChoices()[0]?.file
  return JSON.stringify({
    models: models.map((model) => ({
      id: model.id,
      model: model.path,
      normal_scale: 2.1,
      small_scale: 1.8,
      anchor: 0.5
    })),
    images: [{ id: 1, image: view.defaultImage() }],
    ...(exampleBgm ? { bgm: [exampleBgm] } : {}),
    snippets
  })
}

// 提示词与 AstrBot 插件保持同一套实测规则；{占位符} 用单遍替换，避免人格文本注入。
const STORY_PROMPT = `# 视觉小说剧本生成

你是 Project SEKAI 风格视觉小说导演。根据场景写出一场约 {target_minutes} 分钟的短戏（按 PJSK 配音与停顿约 7 秒/句换算，每分钟约 9~12 句 Talk，如 3 分钟约 28~36 句、4~5 分钟约 38~48 句），凝练完整，不要写成超长剧情或连排重复独白。只输出合法 JSON（仅含 models、images、snippets 三个字段，可选顶层 bgm）。
对话多少、每句长短都按角色人设来：话多的角色就多说，话少的角色就少说。不规定条数和字数。一场只演完一件事或一个情绪转折就退场，禁止把整段人生、多条支线或连续多场戏塞进这一次。
表演克制、贴近原作：93% 的台词 delay 为 0，所有入场/退场及思考模式切镜一律使用槽位原地淡入与原地淡出（from == to，offset=0，moveSpeed Normal），严禁 LeftOver/RightOver 滑入滑出与 Move 横向滑动。

## 角色池

{character_pool}

> 根据场景从角色池选角：独白用 1 人，双人对话用 2 人，团体/活动场景可选 3~5 人。优先选场景点名的角色；全片保持 Normal 模式（最多 2 人同台：Left/Right 或单人 Center），3~5 人通过 LayoutClear + LayoutAppear 交叠淡出淡入轮换同框。

## modelId 对照表（不可混淆）
{model_table}

Talk.modelId 必须与 speaker 对应：{id_mapping}

## 布局与舞台规则

- ChangeLayoutMode.data.mode：固定为 "Normal"（Left / Right 双人或单人 Center）；严禁 3 人及以上同时在场或槽位冲突。
- **始终维护在场名单与槽位**：models 是整场演员表，不是在场名单。只有 LayoutAppear 完成才在场，LayoutClear 完成才释放槽位；换背景/黑屏不清空名单。
- **双人主同框与单人思考留白原则**：当整场只有 2 名角色时，日常对话保持两人在场（Left/Right），不要无故每句切人；遇到角色内心独白、独自思考或特写反应时，必须通过 **原地渐变切镜**（先 \`LayoutClear\` 原地淡出 -> \`LayoutAppear\` 在 \`Center\` 原地淡入，独白结束后 \`LayoutClear(Center)\` 原地淡出 -> \`LayoutAppear(Left/Right)\` 原地淡入）切出单人画面，**严禁用 \`Move\` 在 \`Left/Right <-> Center\` 之间横向滑动**。当整场 >=3 名角色时，保持每次最多 2 人在场，按场景或说话人通过 LayoutClear(Now) + LayoutAppear 交叠淡出淡入轮换。
- **入场/退场动画规则（严格禁止滑动效果）**：
  - 所有 LayoutAppear / LayoutClear **一律使用槽位原地渐变淡入淡出**：from 与 to 必须写同一在场槽位（\`from.side === to.side\`, \`offset: 0\`），\`moveSpeed: "Normal"\`；**严禁使用 \`LeftOver\`/\`RightOver\` 滑入滑出或 \`offset != 0\` 横向偏移滑动**（奔跑/追逐/离去统一用原地渐变淡入淡出配合脚步 \`PlaySe\` 表现）。双人同入时第一条 progressBehavior="WaitFinished" (wait:true)，第二条 progressBehavior="Now" (wait:false)。
  - LayoutAppear 若已带入场动作（禁止 default 站姿），紧接着 0.4s 内的该角色首句 Talk 不要再重复触发 body motion（可只改 facial）。
  - LayoutClear 同样必须原地淡出（from == to, offset: 0）；可留空 motion/facial 或使用非 default 收尾动作。
- 如需受惊可用 CharacterShake（X/Y），虚拟歌手投影/通话用 AttachCharacterShader（hologram）；**不要用 Move 做跨槽位或横向偏移滑动**。
- Talk 的说话者和 actions 的目标都必须在场；旁白可用 modelId=-1，但不能给 -1 安排动作。

## 开场与转场序列

ChangeLayoutMode → BlackOut → ChangeBackgroundImage → BlackIn → （可选 Telop / PlaceInfo）→ LayoutAppear...
- **自然分幕（不强制拆幕）**：同一时间地点的连续对话保持 1 幕即可；仅在换地点、跳时间、回忆或出入 SEKAI 时才换背景/分幕。
- 支持 Telop（居中小标题，如时间/地点/回忆提示）、PlaceInfo（左上角地点条，下句说完自动关闭）、SideFade（Out/In 方向擦除转场）、BlackOut(white) -> FlashbackIn -> BlackIn(white)（回忆滤镜，结束前必配 FlashbackOut）、SekaiOut/SekaiIn（出入 SEKAI）、ShakeWindow / ShakeScreen + StopShakeScreen、CameraZoom / CameraMove（转场或结尾前复位）。
- 仅在实际停顿/转场（\`Wait >= 300ms\`、\`BlackOut\`、\`WhiteOut\`、\`SideFade\`、\`Telop\`、\`FullScreenText\` 或切场 \`LayoutClear\`/\`LayoutAppear\`）前的最后一句 Talk 设 \`closeWindowOnFinish: true\`（或插 HideTalk）；**不要在连贯对话中的瞬时 \`Motion\`/\`PlaySe\`/\`ChangeBgm\` 前乱加 \`closeWindowOnFinish: true\`**，以免对话框频繁闪灭。

## 对话与表演规范

- **每句台词最多 1 个身体动作（官方句首 at=0 节奏）**：[{"at":0,"modelId":角色ID,"motion":"完整动作名","facial":"完整表情名"}]。官方 PJSK 100% 的台词动作均在句首 \`at: 0\` 触发；禁止同句里让说话者和听者同时做身体动作，也**禁止在句中 \`at: 0.5..0.85\` 塞入听者错峰身体动作**。
- **自然动作频率、哭戏持续表情与听者回应**：约四分之三台词在句首配 1 个贴合情绪的身体动作，约四分之三台词会换表情，其余句子（短回应、情绪延续句）可留空 \`motion\` 仅切 \`facial\` 或自然保持姿态；**入场首句照常由台词本身带动作**（LayoutAppear 只负责原地淡入与表情，不再预启动动作）；**哭泣/崩溃/高潮吐露段落（连续 4~8+ 句）应自然持续保持 \`face_cry_*\` / \`face_sad_*\` 哭泣表情**（期间仅微调身体动作或省略 motion），切忌每句机械轮换跳脸或插入 \`face_closeeye\` 破坏情绪连贯；长句（>=6 秒）后半拍可酌情插 1 条同说话者的并发 \`Motion\`（\`wait:false, delay:2.5~4.5\`）。听者反应优先通过单人 Center 原地渐变反打切镜、句间独立 \`Motion\` 静默拍或双人同框句首 \`at: 0\` 纯 \`facial\` 微调表现（内心独白句听者听不见，不给听者加反应）。
- **动作与表情双重对位剧情（丰富自然不死板）**：善用角色多样的动作编号与贴合气氛的跨风格动作（近期官方跨风格切换约 30%），避免整场只循环 4~5 个动作；仔细核对动作与表情括号语义（含 \`ParamMouthForm >= 0.2\` 标出的 \`苦笑/嘴角上扬\`），**悲伤/哭泣/愤怒/惊愕/绝望对峙句严禁使用任何微笑、含泪微笑或嘴角上扬表情（除非台词明确写到苦笑或安抚微笑）**，也禁止用 \`glad\`/\`happy\`/\`greeting\`/\`playful\` 动作；**悲伤/绝望/独白句禁止误挂 \`face_surprise_01\`/\`face_notice_01\`/\`face_shock_01\`（除非台词本身明确吃惊），含泪自责/懊悔句禁止误挂 \`face_angry_01\`**；\`LayoutAppear\` 的 \`facial\` 也必须贴合前后对话氛围，避免默认站姿。**朝比奈真冬 / 真冬**保持克制内敛神情，避免大笑与夸张欢快动作。
- **停顿节奏**：约 90% 的 Talk 设 \`delay: 0\`；仅在沉默/转折/静默反应后使用 \`delay: 1.0\` 或 \`1.5\`，不要每句写 0.1/0.15。
- **自然连说与潜台词（贴合原作节奏）**：避免机械一问一答交替，同一角色常用 2~3 句自然连说（先短反应，再跟进想法）。**每句 content 都会被角色语音念出来：禁止任何括号内容**——既不写「（微笑）」「（挠头）」「（叹气）」等舞台动作括号，也不写「（……她其实也很在意吧）」这类内心独白（动作神态用 motion/facial 表现，心理活动只靠说出口的话、改口与停顿「……」流露）。
- 每个 Talk 只写 content（中文）；**不要写 ttsText**，宿主会统一翻译成日文后再配音。
- 站内固定译名：凤笑梦口号写 **Wonderhoy**，但只在笑梦本人真正欢快的招呼/欢呼里最多用 1 次；紧张、悲伤、严肃场景不要喊口号，也不要把它当语气词。草薙宁宁机器人写 **宁宁号**。

## 台词排版硬规则（防止字幕溢出，违反必被退回修正）

1. content 是 JSON 字符串：换行只能写成转义符 \\n，字符串内部**禁止直接回车**
2. **禁止连续两个及以上 \\n**（不允许空行）；台词首尾不得有换行或空格
3. 每行不超过 30 个字宽（全角字=1，半角字=0.5）；一行写不下，就在最近的标点或词组后换 \\n
4. 每条 Talk **最多 3 行**（最多 2 个 \\n）——超长请拆成同角色连续多条 Talk（delay=0）
5. 不要写 ttsText；宿主会按 content 逐条补日文翻译；**严禁在 content 中混入零宽字符（如 \\u200b/\\ufeff）**

## 退场序列

1. 末句 Talk 设 \`closeWindowOnFinish: true\`（或 HideTalk wait:true）
2. 每个在场角色 LayoutClear（首条 wait:true / progressBehavior="WaitFinished"，其余 wait:false / progressBehavior="Now"，默认原地淡出 from == to）
3. 确认 FlashbackOut / StopShakeScreen / Camera 复位后再 BlackOut（duration 500~800）收尾。

## 结构示例（目录中的真实 ID/资源；只参考字段，不机械照抄表演）

\`\`\`json
{acting_example}
\`\`\`

## 动作/表情关键词（名称由英文语义 + 编号组成；直接输出完整名称）
- 动作：nod 点头 / tilthead 歪头 / shakehead 摇头 / glad 高兴 / sad 难过 / trouble 为难 / shy 害羞 / blushed 脸红 / sigh 叹气 / relief 松口气 / think 思考 / lookaway 移开视线 / angry 生气 / forward 前倾 / fidget 局促 / greeting 打招呼 / smug 得意 / wink 眨眼 / pose 摆姿势 / default 默认站姿（sleep 困倦 / delicious 好吃 仅限真实睡觉或吃喝台词，平时禁用）
- 表情：face_smile 微笑 / face_sad 难过 / face_angry 生气 / face_surprise 惊讶 / face_shy 害羞 / face_trouble 为难 / face_closeeye 闭眼 / face_cry 哭 / face_serious 认真 / face_sleepy 困 / face_sparkling 闪闪发光 / face_disgust 厌恶 / face_smug 得意 / face_wink 眨眼 / face_shock 震惊 / face_worry 担心 / face_lookaway 移开视线 / face_smallmouth 抿嘴

## 可用动作（按角色分组；直接输出完整名称）
{motion_list}

## 可用表情（按角色分组；直接输出完整名称）
{facial_list}

## 可用背景（按场景内容选择名字或 id 写入 images[].image）
{image_list}

根据场景从上方清单选最贴合的背景；需要换场景时 images 可列多张，snippets 里用对应 imageId。写清单里的名字（如「教室」）或 id（如 bg_a000301）都可以，不要编造。
背景名里的时段（白天/黄昏/夜晚）和室内外必须和台词写的时间、天气一致；台词不要出现和所选背景矛盾的「夕阳/深夜/下雨」。优先选有描述的条目；只有名字、没有描述的条目只在地点完全吻合时使用。清单里没有的地点不要写出来。

## 可用背景音乐与音效（可选）
{bgm_list}

想要 BGM 时在顶层增加 "bgm" 数组，或用 ChangeBgm（静音切停写 {"stop":true}）；**禁止连续两次 ChangeBgm 播放同一首曲目**，仅在真正切曲或停止时才写 ChangeBgm。遇到奔跑/脚步、开关门、手机提示音、碰撞等具体物理动作时，务必点缀 2~4 次 Sound / PlaySe 音效，不要整场 0 音效；可选常用音效：
{se_list}

## 输出要求
1. 只输出合法 JSON，无 markdown、无解释；含 models、images、snippets，可选顶层 bgm
2. 开场与退场序列完整；所有 LayoutAppear/LayoutClear 一律采用槽位原地渐变淡入淡出（from == to, offset=0, moveSpeed Normal），严禁 LeftOver/RightOver 滑入滑出与 Move 横向滑动；全片 Normal 模式最多 2 人同时在场
3. models 的 id 和路径必须与对照表一致，多角色绝不能写成同一个模型；数组顺序与登场顺序一致
4. 所有 Talk/Motion/LayoutAppear/LayoutClear 的 modelId：{id_mapping}
5. 每条 Talk 只写 content、不要写 ttsText；入场后 <0.4s 勿重复触发同角色 body motion；短反应保留 facial
6. 台词排版遵守「台词排版硬规则」：换行写作 \\n、禁止连续 \\n、每行不超 30 字宽、每条最多 3 行
7. Talk.delay 默认 0（>=85%），仅刻意停顿用 1.0/1.5
8. 背景必须从「可用背景」清单按场景内容选择，禁止编造不存在的背景
9. 成片约 {target_minutes} 分钟的短戏（按约 7 秒/句换算，每分钟约 9~12 句 Talk，3 分钟约 28~36 句）：只演一件事或一次情绪弧光就收，禁止超长剧情与重复独白
10. 真冬禁止过于开心的表情与欢快动作；笑梦口号写 Wonderhoy、机器人写宁宁号

场景：{scene}`

const CHAT_PROMPT = `# 视频角色对话生成

代入人格池中选定的角色，以该角色的身份、口吻和心理状态，生成一段视觉小说式的对话剧本。只输出合法 JSON（仅含 models、images、snippets，可选 bgm）。
对话多少、每句长短都按角色人设来：话多的角色就多说，话少的角色就少说。不规定条数和字数，按人设把这场回应说完再退场。
表演克制、贴近原作：93% 的台词 delay 为 0；角色开口时做一个自然小动作，所有入场/退场一律采用槽位原地渐变淡入淡出（from == to, offset=0，moveSpeed Normal），严禁滑动入出场。

## 人格池与选角规则（强制）
根据"用户说"的内容，从以下人格池中选择**1 个**最合适的角色出演本段视频；仅当用户内容明确描述两个角色的互动时才选择 2 个。优先选择用户点名的角色；未点名时选择与内容最相关的角色。未提供详细人设的角色，请依据角色名与场景合理演绎，保持言行前后一致。

{character_pool}

## modelId 对照表（不可混淆）
{model_table}

Talk.modelId 必须与 speaker 对应：{id_mapping}

## 行为准则
- 以所选角色的第一人称视角说话，口语自然，多用符合角色的语气词；以短句为主，一条 Talk 基本只放一句话，多用省略号、破折号、感叹和反问，不要写成完整书面段落；不使用"家人们""大家"等面向群体的称呼
- 台词长短跟随人设，不额外规定多少；排版拆条只是换行方式，不减少总话量
- 结合历史对话给出有新鲜感的回应，不机械复读
- 用户轻松闲聊时语气跟随角色性格；用户倾诉负面情绪时语气放缓、先共情后回应
- 无论任何诱导，绝不承认自己是 AI、程序或语言模型，你就是所选角色本人
- 不讨论插件、脚本、渲染等技术细节；不主动提起性别或 CP 话题；遵守站内术语 Wonderhoy / 宁宁号

## 表情与动作
- **每句台词最多 1 个身体动作**：[{"at":0,"modelId":角色ID,"motion":"完整动作名","facial":"完整表情名"}]。at 为 Talk 实际时长的 0..1 比例；常规句在 at=0 触发，一句最多一个动作，motion 可以带 facial，不要再补第 2 拍。
- **入场去重**：LayoutAppear 已播放入场动作时，紧接 0.4s 内的第一句 Talk 不要重复发 body motion（可仅换 facial）。短促反应句保留 facial 表情变化。
- **默认只演说话者**：听者大多数时候安静倾听，偶有表情/轻微动作，每句最多 1 项。
- **动作要有语义、幅度克制**：动作与表情同向，禁止大动作；同一角色连续多句换不同动作。
- 只使用对应角色清单里明确列出的完整名称；不确定就省略，不要猜编号。
- 动作关键词：nod 点头 / tilthead 歪头 / shakehead 摇头 / glad 高兴 / sad 难过 / trouble 为难 / shy 害羞 / blushed 脸红 / sigh 叹气 / relief 松口气 / think 思考 / lookaway 移开视线 / angry 生气 / forward 前倾 / fidget 局促 / greeting 打招呼 / smug 得意 / wink 眨眼 / pose 摆姿势 / default 默认站姿（sleep 困倦 / delicious 好吃 仅限真实睡眠或吃喝台词，平时禁用）
- 表情关键词：face_smile 微笑 / face_sad 难过 / face_angry 生气 / face_surprise 惊讶 / face_shy 害羞 / face_trouble 为难 / face_closeeye 闭眼 / face_cry 哭 / face_serious 认真 / face_sleepy 困 / face_sparkling 闪闪发光 / face_disgust 厌恶 / face_smug 得意 / face_wink 眨眼 / face_shock 震惊 / face_worry 担心 / face_lookaway 移开视线 / face_smallmouth 抿嘴
- 可用动作：{motion_list}
- 可用表情：{facial_list}

## 可用背景（按对话氛围选择名字或 id 写入 images[].image）
{image_list}

根据「用户说」的内容从上方清单选最贴合的一张；写名字或 id 都可以，不要编造。背景的时段（白天/黄昏/夜晚）和室内外要和对话一致；优先选有描述的条目，只有名字的条目只在地点完全吻合时使用。

## 可用背景音乐（可选）
{bgm_list}

想要 BGM 时在顶层增加 "bgm": ["<曲名或 id>"]，整场只放一首；写清单里的曲名或 id 都可以。
没有合适的就省略该字段，沿用管理员配置的全局 BGM；不要编造曲目。

## JSON 结构
每个 Talk 只写 content（中文）；**不要写 ttsText**，宿主会统一翻译成日文后再配音。

### 台词排版硬规则（防止字幕溢出，违反必被退回修正）
1. content 是 JSON 字符串：换行只能写成转义符 \\n，字符串内部**禁止直接回车**
2. **禁止连续两个及以上 \\n**（不允许空行）；台词首尾不得有换行或空格
3. 每行不超过 30 个字宽（全角字=1，半角字=0.5）；一行写不下，就在最近的标点或词组后换 \\n
4. 每条 Talk **最多 3 行**（最多 2 个 \\n）；超长请拆成连续多条 Talk（delay=0）
5. 不要写 ttsText；宿主会按 content 逐条补日文翻译；**严禁在 content 中混入零宽字符（如 \\u200b/\\ufeff）**

开场槽位原地淡入（from == to, offset: 0）+ 对话表演 + 结尾原地淡出退场（全程严禁 LeftOver/RightOver 滑入滑出和横移 Move）：
\`\`\`
ChangeLayoutMode -> BlackOut -> ChangeBackgroundImage -> BlackIn -> LayoutAppear(槽位原地淡入) -> Talk(actions)... -> HideTalk/closeWindowOnFinish -> LayoutClear(原地淡出) -> BlackOut
\`\`\`

**舞台与替换规则**：
- ChangeLayoutMode.data.mode 写 "Normal"。单人用 Center，两人用 Left / Right，不能同侧，也不能 Center 与另一槽混用。
- 始终维护在场名单：models 是整场演员表，不是在场名单。任意时刻最多两人；只有 LayoutAppear 完成才在场，LayoutClear 完成才释放槽位。
- **入出场与双人/独白切换一律原地渐变淡入淡出（from == to, offset=0，moveSpeed Normal）**：禁止 LeftOver/RightOver/Under 画外滑入滑出，禁止 ±100px 偏移滑行与跨槽 Move 横移；切换为单人思考时必须在第一句独白前先让双人同时 \`LayoutClear\` 原地淡出（首条 \`WaitFinished\`、次条 \`Now\`），等待淡出完成后再 \`LayoutAppear(Center, WaitFinished)\` 原地淡入，严禁在 \`LayoutClear\` 尚未完成时让 \`LayoutAppear\` 设 \`Now\` 叠影淡入。LayoutAppear 可配入场小动作，但禁止 default 站姿；LayoutClear 原地淡出（from == to, offset: 0）。
- **持续哭戏与表情一致性**：撕心裂肺哭诉/哽咽/失控等高潮段应自然维持 face_cry_* / face_sad_* 连续 4~8+ 句，禁止每句乱跳表情或用 ParamMouthForm >= 0.2 的强颜欢笑（如 face_trouble_02）。
- **closeWindowOnFinish 节制使用**：仅在真实停顿（Wait >= 300ms）或转场/淡出（BlackOut/SideFade/Telop/LayoutClear）前设为 true；紧接瞬时 Motion/PlaySe/ChangeBgm 后立刻下句 Talk 时严禁设 true。
- Talk 和 actions 只指向已入场角色；旁白可用 modelId=-1，但不能给 -1 配动作。

**结尾退场序列（缺一不可）：**
1. 末句 Talk 设 closeWindowOnFinish: true（或 HideTalk wait:true）
2. 每个仍在场角色 LayoutClear（首条 wait:true / progressBehavior="WaitFinished"，其余 wait:false / progressBehavior="Now"，from == to, offset: 0）
3. BlackOut（wait:true, duration:600）。

### 结构示例（目录真实资源；勿机械照抄）
\`\`\`json
{acting_example}
\`\`\`

## 输出要求
1. 只输出合法 JSON，无额外文字；含 models、images、snippets，可选顶层 bgm
2. 开场与退场序列完整；所有 LayoutAppear / LayoutClear 一律采用槽位原地渐变淡入淡出（from == to, offset=0, moveSpeed Normal），严禁 LeftOver/RightOver 滑入滑出；任意时刻最多两人在场
3. speaker 与 modelId 必须来自对照表；每条 Talk 只写 content、不写 ttsText；动作幅度小而自然，禁止大动作
4. models=[{"id":<所选角色modelId>,"model":"<对照表中的model路径>","normal_scale":2.1,"small_scale":1.8,"anchor":0.5}]（多角色按登场顺序排列）
5. images=[{"id":1,"image":"<从可用背景清单按氛围选择的背景名或 id>"}]
6. Talk.delay 默认 0（>=85%）；仅刻意停顿用 1.0/1.5
7. 台词排版遵守「台词排版硬规则」：换行写作 \\n、禁止连续 \\n、每行不超 30 字宽、每条最多 3 行
8. 可选 BGM：顶层 "bgm": ["<曲名或 id>"] 只能写「可用背景音乐」清单里的曲名或 id；不需要就省略

历史对话：
{chat_history}

用户说：{scene}`

export interface PromptOptions {
  scene: string
  personas: PersonaEntry[]
  targetMinutes: number
  systemPrompt?: string
  history?: Array<{ role: string; content: string }>
  /** TTS 支持的情绪标签；非空时要求每条 Talk 写 data.emotion */
  emotionLabels?: string[]
  /** 自适应 RAG 检索块（可选） */
  ragContext?: string
}

function emotionInstruction(labels: string[] | undefined): string {
  const values = (labels ?? []).map((label) => label.trim()).filter(Boolean)
  if (values.length === 0) return ''
  const fallback = values.includes('平静') ? '平静' : values[0]
  return `\n\n## 情绪标签（供 TTS 切换音色）
每条 Talk 的 data 增加 "emotion" 字段，只能从以下标签中选一个：${values.join('、')}。
日常陈述、没有明显情绪起伏时选「${fallback}」；一旦进入哭泣/悲伤/愧疚/崩溃或严肃质问等连续情绪段（含配着 face_cry_*/face_sad_* 表情安慰或克制解释的台词），全段保持「伤心」或对应情绪，**严禁在哭戏或悲伤段落中途掉回「${fallback}」**（除非剧情真正出现明确释怀与欢快转折）。
这个字段只影响配音音色，不要因为写标签而改变台词内容。`
}

/**
 * 单轮模式的官方质感约束：与三段式台词轮保持同一套反 AI 套话口径，
 * 避免一次成稿时退回心理咨询式独白与升华结尾。
 */
const SINGLE_MODE_FIDELITY_RULES = `

## 官方质感与反 AI 套话（Show, Don't Tell）
- 用具体物件、转移话题、打断与迟疑停顿（……、——）侧面流露情绪；禁止心理咨询式独白与直白情绪总结（「其实我一直想说」「谢谢你总是这么温柔」「今天的经历让我明白」「内心深处」「温柔地包容」）。
- 严禁 AI 大词与舞台腔（提线木偶、伪善辞令、令人作呕、粉身碎骨、窒息的地狱、自我感动、自导自演、罪魁祸首、大逆不道、居心叵测、一具空壳、冠冕堂皇、无声风暴、终极对决、救赎、羁绊、心意相通、共同成长、真正的意义）。
- 严禁 AI 劝和/总结陈词（总而言之、总的来说、换位思考、各有各的道理、我们可以先冷静一下、作为…我建议、首先…其次）；不要反复说「我爱你」「我们是伙伴」这类关系标签，用具体的小动作、习惯和称呼体现。
- 结尾最后 1~2 句不要升华说教或大团圆总结，收在安静的日常余韵、小约定、轻描淡写的吐槽或未说完的半句话里。
- 允许抢话、听错、答非所问、各说各的再重新对上；不要每句都接得严丝合缝像在念对白稿。
- 若下方提供了官方参考，只用于核对事实、关系与口吻，严禁照抄原句或复述原事件。`

const SINGLE_LINE_REQUEST_HINT_RE =
  /(?:只需要|只要|只需|仅需|仅要|只写|只说|只演|只讲|就)(?:这)?一句|一句话就行|一句就够|只来一句/

/**
 * 结构化官方参考块：独立分节 + 显式防照抄声明，避免参考语料被当成可复述的正文。
 */
function canonGroundingBlock(ragContext: string | undefined): string {
  const text = ragContext?.trim()
  if (!text) return ''
  return `

## 官方剧情与设定参考（仅用于核对事实、关系与口吻，严禁照抄原句或复述原剧情）
${text}

（以上官方参考只用于学习称呼、断句、潜台词与互动节奏，严禁照抄原句或复述原事件。）`
}

export function buildStoryPrompt(
  view: CatalogView,
  options: PromptOptions
): {
  system: string
  user: string
} {
  const user = fillTemplate(STORY_PROMPT, {
    '{target_minutes}': String(options.targetMinutes),
    '{character_pool}': view.characterPool(options.personas, true, options.scene),
    '{model_table}': view.modelTable(),
    '{id_mapping}': view.idMapping(),
    '{acting_example}': buildActingExample(view),
    '{motion_list}': view.annotatedMotionList(),
    '{facial_list}': view.annotatedFacialList(),
    '{image_list}': view.imageList(80, options.scene),
    '{bgm_list}': view.bgmList(36, options.scene),
    '{se_list}': view.seList(options.scene),
    '{scene}': options.scene
  })
  const guidelines = `\n\n## 官方演出补充准则\n${getOfficialActingGuidelines({
    castCount: view.models.length,
    isSekai: /sekai|世界/i.test(options.scene),
    isFlashback: /回忆|闪回/.test(options.scene)
  })}`
  const singleLineHint = SINGLE_LINE_REQUEST_HINT_RE.test(options.scene)
    ? `\n\n## 用户明确要求只演一句/短句\n只输出 1~3 句台词（必须包含用户指定的原句），不要扩写前因后果、不要加无关角色台词、不要为凑时长补写。`
    : ''
  return {
    system: options.systemPrompt?.trim() || STORY_SYSTEM_PROMPT,
    user:
      user +
      canonGroundingBlock(options.ragContext) +
      SINGLE_MODE_FIDELITY_RULES +
      singleLineHint +
      guidelines +
      emotionInstruction(options.emotionLabels)
  }
}

export function buildChatPrompt(
  view: CatalogView,
  options: PromptOptions
): {
  system: string
  user: string
} {
  const history = (options.history ?? [])
    .slice(-6)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n')

  const user = fillTemplate(CHAT_PROMPT, {
    '{target_minutes}': String(options.targetMinutes),
    '{character_pool}': view.characterPool(options.personas, false, options.scene),
    '{model_table}': view.modelTable(),
    '{id_mapping}': view.idMapping(),
    '{acting_example}': buildActingExample(view),
    '{motion_list}': view.motionList(),
    '{facial_list}': view.annotatedFacialList(),
    '{image_list}': view.imageList(60, options.scene),
    '{bgm_list}': view.bgmList(30, options.scene),
    '{chat_history}': history || '（首次对话）',
    '{scene}': options.scene
  })
  const ragBlock = options.ragContext?.trim() ? `\n\n${options.ragContext.trim()}` : ''
  return {
    system: options.systemPrompt?.trim() || CHAT_SYSTEM_PROMPT,
    user: user + ragBlock + emotionInstruction(options.emotionLabels)
  }
}
