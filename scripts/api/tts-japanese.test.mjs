/**
 * PLAN SNAPSHOT — 与 doc/moesekai-parity-plan.md 同步维护。
 *
 * 问题 3：IrodoriTTS 只能读日文。
 * 宿主必须把空/中文 ttsText 补成日文；renderer 对 Irodori 再做最后一道校验，
 * 非日文直接拒绝合成，绝不退回中文 content。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  isJapaneseText,
  hasTranslationContent,
  collectTtsTargets,
  ensureJapaneseTtsText,
  TtsTextTranslationError,
  stripZeroWidthChars,
  hasZeroWidthChars,
  cleanTtsText,
  normalizeKnownPjskTtsNames
} = require('../../out-host/host/ai/ttsText.js')
const {
  selectSpeechText,
  isJapaneseSpeechText,
  needsJapaneseTtsPreflight
} = require('../../out-host/common/tts/speechText.js')

const talk = (content, ttsText = '') => ({
  type: 'Talk',
  wait: false,
  delay: 0,
  data: { speaker: 'A', content, modelId: 1, ttsText }
})

test('Japanese detection uses kana and treats Chinese/empty as needing translation', () => {
  assert.equal(isJapaneseText('こんにちは、今日も練習しよう'), true)
  assert.equal(isJapaneseText('ハロー！'), true)
  assert.equal(isJapaneseText('你好，今天也一起练习吧'), false)
  assert.equal(isJapaneseText('已经很晚了'), false)
  assert.equal(isJapaneseText('已经这么晚了'), false)
  assert.equal(isJapaneseText(''), false)
  assert.equal(isJapaneseText('……'), false)
  // 官方日文台词允许纯汉字 + 标点（没有假名），不能被当成漏翻
  assert.equal(isJapaneseText('瑞希、私…………'), true)
  assert.equal(isJapaneseText('瑞希——'), true)
  assert.equal(isJapaneseText('——瑞希！！'), true)
  assert.equal(isJapaneseText('了解'), true)
  assert.equal(isJapaneseText('無言'), true)
  assert.equal(isJapaneseText('感謝'), true)
  assert.equal(isJapaneseText('給与'), true)
  assert.equal(isJapaneseText('瑞希，我…………'), false)
  assert.equal(isJapaneseSpeechText('ありがとう'), true)
  assert.equal(isJapaneseSpeechText('谢谢'), false)
  assert.equal(isJapaneseSpeechText('瑞希……！'), true)
})

test('Japanese sentence with a leftover simplified-Chinese fragment is sent back for translation', () => {
  // 线上出现过的真实漏翻：句中有假名，但半句中文留在日文里，Irodori 会念不出来或念错
  assert.equal(isJapaneseSpeechText('……うん。那些は、もう聞かない。'), false)
  assert.equal(isJapaneseSpeechText('你们的歌をそのまま再現したいわけでもないんです'), false)
  assert.equal(isJapaneseSpeechText('お医者さんでも，其它でも、今は答えられません。'), false)
  // 台词在讨论中文汉字时，日文译文会保留「吧」「呀」这类被引号括起的原字；
  // 只要假名在引号外、且引号里是短中文词，不应被当成漏翻。
  assert.equal(
    isJapaneseSpeechText(
      'KAITOの「唱」の字、すごくきれいだね。最後の「吧」の字は私が締めくくるよ。'
    ),
    true
  )
  assert.equal(isJapaneseSpeechText('「你们的歌をそのまま再現したい」'), false)
  assert.equal(isJapaneseSpeechText('「你们今天去哪里呀」'), false)
  // 日文常用字形不能被误伤（写/真/対/聴/時/間/見/話/語/誰/謝/楽/動/場/気/様/両 等都是合法日文）
  for (const text of [
    '写真は消さないでね。',
    '記者さんが補足しました。',
    '本当に分かりません。',
    '対話を聴いて、時間を見て話す。',
    '語り手が誰なのか、謝礼の話。',
    '楽しい動物の写真と場所。',
    '気温の変化、様子、両方。',
    'それでも、自分の言葉で言ってくれ。',
    'テレビのドラマを見たの？'
  ]) {
    assert.equal(isJapaneseSpeechText(text), true, text)
  }
  assert.equal(selectSpeechText('irodori', '那些はもう聞かない。', '那些はもう聞かない。'), null)
})

test('Japanese preflight only runs for enabled Irodori TTS', () => {
  assert.equal(needsJapaneseTtsPreflight({ enabled: true, provider: 'irodori' }), true)
  assert.equal(needsJapaneseTtsPreflight({ enabled: false, provider: 'irodori' }), false)
  assert.equal(needsJapaneseTtsPreflight({ enabled: true, provider: 'gpt-sovits' }), false)
})

test('collectTtsTargets finds empty and Chinese ttsText but keeps Japanese', () => {
  const story = {
    models: [],
    images: [],
    snippets: [
      talk('今天也一起练吧。', ''),
      talk('嗯。', 'うん。'),
      talk('已经这么晚了。', '已经很晚了')
    ]
  }
  assert.deepEqual(
    collectTtsTargets(story).map((target) => target.snippetIndex),
    [0, 2]
  )
})

test('official corpus with kanji-only ttsText passes the preflight unchanged', async () => {
  const localFile = new URL(
    '../../resources/stories/event_145_08.sekai-story.json',
    import.meta.url
  )
  const fallbackRoot = process.env.MSS_RESOURCE_DIR?.trim()
  const filePath = existsSync(localFile)
    ? localFile
    : fallbackRoot
      ? `${fallbackRoot.replace(/[\\/]+$/, '')}/stories/event_145_08.sekai-story.json`
      : localFile
  const story = existsSync(filePath)
    ? JSON.parse(readFileSync(filePath, 'utf8'))
    : {
        models: [],
        images: [],
        snippets: [
          talk('瑞希，我……', '瑞希、私…………'),
          talk('明白了', '了解'),
          talk('无言', '無言'),
          talk('感谢', '感謝'),
          talk('……', '……')
        ]
      }
  assert.deepEqual(
    collectTtsTargets(story).map((target) => target.snippetIndex),
    [],
    'official kanji-only ttsText must not be queued for translation'
  )
  let translateCalls = 0
  const result = await ensureJapaneseTtsText(
    story,
    async () => {
      translateCalls += 1
      return []
    },
    { info() {}, warn() {} },
    { strict: true }
  )
  assert.equal(translateCalls, 0)
  assert.equal(result.translated, 0)
  assert.deepEqual(result.missing, [])
})

test('collectTtsTargets ignores punctuation-only Talk that needs no translation', () => {
  const story = {
    models: [],
    images: [],
    snippets: [talk('……', ''), talk('——♪', ''), talk('！？', ''), talk('OK！', '')]
  }
  assert.equal(hasTranslationContent('……'), false)
  assert.equal(hasTranslationContent('——♪'), false)
  assert.equal(hasTranslationContent('OK！'), true)
  // 纯标点不进入翻译队列；含拉丁字母/数字的行仍然需要处理
  assert.deepEqual(
    collectTtsTargets(story).map((target) => target.snippetIndex),
    [3]
  )
})

test('ensureJapaneseTtsText translates only missing/non-Japanese lines', async () => {
  const story = {
    models: [],
    images: [],
    snippets: [
      talk('今天也一起练吧。', ''),
      talk('嗯。', 'うん。'),
      talk('已经这么晚了。', '已经很晚了')
    ]
  }
  const calls = []
  const result = await ensureJapaneseTtsText(
    story,
    async (texts) => {
      calls.push(texts)
      return texts.map((_, index) =>
        index === 0 ? '今日も一緒に練習しよう。' : 'もうこんな時間。'
      )
    },
    { info() {}, warn() {} }
  )
  assert.deepEqual(calls, [['今天也一起练吧。', '已经这么晚了。']])
  assert.equal(result.translated, 2)
  assert.deepEqual(result.missing, [])
  assert.equal(story.snippets[0].data.ttsText, '今日も一緒に練習しよう。')
  assert.equal(story.snippets[1].data.ttsText, 'うん。')
  assert.equal(story.snippets[2].data.ttsText, 'もうこんな時間。')
})

test('ensureJapaneseTtsText strict preflight passes when only punctuation is left', async () => {
  const story = { models: [], images: [], snippets: [talk('……', ''), talk('嗯。', 'うん。')] }
  const result = await ensureJapaneseTtsText(
    story,
    async () => {
      throw new Error('不应为纯标点调用翻译')
    },
    { info() {}, warn() {} },
    { strict: true }
  )
  assert.equal(result.translated, 0)
  assert.deepEqual(result.missing, [])
})

test('ensureJapaneseTtsText retries remaining lines with a smaller batch', async () => {
  const story = {
    models: [],
    images: [],
    snippets: [talk('今天也一起练吧。', ''), talk('已经这么晚了。', '')]
  }
  let calls = 0
  const result = await ensureJapaneseTtsText(
    story,
    async (texts) => {
      calls += 1
      // 第一轮返回长度不对，模拟模型漏掉一条；第二轮按小批量补齐
      if (calls === 1) return ['今日も一緒に練習しよう。']
      return texts.map((_, index) =>
        index === 0 ? '今日も一緒に練習しよう。' : 'もうこんな時間。'
      )
    },
    { info() {}, warn() {} },
    { strict: true }
  )
  assert.equal(calls, 2)
  assert.equal(result.missing.length, 0)
  assert.equal(story.snippets[0].data.ttsText, '今日も一緒に練習しよう。')
  assert.equal(story.snippets[1].data.ttsText, 'もうこんな時間。')
})

test('ensureJapaneseTtsText runs translation batches concurrently', async () => {
  const story = {
    models: [],
    images: [],
    snippets: Array.from({ length: 6 }, (_, index) => talk(`第${index}句中文台词。`, ''))
  }
  let active = 0
  let maxActive = 0
  const translate = async (texts) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 20))
    active -= 1
    // 必须真的返回日文：「中文原文 + です」现在会被判成漏翻而进入补翻轮次
    return texts.map((text) => `セリフ${text.length}です`)
  }
  const result = await ensureJapaneseTtsText(
    story,
    translate,
    { info() {}, warn() {} },
    {
      chunkSize: 2,
      concurrency: 3
    }
  )
  assert.equal(result.translated, 6)
  assert.deepEqual(result.missing, [])
  // 6 条 / 每批 2 条 = 3 批，应当同时发出
  assert.equal(maxActive, 3)
  assert.ok(story.snippets.every((snippet) => snippet.data.ttsText.endsWith('です')))
})

test('ensureJapaneseTtsText can still translate serially when concurrency is 1', async () => {
  const story = {
    models: [],
    images: [],
    snippets: Array.from({ length: 4 }, (_, index) => talk(`第${index}句中文台词。`, ''))
  }
  let active = 0
  let maxActive = 0
  await ensureJapaneseTtsText(
    story,
    async (texts) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return texts.map((text) => `${text}です`)
    },
    { info() {}, warn() {} },
    { chunkSize: 2, concurrency: 1 }
  )
  assert.equal(maxActive, 1)
})

test('ensureJapaneseTtsText keeps missing lines and can fail strictly', async () => {
  const story = { models: [], images: [], snippets: [talk('今天也一起练吧。', '')] }
  const warnings = []
  const result = await ensureJapaneseTtsText(story, async () => ['今天也一起练吧。'], {
    info() {},
    warn: (message) => warnings.push(message)
  })
  assert.equal(result.translated, 0)
  assert.deepEqual(result.missing, [0])
  assert.ok(warnings.some((message) => message.includes('不是日文')))
  await assert.rejects(
    ensureJapaneseTtsText(
      story,
      async () => ['今天也一起练吧。'],
      { info() {}, warn() {} },
      { strict: true }
    ),
    TtsTextTranslationError
  )
})

test('Irodori selection never falls back to Chinese content', () => {
  assert.equal(selectSpeechText('irodori', 'こんにちは', '你好'), 'こんにちは')
  assert.equal(selectSpeechText('irodori', '', '你好'), null)
  assert.equal(selectSpeechText('irodori', '你好', '你好'), null)
  assert.equal(selectSpeechText('gpt-sovits', '', '你好'), '你好')
  assert.equal(selectSpeechText('gpt-sovits', 'こんにちは', '你好'), 'こんにちは')
})

test('zero-width chars are stripped while Irodori TTS emojis (including ZWJ 😮‍💨) are preserved', async () => {
  assert.equal(hasZeroWidthChars('（只要多停顿半秒……\u200b\n我全都会察觉到的。）'), true)
  assert.equal(hasZeroWidthChars('😮‍💨はぁ……'), false, 'ZWJ inside 😮‍💨 must not be flagged as leak')
  assert.equal(stripZeroWidthChars('\ufeff😮‍💨はぁ……\u200b'), '😮‍💨はぁ……')
  assert.equal(cleanTtsText('\u200b🌬️はぁ……\ufeff🥺'), '🌬️はぁ……🥺')

  const story = {
    models: [],
    images: [],
    snippets: [
      talk('只要多停顿半秒……\u200b\n我全都会察觉到的。', ''),
      talk('叹气', '\u200b😮‍💨はぁ……そうだよね。')
    ]
  }
  await ensureJapaneseTtsText(
    story,
    async () => ['\u200b🥺ほんの少し言葉に詰まる間も……分かっちゃうんだ。\ufeff'],
    { info() {}, warn() {} }
  )
  assert.equal(story.snippets[0].data.content.includes('\u200b'), false)
  assert.equal(story.snippets[0].data.ttsText, '🥺ほんの少し言葉に詰まる間も……分かっちゃうんだ。')
  assert.equal(story.snippets[1].data.ttsText, '😮‍💨はぁ……そうだよね。')
})

test('simplified PJSK character names fail Japanese check and trigger re-translation, while 笑夢 normalizes to えむ', async () => {
  // 线上真实漏网样例：句中有假名，但简体人名字形绕过了旧版校验
  for (const leaked of [
    '……朝っぱらから、誰が来たのよ。笑梦、いきなり玄関にダッシュしないで……',
    '笑梦、宁宁、类、先に食べててくれ！　開けるのは俺が行く！',
    'でも类、次は一緒に行かない。',
    '😰宁々、それは後で……その……',
    '志步はギターを練習してるよ。',
    '穂波じゃなくて穗波だよ。',
    'ありがとう、绘名。',
    '小豆泽こはねの歌。',
    '花里实乃理ちゃん。',
    '晓山瑞希だよ。',
    '凤えむです！',
    '镜音リンと镜音レン。'
  ]) {
    assert.equal(isJapaneseSpeechText(leaked), false, `should reject: ${leaked}`)
  }

  // 合法日文官方写法必须放行（包括云う等日文常用字）
  for (const valid of [
    '😊おれに任せろ！えむ、寧々、類、ちょっと一歩下がっててくれ。',
    '草薙寧々です。',
    '志歩、穂波、絵名、暁山瑞希、小豆沢こはね、花里みのり。',
    '鏡音リン、鏡音レン、鳳えむ。',
    'そう云うわけじゃないよ。'
  ]) {
    assert.equal(isJapaneseSpeechText(valid), true, `should accept: ${valid}`)
  }

  // 笑夢（合法日文汉字但非官方读法）在 cleanTtsText 与预清洗阶段均确定性归一化为 えむ
  assert.equal(normalizeKnownPjskTtsNames('鳳笑夢です！'), '鳳えむです！')
  assert.equal(
    normalizeKnownPjskTtsNames('小笑夢って、本当に優しいんだね。'),
    'えむちゃんって、本当に優しいんだね。'
  )
  assert.equal(
    normalizeKnownPjskTtsNames('笑夢くん、ジャムを取ってくれるかな。'),
    'えむくん、ジャムを取ってくれるかな。'
  )
  assert.equal(cleanTtsText('笑夢、待って！', '宁宁', 'v5-mf'), 'えむ、待って！')
  assert.equal(cleanTtsText('😊笑夢、待って！', '宁宁'), '😊えむ、待って！')

  // 首轮返回含简体「笑梦/宁宁/类」应被拦截并在下一轮重试补翻成官方假名/汉字
  let calls = 0
  const story = {
    models: [],
    images: [],
    snippets: [
      talk('笑梦、宁宁、类，你们先吃着！', ''),
      talk('小笑梦真是个好人呢。', '😊小笑夢って、本当に優しいんだね。')
    ]
  }
  await ensureJapaneseTtsText(
    story,
    async () => {
      calls += 1
      return calls === 1
        ? ['笑梦、宁宁、类、先に食べててくれ！']
        : ['えむ、寧々、類、先に食べててくれ！']
    },
    { info() {}, warn() {} },
    { strict: true }
  )
  assert.equal(calls, 2)
  assert.equal(story.snippets[0].data.ttsText, 'えむ、寧々、類、先に食べててくれ！')
  assert.equal(story.snippets[1].data.ttsText, '😊えむちゃんって、本当に優しいんだね。')
})

test('StoryWriter ttsTranslator includes all 12 WxS pairwiseAddress rules without truncating at 10', async () => {
  const { StoryWriter } = require('../../out-host/host/ai/storyWriter.js')
  const { Logger } = require('tslog')
  let capturedSystem = ''
  const fakeLlm = {
    async chatJson(messages) {
      capturedSystem = messages.find((m) => m.role === 'system')?.content ?? ''
      return { data: ['えむくん、準備はいいかい？'] }
    }
  }
  const writer = new StoryWriter(
    fakeLlm,
    { personaDirs: [], personas: [] },
    {},
    new Logger({ type: 'hidden' }),
    ['平静']
  )
  const pairwiseAddress = [
    { from: '司', to: '笑梦', zh: '笑梦', ja: 'えむ' },
    { from: '司', to: '宁宁', zh: '宁宁', ja: '寧々' },
    { from: '司', to: '类', zh: '类', ja: '類' },
    { from: '宁宁', to: '司', zh: '司', ja: '司' },
    { from: '宁宁', to: '笑梦', zh: '笑梦', ja: 'えむ' },
    { from: '宁宁', to: '类', zh: '类', ja: '類' },
    { from: '笑梦', to: '司', zh: '司君', ja: '司くん' },
    { from: '笑梦', to: '宁宁', zh: '小宁宁', ja: '寧々ちゃん' },
    { from: '笑梦', to: '类', zh: '类君', ja: '類くん' },
    { from: '类', to: '司', zh: '司君', ja: '司くん' },
    { from: '类', to: '宁宁', zh: '宁宁', ja: '寧々' },
    { from: '类', to: '笑梦', zh: '笑梦君', ja: 'えむくん' }
  ]
  const translator = writer.ttsTranslator(undefined, [], pairwiseAddress, null, undefined, [
    'r1',
    'r2',
    'r3',
    'r4',
    'r5',
    'r6',
    'r7',
    'r8',
    'r9-keep-me'
  ])
  await translator(['笑梦君，准备好了吗？'])
  assert.ok(
    capturedSystem.includes('类→笑梦: えむくん'),
    '12th pairwiseAddress rule must not be dropped'
  )
  assert.ok(capturedSystem.includes('r9-keep-me'), '9th userAddressRule must not be dropped')
  assert.ok(capturedSystem.includes('凤笑梦→鳳えむ（えむ；严禁写笑夢/笑梦）'))
})
