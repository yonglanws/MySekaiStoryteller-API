import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { Logger } from 'tslog'
import {
  buildIrodoriSpeechRequest,
  normalizeIrodoriSpeechText,
  sanitizeIrodoriCaption
} from '../../out-host/common/tts/irodori.js'
import {
  DEFAULT_EMOTION_V5_TAGS,
  DEFAULT_V5_CLARITY_STYLE_CAPTION,
  SAFE_SCOPED_V5_TAGS,
  UNSAFE_V5_TAG_RE,
  V5_MF_TRANSLATE_RULES,
  V5_MF_VOICE_DIRECTION_RULES,
  defaultV5TagForEmotion,
  isIrodoriV5,
  isIrodoriV5Mf,
  isIrodoriV5Rf,
  resolveIrodoriVariantFromEnv,
  resolveV5StyleCaption,
  sanitizeV5TaggedText
} from '../../out-host/common/tts/irodoriV5.js'
import * as irodoriV5Ns from '../../out-host/common/tts/irodoriV5.js'

const {
  V5_RF_TRANSLATE_RULES,
  V5_RF_VOICE_DIRECTION_RULES,
  resolveV5TranslateRules,
  resolveV5VoiceDirectionRules
} = irodoriV5Ns
import { isJapaneseSpeechText } from '../../out-host/common/tts/speechText.js'
import { buildEmotionPrompt } from '../../out-host/host/ai/staged/voiceDirection.js'
import { alignStoryTtsEmotionsAndCaptions } from '../../out-host/host/ai/ttsText.js'
import { StoryWriter } from '../../out-host/host/ai/storyWriter.js'
import { loadHostConfig } from '../../out-host/host/config.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const v4Defaults = {
  model: 'irodori-tts',
  responseFormat: 'wav',
  numSteps: 40,
  cfgScaleText: 3.0,
  cfgScaleCaption: 3.0,
  cfgScaleSpeaker: 5.0,
  durationScale: 1.0,
  chunkingEnabled: true,
  chunkMinChars: 80,
  seed: -1,
  speakerKvScale: 1.2,
  speakerKvMinT: 0.9,
  speakerKvMaxLayers: 12
}

test('isIrodoriV5Mf recognizes supported aliases and env resolver defaults to v4', () => {
  for (const alias of ['v5-mf', 'v5_mf', 'v5-small-mf', ' V5-MF ']) {
    assert.equal(isIrodoriV5Mf(alias), true)
  }
  assert.equal(isIrodoriV5Mf('v4'), false)
  assert.equal(isIrodoriV5Mf(undefined), false)
  assert.equal(resolveIrodoriVariantFromEnv({}), 'v4')
  assert.equal(resolveIrodoriVariantFromEnv({ MSS_IRODORI_VARIANT: 'v5_mf' }), 'v5-mf')
  assert.equal(resolveIrodoriVariantFromEnv({ IRODORI_VARIANT: 'v5-mf' }), 'v5-mf')
})

test('isIrodoriV5Rf / isIrodoriV5 recognize v5-rf aliases and env resolver maps them', () => {
  for (const alias of ['v5', 'v5-rf', 'v5_rf', 'v5-small', ' V5-RF ']) {
    assert.equal(isIrodoriV5Rf(alias), true, alias)
    assert.equal(isIrodoriV5(alias), true, alias)
    assert.equal(isIrodoriV5Mf(alias), false, alias)
    assert.equal(resolveIrodoriVariantFromEnv({ MSS_IRODORI_VARIANT: alias }), 'v5-rf', alias)
  }
  for (const mf of ['v5-mf', 'v5_mf', 'v5-small-mf']) {
    assert.equal(isIrodoriV5(mf), true, mf)
    assert.equal(isIrodoriV5Rf(mf), false, mf)
  }
  assert.equal(isIrodoriV5('v4'), false)
  assert.equal(isIrodoriV5(undefined), false)
  assert.equal(isIrodoriV5Rf('v4'), false)
  assert.equal(resolveIrodoriVariantFromEnv({ IRODORI_VARIANT: 'v5_rf' }), 'v5-rf')
})

test('v5 default emotion tags and translation rules are exposed and expanded', () => {
  const coreSix = {
    平静: '[calm, composed]',
    开心: '[cheerful, energetic]',
    生气: '[indignant, firm]',
    伤心: '[dejected, breathy]',
    害羞: '[shy, hesitant]',
    惊讶: '[startled, breathy]'
  }
  for (const [key, tag] of Object.entries(coreSix)) {
    assert.equal(DEFAULT_EMOTION_V5_TAGS[key], tag)
  }
  const addedChinese = [
    '温柔',
    '紧张',
    '焦虑',
    '害怕',
    '恐惧',
    '担忧',
    '担心',
    '得意',
    '骄傲',
    '疲惫',
    '累',
    '激动',
    '兴奋',
    '认真',
    '严肃',
    '调侃',
    '戏谑',
    '失落',
    '低落',
    '困惑',
    '疑惑',
    '委屈'
  ]
  for (const key of addedChinese) {
    assert.match(DEFAULT_EMOTION_V5_TAGS[key] ?? '', /^\[[a-z ,'-]+\]$/, key)
  }
  assert.ok(Object.keys(DEFAULT_EMOTION_V5_TAGS).length > 40)
  assert.equal(defaultV5TagForEmotion('开心'), '[cheerful, energetic]')
  assert.equal(defaultV5TagForEmotion('温柔'), DEFAULT_EMOTION_V5_TAGS['温柔'])
  assert.equal(defaultV5TagForEmotion('gentle'), DEFAULT_EMOTION_V5_TAGS['温柔'])
  assert.equal(defaultV5TagForEmotion('ANXIOUS'), DEFAULT_EMOTION_V5_TAGS['焦虑'])
  assert.equal(defaultV5TagForEmotion('Proud'), DEFAULT_EMOTION_V5_TAGS['骄傲'])
  assert.equal(defaultV5TagForEmotion('有点委屈'), DEFAULT_EMOTION_V5_TAGS['委屈'])
  assert.equal(defaultV5TagForEmotion('未知'), '[calm, composed]')
  assert.equal(defaultV5TagForEmotion(undefined), '[calm, composed]')

  assert.deepEqual(
    [...SAFE_SCOPED_V5_TAGS],
    ['soft', 'whisper', 'emphasis', 'stress', 'slow', 'fast', 'forceful']
  )
  assert.equal(typeof V5_MF_TRANSLATE_RULES, 'string')
  assert.ok(V5_MF_TRANSLATE_RULES.includes('English'))
  for (const scoped of SAFE_SCOPED_V5_TAGS) {
    assert.ok(V5_MF_TRANSLATE_RULES.includes(scoped), `rules mention ${scoped}`)
  }
  assert.ok(V5_MF_TRANSLATE_RULES.includes('stress'))
  assert.ok(V5_MF_TRANSLATE_RULES.includes('かける'))
  assert.ok(V5_MF_TRANSLATE_RULES.includes('×'))
  assert.ok(/ASMR/.test(V5_MF_TRANSLATE_RULES) && /NSFW/.test(V5_MF_TRANSLATE_RULES))
  assert.ok(/kana|かな/i.test(V5_MF_TRANSLATE_RULES))
  assert.ok(/mood emojis/i.test(V5_MF_TRANSLATE_RULES))
  assert.ok(typeof V5_MF_VOICE_DIRECTION_RULES === 'string')
  assert.ok(V5_MF_VOICE_DIRECTION_RULES.includes('style_caption'))
  assert.ok(V5_MF_VOICE_DIRECTION_RULES.includes('clear articulation'))
})

test('defaultV5TagForEmotion handles Chinese negations before substring matching', () => {
  assert.equal(defaultV5TagForEmotion('不开心'), '[dejected, breathy]')
  assert.equal(defaultV5TagForEmotion('不高兴'), '[dejected, breathy]')
  assert.equal(defaultV5TagForEmotion('不生气'), '[calm, composed]')
  assert.equal(defaultV5TagForEmotion('不害羞'), '[calm, composed]')
  assert.equal(defaultV5TagForEmotion('有点不开心'), '[dejected, breathy]')
  // 非否定情绪仍走子串匹配
  assert.equal(defaultV5TagForEmotion('害羞又紧张'), DEFAULT_EMOTION_V5_TAGS['害羞'])
})

test('sanitizeV5TaggedText strips Chinese directions and unsafe tags while capping inline tags', () => {
  for (const unsafe of [
    'nsfw',
    'ASMR',
    'erotic',
    'sexual',
    'sensual',
    'seductive',
    'aroused',
    'orgasm',
    'climax',
    'moan',
    'groan',
    'pant',
    'panting',
    'kiss',
    'kissing',
    'lick',
    'licking',
    'slurp',
    'saliva',
    'wet',
    'mouth sound',
    'lip smack',
    'suck',
    'ear clean',
    'ear teasing',
    'ear blowing',
    'nibble',
    'coaxing',
    'intimate',
    'overwhelmed',
    'pleading',
    'fetish'
  ]) {
    assert.equal(UNSAFE_V5_TAG_RE.test(unsafe), true, unsafe)
  }

  const cleaned = sanitizeV5TaggedText(
    '（开心地挥手）【小声】[nsfw][asmr][开心]こんにちは、[whisper]世界！[soft]これで[/bad][one][two][three][four][five]',
    { emotion: '平静' }
  )
  assert.equal(cleaned.startsWith('[calm, composed]') || cleaned.startsWith('[soft]'), true)
  assert.ok(!/开心|小声|nsfw|asmr|\[two\]|\[three\]|\[four\]|\[five\]/.test(cleaned))
  assert.ok(cleaned.includes('こんにちは') && cleaned.includes('世界！'))
  assert.ok(cleaned.includes('[whisper]'))
  assert.equal((cleaned.match(/\[[^\]]+\]/g) ?? []).length, 4)

  assert.equal(sanitizeV5TaggedText('[nsfw][moan]'), '')
  assert.equal(
    sanitizeV5TaggedText('こんにちは', { emotion: '伤心', ensureLeadingTag: false }),
    'こんにちは'
  )
  assert.equal(sanitizeV5TaggedText('こんにちは', { emotion: '害羞' }), '[shy, hesitant]こんにちは')
})

test('sanitizeV5TaggedText preserves balanced safe scoped XML and strips unknown/unclosed tags', () => {
  assert.equal(
    sanitizeV5TaggedText('<soft>優しく</soft><unknown>話す</unknown><fast>途中だけ', {
      ensureLeadingTag: false
    }),
    '<soft>優しく</soft>話す途中だけ'
  )
  assert.equal(
    sanitizeV5TaggedText('</soft><emphasis>強く</emphasis><soft>閉じ忘れ', {
      ensureLeadingTag: false
    }),
    '強く閉じ忘れ'.replace('強く', '<emphasis>強く</emphasis>')
  )
})

test('sanitizeV5TaggedText leading delivery rules for soft/whisper vs slow/fast/forceful and cap tags at <=4', () => {
  for (const tag of ['soft', 'whisper']) {
    const out = sanitizeV5TaggedText(`<${tag}>ゆっくり話す</${tag}>`, { emotion: '平静' })
    assert.equal(out.startsWith(`<${tag}>[calm, composed]ゆっくり話す</${tag}>`), true, out)
  }
  for (const tag of ['slow', 'fast', 'forceful']) {
    const out = sanitizeV5TaggedText(`<${tag}>ゆっくり話す</${tag}>`, { emotion: '平静' })
    assert.equal(out.startsWith(`[calm, composed]<${tag}>ゆっくり話す</${tag}>`), true, out)
  }

  // 正文前置文本 + 4 个内联标签 -> 兜底 prepend 后总数 <= 4
  const capped = sanitizeV5TaggedText('こんにちは[one][two][three][four]', { emotion: '平静' })
  const tags = capped.match(/\[[^\]]+\]/g) ?? []
  assert.equal(tags.length, 4, capped)
  assert.equal(capped.startsWith('[calm, composed]'), true)
  assert.ok(capped.includes('[one]') && capped.includes('[three]'))
  assert.ok(!capped.includes('[four]'))

  // 落单的 [ 与 ] 一律剥掉，合法标签不受影响
  const stray = sanitizeV5TaggedText('こんにちは] [world  [calm, composed]テスト[', {
    emotion: '平静'
  })
  const balanced = stray.replace(/\[[^\]]+\]/g, '')
  assert.ok(!balanced.includes('[') && !balanced.includes(']'), stray)
  assert.ok(stray.includes('[calm, composed]'))
  assert.equal(sanitizeV5TaggedText(']あいうえお[', { ensureLeadingTag: false }), 'あいうえお')
})

test('clarity style_caption helpers merge clarity by emotion bucket and respect toggles', () => {
  assert.equal(
    DEFAULT_V5_CLARITY_STYLE_CAPTION,
    'steady, even delivery at a moderate pace, clear articulation'
  )
  assert.equal(resolveV5StyleCaption('gentle tone', { clarityEnabled: false }), 'gentle tone')
  assert.equal(
    resolveV5StyleCaption('', { clarityEnabled: true }),
    DEFAULT_V5_CLARITY_STYLE_CAPTION
  )
  assert.equal(
    resolveV5StyleCaption(undefined, { clarityEnabled: true }),
    DEFAULT_V5_CLARITY_STYLE_CAPTION
  )
  const combined = resolveV5StyleCaption('soft voice', { clarityEnabled: true })
  assert.ok(combined.includes('soft voice'))
  assert.ok(combined.includes('clear articulation'))
  assert.ok(combined.includes('natural phrasing'))
  const custom = resolveV5StyleCaption('', {
    clarityEnabled: true,
    defaultStyleCaption: 'custom clear style'
  })
  assert.equal(custom, 'custom clear style')
  assert.equal(
    resolveV5StyleCaption('calm and clear', { clarityEnabled: true, defaultStyleCaption: 'calm' }),
    'calm and clear'
  )
})

test('v5 sanitizer strips all emojis while v4 emoji normalization and caption signature remain intact', () => {
  const emojiLine = '😊こんにちは🤭😮‍💨'
  const cleaned = sanitizeV5TaggedText(emojiLine, { ensureLeadingTag: false })
  assert.equal(cleaned, 'こんにちは')
  assert.equal(isJapaneseSpeechText('[calm, composed]こんにちは'), true)
  assert.equal(normalizeIrodoriSpeechText(emojiLine).skip, false)
  // sanitizeIrodoriCaption 签名与行为保持 v4 兼容（第二参数仍为 emotion）
  assert.equal(sanitizeIrodoriCaption.length >= 1, true)
  assert.equal(
    sanitizeIrodoriCaption('明るい声で笑顔で話す。', '伤心') !== '明るい声で笑顔で話す。',
    true
  )
})

test('buildIrodoriSpeechRequest keeps v4 unchanged and emits v5 MeanFlow payload', () => {
  const voice = {
    refAudioPath: '/main.wav',
    refAudioPaths: ['/a.wav', '/b.wav'],
    loraAdapter: '/lora',
    caption: '落ち着いた口調。',
    numSteps: 32,
    cfgScaleSpeaker: 6,
    cfgScaleCaption: 4,
    cfgScaleText: 2,
    speakerKvScale: 1.3
  }
  const v4Payload = buildIrodoriSpeechRequest('こんにちは。', voice, v4Defaults, 1.0, {
    ttsCaption: '柔らかく話す。',
    ttsSpecialScene: true,
    emotion: '平静'
  })
  assert.deepEqual(v4Payload.irodori, {
    ref_wavs: ['/a.wav', '/b.wav'],
    lora_adapter: '/lora',
    caption: '柔らかく話す。',
    num_steps: 32,
    cfg_scale_text: 2,
    cfg_scale_caption: 4,
    cfg_scale_speaker: 6,
    duration_scale: 1,
    chunking_enabled: true,
    chunk_min_chars: 80,
    speaker_kv_scale: 1.3,
    speaker_kv_min_t: 0.9,
    speaker_kv_max_layers: 12
  })

  const v5Payload = buildIrodoriSpeechRequest(
    'こんにちは😊',
    voice,
    { ...v4Defaults, variant: 'v5-mf' },
    1.0,
    {
      ttsCaption: 'gentle, warm delivery with clear articulation',
      ttsSpecialScene: true,
      emotion: '开心'
    }
  )
  assert.equal(v5Payload.input, '[cheerful, energetic]こんにちは')
  assert.deepEqual(v5Payload.irodori, {
    ref_wavs: ['/a.wav', '/b.wav'],
    duration_scale: 1,
    chunking_enabled: true,
    chunk_min_chars: 80,
    style_caption: 'gentle, warm delivery with clear articulation',
    num_candidates: 1,
    num_steps: 4
  })

  const explicitTag = buildIrodoriSpeechRequest(
    '[shy, breathy]ささやくよ',
    { refAudioPath: '/main.wav' },
    { ...v4Defaults, variant: 'v5-mf', numSteps: 8 },
    1.0,
    { emotion: '平静' }
  )
  assert.equal(explicitTag.input, '[shy, breathy]ささやくよ')
  assert.equal(explicitTag.irodori.num_steps, 4)
  assert.equal('style_caption' in explicitTag.irodori, false)

  const skipped = buildIrodoriSpeechRequest(
    '……',
    { refAudioPath: '/main.wav' },
    { ...v4Defaults, variant: 'v5-mf' },
    1.0,
    { emotion: '平静' }
  )
  assert.equal(skipped.input, '')
})

test('v5 payload supports clarity style_caption, durationScale, forced HTTP num_candidates=1 and continuation fields', () => {
  const defaults = {
    ...v4Defaults,
    variant: 'v5-mf',
    clarityStyleEnabled: true,
    numCandidates: 2
  }
  const full = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/main.wav', caption: '穏やかな口調。' },
    defaults,
    1.0,
    {
      ttsCaption: 'gentle, warm delivery',
      durationScale: 0.93,
      continuationWav: '/cont.wav',
      originalText: '前のセリフ',
      emotion: '温柔'
    }
  )
  // Continuation: no auto-prepended delivery tag on the continuation new text
  assert.equal(full.input, 'こんにちは')
  assert.equal(full.irodori.duration_scale, 0.93)
  assert.equal(full.irodori.num_candidates, 1)
  assert.equal(full.irodori.continuation_wav, '/cont.wav')
  assert.equal(full.irodori.original_text, '前のセリフ')
  assert.ok(full.irodori.style_caption.includes('clear articulation'))
  assert.ok(full.irodori.style_caption.includes('gentle, warm delivery'))
  assert.equal('cfg_scale_caption' in full.irodori, false)
  assert.equal('cfg_scale_speaker' in full.irodori, false)

  // 仅 continuationWav 缺 originalText -> 两者都不发送；HTTP num_candidates 恒为 1
  const partial = buildIrodoriSpeechRequest(
    'テスト',
    { refAudioPath: '/main.wav' },
    { ...v4Defaults, variant: 'v5-mf', numCandidates: 1, clarityStyleEnabled: false },
    1.0,
    { continuationWav: '/cont.wav', emotion: '平静' }
  )
  assert.equal('continuation_wav' in partial.irodori, false)
  assert.equal('original_text' in partial.irodori, false)
  assert.equal(partial.irodori.num_candidates, 1)
  assert.equal('style_caption' in partial.irodori, false)
  assert.equal(partial.irodori.duration_scale, 1)

  // 空 style_caption + clarityEnabled=true 时兜底为自定义 defaultStyleCaption
  const clarityOnly = buildIrodoriSpeechRequest(
    'テスト',
    { refAudioPath: '/main.wav' },
    { ...v4Defaults, variant: 'v5-mf' },
    1.0,
    { clarityStyleEnabled: true, defaultStyleCaption: 'steady clear delivery', emotion: '平静' }
  )
  assert.equal(clarityOnly.irodori.style_caption, 'steady clear delivery')

  // v4 分支完全忽略这些 v5 字段（per-line durationScale 也不改 v4 duration_scale）
  const v4Untouched = buildIrodoriSpeechRequest(
    'テスト',
    { refAudioPath: '/main.wav' },
    { ...v4Defaults, clarityStyleEnabled: true, numCandidates: 3 },
    1.0,
    {
      durationScale: 0.5,
      continuationWav: '/cont.wav',
      originalText: '原文',
      clarityStyleEnabled: true,
      numCandidates: 4
    }
  )
  assert.equal(v4Untouched.irodori.duration_scale, 1)
  assert.equal('num_candidates' in v4Untouched.irodori, false)
  assert.equal('continuation_wav' in v4Untouched.irodori, false)
  assert.equal('style_caption' in v4Untouched.irodori, false)
})

test('v5 payload does not inject v4 non-verbal emojis and strips explicit emojis and music notes', () => {
  const defaults = { ...v4Defaults, variant: 'v5-mf' }
  // 裸促音在 v4 会被替换成 😭；在 v5 不应注入副语言 emoji，直接安全跳过
  const bareSokuon = buildIrodoriSpeechRequest('……っ', { refAudioPath: '/r.wav' }, defaults, 1, {
    ttsCaption: '泣き出しそう。',
    emotion: '伤心'
  })
  assert.ok(!/😭|🥺|😮|🌬️/u.test(bareSokuon.input), bareSokuon.input)

  // 显式 emoji 在 v5 全部剥掉，♪ 也不会转成 🎵
  const explicitEmoji = buildIrodoriSpeechRequest(
    '冗談だよ😊！♪',
    { refAudioPath: '/r.wav' },
    defaults,
    1,
    {
      emotion: '伤心'
    }
  )
  assert.equal(explicitEmoji.input, '[dejected, breathy]冗談だよ！')
})

test('v5-rf payload passes LoRA through, keeps full CFG & speaker_kv with speaker ref, and keeps full num_steps', () => {
  const voice = {
    refAudioPath: '/main.wav',
    refAudioPaths: ['/a.wav', '/b.wav'],
    loraAdapter: '/lora',
    caption: '落ち着いた口調。',
    numSteps: 32,
    cfgScaleSpeaker: 6,
    cfgScaleCaption: 4,
    cfgScaleText: 2,
    speakerKvScale: 1.3
  }
  const defaults = {
    ...v4Defaults,
    variant: 'v5-rf',
    clarityStyleEnabled: true,
    numCandidates: 2,
    tScheduleMode: 'sway'
  }
  const payload = buildIrodoriSpeechRequest('冗談だよ😊', voice, defaults, 1.0, {
    ttsCaption: 'soft, gentle delivery',
    ttsSpecialScene: true,
    emotion: '开心',
    durationScale: 0.92,
    numCandidates: 3,
    continuationWav: '/cont.wav',
    originalText: '前文',
    cfgScaleTag: 1.5
  })
  assert.equal(payload.input, '冗談だよ')
  const irodori = payload.irodori
  assert.deepEqual(irodori.ref_wavs, ['/a.wav', '/b.wav'])
  assert.equal(irodori.lora_adapter, '/lora')
  assert.equal('caption' in irodori, false)
  assert.ok(String(irodori.style_caption).includes('soft, gentle delivery'))
  assert.ok(String(irodori.style_caption).includes('clear articulation'))
  assert.ok(!/moderate pace/i.test(irodori.style_caption))
  // 完整 CFG 保留（含 specialScene 提升 cfg_scale_caption / 保护 cfg_scale_speaker）
  assert.equal(irodori.cfg_scale_text, 2)
  assert.ok(irodori.cfg_scale_caption >= 4)
  assert.ok(irodori.cfg_scale_speaker >= 6)
  assert.equal(irodori.cfg_scale_tag, 1.5)
  // speaker_kv_* 保留（有 speaker ref 时）
  assert.equal(irodori.speaker_kv_scale, 1.3)
  assert.equal(irodori.speaker_kv_min_t, 0.9)
  assert.equal(irodori.speaker_kv_max_layers, 12)
  // num_steps 不压到 4
  assert.equal(irodori.num_steps, 32)
  assert.equal(irodori.t_schedule_mode, 'sway')
  assert.equal(irodori.duration_scale, 0.92)
  assert.equal(irodori.num_candidates, 1)
  assert.equal(irodori.continuation_wav, '/cont.wav')
  assert.equal(irodori.original_text, '前文')

  // num_steps 缺省 40、超过 40 上限截断为 40；无 caption/clarity 时不强制 style_caption
  const unsetSteps = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav' },
    { ...v4Defaults, variant: 'v5-rf', numSteps: undefined },
    1,
    { emotion: '平静' }
  )
  assert.equal(unsetSteps.irodori.num_steps, 40)
  assert.equal('style_caption' in unsetSteps.irodori, false)
  assert.equal('cfg_scale_tag' in unsetSteps.irodori, false)
  assert.equal('t_schedule_mode' in unsetSteps.irodori, false)
  assert.equal(unsetSteps.irodori.cfg_scale_caption, 3)

  const overSteps = buildIrodoriSpeechRequest(
    'こんにちは',
    { numSteps: 80 },
    { ...v4Defaults, variant: 'v5_rf' },
    1,
    {}
  )
  assert.equal(overSteps.irodori.num_steps, 40)
  assert.equal(overSteps.irodori.cfg_scale_style, undefined)

  const styled = buildIrodoriSpeechRequest(
    'こんにちは',
    { refAudioPath: '/r.wav' },
    { ...v4Defaults, variant: 'v5-small', cfgScaleStyle: 2.5, cfgScaleTag: 1.2 },
    1,
    {}
  )
  assert.equal(styled.irodori.cfg_scale_style, 2.5)
  assert.equal(styled.irodori.cfg_scale_tag, 1.2)
})

test('v5-rf prompt gating uses RF rules (never MF 4-step / v5-Small-MF wording) for voiceDirection, ttsText, StoryWriter and config', async () => {
  assert.equal(resolveV5TranslateRules('v5-mf'), V5_MF_TRANSLATE_RULES)
  assert.equal(resolveV5TranslateRules('v5-rf'), V5_RF_TRANSLATE_RULES)
  assert.equal(resolveV5VoiceDirectionRules('v5-mf'), V5_MF_VOICE_DIRECTION_RULES)
  assert.equal(resolveV5VoiceDirectionRules('v5-rf'), V5_RF_VOICE_DIRECTION_RULES)

  const promptOpts = {
    scene: '屋上',
    personas: [],
    targetMinutes: 1,
    emotionLabels: ['平静', '伤心'],
    ttsVariant: 'v5-rf'
  }
  const prompt = buildEmotionPrompt(
    { event: 'e', cast: [] },
    { title: 't', lines: [{ id: 'l1', speaker: '瑞希', content: 'ごめんね' }] },
    promptOpts
  )
  assert.ok(prompt.system.includes(V5_RF_VOICE_DIRECTION_RULES))
  assert.ok(!prompt.system.includes('v5-Small-MF'))
  assert.ok(!prompt.system.includes('4 steps'))
  assert.ok(!prompt.system.includes('without CFG or LoRA'))
  assert.ok(prompt.user.includes('40') || prompt.system.includes('40'))

  const story = {
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: 'ごめんね',
          ttsText: 'ごめんね、もう無理だよ',
          emotion: '伤心'
        }
      }
    ]
  }
  alignStoryTtsEmotionsAndCaptions(story, { ttsVariant: 'v5-rf' })
  assert.equal(story.snippets[0].data.ttsText, 'ごめんね、もう無理だよ')
  assert.ok(!/[\u3040-\u30ff]/u.test(story.snippets[0].data.ttsCaption))

  const systems = []
  const llm = {
    model: 'mock',
    chatJson: async (messages) => {
      systems.push(messages[0].content)
      return { data: ['[dejected, breathy]ごめんね'] }
    }
  }
  const writer = new StoryWriter(
    llm,
    { personaDirs: [], personas: [], rag: undefined, targetMinutes: 1 },
    {},
    new Logger({ type: 'hidden' }),
    ['平静', '伤心'],
    undefined,
    { ttsVariant: 'v5-rf' }
  )
  story.snippets[0].data.ttsText = ''
  story.snippets[0].data.content = '对不起，我撑不住了'
  await writer.ensureJapaneseTtsText(story)
  assert.ok(systems[0].includes(V5_RF_TRANSLATE_RULES))
  assert.ok(!systems[0].includes('v5-Small-MF'))
  assert.ok(!systems[0].includes('4 steps'))
  assert.ok(!systems[0].includes('without CFG or LoRA'))
  const lines = systems[0]
    .split('\n')
    .filter((l) => /^[1-8]\.\s/.test(l))
    .map((l) => l.match(/^(\d)\./)[1])
  assert.deepEqual(lines.slice(0, 5), ['1', '2', '3', '4', '5'])

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-irodori-rf-cfg-'))
  const cfgPath = path.join(tmpDir, 'config.yaml')
  fs.writeFileSync(cfgPath, 'tts:\n  irodori:\n    variant: v5-rf\n', 'utf8')
  const prevConfig = process.env.MSS_CONFIG_PATH
  const prevVariant = process.env.MSS_IRODORI_VARIANT
  try {
    process.env.MSS_CONFIG_PATH = cfgPath
    delete process.env.MSS_IRODORI_VARIANT
    assert.equal(loadHostConfig().tts.irodori.variant, 'v5-rf')
    process.env.MSS_IRODORI_VARIANT = 'v5-small'
    assert.equal(loadHostConfig().tts.irodori.variant, 'v5-rf')
  } finally {
    if (prevConfig === undefined) delete process.env.MSS_CONFIG_PATH
    else process.env.MSS_CONFIG_PATH = prevConfig
    if (prevVariant === undefined) delete process.env.MSS_IRODORI_VARIANT
    else process.env.MSS_IRODORI_VARIANT = prevVariant
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v5 prompt gating: voiceDirection, alignStoryTtsEmotionsAndCaptions, StoryWriter ttsTranslator', async () => {
  const plan = {
    event: '屋上の対話',
    cast: [{ name: '瑞希', role: 'キャラクター' }]
  }
  const dialogue = {
    title: 'テスト',
    lines: [{ id: 'l1', speaker: '瑞希', content: 'ごめんね……' }]
  }
  const promptOpts = {
    scene: '屋上',
    personas: [],
    targetMinutes: 1,
    emotionLabels: ['平静', '伤心']
  }
  const v4Prompt = buildEmotionPrompt(plan, dialogue, promptOpts)
  assert.ok(!v4Prompt.system.includes(V5_MF_VOICE_DIRECTION_RULES))
  const v5Prompt = buildEmotionPrompt(plan, dialogue, { ...promptOpts, ttsVariant: 'v5-mf' })
  assert.ok(v5Prompt.system.includes(V5_MF_VOICE_DIRECTION_RULES))
  assert.ok(v5Prompt.system.includes('clear articulation'))

  const makeStory = () => ({
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: 'ごめんね、もう無理',
          ttsText: 'ごめんね、もう無理だよ',
          emotion: '伤心',
          facial: 'face_sad_01'
        }
      }
    ]
  })
  const v4Story = makeStory()
  alignStoryTtsEmotionsAndCaptions(v4Story, { emotionLabels: ['平静', '伤心'] })
  assert.match(v4Story.snippets[0].data.ttsText, /[🥺😭]/u)

  const v5Story = makeStory()
  alignStoryTtsEmotionsAndCaptions(v5Story, {
    emotionLabels: ['平静', '伤心'],
    ttsVariant: 'v5-mf'
  })
  assert.doesNotMatch(v5Story.snippets[0].data.ttsText, /[🥺😭😊😠]/u)
  assert.equal(v5Story.snippets[0].data.ttsText, 'ごめんね、もう無理だよ')

  const settings = {
    personaDirs: [],
    personas: [{ name: '瑞希', prompt: '瑞希らしく話す', aliases: [] }],
    rag: undefined,
    targetMinutes: 1
  }
  const systems = []
  const llm = {
    model: 'mock',
    chatJson: async (messages) => {
      systems.push(messages[0].content)
      return { data: ['[sad, soft]ごめんね、もう無理だよ'] }
    }
  }
  const v5Writer = new StoryWriter(
    llm,
    settings,
    {},
    new Logger({ type: 'hidden' }),
    ['平静', '伤心'],
    undefined,
    { ttsVariant: 'v5-mf' }
  )
  const v5TranslateStory = {
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: { speaker: '瑞希', content: '对不起，我撑不住了', ttsText: '', emotion: '伤心' }
      }
    ]
  }
  await v5Writer.ensureJapaneseTtsText(v5TranslateStory)
  assert.equal(systems.length, 1)
  assert.ok(systems[0].includes(V5_MF_TRANSLATE_RULES))
  assert.ok(!systems[0].includes('哭泣/悲伤/愧疚/告别硬性规则'))

  systems.length = 0
  const v4Writer = new StoryWriter(llm, settings, {}, new Logger({ type: 'hidden' }), [
    '平静',
    '伤心'
  ])
  const v4TranslateStory = {
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: { speaker: '瑞希', content: '对不起，我撑不住了', ttsText: '', emotion: '伤心' }
      }
    ]
  }
  await v4Writer.ensureJapaneseTtsText(v4TranslateStory)
  assert.ok(systems[0].includes('哭泣/悲伤/愧疚/告别硬性规则'))
  assert.ok(!systems[0].includes(V5_MF_TRANSLATE_RULES))
})

test('IrodoriSchema keeps new fields optional by default and wires MSS_IRODORI_VARIANT env', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-irodori-cfg-'))
  const cfgPath = path.join(tmpDir, 'config.yaml')
  fs.writeFileSync(cfgPath, '{}\n', 'utf8')
  const prevConfig = process.env.MSS_CONFIG_PATH
  const prevVariant = process.env.MSS_IRODORI_VARIANT
  try {
    process.env.MSS_CONFIG_PATH = cfgPath
    delete process.env.MSS_IRODORI_VARIANT
    const defaultCfg = loadHostConfig()
    assert.equal(defaultCfg.tts.irodori.variant, undefined)
    assert.equal(defaultCfg.tts.irodori.clarityStyleEnabled, undefined)
    assert.equal(defaultCfg.tts.irodori.defaultStyleCaption, undefined)
    assert.equal(defaultCfg.tts.irodori.numCandidates, undefined)

    process.env.MSS_IRODORI_VARIANT = 'v5_mf'
    const envCfg = loadHostConfig()
    assert.equal(envCfg.tts.irodori.variant, 'v5-mf')
  } finally {
    if (prevConfig === undefined) delete process.env.MSS_CONFIG_PATH
    else process.env.MSS_CONFIG_PATH = prevConfig
    if (prevVariant === undefined) delete process.env.MSS_IRODORI_VARIANT
    else process.env.MSS_IRODORI_VARIANT = prevVariant
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('TTSService strips ASCII tags for Japanese guard and namespaces cache by v5 options', async (t) => {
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

  const context = vm.createContext({
    console,
    fetch: async (_url, init) => {
      sentPayloads.push(JSON.parse(init.body))
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength)
      }
    },
    AbortController,
    TextDecoder,
    URL,
    DataView,
    Uint8Array,
    ArrayBuffer,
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
  function load(relative) {
    const filename = path.isAbsolute(relative) ? relative : path.join(renderer, relative)
    if (mocks.has(filename)) return mocks.get(filename)
    if (modules.has(filename)) return modules.get(filename)
    if (!compiled.has(filename)) {
      compiled.set(
        filename,
        new vm.Script(
          `(function (exports, require) {\n${
            ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
              compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
              fileName: filename
            }).outputText
          }\n})`,
          { filename }
        )
      )
    }
    const exports = {}
    modules.set(filename, exports)
    const require = (name) => {
      if (mocks.has(name)) return mocks.get(name)
      return load(path.resolve(path.dirname(filename), `${name}.ts`))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const { TTSService, DEFAULT_TTS_CONFIG } = load('services/TTSService.ts')
  t.after(() => {})
  const service = new TTSService({
    ...DEFAULT_TTS_CONFIG,
    enabled: true,
    provider: 'irodori',
    apiBaseUrl: 'http://127.0.0.1:8088',
    defaultRefAudioPath: '/main.wav',
    irodori: {
      ...DEFAULT_TTS_CONFIG.irodori,
      defaultLoraAdapter: '',
      defaultCaption: '',
      variant: 'v5-mf'
    }
  })

  // 含方括号/作用域标签的日文通过守卫；假名只出现在标签内或纯标签行被拒绝
  const tagged = await service.synthesizeSpeech(
    '[calm, natural]<soft>こんにちは</soft>',
    '瑞希',
    1,
    '平静'
  )
  assert.equal(tagged.success, true)
  assert.equal(sentPayloads.length, 1)

  const kanaInTagOnly = await service.synthesizeSpeech('[ひらがな][カタカナ]', '瑞希', 1, '平静')
  assert.equal(kanaInTagOnly.success, false)
  assert.equal(sentPayloads.length, 1, 'tag-only kana text must not be synthesized')

  const latinTagOnly = await service.synthesizeSpeech('[calm, natural]<whisper></whisper>', '瑞希')
  assert.equal(latinTagOnly.success, false)
  assert.equal(sentPayloads.length, 1)

  // 相同文本、不同 v5 参数绝不命中同一份缓存
  const baseArgs = ['こんにちは', '瑞希', 1, '平静']
  const r1 = await service.synthesizeSpeech(...baseArgs, { durationScale: 0.9 })
  const r2 = await service.synthesizeSpeech(...baseArgs, { durationScale: 1.1 })
  const r3 = await service.synthesizeSpeech(...baseArgs, {
    continuationWav: '/a.wav',
    originalText: '前文'
  })
  const r4 = await service.synthesizeSpeech(...baseArgs, { numCandidates: 2 })
  const r5 = await service.synthesizeSpeech(...baseArgs, { clarityStyleEnabled: true })
  assert.ok(r1.success && r2.success && r3.success && r4.success && r5.success)
  const beforeRepeat = sentPayloads.length
  assert.equal(beforeRepeat, 6) // tagged(1) + 5 distinct effective payloads
  await service.synthesizeSpeech(...baseArgs, { durationScale: 0.9 })
  assert.equal(sentPayloads.length, beforeRepeat, 'identical v5 request should hit cache')
  assert.equal(sentPayloads[1].irodori.duration_scale, 0.9)
  assert.equal(sentPayloads[2].irodori.duration_scale, 1.1)
  assert.equal(sentPayloads[3].irodori.continuation_wav, '/a.wav')
  assert.equal(sentPayloads[4].irodori.num_candidates, 1)
  assert.ok(String(sentPayloads[5].irodori.style_caption).includes('clear articulation'))
})
