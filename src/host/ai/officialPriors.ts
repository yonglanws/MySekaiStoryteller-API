/**
 * 官方 PJSK 剧情语料统计先验（2026-12 生成）。
 *
 * 数据来自 pjsk.moe 全量活动剧情剧本 JSON：事件 1~200 的中文剧本 +
 * 201~225 的日文最新剧本，共 1848 话、16.7 万句台词。越新的活动权重越高
 * （weight = 1 + 3 * (eventId / maxEventId)^2），下面的占比以最新 190+
 * 活动的 256 话为主，并与全量结果交叉核对；每话平均次数按其中 168 话统计。
 *
 * 这里只保留生成端需要的聚合值：动作/表情词族占比、官方高频动作名、
 * 表情名、特效类型配比与每话平均次数。用途是给候选清单排序和给导演
 * 提示词提供「官方实际怎么演」的校准，不是硬规则。
 */

/** 官方身体动作词族占比（最新活动，%）。 */
export const OFFICIAL_MOTION_FAMILY_SHARE: Readonly<Record<string, number>> = {
  tilthead: 48.9,
  nod: 13.7,
  pose: 13.5,
  relief: 2.9,
  forward: 2.5,
  lookdown: 2.3,
  trouble: 2.2,
  blushed: 2.2,
  shy: 2.1,
  sad: 1.7,
  sigh: 1.6,
  angry: 1.0,
  posenod: 0.9,
  glad: 0.8,
  think: 0.7,
  posetilthead: 0.5,
  shakehead: 0.5,
  guts: 0.4
}

/** 官方表情词族占比（最新活动，%）。 */
export const OFFICIAL_FACIAL_FAMILY_SHARE: Readonly<Record<string, number>> = {
  face_smile: 34.3,
  face_surprise: 12.4,
  face_smallmouth: 9.7,
  face_serious: 6.6,
  face_sad: 5.9,
  face_trouble: 4.2,
  face_closeeye: 3.7,
  face_angry: 3.2,
  face_normal: 2.5,
  face_ncsmile: 2.5,
  face_notice: 1.3,
  face_sharp: 1.0
}

/**
 * 官方高频动作名（只收与本地/云端动作包同名的 `m-*` 条目，%）。
 * 官方剧本里大量动作是 `w-*` / `s-common-*` 的故事专用动作包，本地模型没有；
 * 这些同名条目是两边都能直接使用的交集，用来在同词族里优先官方常用的变体。
 */
export const OFFICIAL_MOTION_NAME_SHARE: Readonly<Record<string, number>> = {
  'm-normal13-tilthead': 1.12,
  'm-normal14-tilthead': 0.95,
  'm-proud07-tilthead': 0.84,
  'm-cool08-tilthead': 0.81,
  'm-adult05-tilthead': 0.77,
  'm-proud11-tilthead': 0.76,
  'm-adult06-tilthead': 0.68,
  'm-proud12-tilthead': 0.6,
  'm-normal13-pose': 0.47,
  'm-normal14-pose': 0.45,
  'm-normal13-sigh': 0.41,
  'm-adult06-nod': 0.4,
  'm-normal14-sigh': 0.4,
  'm-adult18-tilthead': 0.39
}

/** 官方高频表情名（%）。 */
export const OFFICIAL_FACIAL_NAME_SHARE: Readonly<Record<string, number>> = {
  face_smile_01: 13.24,
  face_smallmouth_01: 9.68,
  face_surprise_01: 7.63,
  face_smile_02: 6.71,
  face_serious_01: 5.47,
  face_smile_04: 3.88,
  face_surprise_02: 3.8,
  face_smile_03: 3.36,
  face_sad_01: 3.11,
  face_closeeye_02: 2.48,
  face_normal_01: 2.21,
  face_angry_01: 1.87,
  face_smile_05: 1.87,
  face_smile_06: 1.44,
  face_smile_09: 1.41,
  face_trouble_01: 1.39,
  face_trouble_02: 1.35,
  face_notice_01: 1.32,
  face_trouble_04: 1.06,
  face_sad_02: 1.05,
  face_sharp_01: 0.89,
  face_serious_02: 0.86,
  face_smile_08: 0.83,
  face_smile_07: 0.83,
  face_sparkling_01: 0.75,
  face_ncsmile_01: 0.73
}

/**
 * 官方特效/转场类型配比（%）：淡入淡出（EffectType 1~4）约 37%，
 * 换背景 18%，角色着色器 5.7%，场景特效（灯光/集中线/天气，含配对停止）11.1%，
 * 字幕条 4.6%，震动 7.9%，回忆滤镜 4.7%，侧滑 7.4%。
 */
export const OFFICIAL_EFFECT_SHARE: Readonly<Record<string, number>> = {
  fade: 36.9,
  background: 18.0,
  shader: 5.7,
  scenarioEffect: 11.1,
  telop: 4.6,
  shake: 7.9,
  flashback: 4.7,
  sideFade: 7.4
}

/**
 * 官方每话平均提示次数（最新活动 168 话，事件 190+）。
 *
 * 注意区分两层动作数据：
 * - `talkMotionShare` / `talkFacialShare` 是 `TalkData.Motions` 附着在台词上的比例，
 *   官方最新剧情约四分之三的台词都带 1 个说话者动作 + 表情；
 * - `standaloneMotionCues` 是台词之外独立的 `ChangeMotion`（Snippets Action=4），
 *   与 `appearMotionShare` 一起决定「句间静默拍」和「入场动作」的密度。
 *
 * 旧版本只统计了 Action=4（约 34 次/话），把它误当成全部身体动作，才写出
 * 「只有三成台词换动作」的反向结论；官方基线测试里的
 * `speakerActionsMean 0.7~1.0 / noActionShare 0.1~0.3` 才是正确口径。
 */
export const OFFICIAL_EPISODE_AVERAGES = {
  talks: 85.8,
  talkMotionShare: 75.3,
  talkFacialShare: 75.3,
  /** 台词之外的独立 ChangeMotion（Action=4）。 */
  standaloneMotionCues: 45.5,
  /** LayoutAppear（Type=2）里带入场动作的比例（%）。 */
  appearMotionShare: 26.6,
  bgmCues: 8.5,
  /** 其中 bgm00000 静音占全部 BGM 事件的比例（%），几乎都出现在换场前后。 */
  bgmSilenceShare: 50.8,
  seCues: 6.9,
  effectCues: 37.5
} as const

/**
 * 候选动作清单的词族名额，按官方占比分配。
 * 第一轮每个词族至少给 1 个（保证喜怒哀乐都能演），
 * 第二轮再按官方占比给歪头/点头/摆姿补变体；34 个的默认清单
 * 覆盖全部词族 + 额外 3 个歪头，direction 的 44 个清单再多 4 个歪头。
 */
export const OFFICIAL_MOTION_PROMPT_KINDS: ReadonlyArray<readonly [string, number]> = [
  ['tilthead', 6],
  ['nod', 3],
  ['pose', 3],
  ['relief', 1],
  ['forward', 1],
  ['lookdown', 1],
  ['trouble', 1],
  ['sad', 1],
  ['sigh', 1],
  ['shakehead', 1],
  ['think', 1],
  ['lookaway', 1],
  ['blushed', 1],
  ['shy', 1],
  ['glad', 1],
  ['surprise', 1],
  ['angry', 1],
  ['posenod', 1],
  ['posetilthead', 1],
  ['greeting', 1],
  ['smug', 1],
  ['wink', 1],
  ['tilthead', 4],
  ['nod', 1],
  ['pose', 1],
  ['relief', 1],
  ['forward', 1],
  ['lookdown', 1],
  ['trouble', 1],
  ['sad', 1],
  ['sigh', 1],
  ['shakehead', 1],
  ['default', 1]
]

/** 候选表情清单的词族名额，按官方占比分配（合计 32）。 */
export const OFFICIAL_FACIAL_PROMPT_KINDS: ReadonlyArray<readonly [string, number]> = [
  ['face_smile', 3],
  ['face_surprise', 1],
  ['face_smallmouth', 1],
  ['face_serious', 1],
  ['face_sad', 1],
  ['face_trouble', 1],
  ['face_closeeye', 1],
  ['face_angry', 1],
  ['face_normal', 1],
  ['face_ncsmile', 1],
  ['face_notice', 1],
  ['face_sharp', 1],
  ['face_cry', 1],
  ['face_worry', 1],
  ['face_shy', 1],
  ['face_sparkling', 1],
  ['face_darknormal', 1],
  ['face_smile', 4],
  ['face_surprise', 2],
  ['face_smallmouth', 1],
  ['face_serious', 1],
  ['face_sad', 1],
  ['face_trouble', 1],
  ['face_cry', 1],
  ['face_closeeye', 1],
  ['face_lookaway', 1]
]

/** 官方同名动作的排序权重；未收录的名字返回 0，交回原有的风格/编号排序。 */
export function officialMotionWeight(name: string): number {
  return OFFICIAL_MOTION_NAME_SHARE[name] ?? 0
}

/** 官方同名表情的排序权重；未收录的名字返回 0。 */
export function officialFacialWeight(name: string): number {
  return OFFICIAL_FACIAL_NAME_SHARE[name] ?? 0
}
