import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'
import vm from 'node:vm'

import { StorySchema } from '../../out-host/common/types/Story.js'
import {
  isExplicitThinkingTalkSnippet,
  isInternalThoughtContent,
  isStageDirectionParenthetical,
  isThinkingTalkSnippet
} from '../../out-host/common/official/innerThought.js'
import * as officialLinter from '../../out-host/host/ai/officialLinter.js'
import * as dialogueLinter from '../../out-host/host/ai/dialogueLinter.js'
import { collectTtsTargets, ensureJapaneseTtsText } from '../../out-host/host/ai/ttsText.js'
import { normalizeDialogue } from '../../out-host/host/ai/staged/dialogue.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const renderer = path.join(root, 'src/renderer/src')
const nodeRequire = createRequire(import.meta.url)

function makeLoader(t) {
  const synthCalls = []
  const translateCalls = []
  class MockTTSService {
    constructor() {}
    updateConfig() {}
    beginSession() {}
    setCharacterVoice() {}
    getCharacterVoice() {
      return null
    }
    dispose() {}
    async synthesizeSpeech(text, characterName) {
      synthCalls.push({ text, characterName })
      return {
        success: true,
        audioBuffer: new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer,
        duration: 1200
      }
    }
  }
  class MockTranslationService {
    updateConfig() {}
    clearCache() {}
    async translate(text) {
      translateCalls.push(text)
      return { success: true, translatedText: `翻訳:${text}` }
    }
  }
  const silentLogger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
    getSubLogger() {
      return this
    }
  }

  const mocks = new Map([
    [
      path.join(renderer, 'services/TTSService.ts'),
      {
        DEFAULT_TTS_CONFIG: { enabled: true, engine: 'irodori', concurrency: 2 },
        TTSService: MockTTSService
      }
    ],
    [
      path.join(renderer, 'services/TranslationService.ts'),
      { TranslationService: MockTranslationService }
    ],
    [path.join(renderer, 'utils/Logger.ts'), { default: () => silentLogger }]
  ])
  const modules = new Map()
  const compiled = new Map()
  const context = vm.createContext({ console, performance })

  function resolveFile(base) {
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(candidate)) return candidate
    }
    throw new Error(`Cannot resolve renderer TS module: ${base}`)
  }

  function load(target) {
    const filename = path.isAbsolute(target) ? target : path.resolve(renderer, target)
    if (mocks.has(filename)) return mocks.get(filename)
    if (modules.has(filename)) return modules.get(filename)
    if (!compiled.has(filename)) {
      compiled.set(
        filename,
        new vm.Script(
          `(function (exports, require, module) {\n${
            ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
              compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
              fileName: filename
            }).outputText
          }\n})`,
          { filename }
        )
      )
    }
    const module = { exports: {} }
    modules.set(filename, module.exports)
    const require = (name) => {
      if (name.startsWith('.')) {
        return load(resolveFile(path.resolve(path.dirname(filename), name)))
      }
      if (mocks.has(name)) return mocks.get(name)
      return nodeRequire(name)
    }
    compiled.get(filename).runInContext(context)(module.exports, require, module)
    modules.set(filename, module.exports)
    return module.exports
  }

  return {
    load,
    synthCalls,
    translateCalls,
    loadAbs: (absPath) => load(absPath)
  }
}

function makeStorySnippets() {
  const raw = {
    models: [],
    images: [],
    snippets: [
      // 0: effect = Internal（带可读日文 ttsText，证明不是因空文本而跳过）
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '他其实早就知道了。',
          ttsText: '内緒だよ',
          effect: 'Internal',
          modelId: 1
        }
      },
      // 1: windowDisplayMode = Thinking（即使带日文 ttsText 也不发声）
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '千万不能被发现。',
          ttsText: 'ばれちゃだめ',
          windowDisplayMode: 'Thinking',
          modelId: 1
        }
      },
      // 2: 整句括号心理描写
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: { speaker: '瑞希', content: '（他其实早就知道了。）', modelId: 1 }
      },
      // 3: 普通对白
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '今天也一起加油吧。',
          ttsText: '今日も頑張ろうね。',
          modelId: 1
        }
      },
      // 4: Overlap 但非内心独白 -> 正常发声
      {
        type: 'Talk',
        wait: false,
        delay: 0,
        data: {
          speaker: '绘名',
          content: '等等我，一起走。',
          ttsText: '待って、一緒に行こう。',
          effect: 'Overlap',
          modelId: 2
        }
      },
      // 5: 舞台动作括号 -> 不是内心独白，正常对白/发声
      {
        type: 'Talk',
        wait: true,
        delay: 0,
        data: { speaker: '瑞希', content: '（微笑）嗯。', ttsText: 'うん。', modelId: 1 }
      }
    ]
  }
  return StorySchema.parse(raw).snippets
}

test('predicates are shared from common innerThought and re-exported by host linters unchanged', () => {
  assert.equal(officialLinter.isThinkingTalkSnippet, isThinkingTalkSnippet)
  assert.equal(officialLinter.isExplicitThinkingTalkSnippet, isExplicitThinkingTalkSnippet)
  assert.equal(officialLinter.isInternalThoughtContent, isInternalThoughtContent)
  assert.equal(dialogueLinter.isStageDirectionParenthetical, isStageDirectionParenthetical)
  assert.equal(isThinkingTalkSnippet({ effect: 'Internal' }), true)
  assert.equal(isThinkingTalkSnippet({ windowDisplayMode: 'Thinking' }), true)
  assert.equal(isThinkingTalkSnippet({ content: '（他其实早就知道了。）' }), true)
  assert.equal(isThinkingTalkSnippet({ type: 'Talk', content: '（他其实早就知道了。）' }), true)
  assert.equal(
    isThinkingTalkSnippet({ type: 'Wait', data: { content: '（他其实早就知道了。）' } }),
    false
  )
  assert.equal(isStageDirectionParenthetical('微笑'), true)
  assert.equal(isThinkingTalkSnippet({ content: '（微笑）' }), false)
})

test('StorySchema preserves windowDisplayMode Thinking and TTSManager extractTalkSnippets skips the 3 thinking forms', () => {
  const snippets = makeStorySnippets()
  assert.equal(
    snippets[1].data.windowDisplayMode,
    'Thinking',
    'windowDisplayMode survives StorySchema.parse'
  )

  const m = makeLoader()
  const { TTSManager } = m.load('managers/TTSManager.ts')
  const ttsManager = new TTSManager()
  const extracted = ttsManager.extractTalkSnippets(snippets)
  assert.deepEqual(
    Array.from(extracted, (t) => t.index),
    [3, 4, 5],
    'only normal Talk, non-inner Overlap and stage-action parenthetical are extracted'
  )
  assert.ok(
    !extracted.some((t) => t.content.includes('早就知道') || t.content.includes('千万不能'))
  )
})

test('TTSManager preSynthesizeAll synthesizes/tracks only non-thinking Talks without misaligning buffers', async () => {
  const snippets = makeStorySnippets()
  const m = makeLoader()
  const { TTSManager } = m.load('managers/TTSManager.ts')
  const ttsManager = new TTSManager()
  ttsManager.initialize()
  await ttsManager.preSynthesizeAll(snippets)

  assert.deepEqual(
    Array.from(m.synthCalls, (c) => c.text).sort(),
    ['うん。', '今日も頑張ろうね。', '待って、一緒に行こう。'].sort(),
    'TTS synthesizeSpeech is never called for thinking lines'
  )
  const tracks = ttsManager.getAudioTracks()
  assert.deepEqual(
    Array.from(tracks, (t) => t.snippetIndex).sort((a, b) => a - b),
    [3, 4, 5],
    'audio tracks carry exact original snippet indices'
  )
  for (const idx of [0, 1, 2]) {
    assert.equal(ttsManager.getPreSynthesizedTtsDuration(idx), 0)
    assert.equal(
      ttsManager.getAudioBufferForSnippet(idx),
      null,
      `no audio buffer for thinking index ${idx}`
    )
  }
  for (const idx of [3, 4, 5]) {
    assert.ok(
      ttsManager.getAudioBufferForSnippet(idx) !== null,
      `normal index ${idx} has its own audio buffer`
    )
  }
  // 时间线也不把 TTS 时长赋给内心独白
  const timeline = ttsManager.buildTimelineWithTTSFromTracks(snippets)
  for (const idx of [0, 1, 2]) {
    assert.equal(timeline[idx].ttsDurationMs, 0)
    assert.equal(timeline[idx].hasTTS, false)
  }
})

test('host ensureJapaneseTtsText and collectTtsTargets skip inner thoughts and pass strict preflight', async () => {
  const raw = {
    models: [],
    images: [],
    snippets: [
      {
        type: 'Talk',
        delay: 0,
        data: { speaker: '瑞希', content: '（他其实早就知道了。）', ttsText: '' }
      },
      {
        type: 'Talk',
        delay: 0,
        data: {
          speaker: '瑞希',
          content: '千万不能被发现。',
          ttsText: '',
          windowDisplayMode: 'Thinking'
        }
      },
      {
        type: 'Talk',
        delay: 0,
        data: { speaker: '瑞希', content: '他也会明白吧。', ttsText: '', effect: 'Internal' }
      },
      {
        type: 'Talk',
        delay: 0,
        data: { speaker: '瑞希', content: '今天也一起加油吧。', ttsText: '' }
      }
    ]
  }
  const story = StorySchema.parse(raw)
  const targets = collectTtsTargets(story)
  assert.deepEqual(
    targets.map((t) => t.snippetIndex),
    [3],
    'only spoken non-inner line needs Japanese translation'
  )

  const translatedInputs = []
  const result = await ensureJapaneseTtsText(
    story,
    async (texts) => {
      translatedInputs.push(...texts)
      return texts.map(() => '今日も頑張ろうね。')
    },
    { info() {}, warn() {} },
    { strict: true, retries: 0 }
  )
  assert.equal(result.translated, 1)
  assert.deepEqual(Array.from(result.missing), [])
  assert.deepEqual(translatedInputs, ['今天也一起加油吧。'])
  assert.equal(story.snippets[3].data.ttsText, '今日も頑張ろうね。')
  for (const idx of [0, 1, 2]) {
    assert.equal(
      story.snippets[idx].data.ttsText,
      '',
      'thinking ttsText stays untouched/unsynthesized'
    )
  }

  // 纯心声剧本：strict 预检直接通过且不调用翻译器
  const onlyThoughts = StorySchema.parse({
    models: [],
    images: [],
    snippets: raw.snippets.slice(0, 3)
  })
  let translatorCalled = 0
  const onlyRes = await ensureJapaneseTtsText(
    onlyThoughts,
    async () => {
      translatorCalled++
      return []
    },
    { info() {}, warn() {} },
    { strict: true }
  )
  assert.equal(onlyRes.translated, 0)
  assert.deepEqual(Array.from(onlyRes.missing), [])
  assert.equal(translatorCalled, 0)
})

test('ConcurrentExportPipeline skips thinking synthesis while resolving ready signals immediately as non_verbal_skip', async (t) => {
  const snippets = makeStorySnippets()
  const m = makeLoader(t)
  const { ConcurrentExportPipeline } = m.loadAbs(
    path.join(renderer, 'managers/video-export/ConcurrentExportPipeline.ts')
  )
  const synthIndices = []
  const mockTtsManager = {
    getConfig: () => ({ provider: 'irodori' }),
    setCurrentTime() {},
    async synthesizeWithText(_text, _speaker, index) {
      synthIndices.push(index)
      return { success: true, duration: 1000, status: 'ok' }
    },
    async translateAndSynthesize(_text, _speaker, index) {
      synthIndices.push(index)
      return { success: true, duration: 1000, status: 'ok' }
    }
  }
  const pipeline = new ConcurrentExportPipeline({ ttsTimeoutMs: 5000, maxConcurrentTts: 2 })
  pipeline.startTTSPipeline(snippets, mockTtsManager)
  await pipeline.waitForTTSPipeline()

  assert.deepEqual(
    synthIndices.slice().sort((a, b) => a - b),
    [3, 4, 5]
  )
  for (const idx of [0, 1, 2]) {
    assert.equal(pipeline.isTTSReady(idx), true)
    const result = await Promise.race([
      pipeline.waitForTTSReady(idx),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`waitForTTSReady(${idx}) hung`)), 300)
      )
    ])
    assert.equal(result?.status, 'non_verbal_skip')
    assert.equal(result?.success, false)
    assert.equal(pipeline.getTTSResult(idx)?.status, 'non_verbal_skip')
  }
})

test('ExportDiagnostics counts thinking lines as skipped_non_verbal and never as failed or anomalies', () => {
  const snippets = makeStorySnippets()
  const m = makeLoader()
  const { buildExportDiagnostics } = m.loadAbs(
    path.join(renderer, 'managers/video-export/ExportDiagnostics.ts')
  )
  const normalIndices = [3, 4, 5]
  const timeline = snippets.map((s, i) => ({
    snippetIndex: i,
    snippetType: s.type,
    startTimeMs: i * 1000,
    durationMs: 1000,
    endTimeMs: (i + 1) * 1000,
    ttsDurationMs: normalIndices.includes(i) ? 1000 : 0,
    hasTTS: normalIndices.includes(i)
  }))
  const ttsResults = new Map(
    normalIndices.map((i) => [i, { durationMs: 1000, characterName: '瑞希', text: 'テスト' }])
  )
  const report = buildExportDiagnostics({
    snippets,
    timeline,
    timestamps: {
      getSnippetTimestamp: () => null,
      getRenderStartWallMs: () => 0,
      getTimelineStartWallMs: () => 0
    },
    ttsResults,
    motion: [],
    logs: [],
    exportMeta: { mode: 'fast', width: 1280, height: 720, fps: 30, frameCount: 600 },
    provider: 'irodori',
    ttsEnabled: true
  })
  assert.equal(report.summary.ttsFailedLines, 0)
  assert.equal(report.summary.ttsOkLines, 3)
  assert.equal(report.summary.ttsSkippedNonVerbalLines, 3)
  assert.deepEqual(
    Array.from(
      report.tts.filter((line) => line.status === 'skipped_non_verbal'),
      (line) => line.index
    ),
    [0, 1, 2]
  )
  for (const badIdx of [0, 1, 2]) {
    assert.ok(
      !report.anomalies.some((line) => line.includes(`snippets[${badIdx}]`)),
      `no TTS failure anomaly for thinking index ${badIdx}: ${report.anomalies.join(' | ')}`
    )
  }
})

test('staged dialogue.ts whitelists windowDisplayMode to Thinking or Normal and drops unknown values', () => {
  const plan = {
    title: '测试',
    cast: [{ name: '瑞希', fullName: '晓山瑞希', modelId: 1 }],
    understanding: {}
  }
  const result = normalizeDialogue(
    {
      lines: [
        { speaker: '瑞希', content: '第一句心声。', windowDisplayMode: 'Thinking' },
        { speaker: '瑞希', content: '第二句普通。', windowDisplayMode: 'Normal' },
        { speaker: '瑞希', content: '第三句未知。', windowDisplayMode: 'Whisper' },
        { speaker: '瑞希', content: '第四句大小写。', windowDisplayMode: 'thinking' }
      ]
    },
    plan
  )
  assert.ok(result)
  assert.equal(result.lines[0].windowDisplayMode, 'Thinking')
  assert.equal(result.lines[1].windowDisplayMode, 'Normal')
  assert.equal('windowDisplayMode' in result.lines[2], false, 'unknown mode omitted')
  assert.equal('windowDisplayMode' in result.lines[3], false, 'non-whitelisted case omitted')
})
