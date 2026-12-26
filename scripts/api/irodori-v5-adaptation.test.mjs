import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { Logger } from 'tslog'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const irodoriMod = require('../../out-host/common/tts/irodori.js')
const irodoriV5Mod = require('../../out-host/common/tts/irodoriV5.js')
const ttsTextMod = require('../../out-host/host/ai/ttsText.js')
const voiceDirectionMod = require('../../out-host/host/ai/staged/voiceDirection.js')
const { validateAndFixStory } = require('../../out-host/host/ai/validate.js')
const { enforceOfficialStoryInvariants } = require('../../out-host/host/ai/officialLinter.js')
const { CatalogView } = require('../../out-host/host/ai/prompt.js')
const { StoryWriter } = require('../../out-host/host/ai/storyWriter.js')
const { loadHostConfig, IrodoriSchema } = require('../../out-host/host/config.js')

const { buildIrodoriSpeechRequest, sanitizeIrodoriCaption, stripIrodoriMusicNotes } = irodoriMod
const {
  DEFAULT_EMOTION_V5_TAGS,
  V5_MF_TRANSLATE_RULES,
  V5_MF_VOICE_DIRECTION_RULES,
  V5_RF_TRANSLATE_RULES,
  V5_RF_VOICE_DIRECTION_RULES,
  defaultV5TagForEmotion,
  resolveV5StyleCaption,
  sanitizeV5TaggedText,
  stripIrodoriV5Emojis
} = irodoriV5Mod
const { alignStoryTtsEmotionsAndCaptions, cleanTtsText, sanitizeMusicNotes } = ttsTextMod
const {
  applyVoiceDirectionPlan,
  buildEmotionPrompt,
  buildEmotionRepairPrompt,
  normalizeVoiceDirectionPlan
} = voiceDirectionMod

const baseDefaults = {
  model: 'irodori-tts',
  responseFormat: 'wav',
  numSteps: 40,
  cfgScaleText: 3.0,
  cfgScaleCaption: 3.5,
  cfgScaleSpeaker: 5.0,
  durationScale: 1.0,
  chunkingEnabled: true,
  chunkMinChars: 80,
  seed: -1
}

/* eslint-disable no-misleading-character-class -- 测试断言检测单码点级 emoji 残留 */
const EMOJI_CHECK_RE =
  /[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u20E3\u{E0020}-\u{E007F}\u200D\u266A\u266B\u266C\u2669]/u
/* eslint-enable no-misleading-character-class */

const makeView = () =>
  new CatalogView({
    models: [
      {
        id: 1,
        name: '晓山瑞希',
        shortName: '瑞希',
        path: '20mizuki_normal/20mizuki_normal.model3.json',
        motions: ['w-normal-default01'],
        facials: ['face_smile_01', 'face_sad_01', 'face_cry_01'],
        defaultMotion: 'w-normal-default01',
        defaultFacial: 'face_smile_01'
      }
    ],
    images: ['bg_room.jpg'],
    imageDetails: [{ file: 'bg_room.jpg', name: '房间', description: '房间' }],
    voices: [],
    bgm: ['bgm00003.mp3'],
    bgmDetails: [{ file: 'bgm00003.mp3', name: '日常', description: '日常' }]
  })

const makeRawStory = (overrides = {}) => ({
  models: [{ id: 1, path: '20mizuki_normal/20mizuki_normal.model3.json', name: '晓山瑞希' }],
  images: [{ name: '房间', image: 'bg_room.jpg' }],
  snippets: [
    { type: 'ChangeBackgroundImage', wait: false, delay: 0, data: { image: 'bg_room.jpg' } },
    {
      type: 'LayoutAppear',
      wait: true,
      delay: 0,
      data: { modelId: 1, from: { side: 'Center', offset: 0 }, to: { side: 'Center', offset: 0 } }
    },
    {
      type: 'Talk',
      wait: true,
      delay: 0,
      data: {
        speaker: '瑞希',
        content: '这是测试台词。',
        modelId: 1,
        motion: 'w-normal-default01',
        facial: 'face_smile_01',
        ttsText: 'こんにちは😊😭🎵♪',
        emotion: '平静',
        ...overrides
      }
    }
  ]
})

const firstTalkData = (story) => story.snippets.find((s) => s.type === 'Talk').data

// Load renderer TTSService with real common/tts modules and mocked fetch + logger (no network).
function loadTTSService(t, { irodori: irodoriCfg = {}, ...configRest } = {}) {
  const renderer = path.join(root, 'src/renderer/src')
  const sentPayloads = []
  const wav = Buffer.alloc(46)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(38, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24)
  wav.writeUInt32LE(48000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(2, 40)
  const wavBytes = new Uint8Array(wav).buffer

  const context = vm.createContext({
    console,
    fetch: async (_url, init) => {
      sentPayloads.push(JSON.parse(init.body))
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => wavBytes.slice(0)
      }
    },
    AbortController,
    TextDecoder,
    TextEncoder,
    URL,
    DataView,
    Uint8Array,
    ArrayBuffer,
    Math,
    JSON,
    performance: { now: () => 0 },
    Date,
    setTimeout,
    clearTimeout
  })
  class MockLogger {
    info() {}
    error() {}
    debug() {}
    warn() {}
    getSubLogger() {
      return this
    }
  }
  const mocks = new Map([
    [path.join(renderer, 'utils/Logger.ts'), { default: () => new MockLogger() }]
  ])
  const modules = new Map()
  const compiled = new Map()
  function load(filename) {
    const full = path.isAbsolute(filename) ? filename : path.join(renderer, filename)
    if (mocks.has(full)) return mocks.get(full)
    if (modules.has(full)) return modules.get(full)
    if (!compiled.has(full)) {
      compiled.set(
        full,
        new vm.Script(
          `(function (exports, require) {\n${
            ts.transpileModule(fs.readFileSync(full, 'utf8'), {
              compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
              fileName: full
            }).outputText
          }\n})`,
          { filename: full }
        )
      )
    }
    const exportsObj = {}
    modules.set(full, exportsObj)
    const localRequire = (name) => {
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(path.resolve(path.dirname(full), `${name}.ts`))
    }
    compiled.get(full).runInContext(context)(exportsObj, localRequire)
    return exportsObj
  }

  const { TTSService, DEFAULT_TTS_CONFIG, buildIrodoriCacheKey } = load('services/TTSService.ts')
  t.after(() => {})
  const service = new TTSService({
    ...DEFAULT_TTS_CONFIG,
    enabled: true,
    provider: 'irodori',
    apiBaseUrl: 'http://127.0.0.1:8088',
    defaultRefAudioPath: '/main.wav',
    ...configRest,
    irodori: {
      ...DEFAULT_TTS_CONFIG.irodori,
      defaultLoraAdapter: '',
      defaultCaption: '',
      timbreLockMode: 'off',
      ...irodoriCfg
    }
  })
  return {
    service,
    sentPayloads,
    buildIrodoriCacheKey,
    fetchCount: () => sentPayloads.length
  }
}

// ---------------------------------------------------------------------------
// P0-4: Strip ALL emoji in v5, no ♪→🎵, no emoji budget, no emoji prompts
// ---------------------------------------------------------------------------

test('P0-4 stripIrodoriV5Emojis removes all emoji forms and keeps Japanese punctuation/digits/#/*', () => {
  const dirty =
    '😊😭🎵♪♫♬♩😮\u200d💨🌬️👍🏻🇯🇵#\uFE0F\u20E3\u{E0020}\u{E0061}\u{E007F}\uFE0F' +
    '、。！？…ー〜・0123456789#*かける'
  assert.equal(stripIrodoriV5Emojis(dirty), '#、。！？…ー〜・0123456789#*かける')

  for (const variant of ['v5-mf', 'v5-rf']) {
    const payload = buildIrodoriSpeechRequest(
      '歌うよ♪😊😭🎵😮\u200d💨、テスト123#*！？…ー〜・',
      { refAudioPath: '/r.wav' },
      { ...baseDefaults, variant },
      1.0,
      { emotion: '平静' }
    )
    assert.equal(EMOJI_CHECK_RE.test(payload.input), false, `${variant}: ${payload.input}`)
    assert.ok(!payload.input.includes('🎵'), '♪ must not become 🎵 in v5')
    assert.ok(!payload.input.includes('♪'), '♪ must not survive in v5')
    assert.ok(payload.input.includes('歌うよ、テスト123#*！？…ー〜・'), payload.input)
  }

  // v4 keeps ♪->🎵 singing conversion and emoji budget
  assert.equal(sanitizeMusicNotes('歌うよ♪', '瑞希'), '歌うよ🎵')
  assert.equal(cleanTtsText('😊😆🤭こんにちは', '瑞希'), '😊😆こんにちは')
  assert.equal(cleanTtsText('歌うよ♪😊😭😆🤭', '瑞希', 'v5-mf'), '歌うよ')
  assert.equal(cleanTtsText('歌うよ♪😊😭😆🤭', '瑞希', 'v5-rf'), '歌うよ')
  assert.equal(cleanTtsText('歌うよ♪😊', '瑞希'), '歌うよ🎵😊')
})

test('P0-4 enforceIrodoriEmojiBudget is never called in v5 by validate/linter/align; v4 still calls it', () => {
  const original = irodoriMod.enforceIrodoriEmojiBudget
  let calls = 0
  irodoriMod.enforceIrodoriEmojiBudget = (...args) => {
    calls += 1
    return original(...args)
  }
  try {
    const view = makeView()
    const raw = makeRawStory({
      ttsText: '😊😆🤭🥺😭😲こんにちは♪',
      ttsCaption: 'Bright, cheerful tone with clear articulation...'
    })

    const v5mfStory = validateAndFixStory(raw, view, undefined, {
      emotionLabels: ['平静', '开心'],
      ttsVariant: 'v5-mf'
    }).story
    const v5mf = firstTalkData(v5mfStory)
    assert.equal(calls, 0, 'validateAndFixStory must not call emoji budget in v5-mf')
    assert.equal(EMOJI_CHECK_RE.test(v5mf.ttsText), false, v5mf.ttsText)
    assert.equal(v5mf.ttsText, 'こんにちは')
    assert.equal(typeof v5mf.ttsCaption, 'string')
    assert.ok(!/[\u3040-\u30ff]/u.test(v5mf.ttsCaption))

    const beforeLinter = calls
    const linterStory = structuredClone(v5mfStory)
    firstTalkData(linterStory).ttsText = '😊😆🤭こんにちは'
    firstTalkData(linterStory).ttsCaption = 'Calm, clear delivery'
    enforceOfficialStoryInvariants(linterStory, view, undefined, {
      emotionLabels: ['平静', '开心'],
      ttsVariant: 'v5-rf'
    })
    assert.equal(
      calls,
      beforeLinter,
      'enforceOfficialStoryInvariants must not call emoji budget in v5-rf'
    )
    assert.equal(firstTalkData(linterStory).ttsText, 'こんにちは')

    const v4 = firstTalkData(
      validateAndFixStory(makeRawStory({ ttsText: '😊😆🤭🥺こんにちは' }), view, undefined, {
        emotionLabels: ['平静', '开心'],
        ttsVariant: 'v4'
      }).story
    )
    assert.ok(calls > beforeLinter, 'v4 validate still calls enforceIrodoriEmojiBudget')
    assert.ok(v4.ttsText.includes('😊') && v4.ttsText.includes('😆'), v4.ttsText)
  } finally {
    irodoriMod.enforceIrodoriEmojiBudget = original
  }
})

test('P0-4 v5 prompts explicitly forbid emoji and never show invalid tag examples', () => {
  for (const rules of [V5_MF_TRANSLATE_RULES, V5_RF_TRANSLATE_RULES]) {
    for (const bad of ['[sighs]', '[laughs]', '[breath]', '[soft]', '[sad]', '[calm, natural]']) {
      assert.ok(!rules.includes(bad), `prompt must not include ${bad}`)
    }
    assert.ok(rules.includes('[soft breathy sigh]'))
    assert.ok(rules.includes('[soft breathy giggle]'))
    assert.ok(/no emoji|never.*emoji|emoji.*not.*read|never emit.*emoji/i.test(rules))
  }
  assert.ok(V5_MF_TRANSLATE_RULES.includes('v5-Small-MF'))
  assert.ok(/MeanFlow/.test(V5_MF_TRANSLATE_RULES) && /4 steps/.test(V5_MF_TRANSLATE_RULES))
  assert.ok(V5_MF_TRANSLATE_RULES.includes('without CFG or LoRA'))

  assert.ok(!V5_RF_TRANSLATE_RULES.includes('v5-Small-MF'))
  assert.ok(!V5_RF_TRANSLATE_RULES.includes('4 steps'))
  assert.ok(!V5_RF_TRANSLATE_RULES.includes('without CFG or LoRA'))
  assert.ok(V5_RF_TRANSLATE_RULES.includes('40'))
  assert.ok(V5_RF_TRANSLATE_RULES.includes('voice_caption'))
  assert.ok(V5_RF_TRANSLATE_RULES.includes('cfg_scale_'))

  assert.ok(!V5_RF_VOICE_DIRECTION_RULES.includes('v5-Small-MF'))
  assert.ok(!V5_RF_VOICE_DIRECTION_RULES.includes('4 steps'))
  assert.ok(!V5_RF_VOICE_DIRECTION_RULES.includes('without CFG or LoRA'))
  assert.ok(V5_RF_VOICE_DIRECTION_RULES.includes('40'))
  assert.ok(V5_RF_VOICE_DIRECTION_RULES.includes('voice_caption'))
  assert.ok(V5_RF_VOICE_DIRECTION_RULES.includes('cfg_scale_'))
  assert.ok(V5_RF_VOICE_DIRECTION_RULES.includes('style_caption'))
  assert.ok(V5_RF_VOICE_DIRECTION_RULES.includes('clear articulation'))
})

// ---------------------------------------------------------------------------
// P1-6 tags, leading delivery rules, order, continuation, scoped/numeric validation
// ---------------------------------------------------------------------------

test('P1-6 emotion tag map uses tier-1 descriptors only and maps legacy keys cleanly', () => {
  const csvPath = 'D:/Users/桌面/TTS/_v5_test/Irodori-TTS/docs/tags.csv'
  const tiers = new Map()
  if (fs.existsSync(csvPath)) {
    for (const line of fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).slice(1)) {
      const m = line.match(/^(.*),(\d+)$/)
      if (m) tiers.set(m[1].toLowerCase(), Number(m[2]))
    }
  }
  for (const [key, tag] of Object.entries(DEFAULT_EMOTION_V5_TAGS)) {
    assert.match(tag, /^\[[a-z][a-z ,'-]*\]$/u, `${key}: ${tag}`)
    const inner = tag.slice(1, -1)
    for (const desc of inner.split(',').map((s) => s.trim())) {
      assert.notEqual(desc, 'natural', `${key} uses natural`)
      assert.notEqual(desc, 'scared', `${key} uses scared`)
      assert.notEqual(desc, 'sad', `${key} uses bare sad`)
      assert.notEqual(desc, 'downcast', `${key} uses downcast`)
      assert.notEqual(desc, 'tired', `${key} uses tired`)
      assert.notEqual(desc, 'soft', `${key} uses standalone soft descriptor`)
      if (tiers.size > 0)
        assert.equal(tiers.get(desc), 1, `${key} descriptor "${desc}" must be tier 1`)
    }
  }
  assert.equal(defaultV5TagForEmotion('scared'), '[fearful, trembling]')
  assert.equal(defaultV5TagForEmotion('害怕'), '[fearful, trembling]')
  assert.ok(defaultV5TagForEmotion('downcast').includes('dejected'))
  assert.ok(!defaultV5TagForEmotion('downcast').includes('downcast'))
  assert.ok(defaultV5TagForEmotion('tired').includes('weary'))
  assert.ok(defaultV5TagForEmotion('low-energy').includes('weary'))
  assert.equal(defaultV5TagForEmotion('unknown-emotion-xyz'), '[calm, composed]')
})

test('P1-6 sanitizer lowercases tags, rejects numeric tags, handles crossing scoped tags and unclosed brackets', () => {
  assert.equal(
    sanitizeV5TaggedText('[CALM,  Composed]こんにちは', { ensureLeadingTag: false }),
    '[calm, composed]こんにちは'
  )
  assert.equal(
    sanitizeV5TaggedText('<SOFT>[Gentle,  Warm]話す</SOFT>', { ensureLeadingTag: false }),
    '<soft>[gentle, warm]話す</soft>'
  )
  assert.equal(
    sanitizeV5TaggedText('[2026]こんにちは[123][ 456 ]', { ensureLeadingTag: false }),
    'こんにちは'
  )
  // Crossing tags are rejected cleanly; text preserved, no leftover angle brackets
  assert.equal(
    sanitizeV5TaggedText('<soft><whisper>内側</soft></whisper>', { ensureLeadingTag: false }),
    '内側'
  )
  // Properly nested safe scoped tags are preserved
  assert.equal(
    sanitizeV5TaggedText('<soft><emphasis>強く</emphasis></soft>', { ensureLeadingTag: false }),
    '<soft><emphasis>強く</emphasis></soft>'
  )
  // Unclosed tag fragments and unclosed 【 are cleaned
  assert.equal(
    sanitizeV5TaggedText('こんにちは【小声で', { ensureLeadingTag: false }),
    'こんにちは'
  )
  const unclosedXml = sanitizeV5TaggedText('話す<soft class="quiet"', { ensureLeadingTag: false })
  assert.ok(!unclosedXml.includes('<') && !unclosedXml.includes('quiet'), unclosedXml)
  assert.equal(
    sanitizeV5TaggedText('（开心地挥手）こんにちは（点头）【大声】', { ensureLeadingTag: false }),
    'こんにちは'
  )
})

test('P1-6 leading delivery tag detection, sound vs delivery order, and scoped positions', () => {
  // Event tags alone do NOT count as leading delivery tag; sound goes outside/before delivery
  for (const ev of [
    '[pause]',
    '[soft inhalation]',
    '[soft breathy sigh]',
    '[soft breathy giggle]',
    '[sharp gasp]',
    '[laughing]'
  ]) {
    const out = sanitizeV5TaggedText(`${ev}こんにちは`, { emotion: '平静' })
    assert.equal(out, `${ev}[calm, composed]こんにちは`, `${ev} -> ${out}`)
  }

  // [laughing through speech] IS a delivery tag -> satisfies leading delivery, no prepend
  assert.equal(
    sanitizeV5TaggedText('[laughing through speech]あはは、最高だね', { emotion: '平静' }),
    '[laughing through speech]あはは、最高だね'
  )

  // <slow>/<fast>/<forceful>/<emphasis>/<stress> do NOT satisfy leading delivery tag
  for (const tag of ['slow', 'fast', 'forceful', 'emphasis', 'stress']) {
    const out = sanitizeV5TaggedText(`<${tag}>台詞</${tag}>`, { emotion: '平静' })
    assert.equal(out.startsWith(`[calm, composed]<${tag}>台詞</${tag}>`), true, out)
  }

  // Misorder <slow>[delivery] -> [delivery]<slow>
  assert.equal(
    sanitizeV5TaggedText('<slow>[calm, composed]ゆっくり</slow>', { emotion: '平静' }),
    '[calm, composed]<slow>ゆっくり</slow>'
  )
  assert.equal(
    sanitizeV5TaggedText('<fast>[shy, breathy]急ぐ</fast>', { emotion: '平静' }),
    '[shy, breathy]<fast>急ぐ</fast>'
  )
  assert.equal(
    sanitizeV5TaggedText('<forceful>[indignant, firm]駄目</forceful>', { emotion: '平静' }),
    '[indignant, firm]<forceful>駄目</forceful>'
  )

  // Already-valid orders are not duplicated
  for (const ok of [
    '<soft>[gentle, breathy]おやすみ</soft>',
    '<whisper>[tender, breathy]内緒</whisper>',
    '[soft breathy exhale]<soft>[teasing, breathy]ふふっ</soft>',
    '[soft breathy exhale][calm, composed]こんにちは',
    '[furious, shouting]<forceful>ふざけるな!</forceful>'
  ]) {
    assert.equal(sanitizeV5TaggedText(ok, { emotion: '平静' }), ok, ok)
  }

  // Delivery inside <soft>, sound outside <soft>, fallback in canonical slot
  assert.equal(
    sanitizeV5TaggedText('<soft>こんにちは</soft>', { emotion: '平静' }),
    '<soft>[calm, composed]こんにちは</soft>'
  )
  assert.equal(
    sanitizeV5TaggedText('[soft breathy exhale]<soft>こんにちは</soft>', { emotion: '平静' }),
    '[soft breathy exhale]<soft>[calm, composed]こんにちは</soft>'
  )
  assert.equal(
    sanitizeV5TaggedText('<soft>[soft breathy exhale][teasing, breathy]ふふ</soft>', {
      emotion: '平静'
    }),
    '[soft breathy exhale]<soft>[teasing, breathy]ふふ</soft>'
  )
  assert.equal(
    sanitizeV5TaggedText('<soft><slow>ゆっくり</slow></soft>', { emotion: '平静' }),
    '<soft>[calm, composed]<slow>ゆっくり</slow></soft>'
  )
})

test('P1-6 continuation disables auto leading delivery tag and keeps explicit tags', () => {
  assert.equal(
    sanitizeV5TaggedText('次の言葉だよ', { emotion: '开心', ensureLeadingTag: false }),
    '次の言葉だよ'
  )
  assert.equal(
    sanitizeV5TaggedText('[soft breathy sigh]その後……', {
      emotion: '平静',
      ensureLeadingTag: false
    }),
    '[soft breathy sigh]その後……'
  )

  for (const variant of ['v5-mf', 'v5-rf']) {
    const viaDefaults = buildIrodoriSpeechRequest(
      '続きのセリフ😊',
      { refAudioPath: '/r.wav' },
      {
        ...baseDefaults,
        variant,
        continuationWav: '/global-cont.wav',
        originalText: '前のセリフ'
      },
      1.0,
      { emotion: '开心' }
    )
    assert.equal(viaDefaults.input, '続きのセリフ', variant)
    assert.equal(viaDefaults.irodori.continuation_wav, '/global-cont.wav')
    assert.equal(viaDefaults.irodori.original_text, '前のセリフ')

    const explicitInCont = buildIrodoriSpeechRequest(
      '[excited, animated]続きだ！',
      { refAudioPath: '/r.wav' },
      { ...baseDefaults, variant, continuationWav: '/c.wav', originalText: '前' },
      1.0,
      { emotion: '平静' }
    )
    assert.equal(explicitInCont.input, '[excited, animated]続きだ！')
  }
})

// ---------------------------------------------------------------------------
// P1-8 resolveV5StyleCaption buckets, dedupe, merge, limits
// ---------------------------------------------------------------------------

function estTokens(s) {
  let cjk = 0
  let ascii = 0
  for (const ch of s) {
    if (/[぀-ヿ㐀-䶿一-鿿豈-﫿]/u.test(ch)) cjk += 1
    else ascii += 1
  }
  const words = s.split(/\s+/).filter(Boolean).length
  return { loose: cjk + ascii / 3.5, conservative: cjk + Math.max(ascii / 3.5, words * 1.3) }
}

test('P1-8 resolveV5StyleCaption merges JP and EN bases, dedupes clarity case-insensitively', () => {
  const jp = resolveV5StyleCaption('落ち着いた口調。', { clarityEnabled: true })
  assert.ok(jp.includes('落ち着いた口調'))
  assert.ok(jp.includes('clear articulation'))

  const en = resolveV5StyleCaption('bright, lively tone', { clarityEnabled: true })
  assert.ok(en.includes('bright'))
  assert.ok(en.includes('clear articulation'))

  const deduped = resolveV5StyleCaption('calm delivery, Clear Articulation', {
    clarityEnabled: true,
    defaultStyleCaption: 'CLEAR ARTICULATION, steady, even delivery at a moderate pace'
  })
  assert.equal((deduped.match(/clear articulation/gi) ?? []).length, 1, deduped)
})

test('P1-8 high-energy/tense bucket appends only clear articulation & intelligible diction and strips conflicting phrases', () => {
  const cases = [
    ['生气', '生气'],
    ['愤怒', '愤怒'],
    ['激动', '激动'],
    ['兴奋', '兴奋'],
    ['恐惧', '恐惧'],
    ['害怕', '害怕'],
    ['紧张', '紧张'],
    ['焦虑', '焦虑'],
    ['angry', undefined],
    ['furious, shouting', undefined],
    ['panicked delivery', undefined],
    ['excited tone', undefined],
    ['fearful voice', undefined],
    ['tense mood', undefined],
    ['urgent cry', undefined]
  ]
  for (const [base, emo] of cases) {
    const out = resolveV5StyleCaption(base, {
      clarityEnabled: true,
      emotion: emo,
      defaultStyleCaption:
        'steady, even delivery at a moderate pace, clear articulation, gentle natural tone, moderate pace'
    })
    assert.ok(out.includes('clear articulation'), `${base}: ${out}`)
    assert.ok(out.includes('intelligible diction'), `${base}: ${out}`)
    assert.ok(!/moderate pace/i.test(out), `moderate pace leaked for ${base}: ${out}`)
    assert.ok(
      !/steady, even delivery/i.test(out),
      `steady, even delivery leaked for ${base}: ${out}`
    )
    assert.ok(!/\bsteady\b/i.test(out), `steady leaked for ${base}: ${out}`)
    assert.ok(!/gentle natural tone/i.test(out), `gentle natural tone leaked for ${base}: ${out}`)
    assert.equal((out.match(/clear articulation/gi) ?? []).length, 1, out)
  }

  // Default clarity without custom defaultStyleCaption also clean for high energy
  const highDefault = resolveV5StyleCaption('angry shouting', { clarityEnabled: true })
  assert.ok(
    highDefault.includes('clear articulation') && highDefault.includes('intelligible diction')
  )
  assert.ok(!/moderate pace|steady/i.test(highDefault))
})

test('P1-8 calm and sad/soft/whisper buckets use their exact clarity phrases', () => {
  const calm = resolveV5StyleCaption('neutral narration', { clarityEnabled: true, emotion: '平静' })
  assert.ok(calm.includes('steady, even delivery at a moderate pace'), calm)
  assert.ok(calm.includes('clear articulation'), calm)

  for (const base of [
    'sad, tearful delivery',
    'weary tone',
    'soft voice',
    'whispering quietly',
    '疲惫'
  ]) {
    const soft = resolveV5StyleCaption(base, { clarityEnabled: true })
    assert.ok(soft.includes('clear articulation'), `${base}: ${soft}`)
    assert.ok(soft.includes('natural phrasing'), `${base}: ${soft}`)
    assert.ok(!/moderate pace/i.test(soft), `${base}: ${soft}`)
  }
})

test('P1-8 style captions stay <=256 tokens and <=1000 chars, truncate at word/clause boundary and never convert ...', () => {
  const longEn = 'A gentle, warm delivery with clear articulation and natural phrasing... '.repeat(
    60
  )
  const outEn = resolveV5StyleCaption(longEn, { clarityEnabled: true })
  assert.ok(outEn.length <= 1000, outEn.length)
  assert.ok(estTokens(outEn).loose <= 256, JSON.stringify(estTokens(outEn)))
  assert.ok(estTokens(outEn).conservative <= 256, JSON.stringify(estTokens(outEn)))
  assert.ok(!outEn.includes('。'), 'never turn ... into 。')
  const trimmed = outEn.replace(/[\s,;.!?…]+$/u, '')
  assert.ok(longEn.startsWith(trimmed), 'truncation must be a clean prefix of source')
  const after = longEn.slice(trimmed.length)
  assert.ok(
    after.length === 0 || /^[\s,;.!?…]/u.test(after),
    `cut mid-word at: ${after.slice(0, 12)}`
  )

  const longJp = '落ち着いた優しい口調で、自然な間を取りながら、明瞭に話している。'.repeat(40)
  const outJp = resolveV5StyleCaption(longJp, { clarityEnabled: true })
  assert.ok(outJp.length <= 1000)
  assert.ok(estTokens(outJp).loose <= 256, JSON.stringify(estTokens(outJp)))

  // sanitizeIrodoriCaption v5 branch: no 120-char hard cut, no ... -> 。 conversion, no kana filter on English
  const midLengthEn =
    'gentle, warm delivery with crisp articulation and natural phrasing at a comfortable pace'
  assert.ok(midLengthEn.length > 60)
  const longEnoughEn =
    'A gentle, warm delivery with crisp articulation, clear diction and natural phrasing that flows calmly across every phrase and pauses...'
  assert.ok(longEnoughEn.length > 120)
  const cleanedMid = sanitizeIrodoriCaption(longEnoughEn, '平静', {
    variant: 'v5-mf',
    requireKanaForCjk: true
  })
  assert.ok(cleanedMid.length > 120, `must not hard-cut at 120: ${cleanedMid.length}`)
  assert.ok(cleanedMid.includes('...'))
  assert.ok(!cleanedMid.includes('。'))
  assert.equal(
    sanitizeIrodoriCaption('gentle voice...', undefined, { variant: 'v5-rf' }),
    'gentle voice...'
  )
  // v4 default keeps legacy ... -> 。 conversion
  assert.equal(sanitizeIrodoriCaption('穏やか...静か'), '穏やか。静か')
})

// ---------------------------------------------------------------------------
// P1-9 JP template leakage, align captions, voiceDirection prompts/normalizers
// ---------------------------------------------------------------------------

test('P1-9 alignStoryTtsEmotionsAndCaptions produces English v5 captions and strips emoji from v5 ttsText', () => {
  const makeStory = (ttsText, ttsCaption) => ({
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '对不起……我撑不住了。',
          modelId: 1,
          ttsText,
          emotion: '伤心',
          facial: 'face_cry_01',
          ...(ttsCaption !== undefined ? { ttsCaption } : {})
        }
      }
    ]
  })

  for (const variant of ['v5-mf', 'v5-rf']) {
    const story = makeStory('😭ごめんね、もう無理…♪', undefined)
    alignStoryTtsEmotionsAndCaptions(story, { ttsVariant: variant })
    const d = story.snippets[0].data
    assert.equal(EMOJI_CHECK_RE.test(d.ttsText), false, d.ttsText)
    assert.ok(!d.ttsText.includes('🎵') && !d.ttsText.includes('♪'))
    assert.ok(d.ttsText.includes('ごめんね'))
    assert.match(d.ttsCaption, /^[A-Za-z]/, d.ttsCaption)
    assert.ok(!/[\u3040-\u30ff]/u.test(d.ttsCaption), `Japanese caption leaked: ${d.ttsCaption}`)
    assert.ok(!d.ttsCaption.includes('涙をこらえ'))

    // Chinese no-kana existing caption must NOT fall back to Japanese template in v5
    const zhCap = makeStory('もう無理だよ…', '压低声音、轻轻地说')
    alignStoryTtsEmotionsAndCaptions(zhCap, { ttsVariant: variant })
    const cap = zhCap.snippets[0].data.ttsCaption
    assert.match(cap, /^[A-Za-z]/, cap)
    assert.ok(!/[\u3040-\u30ff\p{Script=Han}]/u.test(cap), cap)
  }

  // Japanese existing caption is not pushed into style_caption in v5 payload; English base is kept
  const reqJaCap = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav', caption: '落ち着いた口調で話している。' },
    { ...baseDefaults, variant: 'v5-mf' },
    1.0,
    { ttsCaption: '柔らかく話す。', emotion: '平静' }
  )
  if ('style_caption' in reqJaCap.irodori) {
    assert.ok(
      !/[\u3040-\u30ff]/u.test(reqJaCap.irodori.style_caption),
      reqJaCap.irodori.style_caption
    )
  }

  // v4 unchanged: Japanese caption templates and emojis still applied
  const v4Story = makeStory('ごめんね、もう無理だよ', undefined)
  alignStoryTtsEmotionsAndCaptions(v4Story, { emotionLabels: ['平静', '伤心'] })
  assert.match(v4Story.snippets[0].data.ttsText, /[🥺😭]/u)
  assert.match(v4Story.snippets[0].data.ttsCaption, /[\u3040-\u30ff]/u)
})

test('P1-9 voiceDirection v5 uses English ttsCaption few-shots/instructions and keeps Japanese for v4 only', () => {
  const plan = { event: '屋上', cast: [] }
  const dialogue = { title: 't', lines: [{ id: 'l1', speaker: '瑞希', content: 'ごめんね……' }] }
  const baseOpts = {
    scene: '屋上',
    personas: [],
    targetMinutes: 1,
    emotionLabels: ['平静', '伤心']
  }

  const v4 = buildEmotionPrompt(plan, dialogue, baseOpts)
  assert.ok(
    v4.system.includes('少し落ち着かない様子で、柔らかい口調ながら控えめに話している。') ||
      v4.user.includes('少し落ち着かない様子で、柔らかい口調ながら控えめに話している。')
  )
  assert.ok(`${v4.system}\n${v4.user}`.includes('日语'))
  assert.ok(!v4.system.includes('Irodori-TTS v5'))

  for (const variant of ['v5-mf', 'v5-rf']) {
    const v5 = buildEmotionPrompt(plan, dialogue, { ...baseOpts, ttsVariant: variant })
    const all = `${v5.system}\n${v5.user}`
    for (const jp of [
      '少し落ち着かない様子で',
      '少し照れながら、早口で慌てたように',
      '声を震わせながら、今にも泣き出しそうな',
      '安堵して、柔らかく温かい口調でゆっくり話している。'
    ]) {
      assert.ok(!all.includes(jp), `${variant} prompt must not contain Japanese few-shot ${jp}`)
    }
    assert.ok(!all.includes('2~4 个简短日语短语'))
    assert.ok(!all.includes('日语 ttsCaption') && !all.includes('日语表演/韵律描述'))
    assert.ok(all.includes('style_caption'))
    assert.ok(/English|英文/.test(all))
    for (const bad of ['[sighs]', '[laughs]', '[breath]', '[soft]']) {
      assert.ok(!all.includes(bad), `${variant} prompt has bad example ${bad}`)
    }
    assert.ok(!all.includes('[sad]') && !all.includes('[calm, natural]'))
    // Parse embedded JSON example from user prompt to ensure ttsCaption values are English
    const jsonStart = v5.user.indexOf('{')
    const jsonEnd = v5.user.lastIndexOf('}')
    const example = JSON.parse(v5.user.slice(jsonStart, jsonEnd + 1))
    for (const item of example.lines) {
      assert.match(item.ttsCaption, /^[\x20-\x7E]+$/, item.ttsCaption)
      assert.ok(item.ttsCaption.length > 5)
    }

    const repair = buildEmotionRepairPrompt(
      plan,
      dialogue,
      { ...baseOpts, ttsVariant: variant },
      '{}',
      1
    )
    assert.ok(!repair.user.includes('日语 ttsCaption'))
    assert.ok(repair.user.includes('ttsCaption'))
  }

  const mfPrompt = buildEmotionPrompt(plan, dialogue, { ...baseOpts, ttsVariant: 'v5-mf' })
  assert.ok(mfPrompt.system.includes(V5_MF_VOICE_DIRECTION_RULES))
  assert.ok(mfPrompt.system.includes('v5-Small-MF'))
  const rfPrompt = buildEmotionPrompt(plan, dialogue, { ...baseOpts, ttsVariant: 'v5-rf' })
  assert.ok(rfPrompt.system.includes(V5_RF_VOICE_DIRECTION_RULES))
  assert.ok(!rfPrompt.system.includes('v5-Small-MF') && !rfPrompt.system.includes('4 steps'))
  assert.ok(!rfPrompt.system.includes('without CFG or LoRA'))

  // Normalizers preserve English v5 captions (no kana filter, no ... conversion, no 120 hard cut)
  const longEnCap =
    'A tearful, breathy delivery that starts hesitantly and builds in emotional intensity with clear articulation...'
  const rawPlan = {
    lines: [{ id: 'l1', emotion: '伤心', ttsCaption: longEnCap, ttsSpeed: 0.94 }]
  }
  const vPlan = normalizeVoiceDirectionPlan(rawPlan, dialogue, ['平静', '伤心'], {
    ttsVariant: 'v5-mf'
  })
  assert.equal(vPlan.get('l1').ttsCaption.length > 100, true)
  assert.ok(vPlan.get('l1').ttsCaption.includes('...'))
  const applied = applyVoiceDirectionPlan(dialogue, vPlan, ['平静', '伤心'], {
    ttsVariant: 'v5-mf'
  })
  assert.ok(applied.lines[0].ttsCaption.includes('clear articulation'))
})

test('P1-9 StoryWriter translator prompt numbering, English v5 caption and variant model split', async () => {
  async function capturePrompt(variant) {
    let systemPrompt = ''
    const llm = {
      model: 'mock',
      chatJson: async (messages) => {
        systemPrompt = messages[0].content
        return { data: ['こんにちは、世界。'] }
      }
    }
    const writer = new StoryWriter(
      llm,
      { personaDirs: [], personas: [], rag: undefined, targetMinutes: 1 },
      {},
      new Logger({ type: 'hidden' }),
      ['平静', '伤心'],
      undefined,
      variant ? { ttsVariant: variant } : {}
    )
    await writer.ensureJapaneseTtsText({
      models: [],
      images: [],
      snippets: [
        {
          type: 'Talk',
          wait: true,
          delay: 0,
          data: { speaker: '瑞希', content: '你好，世界', ttsText: '', emotion: '平静' }
        }
      ]
    })
    return systemPrompt
  }

  const pMf = await capturePrompt('v5-mf')
  const pRf = await capturePrompt('v5-rf')
  const pV4 = await capturePrompt(undefined)

  for (const p of [pMf, pRf]) {
    const nums = p
      .split('\n')
      .filter((l) => /^\d+\.\s/.test(l))
      .map((l) => Number(l.match(/^(\d+)\./)[1]))
    assert.deepEqual(nums.slice(0, 5), [1, 2, 3, 4, 5], `bad numbering: ${nums.join(',')}`)
    assert.ok(!p.includes('日语声演指令'))
    assert.ok(p.includes('style_caption') || p.includes('英文声演指令'))
    assert.ok(/no emoji|never.*emoji|不要.*emoji|严禁.*emoji/i.test(p))
    for (const bad of ['[sighs]', '[laughs]', '[breath]', '[soft]']) {
      assert.ok(!p.includes(bad), `bad tag ${bad} in prompt`)
    }
    assert.ok(!p.includes('哭泣/悲伤/愧疚/告别硬性规则'))
  }
  assert.ok(pMf.includes('v5-Small-MF') && pMf.includes('4 steps'))
  assert.ok(
    !pRf.includes('v5-Small-MF') && !pRf.includes('4 steps') && !pRf.includes('without CFG or LoRA')
  )
  assert.ok(pRf.includes('40') && pRf.includes('voice_caption'))

  // v4 unchanged
  assert.ok(pV4.includes('日语声演指令'))
  assert.ok(pV4.includes('哭泣/悲伤/愧疚/告别硬性规则'))
})

// ---------------------------------------------------------------------------
// P2-10 config schema, continuation wiring, numCandidates, num_steps, voice_caption
// ---------------------------------------------------------------------------

test('P2-10 IrodoriSchema continuationWav/originalText cross-field validation and HTTP num_candidates doc', () => {
  assert.equal(typeof IrodoriSchema, 'object')
  assert.equal(IrodoriSchema.safeParse({}).success, true)
  assert.equal(
    IrodoriSchema.safeParse({ continuationWav: '/c.wav', originalText: '前文' }).success,
    true
  )
  assert.equal(IrodoriSchema.safeParse({ continuationWav: '/c.wav' }).success, false)
  assert.equal(IrodoriSchema.safeParse({ originalText: '前文' }).success, false)
  assert.equal(IrodoriSchema.safeParse({ continuationWav: '  ', originalText: '' }).success, true)

  const ncDesc = IrodoriSchema.shape.numCandidates.description || ''
  assert.ok(/result\.audio|first candidate|first audio|仅.*首/i.test(ncDesc), ncDesc)
  const durDesc = IrodoriSchema.shape.durationScale.description || ''
  assert.ok(durDesc.includes('duration_scale') && durDesc.includes('speed'), durDesc)

  const defaultsParsed = IrodoriSchema.parse({})
  assert.equal(defaultsParsed.numSteps, 40)
  assert.equal(defaultsParsed.continuationWav, undefined)
  assert.equal(defaultsParsed.originalText, undefined)
})

test('P2-10 loadHostConfig enforces continuation pair and defaults numSteps=40', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-v5-cfg-'))
  const cfgPath = path.join(tmpDir, 'config.yaml')
  const prevConfig = process.env.MSS_CONFIG_PATH
  t.after(() => {
    if (prevConfig === undefined) delete process.env.MSS_CONFIG_PATH
    else process.env.MSS_CONFIG_PATH = prevConfig
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
  process.env.MSS_CONFIG_PATH = cfgPath

  fs.writeFileSync(cfgPath, 'tts:\n  irodori:\n    variant: v5-rf\n', 'utf8')
  const defCfg = loadHostConfig()
  assert.equal(defCfg.tts.irodori.numSteps, 40)
  assert.equal(defCfg.tts.irodori.continuationWav, undefined)
  assert.equal(defCfg.tts.irodori.originalText, undefined)

  fs.writeFileSync(
    cfgPath,
    'tts:\n  irodori:\n    variant: v5-rf\n    continuationWav: /cont.wav\n    originalText: 前のテキスト\n',
    'utf8'
  )
  const okCfg = loadHostConfig()
  assert.equal(okCfg.tts.irodori.continuationWav, '/cont.wav')
  assert.equal(okCfg.tts.irodori.originalText, '前のテキスト')

  fs.writeFileSync(
    cfgPath,
    'tts:\n  irodori:\n    variant: v5-rf\n    continuationWav: /cont.wav\n',
    'utf8'
  )
  assert.throws(() => loadHostConfig())
})

test('P2-10 payload rules: MF fixed 4 steps/no CFG/no LoRA/no voice_caption, RF 40 steps/LoRA/voice_caption rules, duration_scale not pre-divided', () => {
  for (const requested of [undefined, 1, 2, 8, 40]) {
    const mf = buildIrodoriSpeechRequest(
      'こんにちは',
      { refAudioPath: '/r.wav', loraAdapter: '/lora', numSteps: requested, cfgScaleText: 2 },
      {
        ...baseDefaults,
        variant: 'v5-mf',
        cfgScaleStyle: 5,
        cfgScaleTag: 5,
        voiceCaption: 'a low voice'
      },
      1.0,
      {}
    )
    assert.equal(mf.irodori.num_steps, 4)
    for (const k of [
      'lora_adapter',
      'cfg_scale_text',
      'cfg_scale_caption',
      'cfg_scale_speaker',
      'cfg_scale_style',
      'cfg_scale_tag',
      'cfg_scale_voice',
      'speaker_kv_scale',
      'speaker_kv_min_t',
      'speaker_kv_max_layers',
      'voice_caption',
      't_schedule_mode'
    ]) {
      assert.ok(!(k in mf.irodori), `MF must strip ${k}`)
    }
  }

  const rfDefault = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav', loraAdapter: '/lora' },
    { ...baseDefaults, variant: 'v5-rf', numSteps: undefined },
    1.0,
    {}
  )
  assert.equal(rfDefault.irodori.num_steps, 40)
  assert.equal(rfDefault.irodori.lora_adapter, '/lora')

  const rfNonUniform = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav' },
    { ...baseDefaults, variant: 'v5-rf', tScheduleMode: 'nonuniform' },
    1.0,
    {}
  )
  assert.equal(rfNonUniform.irodori.t_schedule_mode, 'nonuniform')
  assert.equal(rfNonUniform.irodori.num_steps, 24)

  // voice_caption mutually exclusive with ref_wav/ref_wavs
  const rfWithRefAndVoiceCap = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav', speakerKvScale: 1.2 },
    { ...baseDefaults, variant: 'v5-rf', voiceCaption: 'a soft voice' },
    1.0,
    {}
  )
  assert.equal('voice_caption' in rfWithRefAndVoiceCap.irodori, false)
  assert.equal(rfWithRefAndVoiceCap.irodori.ref_wav, '/r.wav')
  assert.equal(rfWithRefAndVoiceCap.irodori.speaker_kv_scale, 1.2)

  const rfVoiceCapOnly = buildIrodoriSpeechRequest(
    'こんにちは',
    { speakerKvScale: 1.2 },
    { ...baseDefaults, variant: 'v5-rf', voiceCaption: 'a soft warm voice', cfgScaleVoice: 3.5 },
    1.0,
    {}
  )
  assert.equal(rfVoiceCapOnly.irodori.voice_caption, 'a soft warm voice')
  assert.equal('ref_wav' in rfVoiceCapOnly.irodori, false)
  assert.equal('ref_wavs' in rfVoiceCapOnly.irodori, false)
  assert.equal(rfVoiceCapOnly.voice, 'none')
  assert.equal('speaker_kv_scale' in rfVoiceCapOnly.irodori, false)
  assert.equal(rfVoiceCapOnly.irodori.cfg_scale_voice, 3.5)

  // voice_caption ignored for MF
  const mfVoiceCap = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav' },
    { ...baseDefaults, variant: 'v5-mf', voiceCaption: 'a voice' },
    1.0,
    {}
  )
  assert.equal('voice_caption' in mfVoiceCap.irodori, false)

  // duration_scale is NOT pre-divided by speed (server computes duration_scale / speed)
  const dur = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav' },
    { ...baseDefaults, variant: 'v5-rf', durationScale: 1.2, timbreLockMode: 'off' },
    1.2,
    {}
  )
  assert.equal(dur.irodori.duration_scale, 1.2)
  assert.equal(dur.speed, 1.2)
})

test('P2-10 TTSService wires global continuationWav/originalText into HTTP payload without prepending tag', async (t) => {
  const { service, sentPayloads } = loadTTSService(t, {
    irodori: {
      variant: 'v5-mf',
      continuationWav: '/global.wav',
      originalText: '前文テキスト'
    }
  })
  const res = await service.synthesizeSpeech('こんにちは', '瑞希', 1.0, '平静')
  assert.equal(res.success, true)
  assert.equal(sentPayloads.length, 1)
  assert.equal(sentPayloads[0].irodori.continuation_wav, '/global.wav')
  assert.equal(sentPayloads[0].irodori.original_text, '前文テキスト')
  assert.equal(sentPayloads[0].input, 'こんにちは')
  assert.equal(sentPayloads[0].irodori.num_steps, 4)
})

// ---------------------------------------------------------------------------
// P2-11 cache key invalidation via effective HTTP payload (SHA-256 canonical JSON)
// ---------------------------------------------------------------------------

test('P2-11 buildIrodoriCacheKey hashes canonical JSON deterministically (64-hex SHA-256)', (t) => {
  const { buildIrodoriCacheKey } = loadTTSService(t)
  assert.equal(typeof buildIrodoriCacheKey, 'function')
  const k1 = buildIrodoriCacheKey({ a: 1, b: { x: 2, y: [3, 4] } })
  const k2 = buildIrodoriCacheKey({ b: { y: [3, 4], x: 2 }, a: 1 })
  const k3 = buildIrodoriCacheKey({ a: 1, b: { x: 2, y: [4, 3] } })
  assert.match(k1, /^[0-9a-f]{64}$/)
  assert.equal(k1, k2)
  assert.notEqual(k1, k3)
})

test('P2-11 Irodori cache key invalidates whenever effective output-affecting options change', async (t) => {
  const { service, sentPayloads, fetchCount } = loadTTSService(t, {
    irodori: {
      variant: 'v5-rf',
      clarityStyleEnabled: true,
      cfgScaleStyle: 5,
      cfgScaleTag: 5
    }
  })
  service.setCharacterVoice('瑞希', {
    characterName: '瑞希',
    refAudioPath: '/main.wav',
    refAudioPaths: [],
    promptText: '',
    promptLang: 'ja'
  })

  let step = 0
  const baseLine = () => ({
    ttsCaption: 'calm, composed delivery',
    emotion: '平静'
  })
  async function expectInvalidates(label, runChangedCall) {
    service.clearCache()
    const a = await service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
    assert.equal(a.success, true, `${label} baseline`)
    const afterFirst = fetchCount()
    const again = await service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
    assert.equal(again.success, true)
    assert.equal(fetchCount(), afterFirst, `${label} identical call must hit cache`)

    const changed = await runChangedCall()
    assert.equal(changed.success, true, `${label} changed call succeeded`)
    assert.equal(fetchCount(), afterFirst + 1, `${label} change must invalidate cache`)
    step += 1
  }

  const patchIrodori = (patch) =>
    service.updateConfig({ irodori: { ...service.getConfig().irodori, ...patch } })

  await expectInvalidates('defaultStyleCaption', () => {
    patchIrodori({ defaultStyleCaption: 'custom clear phrasing clause' })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ defaultStyleCaption: undefined })

  await expectInvalidates('tScheduleMode', () => {
    patchIrodori({ tScheduleMode: 'sway' })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ tScheduleMode: undefined })

  await expectInvalidates('cfgScaleStyle', () => {
    patchIrodori({ cfgScaleStyle: 6.5 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleStyle: 5 })

  await expectInvalidates('cfgScaleTag', () => {
    patchIrodori({ cfgScaleTag: 6.5 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleTag: 5 })

  await expectInvalidates('chunkingEnabled', () => {
    patchIrodori({ chunkingEnabled: false })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ chunkingEnabled: true })

  await expectInvalidates('chunkMinChars', () => {
    patchIrodori({ chunkMinChars: 120 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ chunkMinChars: 80 })

  await expectInvalidates('model', () => {
    patchIrodori({ model: 'irodori-tts-other' })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ model: 'irodori-tts' })

  await expectInvalidates('seed', () => {
    patchIrodori({ seed: 12345 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ seed: -1 })

  await expectInvalidates('lineOverride.emotion', () =>
    service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '开心', {
      ttsCaption: 'calm, composed delivery',
      emotion: '开心'
    })
  )

  await expectInvalidates('cfgScaleText', () => {
    patchIrodori({ cfgScaleText: 4.2 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleText: 3 })

  await expectInvalidates('cfgScaleSpeaker', () => {
    patchIrodori({ cfgScaleSpeaker: 6.1 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleSpeaker: 5 })

  await expectInvalidates('cfgScaleCaption', () => {
    patchIrodori({ cfgScaleCaption: 4.4 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleCaption: 3.5 })

  await expectInvalidates('cfgScaleVoice', () => {
    patchIrodori({ cfgScaleVoice: 4.1 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ cfgScaleVoice: undefined })

  await expectInvalidates('variant', () => {
    patchIrodori({ variant: 'v5-mf' })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ variant: 'v5-rf' })

  await expectInvalidates('durationScale', () => {
    patchIrodori({ durationScale: 1.07 })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  patchIrodori({ durationScale: 1.0 })

  await expectInvalidates('speed', () =>
    service.synthesizeSpeech('こんにちは世界', '瑞希', 1.06, '平静', baseLine())
  )

  await expectInvalidates('ref audio', () => {
    service.setCharacterVoice('瑞希', {
      characterName: '瑞希',
      refAudioPath: '/other-ref.wav',
      promptText: '',
      promptLang: 'ja'
    })
    return service.synthesizeSpeech('こんにちは世界', '瑞希', 1.0, '平静', baseLine())
  })
  service.setCharacterVoice('瑞希', {
    characterName: '瑞希',
    refAudioPath: '/main.wav',
    promptText: '',
    promptLang: 'ja'
  })

  await expectInvalidates('sanitized text', () =>
    service.synthesizeSpeech('さようなら、また明日', '瑞希', 1.0, '平静', baseLine())
  )

  // effective voice_caption invalidates when no reference audio is used (v5-rf)
  service.updateConfig({
    defaultRefAudioPath: '',
    irodori: { ...service.getConfig().irodori, voiceCaption: 'a low warm voice' }
  })
  service.clearCache()
  const vc1 = await service.synthesizeSpeech('こんにちは世界', '朝比奈真冬', 1.0, '平静', {
    ttsCaption: 'calm delivery'
  })
  assert.equal(vc1.success, true, 'v5-rf voice_caption without ref audio should synthesize')
  const afterVc1 = fetchCount()
  await service.synthesizeSpeech('こんにちは世界', '朝比奈真冬', 1.0, '平静', {
    ttsCaption: 'calm delivery'
  })
  assert.equal(fetchCount(), afterVc1, 'same voice_caption request hits cache')
  service.updateConfig({
    irodori: { ...service.getConfig().irodori, voiceCaption: 'a bright youthful voice' }
  })
  await service.synthesizeSpeech('こんにちは世界', '朝比奈真冬', 1.0, '平静', {
    ttsCaption: 'calm delivery'
  })
  assert.equal(fetchCount(), afterVc1 + 1, 'different voice_caption invalidates cache')
  assert.ok(step >= 16)
  assert.ok(sentPayloads.length >= 17)
})

test('P2-11 numCandidates >1 never leaks to HTTP payload and identical effective payload reuses cache', async (t) => {
  const { service, sentPayloads, fetchCount } = loadTTSService(t, {
    irodori: { variant: 'v5-mf', numCandidates: 4 }
  })
  await service.synthesizeSpeech('こんにちは', '瑞希', 1.0, '平静', { numCandidates: 3 })
  assert.equal(sentPayloads[0].irodori.num_candidates, 1)
  const n = fetchCount()
  await service.synthesizeSpeech('こんにちは', '瑞希', 1.0, '平静', { numCandidates: 2 })
  assert.equal(fetchCount(), n, 'numCandidates forced to 1 so effective payload is identical')
})

// ---------------------------------------------------------------------------
// P2-12 non_verbal_skip / empty-after-strip before language probe
// ---------------------------------------------------------------------------

test('P2-12 non-verbal, pure-tag and empty-after-strip lines classify as non_verbal_skip before language probe', async (t) => {
  for (const variant of ['v5-mf', 'v5-rf']) {
    const { service, fetchCount } = loadTTSService(t, { irodori: { variant } })
    for (const input of [
      '[soft breathy giggle]',
      '😊😭',
      '😊🎵😮\u200d💨',
      '……😊',
      '……',
      '——',
      '[calm, composed]<soft></soft>'
    ]) {
      const res = await service.synthesizeSpeech(input, '瑞希', 1.0, '平静')
      assert.equal(res.success, false, `${variant} ${input}`)
      assert.equal(
        res.kind,
        'non_verbal_skip',
        `${variant} "${input}" kind=${res.kind} err=${res.error}`
      )
    }
    assert.equal(fetchCount(), 0, `${variant} no HTTP should be sent for non-verbal lines`)

    // Real translation-failure preflight behavior is preserved for non-Japanese spoken lines
    const chinese = await service.synthesizeSpeech('你好，今天也一起练习吧', '瑞希', 1.0, '平静')
    assert.equal(chinese.success, false)
    assert.equal(chinese.kind, 'error')
    assert.match(chinese.error, /Japanese/)
    assert.equal(fetchCount(), 0)
  }

  // Pure-tag non-verbal in v4 also skips cleanly instead of language error
  const v4svc = loadTTSService(t, { irodori: { variant: 'v4' } })
  const v4tags = await v4svc.service.synthesizeSpeech('[calm]', '瑞希')
  assert.equal(v4tags.kind, 'non_verbal_skip')
  assert.equal(v4svc.fetchCount(), 0)

  // v4 emoji-expression tag handling still works (emoji-only paralinguistic input is synthesized, not rejected by language probe)
  const v4emoji = await v4svc.service.synthesizeSpeech('😭', '瑞希', 1.0, '伤心')
  assert.equal(v4emoji.success, true, v4emoji.error)
  assert.equal(v4svc.sentPayloads.length, 1)
  assert.ok(v4svc.sentPayloads[0].input.includes('😭'))

  // Tagged Japanese line with leading sound tag synthesizes cleanly with delivery tag and zero emoji
  const { service, sentPayloads } = loadTTSService(t, { irodori: { variant: 'v5-rf' } })
  const ok = await service.synthesizeSpeech(
    '[soft breathy giggle]ふふっ、また寝坊したの？😊',
    '瑞希',
    1.0,
    '开心'
  )
  assert.equal(ok.success, true)
  assert.equal(sentPayloads.length, 1)
  assert.ok(sentPayloads[0].input.includes('ふふっ、また寝坊したの？'))
  assert.equal(EMOJI_CHECK_RE.test(sentPayloads[0].input), false)
  assert.ok(
    (sentPayloads[0].input.match(/\[/g) ?? []).length >= 2,
    'delivery tag prepended alongside sound tag'
  )
})

// ---------------------------------------------------------------------------
// Static duration_scale / speed documentation check
// ---------------------------------------------------------------------------

test('config docs describe duration_scale / speed server combination', () => {
  const configSrc = fs.readFileSync(path.join(root, 'src/host/config.ts'), 'utf8')
  assert.ok(
    configSrc.includes('duration_scale') &&
      /duration_scale\s*\/\s*(payload\.)?speed/.test(configSrc)
  )
  const exampleYaml = fs.readFileSync(path.join(root, 'config.example.yaml'), 'utf8')
  assert.ok(
    /duration_scale\s*\/\s*speed/.test(exampleYaml) || /durationScale.*speed/.test(exampleYaml)
  )
  const resourcesDoc = fs.readFileSync(path.join(root, 'doc/resources.md'), 'utf8')
  assert.ok(/duration_scale\s*\/\s*speed/.test(resourcesDoc))
  assert.ok(stripIrodoriMusicNotes('♪歌うよ♪') === '歌うよ', 'v4 stripIrodoriMusicNotes unchanged')
})

test('v5 requests without speaker reference always send voice=none (continuation-only included)', () => {
  for (const variant of ['v5-mf', 'v5-rf']) {
    const contOnly = buildIrodoriSpeechRequest(
      '続きの言葉',
      {},
      { variant, continuationWav: '/cont.wav', originalText: '前の言葉' },
      1.0
    )
    assert.equal(contOnly.voice, 'none', variant)
    assert.equal(contOnly.irodori.continuation_wav, '/cont.wav')
    assert.equal(contOnly.irodori.original_text, '前の言葉')

    const bareNoRef = buildIrodoriSpeechRequest('こんにちは', {}, { variant }, 1.0)
    assert.equal(bareNoRef.voice, 'none', variant)
    assert.ok(!bareNoRef.irodori.ref_wav && !bareNoRef.irodori.ref_wavs)

    const withRef = buildIrodoriSpeechRequest(
      'こんにちは',
      { refAudioPath: '/ref.wav' },
      { variant },
      1.0
    )
    assert.notEqual(withRef.voice, 'none', variant)
  }

  const v4 = buildIrodoriSpeechRequest('こんにちは', {}, { variant: 'v4' }, 1.0)
  assert.notEqual(v4.voice, 'none')
})
