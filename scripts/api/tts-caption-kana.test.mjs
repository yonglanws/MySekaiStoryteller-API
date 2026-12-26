import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const {
  sanitizeIrodoriCaption,
  normalizeIrodoriSpeechText,
  buildIrodoriSpeechRequest,
  resolveIrodoriVoice
} = require('../../out-host/common/tts/irodori.js')
const { alignStoryTtsEmotionsAndCaptions } = require('../../out-host/host/ai/ttsText.js')

const KANA_RE = /[ぁ-んァ-ヶ]/u

const talk = (content, ttsCaption, emotion = '平静') => ({
  type: 'Talk',
  wait: false,
  delay: 0,
  data: { speaker: '瑞希', content, modelId: 1, ttsText: content, emotion, ttsCaption }
})

test('sanitizeIrodoriCaption keeps emotion as 2nd param and only filters Han-without-kana when option enabled', () => {
  // Old 2-arg signature untouched: Chinese caption without kana is NOT dropped by default.
  const legacyTwoArg = sanitizeIrodoriCaption('压低声音、轻轻地说', '平静')
  assert.ok(legacyTwoArg.length > 0)
  assert.equal(
    legacyTwoArg,
    sanitizeIrodoriCaption('压低声音、轻轻地说', '平静', { requireKanaForCjk: false })
  )

  // Emotion cleaning still works via 2nd string param (existing assertion vector from irodori-payload tests).
  assert.equal(sanitizeIrodoriCaption('笑顔ではなく悲しそうに話す。', '伤心'), '悲しそうに話す。')

  // Option enabled:
  assert.equal(
    sanitizeIrodoriCaption('压低声音、轻轻地说', '平静', { requireKanaForCjk: true }),
    ''
  )
  assert.equal(sanitizeIrodoriCaption('約束', '平静', { requireKanaForCjk: true }), '')
  assert.equal(sanitizeIrodoriCaption('静かに', '平静', { requireKanaForCjk: true }), '静かに')
  assert.equal(
    sanitizeIrodoriCaption('そっと押さえた声で', undefined, { requireKanaForCjk: true }),
    'そっと押さえた声で'
  )
  // Pure English without Han characters passes (N parity).
  assert.equal(
    sanitizeIrodoriCaption('speak softly', '平静', { requireKanaForCjk: true }),
    'speak softly'
  )
})

test('alignStoryTtsEmotionsAndCaptions replaces Chinese no-kana ttsCaption with Japanese kana template and keeps Japanese', () => {
  const story = {
    models: [],
    images: [],
    snippets: [
      talk('約束するよ、絶対に忘れない。', '压低声音、轻轻地说'),
      talk('静かにして。', '静かに'),
      talk('……', '中文备注提示')
    ]
  }
  const res = alignStoryTtsEmotionsAndCaptions(story, { emotionLabels: ['平静'] })
  assert.ok(res)
  const c0 = story.snippets[0].data.ttsCaption
  assert.notEqual(c0, '压低声音、轻轻地说')
  assert.ok(
    KANA_RE.test(c0),
    `generated fallback caption must contain kana, got ${JSON.stringify(c0)}`
  )
  assert.equal(story.snippets[1].data.ttsCaption, '静かに')
  assert.equal(
    story.snippets[2].data.ttsCaption,
    '',
    'Chinese no-kana caption removed when no speech content to align'
  )
})

test('buildIrodoriSpeechRequest & resolveIrodoriVoice never put Chinese no-kana caption into HTTP payload and leave spoken input alone', () => {
  const defaults = {
    model: 'irodori-tts',
    responseFormat: 'wav',
    timbreLockMode: 'normal'
  }
  const voiceJa = {
    refAudioPath: 'voices/mizuki.wav',
    caption: '落ち着いた口調で話している。',
    speed: 1.0
  }

  // Chinese per-line caption -> falls back to Japanese voice.caption.
  const p1 = buildIrodoriSpeechRequest('約束だ', voiceJa, defaults, undefined, {
    ttsCaption: '压低声音、轻轻地说',
    emotion: '平静'
  })
  assert.equal(p1.irodori.caption, '落ち着いた口調で話している。')
  assert.equal(p1.input, '約束だ', 'spoken input text untouched by caption kana filter')

  // Both line caption and voice.caption Chinese no-kana -> omit caption entirely (never send Chinese).
  const p2 = buildIrodoriSpeechRequest(
    '約束する',
    { ...voiceJa, caption: '温柔女声提示' },
    defaults,
    undefined,
    {
      ttsCaption: '压低声音'
    }
  )
  assert.equal('caption' in p2.irodori, false, 'no Chinese no-kana caption in HTTP payload.irodori')
  assert.ok(
    p2.input.includes('約束'),
    'pure kanji Japanese words in spoken text are never killed by caption rule'
  )

  // resolveIrodoriVoice also filters ttsCaption and emotion/static caption fallbacks.
  const resolved = resolveIrodoriVoice(
    voiceJa,
    [{ emotion: '伤心', caption: '悲しげに話す。' }],
    '伤心',
    {
      lineOverride: { ttsCaption: '小声地说', emotion: '伤心' }
    }
  )
  assert.equal(resolved.caption, '悲しげに話す。')

  const norm = normalizeIrodoriSpeechText('こんにちは', '中文无假名提示', '平静')
  assert.equal(norm.caption, undefined)
  assert.equal(norm.text, 'こんにちは')
})
