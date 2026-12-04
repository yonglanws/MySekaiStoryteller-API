import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractPairwiseAddressBook } from '../../out-host/host/ai/personas.js'
import { lintDialogueFidelity } from '../../out-host/host/ai/dialogueLinter.js'

const entry = (name, shortName, prompt) => ({
  name,
  canonicalName: name,
  aliases: [shortName],
  group: '',
  source: 'config',
  prompt
})

// 以下人设行均摘自真实 PJSK 人设的「人际关系」章节
const RUI = entry(
  '神代类',
  '类',
  [
    '- 人际关系（严格遵守固定称呼与独特称呼习惯）：',
    '  - 天马司（称呼"司"，初见曾叫"天马"）：3-C同班同学、天才导演。',
    '  - 凤笑梦（称呼"笑梦"）：拥有纯粹美好梦想的伙伴。',
    '  - 草薙宁宁（直呼"宁宁"）：青梅竹马。',
    '  - 队外熟人（严格遵守后辈称"××君"、同龄女性称"××小姐"的习惯）：LN称呼"星乃君""咲希君""望月君"。',
    ''
  ].join('\n')
)

const TSUKASA = entry(
  '天马司',
  '司',
  [
    '- 人际关系（严格遵守固定称呼）：',
    '  - 神代类（称呼"类"，偶尔急眼或开场宣言喊全名"神代类"）：3-C同班同学、天才导演。',
    '  - 青柳冬弥（称呼"冬弥"）：因父母相识的幼驯染。',
    '  - 队外熟人（严格对应称呼）：咲希的乐队发小们直呼"一歌""穗波""志步"；MMJ称呼"花里""桐谷""雫"，唯独桃井爱莉因为以前老记成"Happy Everyday"纠正过度，固定连名带姓叫"桃井爱莉"；VBS称呼"小豆泽"（WS头号粉丝）"白石""彰人"（你眼中的赤兔马级脚力）"冬弥"；25时称呼"宵崎同学""朝比奈同学""晓山"（对东云绘名几乎无单独交流，也没意识到她是彰人姐姐）。',
    ''
  ].join('\n')
)

const YUUKI = entry(
  '晓山优希',
  '优希',
  '- 日野森志步、天马咲希：新春逛街时偶遇并一起挑过礼物，印象里是很有朝气的可爱女孩子，会亲切叫她们"小志步""小咲希"或直呼名字。\n'
)

const ENA = entry(
  '东云绘名',
  '绘名',
  '- 其他熟人：日野森雫（从"日野森同学"改口直呼"雫"）；青柳冬弥（"冬弥君"，彰人超有礼貌的搭档）；亲近的小辈女生加"小"（"小一歌""小穗波""小志步""小实乃理"）；同辈或不算太熟的叫姓+同学（"桐谷同学""小豆泽同学""白石同学"）。\n'
)

const book = (personas, names) => {
  const rules = extractPairwiseAddressBook(personas, names, {})
  const map = new Map(rules.map((rule) => [`${rule.from}>${rule.to}`, rule.zh]))
  for (const rule of rules) if (rule.from === rule.to) assert.fail(`self rule ${rule.from}`)
  // 同一对只留一条
  assert.equal(map.size, rules.length)
  return map
}

test('address book keeps sibling surnames out of a junior peer form and reads inline call lists', () => {
  const withSibling = book([RUI], ['类', '司', '咲希'])
  assert.equal(withSibling.get('类>司'), '司')
  assert.equal(withSibling.get('类>咲希'), '咲希君')

  // 只有类和咲希同场时同样不能把「初见曾叫“天马”」算到咲希头上
  const alone = book([RUI], ['类', '咲希'])
  assert.equal(alone.get('类>咲希'), '咲希君')
  assert.equal(alone.has('咲希>类'), false)
})

test('address book reads quoted call runs with notes, bare surnames and full names, and skips narrative fragments', () => {
  const rules = book(
    [TSUKASA],
    ['司', '东云彰人', '白石杏', '小豆泽心羽', '桃井爱莉', '东云绘名', '青柳冬弥', '神代类']
  )
  assert.equal(rules.get('司>东云彰人'), '彰人')
  assert.equal(rules.get('司>白石杏'), '白石')
  assert.equal(rules.get('司>小豆泽心羽'), '小豆泽')
  assert.equal(rules.get('司>桃井爱莉'), '桃井爱莉')
  assert.equal(rules.get('司>青柳冬弥'), '冬弥')
  assert.equal(rules.get('司>神代类'), '类')
  // 「…也没意识到她是彰人姐姐」不是在叫绘名，也不该抠出「彰人姐」
  assert.equal(rules.has('司>东云绘名'), false)
  for (const zh of rules.values()) {
    assert.ok(!/）|也没|姐姐$|几乎/.test(zh), `narrative fragment leaked: ${zh}`)
  }
})

test('address book treats subject name lists as who is being talked about, not as forms of address', () => {
  const rules = book([YUUKI], ['优希', '天马咲希', '日野森志步'])
  assert.equal(rules.get('优希>天马咲希'), '小咲希')
  assert.equal(rules.get('优希>日野森志步'), '小志步')
  assert.equal(rules.has('天马咲希>晓山优希'), false)
})

test('address book takes the renamed form after 改口 and keeps same-family parentheticals with their owner', () => {
  const rules = book([ENA], ['绘名', '日野森雫', '日野森志步', '青柳冬弥', '白石杏', '小豆泽心羽'])
  assert.equal(rules.get('绘名>日野森雫'), '雫')
  assert.equal(rules.get('绘名>日野森志步'), '小志步')
  assert.equal(rules.get('绘名>青柳冬弥'), '冬弥君')
  assert.equal(rules.get('绘名>白石杏'), '白石同学')
  assert.equal(rules.get('绘名>小豆泽心羽'), '小豆泽同学')
  // 「从“日野森同学”改口…」是雫的旧称，不能落到同样姓日野森的志步头上
  for (const [key, zh] of rules) {
    assert.ok(!(key.endsWith('日野森志步') && zh.includes('日野森同学')), `${key}: ${zh}`)
  }
})

test('lintDialogueFidelity flags surname slips even when the agreed form is the bare given name', () => {
  const plan = {
    cast: [
      { modelId: 1, name: '类', fullName: '神代类' },
      { modelId: 2, name: '司', fullName: '天马司' },
      { modelId: 3, name: '咲希', fullName: '天马咲希' }
    ],
    pairwiseAddress: [
      { from: '类', to: '司', zh: '司' },
      { from: '类', to: '咲希', zh: '咲希君' }
    ]
  }
  const report = lintDialogueFidelity(
    {
      title: '排演',
      lines: [
        {
          id: 'l1',
          speaker: '类',
          content: '司，现在什么都不用说。宁宁去找咲希君了，我和笑梦留下。'
        },
        { id: 'l2', speaker: '类', content: '宁宁去找天马了，我和笑梦留下陪司。' },
        { id: 'l3', speaker: '类', content: '天马家的兄妹，感情真好啊。' },
        { id: 'l4', speaker: '类', content: '天马那家伙，又乱来了。' }
      ]
    },
    plan
  )
  const mismatches = report.issues.filter((issue) => issue.code === 'address_mismatch')
  // l3「天马家的兄妹」是家族说法，不算称呼；l2 句里有「司」，只按咲希那条规则报
  assert.deepEqual([...new Set(mismatches.map((issue) => issue.lineId))].sort(), ['l2', 'l4'])
  assert.ok(
    mismatches.some(
      (issue) =>
        issue.lineId === 'l2' &&
        issue.message.includes('「咲希君」') &&
        issue.message.includes('「天马」')
    )
  )
  // l4 光杆「天马」：同姓的两位各报一次，交给润色阶段按上下文判断在叫谁
  assert.ok(
    mismatches.some((issue) => issue.lineId === 'l4' && issue.message.includes('约定称呼为「司」'))
  )
  assert.ok(
    mismatches.some(
      (issue) => issue.lineId === 'l4' && issue.message.includes('约定称呼为「咲希君」')
    )
  )
})

test('lintDialogueFidelity flags honorifics glued onto a name the speaker is supposed to use bare', () => {
  const report = lintDialogueFidelity(
    {
      title: '排演',
      lines: [
        { id: 'l1', speaker: '笑梦', content: '哇——司君这句，我鸡皮疙瘩都起来了！' },
        { id: 'l2', speaker: '笑梦', content: '咲希酱来了吗？' },
        { id: 'l3', speaker: '笑梦', content: '司，快追啊！小咲希往那边跑了。' },
        { id: 'l4', speaker: '司', content: '公司的人说今天舞台要盘点道具。' }
      ]
    },
    {
      cast: [
        { modelId: 1, name: '笑梦', fullName: '凤笑梦' },
        { modelId: 2, name: '司', fullName: '天马司' },
        { modelId: 3, name: '咲希', fullName: '天马咲希' }
      ],
      pairwiseAddress: [
        { from: '笑梦', to: '司', zh: '司' },
        { from: '笑梦', to: '咲希', zh: '小咲希' }
      ]
    }
  )
  const mismatches = report.issues.filter((issue) => issue.code === 'address_mismatch')
  assert.deepEqual(
    mismatches.map((issue) => issue.lineId),
    ['l1', 'l2']
  )
  assert.ok(mismatches.some((issue) => issue.message.includes('句中却叫成了「司君」')))
  assert.ok(mismatches.some((issue) => issue.message.includes('约定称呼为「小咲希」')))
})
