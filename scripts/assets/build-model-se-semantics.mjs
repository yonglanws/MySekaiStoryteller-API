#!/usr/bin/env node
/**
 * 生成全量 Live2D 角色服装与场景音效简体中文语义索引：
 * 1. src/host/assets/model-metadata.json
 *    - 覆盖 Moesekai jp/models.json 中全部 26 位主要角色的所有常规服装变体（跳过纯剪影 _black），
 *      以及重要剧情配角/子角色（宁宁号、初音打油、远野新、远野凪、白石谦、朝比奈母/父等）；
 *    - 预先解析 model3Path（避免宿主运行时每次重建目录发 500+ 次 _ripper.json HTTP 请求），
 *      并标注中文服装分类（常服/校服/私服/队服/运动服/泳装/文化祭/演出服/节日服/特殊）。
 * 2. src/host/assets/se-semantics.json
 *    - 覆盖全部云端 scenario SE（~1,639 条），结合 5,400+ 幕官方剧情的台词共现与命名规则，
 *      生成清晰的简体中文分类、说明与标签。
 *
 * 用法：
 *   node scripts/assets/build-model-se-semantics.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_MODEL_OUT = 'src/host/assets/model-metadata.json'
const DEFAULT_SE_OUT = 'src/host/assets/se-semantics.json'
const DEFAULT_CACHE_DIR = 'cache/semantic-build'
const DEFAULT_CATALOG_CACHE = 'cache/moesekai/catalog.json'
const STORAGE_ORIGIN = 'https://storage.pjsk.moe'
const STORAGE_BACKUP_ORIGIN = 'https://storage.exmeaning.com'
const DEFAULT_CN_CORPUS = process.env.MSS_CN_CORPUS_DIR || ''

const CHAR_META = {
  1: { name: '星乃一歌', shortName: '一歌', unit: 'Leo/need' },
  2: { name: '天马咲希', shortName: '咲希', unit: 'Leo/need' },
  3: { name: '望月穗波', shortName: '穗波', unit: 'Leo/need' },
  4: { name: '日野森志步', shortName: '志步', unit: 'Leo/need' },
  5: { name: '花里实乃理', shortName: '实乃理', unit: 'MORE MORE JUMP!' },
  6: { name: '桐谷遥', shortName: '遥', unit: 'MORE MORE JUMP!' },
  7: { name: '桃井爱莉', shortName: '爱莉', unit: 'MORE MORE JUMP!' },
  8: { name: '日野森雫', shortName: '雫', unit: 'MORE MORE JUMP!' },
  9: { name: '小豆泽心羽', shortName: '心羽', unit: 'Vivid BAD SQUAD' },
  10: { name: '白石杏', shortName: '杏', unit: 'Vivid BAD SQUAD' },
  11: { name: '东云彰人', shortName: '彰人', unit: 'Vivid BAD SQUAD' },
  12: { name: '青柳冬弥', shortName: '冬弥', unit: 'Vivid BAD SQUAD' },
  13: { name: '天马司', shortName: '司', unit: 'Wonderlands×Showtime' },
  14: { name: '凤笑梦', shortName: '笑梦', unit: 'Wonderlands×Showtime' },
  15: { name: '草薙宁宁', shortName: '宁宁', unit: 'Wonderlands×Showtime' },
  16: { name: '神代类', shortName: '类', unit: 'Wonderlands×Showtime' },
  17: { name: '宵崎奏', shortName: '奏', unit: '25时，Nightcord de.' },
  18: { name: '朝比奈真冬', shortName: '真冬', unit: '25时，Nightcord de.' },
  19: { name: '东云绘名', shortName: '绘名', unit: '25时，Nightcord de.' },
  20: { name: '晓山瑞希', shortName: '瑞希', unit: '25时，Nightcord de.' },
  21: { name: '初音未来', shortName: '初音', unit: '虚拟歌手' },
  22: { name: '镜音铃', shortName: '铃', unit: '虚拟歌手' },
  23: { name: '镜音连', shortName: '连', unit: '虚拟歌手' },
  24: { name: '巡音流歌', shortName: '流歌', unit: '虚拟歌手' },
  25: { name: 'MEIKO', shortName: 'MEIKO', unit: '虚拟歌手' },
  26: { name: 'KAITO', shortName: 'KAITO', unit: '虚拟歌手' }
}

/** 重要 PJSK 剧情配角与特色角色（非 26 主角的 notable sub/mob） */
const NOTABLE_SUB_MAP = {
  sub_nenedayo: {
    name: '宁宁号',
    shortName: '宁宁号',
    unit: 'Wonderlands×Showtime',
    role: '草薙宁宁的演出机器人',
    aliases: ['宁宁号', 'NeneRobo', 'ネネロボ']
  },
  v2_sub_nenedayo: {
    name: '宁宁号',
    shortName: '宁宁号',
    unit: 'Wonderlands×Showtime',
    role: '草薙宁宁的演出机器人(新版)',
    aliases: ['宁宁号', 'NeneRobo', 'ネネロボ']
  },
  sub_mikudayo: {
    name: '初音打油',
    shortName: '初音打油',
    unit: '虚拟歌手',
    role: '吉祥物造型初音',
    aliases: ['初音打油', 'ミクダヨー']
  },
  sub_mikudayoteacher: {
    name: '初音打油老师',
    shortName: '打油老师',
    unit: '虚拟歌手',
    role: '愚人节老师造型',
    aliases: ['打油老师', '初音打油老师', '初音老师']
  },
  sub_mikurobo: {
    name: '初音机器人',
    shortName: '初音机器人',
    unit: '虚拟歌手',
    role: '机械造型初音',
    aliases: ['初音机器人', 'ミクロボ']
  },
  v2_sub_mikurobo: {
    name: '初音机器人',
    shortName: '初音机器人',
    unit: '虚拟歌手',
    role: '机械造型初音(新版)',
    aliases: ['初音机器人', 'ミクロボ']
  },
  sub_tsukasadoll: {
    name: '司人偶',
    shortName: '司人偶',
    unit: 'Wonderlands×Showtime',
    role: '天马司人偶',
    aliases: ['司人偶', '天马司人偶']
  },
  sub_wondermascot: {
    name: '奇幻乐园吉祥物',
    shortName: '乐园吉祥物',
    unit: 'Wonderlands×Showtime',
    role: '奇幻乐园吉祥物',
    aliases: ['乐园吉祥物', 'フェニくん']
  },
  sub_anfather: {
    name: '白石谦',
    shortName: '谦',
    unit: 'Vivid BAD SQUAD',
    role: '白石杏的父亲 / WEEKEND GARAGE 店长',
    aliases: ['白石谦', '谦', '杏的爸爸', '杏爸爸', '店长']
  },
  sub_anfatheryoung: {
    name: '白石谦',
    shortName: '谦',
    unit: 'Vivid BAD SQUAD',
    role: '年轻时期的白石谦',
    aliases: ['年轻白石谦', '年轻的谦', '白石谦']
  },
  sub_arata: {
    name: '远野新',
    shortName: '新',
    unit: 'Vivid BAD SQUAD',
    role: 'VBS 街头实力派歌者',
    aliases: ['远野新', '新', 'arata']
  },
  sub_arata02: {
    name: '远野新',
    shortName: '新',
    unit: 'Vivid BAD SQUAD',
    role: '远野新（常服/新造型）',
    aliases: ['远野新', '新', 'arata']
  },
  sub_nagi: {
    name: '古泷凪',
    shortName: '凪',
    unit: 'Vivid BAD SQUAD',
    role: '白石谦昔日搭档',
    aliases: ['古泷凪', '凪', '凪姐', 'nagi']
  },
  sub_nagiyoung: {
    name: '古泷凪',
    shortName: '凪',
    unit: 'Vivid BAD SQUAD',
    role: '年轻时期的古泷凪',
    aliases: ['年轻古泷凪', '年轻的凪', '古泷凪', '凪']
  },
  sub_nagi_patient: {
    name: '古泷凪',
    shortName: '凪',
    unit: 'Vivid BAD SQUAD',
    role: '病服时期的古泷凪',
    aliases: ['病服古泷凪', '住院的凪', '古泷凪', '凪']
  },
  sub_partner: {
    name: '大河',
    shortName: '大河',
    unit: 'Vivid BAD SQUAD',
    role: '传说活动搭档（RAD WEEKEND）',
    aliases: ['大河', '大河（相棒）', '相棒', 'taiga']
  },
  sub_partneryoung: {
    name: '大河',
    shortName: '大河',
    unit: 'Vivid BAD SQUAD',
    role: '年轻时期的大河',
    aliases: ['年轻大河', '大河']
  },
  sub_mizukisister: {
    name: '晓山优希',
    shortName: '优希',
    unit: '25时，Nightcord de.',
    role: '晓山瑞希的姐姐',
    aliases: ['晓山优希', '优希', '瑞希姐姐', '瑞希的姐姐', '晓山由衣', 'yuuki']
  },
  sub_mizukisister_jc: {
    name: '晓山优希',
    shortName: '优希',
    unit: '25时，Nightcord de.',
    role: '初中时期的晓山优希（瑞希姐姐）',
    aliases: ['晓山优希', '优希', '瑞希姐姐', '国中优希', '初中优希']
  },
  sub_kanadefather: {
    name: '宵崎父',
    shortName: '奏的父亲',
    unit: '25时，Nightcord de.',
    role: '宵崎奏的父亲',
    aliases: ['奏的父亲', '奏的爸爸', '奏爸爸', '宵崎父', '宵崎先生']
  },
  sub_kanademother: {
    name: '宵崎母',
    shortName: '奏的母亲',
    unit: '25时，Nightcord de.',
    role: '宵崎奏的母亲',
    aliases: ['奏的母亲', '奏的妈妈', '奏妈妈', '宵崎母', '宵崎太太', '小奏的妈妈']
  },
  sub_mafuyufather: {
    name: '朝比奈父',
    shortName: '真冬父亲',
    unit: '25时，Nightcord de.',
    role: '朝比奈真冬的父亲',
    aliases: ['真冬的父亲', '真冬的爸爸', '真冬爸爸', '真冬父亲', '朝比奈父']
  },
  sub_mafuyumother: {
    name: '朝比奈母',
    shortName: '真冬母亲',
    unit: '25时，Nightcord de.',
    role: '朝比奈真冬的母亲',
    aliases: [
      '真冬的母亲',
      '真冬妈妈',
      '真冬的妈妈',
      '真冬母亲',
      '真冬妈',
      '朝比奈母',
      '朝比奈太太'
    ]
  },
  sub_shinonomefather: {
    name: '东云慎英',
    shortName: '东云慎英',
    unit: '25时，Nightcord de.',
    role: '东云彰人与东云绘名的父亲',
    aliases: [
      '东云慎英',
      '慎英',
      '东云父',
      '彰人的爸爸',
      '绘名的爸爸',
      '彰人爸爸',
      '绘名爸爸',
      'shinei'
    ]
  },
  sub_touyafather: {
    name: '青柳春道',
    shortName: '冬弥父亲',
    unit: 'Vivid BAD SQUAD',
    role: '青柳冬弥的父亲',
    aliases: ['青柳春道', '春道', '冬弥父亲', '冬弥的父亲', '冬弥爸爸', '冬弥的爸爸']
  },
  sub_otorifather: {
    name: '凤父',
    shortName: '凤父',
    unit: 'Wonderlands×Showtime',
    role: '凤笑梦的父亲',
    aliases: ['凤父', '笑梦的爸爸', '笑梦爸爸', '笑梦父亲']
  },
  sub_otorisister: {
    name: '凤日向',
    shortName: '笑梦姐姐',
    unit: 'Wonderlands×Showtime',
    role: '凤笑梦的姐姐',
    aliases: ['凤日向', '笑梦姐姐', '笑梦的姐姐']
  },
  sub_otoribrother1: {
    name: '凤晶介',
    shortName: '晶介',
    unit: 'Wonderlands×Showtime',
    role: '凤笑梦的大哥',
    aliases: ['凤晶介', '晶介', '笑梦大哥', '笑梦的大哥']
  },
  sub_otoribrother2: {
    name: '凤庆介',
    shortName: '庆介',
    unit: 'Wonderlands×Showtime',
    role: '凤笑梦的二哥',
    aliases: ['凤庆介', '庆介', '笑梦二哥', '笑梦的二哥']
  },
  sub_otorirakunosuke: {
    name: '凤乐之助',
    shortName: '乐之助',
    unit: 'Wonderlands×Showtime',
    role: '凤笑梦的祖父',
    aliases: ['凤乐之助', '乐之助', '笑梦爷爷', '笑梦祖父', '笑梦的爷爷']
  },
  sub_iori: {
    name: '伊织',
    shortName: '伊织',
    unit: 'Leo/need',
    role: '独立乐队主唱',
    aliases: ['伊织', 'iori']
  },
  sub_saku: {
    name: '三田佐久',
    shortName: '佐久',
    unit: 'Leo/need',
    role: '音乐人前辈',
    aliases: ['三田佐久', '佐久', 'saku']
  },
  sub_futaba: {
    name: '双叶',
    shortName: '双叶',
    unit: 'Leo/need',
    role: '乐队同伴',
    aliases: ['双叶', 'futaba']
  },
  sub_arisa: {
    name: '爱里沙',
    shortName: '爱里沙',
    unit: 'MORE MORE JUMP!',
    role: 'QT 偶像成员',
    aliases: ['爱里沙', 'arisa']
  },
  sub_arisa02: {
    name: '爱里沙',
    shortName: '爱里沙',
    unit: 'MORE MORE JUMP!',
    role: 'QT 偶像成员（新造型）',
    aliases: ['爱里沙', 'arisa']
  },
  sub_mai: { name: '舞', shortName: '舞', unit: 'MORE MORE JUMP!', role: 'ASRUN 时期前辈' },
  sub_asahi: {
    name: '朝日',
    shortName: '朝日',
    unit: 'Wonderlands×Showtime',
    role: '剧团演员',
    aliases: ['朝日', 'asahi']
  },
  sub_saito: {
    name: '齐藤',
    shortName: '齐藤',
    unit: 'MORE MORE JUMP!',
    role: '偶像事务所经纪人',
    aliases: ['齐藤', '齐藤先生', '经纪人齐藤']
  },
  sub_saito02: {
    name: '齐藤',
    shortName: '齐藤',
    unit: 'MORE MORE JUMP!',
    role: '偶像事务所经纪人（新造型）',
    aliases: ['齐藤', '齐藤先生']
  },
  sub_sakaki: {
    name: '榊',
    shortName: '榊',
    unit: 'Wonderlands×Showtime',
    role: '剧团相关人物',
    aliases: ['榊']
  },
  sub_yuina: {
    name: '唯奈',
    shortName: '唯奈',
    unit: 'Vivid BAD SQUAD',
    role: '剧情配角（歌手）',
    aliases: ['唯奈']
  },
  sub_riho: {
    name: '里穗',
    shortName: '里穗',
    unit: 'MORE MORE JUMP!',
    role: '剧情配角（偶像）',
    aliases: ['里穗']
  },
  sub_rilley: {
    name: '莱利',
    shortName: '莱利',
    unit: 'Wonderlands×Showtime',
    role: '海外剧团演出家 / 莱利',
    aliases: ['莱利', 'rilley', 'Riley']
  },
  sub_rilleyyoung: {
    name: '莱利',
    shortName: '莱利',
    unit: 'Wonderlands×Showtime',
    role: '年轻时期的莱利',
    aliases: ['年轻莱利', '莱利', 'rilley']
  },
  sub_chairman: {
    name: '理事长',
    shortName: '理事长',
    unit: 'Wonderlands×Showtime',
    role: '理事长 / 剧场负责人',
    aliases: ['理事长', '会长']
  },
  sub_mrmrhouse_landlord: {
    name: '合租屋房东',
    shortName: '房东',
    unit: 'MORE MORE JUMP!',
    role: 'MMJ 合租屋房东',
    aliases: ['房东', '房东太太', '合租屋房东']
  },
  sub_asrunp: {
    name: 'ASRUN制作人',
    shortName: 'ASRUN制作人',
    unit: 'MORE MORE JUMP!',
    role: 'ASRUN 制作人',
    aliases: ['ASRUN制作人', '制作人']
  },
  sub_souma: {
    name: '苍真',
    shortName: '苍真',
    unit: 'Vivid BAD SQUAD',
    role: 'VBS 剧情配角（苍真）',
    aliases: ['苍真', 'souma']
  },
  sub_tatsuya: {
    name: '达也',
    shortName: '达也',
    unit: 'Leo/need',
    role: 'Leo/need 剧情配角（达也）',
    aliases: ['达也', 'tatsuya']
  },
  sub_yuuka: {
    name: '优香',
    shortName: '优香',
    unit: 'MORE MORE JUMP!',
    role: 'MMJ 剧情配角（优香）',
    aliases: ['优香', 'yuuka']
  },
  sub_yoshiki: {
    name: '义树',
    shortName: '义树',
    unit: 'Leo/need',
    role: '剧情配角（义树）',
    aliases: ['义树', 'yoshiki']
  },
  sub_youta: {
    name: '阳太',
    shortName: '阳太',
    unit: 'Vivid BAD SQUAD',
    role: '剧情配角（阳太）',
    aliases: ['阳太', 'youta']
  },
  sub_yukihira: {
    name: '雪平',
    shortName: '雪平',
    unit: '25时，Nightcord de.',
    role: '剧情配角（雪平）',
    aliases: ['雪平', 'yukihira']
  },
  sub_hanano: {
    name: '花乃',
    shortName: '花乃',
    unit: 'MORE MORE JUMP!',
    role: 'MMJ 剧情配角（花乃）',
    aliases: ['花乃', 'hanano']
  },
  sub_harukafan: {
    name: '桐谷遥粉丝',
    shortName: '遥的粉丝',
    unit: 'MORE MORE JUMP!',
    role: '桐谷遥粉丝',
    aliases: ['遥粉丝', '粉丝']
  },
  sub_hikarin: {
    name: '光凛',
    shortName: '光凛',
    unit: 'MORE MORE JUMP!',
    role: '偶像配角（光凛）',
    aliases: ['光凛', 'hikarin']
  },
  sub_nanamin: {
    name: '七海',
    shortName: '七海',
    unit: 'MORE MORE JUMP!',
    role: '偶像配角（七海）',
    aliases: ['七海', 'nanamin']
  },
  sub_mio: {
    name: '澪',
    shortName: '澪',
    unit: 'Leo/need',
    role: '剧情配角（澪）',
    aliases: ['澪', 'mio']
  },
  sub_miu: {
    name: '美羽',
    shortName: '美羽',
    unit: '25时，Nightcord de.',
    role: '剧情配角（美羽）',
    aliases: ['美羽', 'miu']
  },
  sub_diva: {
    name: '歌姬',
    shortName: '歌姬',
    unit: 'Vivid BAD SQUAD',
    role: '活动中登场的歌姬角色',
    aliases: ['歌姬', 'diva']
  },
  sub_igs_princess: {
    name: '公主',
    shortName: '公主',
    unit: 'Wonderlands×Showtime',
    role: '剧中剧公主角色',
    aliases: ['公主']
  },
  sub_bakunoreki: {
    name: '爆之历',
    shortName: '爆之历',
    unit: 'Wonderlands×Showtime',
    role: '剧情配角',
    aliases: ['爆之历']
  },
  sub_byakkomachi: {
    name: '白小町',
    shortName: '白小町',
    unit: 'Wonderlands×Showtime',
    role: '剧中剧角色',
    aliases: ['白小町']
  },
  sub_cordnukio: {
    name: '玩偶师配角',
    shortName: '玩偶师配角',
    unit: 'Wonderlands×Showtime',
    role: '剧情配角',
    aliases: ['cordnukio']
  },
  sub_liondancerobot: {
    name: '舞狮机器人',
    shortName: '舞狮机器人',
    unit: 'Wonderlands×Showtime',
    role: '类制作的舞狮机器人',
    aliases: ['舞狮机器人']
  },
  sub_liondancerobot02: {
    name: '舞狮机器人',
    shortName: '舞狮机器人',
    unit: 'Wonderlands×Showtime',
    role: '类制作的舞狮机器人（二号）',
    aliases: ['舞狮机器人']
  },
  sub_rival_douglas: {
    name: '道格拉斯',
    shortName: '道格拉斯',
    unit: 'Vivid BAD SQUAD',
    role: '竞争对手/海外音乐人道格拉斯',
    aliases: ['道格拉斯', 'douglas']
  },
  sub_rivalsisters_elena: {
    name: '艾琳娜',
    shortName: '艾琳娜',
    unit: 'MORE MORE JUMP!',
    role: '海外偶像组合艾琳娜',
    aliases: ['艾琳娜', 'elena']
  },
  sub_rivalsisters_rebecca: {
    name: '丽贝卡',
    shortName: '丽贝卡',
    unit: 'MORE MORE JUMP!',
    role: '海外偶像组合丽贝卡',
    aliases: ['丽贝卡', 'rebecca']
  },
  sub_rivaltwins_cedric: {
    name: '塞德里克',
    shortName: '塞德里克',
    unit: 'Vivid BAD SQUAD',
    role: '双子对手塞德里克',
    aliases: ['塞德里克', 'cedric']
  },
  sub_rivaltwins_slade: {
    name: '斯莱德',
    shortName: '斯莱德',
    unit: 'Vivid BAD SQUAD',
    role: '双子对手斯莱德',
    aliases: ['斯莱德', 'slade']
  },
  v2_sub_rivalidol_akari: {
    name: '明里',
    shortName: '明里',
    unit: 'MORE MORE JUMP!',
    role: '对手偶像明里',
    aliases: ['明里', 'akari']
  },
  v2_sub_rivalidol_chiharu: {
    name: '千春',
    shortName: '千春',
    unit: 'MORE MORE JUMP!',
    role: '对手偶像千春',
    aliases: ['千春', 'chiharu']
  },
  v2_sub_rivalidol_yu: {
    name: '悠',
    shortName: '悠',
    unit: 'MORE MORE JUMP!',
    role: '对手偶像悠',
    aliases: ['悠', 'yu']
  }
}

/** 主角 slug → 中文名（用于幼年/童年模型命名） */
const CHAR_SLUGS = [
  'ichika',
  'saki',
  'honami',
  'shiho',
  'minori',
  'haruka',
  'airi',
  'shizuku',
  'kohane',
  'an',
  'akito',
  'touya',
  'tsukasa',
  'emu',
  'nene',
  'rui',
  'kanade',
  'mafuyu',
  'ena',
  'mizuki'
]
const CHAR_META_BY_SLUG = Object.fromEntries(
  CHAR_SLUGS.map((slug, index) => [slug, CHAR_META[index + 1]])
)

const CHILD_MODEL_RE = /^(?:v2_)?sub_(?:child(?:10)?_)?([a-z]+?)(?:child\d*(?:_js)?)?$/

/** 幼年/小学时期模型：sub_*child* / v2_sub_child* / v2_sub_child10_* */
function childModelMeta(id) {
  if (!id.includes('child')) return null
  const match = CHILD_MODEL_RE.exec(id)
  const char = match ? CHAR_META_BY_SLUG[match[1]] : null
  if (!char) return null
  const elementary = id.includes('child10') || id.includes('_js')
  const ageLabel = elementary ? '小学时期' : '幼年时期'
  const verTag = id.startsWith('v2_') ? '(新版)' : ''
  return {
    name: `幼年${char.name}`,
    shortName: `幼年${char.shortName}`,
    unit: char.unit,
    outfitCategory: '童年',
    outfitLabel: `${ageLabel}${verTag}`,
    aliases: [
      `幼年${char.name}`,
      `幼年${char.shortName}`,
      `童年${char.name}`,
      `童年${char.shortName}`,
      `小时候的${char.name}`,
      `小时候的${char.shortName}`,
      elementary ? `小学的${char.shortName}` : `小${char.shortName}`
    ]
  }
}

/** WL3 群演路人剪影：sub_wl3_extraNN */
function wl3ExtraMeta(id) {
  const match = /^sub_wl3_extra(\d+)$/.exec(id)
  if (!match) return null
  const num = match[1]
  return {
    name: `世界连接路人${num}`,
    shortName: `路人${num}`,
    unit: '通用配角',
    outfitCategory: '活动',
    outfitLabel: `WL3 群演路人 ${num}`,
    aliases: [`路人${num}`, '路人', `同学${num}`]
  }
}

function classifyOutfit(modelId, characterId) {
  const clean = modelId.replace(/^v2_/, '')
  const isV2 = modelId.startsWith('v2_')
  const verTag = isV2 ? '新立绘' : ''
  const isVs = typeof characterId === 'number' && characterId >= 21 && characterId <= 26

  if (/black\d*$/i.test(clean)) return { category: '特殊', label: '暗色剪影', isDefault: false }
  if (clean.includes('child')) return { category: '特殊', label: '幼年时期', isDefault: false }
  if (/^clb\d+_/i.test(clean)) return { category: '联动', label: '联动服装', isDefault: false }
  if (clean.includes('april')) return { category: '活动', label: '愚人节限定服', isDefault: false }

  const suffix = clean.replace(/^\d{2}[a-z]+_/, '')
  if (suffix === 'normal') {
    return {
      category: '常服',
      label: isV2 ? '日常常服(新版)' : '日常常服',
      isDefault: !isV2
    }
  }
  if (suffix.startsWith('casual'))
    return { category: '私服', label: `私服${verTag ? `(${verTag})` : ''}`, isDefault: false }
  if (suffix.startsWith('school'))
    return { category: '校服', label: `校服${verTag ? `(${verTag})` : ''}`, isDefault: false }
  if (suffix.startsWith('jc')) return { category: '校服', label: '初中校服', isDefault: false }
  if (suffix.startsWith('unit') || suffix.startsWith('longunit'))
    return { category: '队服', label: `团体队服${verTag ? `(${verTag})` : ''}`, isDefault: false }
  if (suffix.includes('darkunit'))
    return { category: '队服', label: `暗色队服${verTag ? `(${verTag})` : ''}`, isDefault: false }
  if (suffix.startsWith('sports'))
    return { category: '运动服', label: '运动服/体操服', isDefault: false }
  if (suffix.startsWith('swim')) return { category: '泳装', label: '泳装', isDefault: false }
  if (suffix.startsWith('pajamas')) return { category: '私服', label: '睡衣', isDefault: false }
  if (suffix.startsWith('parttime'))
    return { category: '打工服', label: '打工服', isDefault: false }
  if (suffix.startsWith('lesson')) return { category: '运动服', label: '练习服', isDefault: false }
  if (suffix.startsWith('culture'))
    return { category: '活动', label: '文化祭服装', isDefault: false }
  if (suffix.startsWith('yukata') || suffix.startsWith('kimono') || suffix.startsWith('haregi')) {
    return { category: '和服', label: '和服/浴衣', isDefault: false }
  }
  if (suffix.startsWith('christmas'))
    return { category: '活动', label: '圣诞服装', isDefault: false }
  if (suffix.startsWith('wedding') || suffix.startsWith('tuxedo'))
    return { category: '礼服', label: '礼服', isDefault: false }
  if (suffix.startsWith('archery')) return { category: '活动', label: '弓道服', isDefault: false }
  if (suffix.startsWith('priestess')) return { category: '活动', label: '巫女服', isDefault: false }
  if (suffix.startsWith('police')) return { category: '活动', label: '警服', isDefault: false }
  if (suffix.startsWith('tenniswear'))
    return { category: '运动服', label: '网球服', isDefault: false }
  if (suffix.includes('fancostume'))
    return { category: '演出服', label: `粉丝应援演出服(${suffix})`, isDefault: false }
  if (suffix.startsWith('cloth'))
    return { category: '演出服', label: `活动演出服(${suffix})`, isDefault: false }

  if (isVs) {
    if (suffix.startsWith('band'))
      return {
        category: '队服',
        label: `教室世界(L/n风)${verTag ? `(${verTag})` : ''}`,
        isDefault: false
      }
    if (suffix.startsWith('idol'))
      return {
        category: '队服',
        label: `舞台世界(MMJ风)${verTag ? `(${verTag})` : ''}`,
        isDefault: false
      }
    if (suffix.startsWith('street'))
      return {
        category: '队服',
        label: `街头世界(VBS风)${verTag ? `(${verTag})` : ''}`,
        isDefault: false
      }
    if (suffix.startsWith('wonder'))
      return {
        category: '队服',
        label: `乐园世界(WxS风)${verTag ? `(${verTag})` : ''}`,
        isDefault: false
      }
    if (suffix.startsWith('night'))
      return {
        category: '队服',
        label: `无人世界(25时风)${verTag ? `(${verTag})` : ''}`,
        isDefault: false
      }
  }

  return { category: '活动', label: `特别服装(${suffix})`, isDefault: false }
}

async function mapPool(items, limit, worker) {
  let i = 0
  const out = new Array(items.length)
  await Promise.all(
    Array.from({ length: Math.max(1, limit) }, async () => {
      while (i < items.length) {
        const idx = i++
        out[idx] = await worker(items[idx], idx)
      }
    })
  )
  return out
}

async function fetchJsonWithBackup(relPath) {
  for (const origin of [STORAGE_ORIGIN, STORAGE_BACKUP_ORIGIN]) {
    try {
      const r = await fetch(`${origin}${relPath}`)
      if (r.ok) return await r.json()
    } catch {
      // try backup
    }
  }
  throw new Error(`failed to fetch ${relPath}`)
}

async function buildModelsMetadata(existingFile) {
  let existingModels = {}
  if (fs.existsSync(existingFile)) {
    try {
      existingModels = JSON.parse(fs.readFileSync(existingFile, 'utf-8')).models || {}
    } catch {
      existingModels = {}
    }
  }

  const [modelListing, motionListing] = await Promise.all([
    fetchJsonWithBackup('/listings/jp/canonical/live2d-model'),
    fetchJsonWithBackup('/listings/jp/canonical/live2d-motions').catch(() => ({ assets: [] }))
  ])
  const motionSetIds = new Set(
    (motionListing.assets || [])
      .map((a) => /^live2d\/motion\/([^/]+)\//.exec(a.name || '')?.[1])
      .filter(Boolean)
  )
  const seenIds = new Set()
  const indexModels = []
  for (const asset of modelListing.assets || []) {
    const id = /^live2d\/model\/([^/]+)\//.exec(asset.name || '')?.[1]
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)
    const charMatch = /^(?:v2_)?(?:clb\d+_)?(0[1-9]|1\d|2[0-6])[a-z]+/.exec(id)
    const characterId = charMatch ? Number(charMatch[1]) : null
    const kind = characterId !== null ? 'character' : /^(?:v2_)?sub_/.test(id) ? 'sub' : 'mob'
    const baseStem = id.replace(/^v2_/, '').replace(/_\d+$/, '')
    const hasMotion =
      motionSetIds.has(`${id}_motion_base`) ||
      motionSetIds.has(`${baseStem}_motion_base`) ||
      Boolean(charMatch)
    indexModels.push({
      id,
      bundle: `live2d/model/${id}`,
      kind,
      characterId,
      motion: hasMotion ? '1' : null
    })
  }

  const candidates = indexModels.filter((m) => {
    if (/black\d*$/i.test(m.id)) return false
    if (m.kind === 'character' && typeof m.characterId === 'number') return true
    if (NOTABLE_SUB_MAP[m.id]) return true
    if (m.kind === 'sub' && m.motion) return true
    return false
  })

  console.log(`Resolving model3 paths for ${candidates.length} cloud models...`)
  const resolved = await mapPool(candidates, 24, async (entry) => {
    // 始终回查当前包目录：云端更新 model3.json 后旧路径会失效，继续沿用会导致反复重下
    let model3Path = ''
    const previousPath = existingModels[entry.id]?.model3Path || ''
    try {
      const dirListing = await fetchJsonWithBackup(`/sekai-jp-assets/${entry.bundle}/`)
      const model3Files = (dirListing.files || []).filter(
        (f) => typeof f.name === 'string' && f.name.endsWith('.model3.json')
      )
      const kept = model3Files.find((f) => f.name === previousPath)
      const chosen = kept || model3Files[0]
      if (chosen) model3Path = chosen.name
    } catch {
      // 网络失败时沿用旧路径
    }
    if (!model3Path) model3Path = previousPath
    if (!model3Path) model3Path = `${entry.id}.model3.json`

    const charMeta = typeof entry.characterId === 'number' ? CHAR_META[entry.characterId] : null
    const childMeta = childModelMeta(entry.id)
    const wl3Meta = wl3ExtraMeta(entry.id)
    const subMeta = NOTABLE_SUB_MAP[entry.id]
    const outfit = classifyOutfit(entry.id, entry.characterId)

    let name = charMeta?.name || subMeta?.name || entry.id
    let shortName = charMeta?.shortName || subMeta?.shortName || entry.id
    let unit = charMeta?.unit || subMeta?.unit || '联动/特别'
    let outfitCategory = outfit.category
    let outfitLabel = subMeta ? subMeta.role : outfit.label
    let aliases = subMeta?.aliases || []

    if (entry.id.startsWith('v2_sub_sanrio_')) {
      const slug = entry.id.replace('v2_sub_sanrio_', '')
      name = `三丽鸥·${slug}`
      shortName = slug
      unit = '联动'
    } else if (entry.id.startsWith('v2_sub_enst_')) {
      const slug = entry.id.replace('v2_sub_enst_', '').replace(/^\d+/, '')
      name = `偶像梦幻祭·${slug}`
      shortName = slug.split('_')[0]
      unit = '联动'
    } else if (entry.id.startsWith('v2_sub_egg_')) {
      const slug = entry.id.replace('v2_sub_egg_', '').replace(/^\d+_/, '')
      name = `拓麻歌子·${slug}`
      shortName = slug.split('_')[0]
      unit = '联动'
    }

    if (childMeta) {
      name = childMeta.name
      shortName = childMeta.shortName
      unit = childMeta.unit
      outfitCategory = childMeta.outfitCategory
      outfitLabel = childMeta.outfitLabel
      aliases = childMeta.aliases
    } else if (wl3Meta) {
      name = wl3Meta.name
      shortName = wl3Meta.shortName
      unit = wl3Meta.unit
      outfitCategory = wl3Meta.outfitCategory
      outfitLabel = wl3Meta.outfitLabel
      aliases = wl3Meta.aliases
    }

    const variant = path.posix.basename(model3Path, '.model3.json')
    const model3Name = path.posix.basename(model3Path)

    const record = {
      id: entry.id,
      characterId: entry.characterId ?? null,
      kind: entry.kind || (entry.characterId ? 'character' : 'sub'),
      name,
      shortName,
      unit,
      outfitCategory,
      outfitLabel,
      isDefault: Boolean(outfit.isDefault && !subMeta && !childMeta && !wl3Meta),
      isSubCharacter: !charMeta,
      model3Path,
      cloudPath: `cloud/${entry.id}/${variant}/${model3Name}`
    }
    if (aliases.length > 0) record.aliases = aliases
    return [entry.id, record]
  })

  const models = {}
  for (const pair of resolved) {
    if (pair) models[pair[0]] = pair[1]
  }
  return models
}

function classifySe(id, contextText) {
  const lower = id.toLowerCase()
  const ctx = contextText || ''

  if (lower.startsWith('se_walk_')) {
    const gender = lower.includes('women') ? '女性' : lower.includes('men') ? '男性' : ''
    return {
      category: '脚步',
      description: `${gender}走动脚步声（${id}）`,
      tags: ['脚步', '走动', ...(gender ? [gender] : [])]
    }
  }
  if (lower.startsWith('se_run_')) {
    const gender = lower.includes('women') ? '女性' : lower.includes('men') ? '男性' : ''
    return {
      category: '脚步',
      description: `${gender}匆忙奔跑脚步声（${id}）`,
      tags: ['脚步', '奔跑', ...(gender ? [gender] : [])]
    }
  }
  if (/se00043|se00044|se00001|door/.test(lower)) {
    return {
      category: '开关门',
      description: `开关门 / 推门进出声（${id}）`,
      tags: ['门', '开门', '关门']
    }
  }
  if (/se00004|se00183|phone|ring/.test(lower)) {
    return {
      category: '手机通知',
      description: `手机消息提示音 / 屏幕操作音（${id}）`,
      tags: ['手机', '消息', '通知']
    }
  }
  if (/se00084|se00098|call/.test(lower)) {
    return {
      category: '语音通话',
      description: `Nightcord / 语音通话连线提示音（${id}）`,
      tags: ['通话', 'Nightcord', '上线']
    }
  }
  if (/se00122|paper|book|page/.test(lower)) {
    return {
      category: '纸张乐谱',
      description: `翻动纸张 / 乐谱 / 笔记本声（${id}）`,
      tags: ['纸张', '乐谱', '笔记本']
    }
  }
  if (/se00007|se00320|key|mouse|pc/.test(lower)) {
    return {
      category: '键盘鼠标',
      description: `电脑键盘敲击 / 鼠标 / 编曲操作声（${id}）`,
      tags: ['电脑', '键盘', '编曲']
    }
  }
  if (/se00249|bell|chime/.test(lower)) {
    return {
      category: '校园铃声',
      description: `校园上下课铃声 / 钟声（${id}）`,
      tags: ['校园', '铃声', '钟声']
    }
  }
  if (/se00075|camera|shutter/.test(lower)) {
    return { category: '拍摄快门', description: `相机快门拍照声（${id}）`, tags: ['相机', '拍照'] }
  }
  if (/se00053|se00092|sekai|transition/.test(lower)) {
    return {
      category: '世界观转场',
      description: `回忆白光 / SEKAI 转场氛围音效（${id}）`,
      tags: ['回忆', '转场', 'SEKAI']
    }
  }
  if (/se00034|crowd/.test(lower)) {
    return {
      category: '人群环境',
      description: `人群喧闹 / 会场环境背景音（${id}）`,
      tags: ['人群', '环境', '会场']
    }
  }
  if (/se00028/.test(lower)) {
    return {
      category: '心跳惊觉',
      description: `突然惊觉 / 心头一震音效（${id}）`,
      tags: ['惊讶', '震动', '转折']
    }
  }
  if (/se00055/.test(lower)) {
    return {
      category: '日常动作',
      description: `起身 / 衣物摩擦 / 拿取背包物声（${id}）`,
      tags: ['衣物', '拿取', '起身']
    }
  }
  if (/se00097/.test(lower)) {
    return {
      category: '气氛凝滞',
      description: `脚步骤停 / 气氛凝固轻响（${id}）`,
      tags: ['停顿', '紧张']
    }
  }

  // 从共现对白推理常见动作音效语义
  if (/开门|推门|关门|进屋|敲门/.test(ctx)) {
    return {
      category: '开关门',
      description: `门窗开关 / 进出房门音效（${id}）`,
      tags: ['门', '进出']
    }
  }
  if (/脚步|跑|走近|冲/.test(ctx)) {
    return {
      category: '脚步',
      description: `角色走动 / 奔跑脚步音效（${id}）`,
      tags: ['脚步', '移动']
    }
  }
  if (/手机|信息|消息|短信|通知|电话/.test(ctx)) {
    return {
      category: '手机通知',
      description: `手机通知 / 电话提示音效（${id}）`,
      tags: ['手机', '通知']
    }
  }
  if (/掌声|拍手|欢呼|观众|舞台|灯光/.test(ctx)) {
    return {
      category: '舞台演出',
      description: `演出掌声 / 欢呼 / 舞台音效（${id}）`,
      tags: ['舞台', '掌声', '演出']
    }
  }
  if (/雨|雷|风|海浪|水|雪/.test(ctx)) {
    return {
      category: '天气自然',
      description: `雨声 / 风声 / 自然环境音效（${id}）`,
      tags: ['自然', '天气']
    }
  }
  if (/乐器|吉他|贝斯|鼓|钢琴|琴弦|试音/.test(ctx)) {
    return {
      category: '乐器音乐',
      description: `乐器拨弦 / 试音 / 音乐创作音效（${id}）`,
      tags: ['乐器', '音乐']
    }
  }
  if (/杯|茶|咖啡|碗|盘|吃|喝/.test(ctx)) {
    return {
      category: '餐饮器皿',
      description: `端放茶杯 / 餐具与餐饮声（${id}）`,
      tags: ['餐饮', '日常物品']
    }
  }
  if (lower.startsWith('se_event_')) {
    const slug = id.replace(/^se_event_/i, '').replace(/_\d+.*$/, '')
    return {
      category: '活动专属',
      description: `活动剧情专属音效：${slug || id}`,
      tags: ['活动', slug].filter(Boolean)
    }
  }
  return {
    category: '日常环境',
    description: `剧情环境与动作音效（${id}）`,
    tags: ['剧情', '日常']
  }
}

async function buildSeSemantics({ cacheDir, catalogCache, existingFile }) {
  let seEntries = []
  if (fs.existsSync(catalogCache)) {
    try {
      const cat = JSON.parse(fs.readFileSync(catalogCache, 'utf-8'))
      if (Array.isArray(cat.se)) seEntries = cat.se
    } catch {
      // ignore
    }
  }
  try {
    const seDirs = await fetchJsonWithBackup('/sekai-jp-assets/sound/scenario/se/')
    for (const dir of seDirs.directories || []) {
      const listing = await fetchJsonWithBackup(`/sekai-jp-assets/sound/scenario/se/${dir}/`).catch(
        () => ({ files: [] })
      )
      for (const f of listing.files || []) {
        if (typeof f.name === 'string') {
          const id = f.name.replace(/\.[^.]+$/, '')
          seEntries.push({ id })
        }
      }
    }
  } catch {
    // offline fallback
  }
  let existingCues = {}
  if (existingFile && fs.existsSync(existingFile)) {
    try {
      existingCues = JSON.parse(fs.readFileSync(existingFile, 'utf-8')).cues || {}
    } catch {
      existingCues = {}
    }
  }

  // 从语料收集 SE 周边台词上下文
  const seContext = new Map()
  const dirs = [
    ...(DEFAULT_CN_CORPUS ? [DEFAULT_CN_CORPUS] : []),
    path.join(cacheDir, 'cn_events'),
    path.join(cacheDir, 'cn_stories')
  ]
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      let s
      try {
        s = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'))
      } catch {
        continue
      }
      const snippets = s.Snippets || []
      const talks = s.TalkData || []
      const sounds = s.SoundData || []
      for (let i = 0; i < snippets.length; i++) {
        const sn = snippets[i]
        if (sn.Action !== 7) continue
        const sd = sounds[sn.ReferenceIndex]
        if (!sd?.Se) continue
        const near = []
        for (let j = Math.max(0, i - 1); j <= Math.min(snippets.length - 1, i + 2); j++) {
          if (snippets[j].Action === 1) {
            const body = talks[snippets[j].ReferenceIndex]?.Body
            if (body) near.push(String(body).replace(/\s+/g, ' ').slice(0, 40))
          }
        }
        if (near.length > 0) {
          const prev = seContext.get(sd.Se) || []
          if (prev.length < 4) {
            prev.push(...near)
            seContext.set(sd.Se, prev)
          }
        }
      }
    }
  }

  const allSeIds = new Set([...Object.keys(existingCues), ...seEntries.map((e) => e.id)])
  for (const key of seContext.keys()) allSeIds.add(key)

  const cues = {}
  for (const id of [...allSeIds].sort()) {
    const baseId = id.replace(/(?:_b)?_\d+$/, '')
    const ctx = (seContext.get(id) || seContext.get(baseId) || []).join(' ')
    const info = existingCues[id]
      ? {
          category: existingCues[id].category,
          description: existingCues[id].description,
          tags: existingCues[id].tags
        }
      : classifySe(id, ctx)
    cues[id] = {
      id,
      file: `${id}.mp3`,
      category: info.category,
      description: info.description,
      tags: info.tags
    }
  }
  return cues
}

async function main() {
  const models = await buildModelsMetadata(DEFAULT_MODEL_OUT)
  fs.mkdirSync(path.dirname(DEFAULT_MODEL_OUT), { recursive: true })
  fs.writeFileSync(
    DEFAULT_MODEL_OUT,
    `${JSON.stringify(
      {
        format: 'msst.model-metadata/1',
        generatedAt: new Date().toISOString(),
        models
      },
      null,
      2
    )}\n`,
    'utf-8'
  )

  const cues = await buildSeSemantics({
    cacheDir: DEFAULT_CACHE_DIR,
    catalogCache: DEFAULT_CATALOG_CACHE,
    existingFile: DEFAULT_SE_OUT
  })
  fs.writeFileSync(
    DEFAULT_SE_OUT,
    `${JSON.stringify(
      {
        format: 'msst.se-semantics/1',
        generatedAt: new Date().toISOString(),
        cues
      },
      null,
      2
    )}\n`,
    'utf-8'
  )
  console.log(
    `wrote ${Object.keys(models).length} models to ${DEFAULT_MODEL_OUT} and ${Object.keys(cues).length} SE cues to ${DEFAULT_SE_OUT}`
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
