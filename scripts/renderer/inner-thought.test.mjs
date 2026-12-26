import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { withGlobal } from '@sinonjs/fake-timers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const renderer = path.join(root, 'src/renderer/src')
const noop = () => {}

function talk(content, extraData = {}) {
  return {
    type: 'Talk',
    delay: 0,
    wait: true,
    data: { speaker: '瑞希', content, modelId: 1, voice: '', ttsText: '', ...extraData }
  }
}

function fixture(t) {
  const compiled = new Map()
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    AbortController,
    performance: { now: () => 0 }
  })
  vm.runInContext('this.Date = Date; this.Promise = Promise', context)
  const clock = withGlobal(context).install({
    now: 0,
    toFake: [
      'Date',
      'performance',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate'
    ]
  })
  t.after(() => clock.uninstall())

  class Logger {
    info = noop
    error = noop
    debug = noop
    warn = noop
    getSubLogger = () => this
  }
  class Cubism4InternalModel extends EventEmitter {}
  class Cubism2InternalModel extends EventEmitter {}
  class Text {
    constructor(text, style) {
      this.text = text
      this.style = style
    }
  }
  class AlphaFilter {
    constructor(alpha) {
      this.alpha = alpha
    }
  }
  const modules = new Map()
  const mocks = new Map([
    [
      'pixi.js',
      {
        Text,
        AlphaFilter,
        TextStyle: class {},
        Ticker: {
          shared: { elapsedMS: 1000 / 60, deltaMS: 1000 / 60, deltaTime: 1, lastTime: 0 }
        }
      }
    ],
    ['pixi-live2d-display-advanced', { Cubism4InternalModel, Cubism2InternalModel }],
    [path.join(renderer, 'utils/Logger.ts'), { default: () => new Logger() }]
  ])

  function resolveFile(base) {
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(candidate)) return candidate
    }
    return base
  }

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
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(resolveFile(path.resolve(path.dirname(filename), name)))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const animation = load('managers/AnimationManager.ts').default
  animation.setExportMode(true)
  animation.exportTargetFPS = 125
  animation.testExportStepIntervalMs = 8
  const UIText = load('components/UIText.ts').default
  const uiText = new UIText(1920, 1080)
  const abort = new AbortController()
  const controllers = new Map()
  const models = new Map()

  function makeModel(id) {
    const controller = new AbortController()
    controllers.set(id, controller)
    const writes = []
    const internalModel = new Cubism4InternalModel()
    internalModel.motionManager = {
      lipSyncIds: ['ParamMouthOpenY'],
      stopAllMotions: noop
    }
    const write = (param, value) => writes.push({ param, value, at: clock.now })
    internalModel.coreModel = { setParameterValueById: write, setParamFloat: write }
    const model = {
      metadata: { id },
      internalModel,
      actionSignal: controller.signal,
      destroyed: false,
      visible: true,
      writes,
      mouthCalls: [],
      released: false,
      releaseCount: 0,
      releaseMouth() {
        this.releaseCount += 1
        this.released = true
      },
      setMouthOpening(value) {
        this.mouthCalls.push({ value, at: clock.now })
        write('ParamMouthOpenY', value)
      },
      applyCharacterAction: async () => {},
      isMotionLooping: () => false,
      getMotionDurationMs: () => 0,
      destroy() {
        controller.abort()
        this.destroyed = true
      }
    }
    models.set(id, model)
    return model
  }
  makeModel(1)
  makeModel(2)

  const shownContent = []
  const app = {
    isExporting: true,
    currentTalkLipSync: null,
    currentTalkStartedAtMs: 0,
    lastSnippetActualDurationMs: 0,
    videoExportManager: { signal: abort.signal },
    getModelById: (id) => models.get(id) ?? makeModel(id),
    layerModel: {
      isModelVisible: (id) => models.get(id)?.visible ?? false,
      setLayoutDepth: noop,
      bringToFront: noop
    },
    layerUI: {
      UITalkShowed: true,
      resetTalkData: noop,
      setTalkData(_speaker, content) {
        uiText.data = content
        shownContent.push(content)
      },
      showTextBackground: async () => {},
      startDisplayContent: () => uiText.startDisplayContent()
    }
  }

  const envelope = load('utils/LipSyncEnvelope.ts').buildLipSyncEnvelope(
    [new Float32Array(4800).fill(0.2)],
    48000
  )

  return {
    load,
    clock,
    app,
    models,
    shownContent,
    envelope,
    run(snippetData) {
      app.currentTalkLipSync = envelope
      const TalkSnippet = load('snippets/TalkSnippet.ts').default
      return new TalkSnippet(app, snippetData).runSnippet()
    }
  }
}

const INNER_CASES = [
  ['effect=Internal', talk('他其实早就知道了。', { effect: 'Internal' })],
  ['windowDisplayMode=Thinking', talk('他其实早就知道了。', { windowDisplayMode: 'Thinking' })],
  ['整句括号心理描写', talk('（他其实早就知道了。）')]
]

for (const [label, snippet] of INNER_CASES) {
  test(`TalkSnippet keeps inner monologue silent-mouthed (${label})`, async (t) => {
    const f = fixture(t)
    const model = f.models.get(1)
    const content = snippet.data.content
    const run = f.run(snippet)
    await f.clock.tickAsync(60)
    // 非零语音包络存在，但内心独白不挂载口型监听、不写嘴参数
    assert.equal(model.internalModel.listenerCount('beforeModelUpdate'), 0)
    model.internalModel.emit('beforeModelUpdate')
    await f.clock.runAllAsync()
    await run

    assert.equal(model.mouthCalls.length, 0, 'setMouthOpening must never be called')
    assert.equal(model.writes.length, 0, 'ParamMouthOpenY must never be written')
    assert.equal(model.internalModel.listenerCount('beforeModelUpdate'), 0)
    assert.equal(model.released, true, 'mouth must be released to rest')
    assert.ok(f.shownContent.includes(content), 'inner monologue still shows its subtitle text')
  })
}

test('spoken Talks including non-inner Overlap and stage-action parentheticals still move mouth', async (t) => {
  for (const snippet of [
    talk('今天也一起加油吧。'),
    talk('让我一起唱吧。', { effect: 'Overlap' }),
    talk('（微笑）好开心。')
  ]) {
    const f = fixture(t)
    const model = f.models.get(1)
    const run = f.run(snippet)
    await f.clock.tickAsync(80)
    assert.equal(model.internalModel.listenerCount('beforeModelUpdate'), 1)
    model.internalModel.emit('beforeModelUpdate')
    assert.ok(model.mouthCalls.length > 0, `${snippet.data.content}: expected mouth writes`)
    assert.ok(model.writes.length > 0)
    await f.clock.runAllAsync()
    await run
    assert.equal(model.internalModel.listenerCount('beforeModelUpdate'), 0)
  }
})
