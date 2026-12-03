/**
 * PLAN SNAPSHOT — 与 doc/moesekai-parity-plan.md 同步维护。
 *
 * 问题 2 的第二个根因：StoryManager.preloadModels 只扫描 Talk/Motion，
 * 没有预加载 LayoutAppear/LayoutClear 的动作。第一次入场必然冷加载，
 * 淡入已经开始了动作还没开始，形成站桩。
 *
 * 这个测试锁死：入场、退场、台词、Motion 里出现的所有 motion/facial 都要预加载。
 * 剧本只写表情、身体动作留空时，入场兜底池也必须在虚拟时钟安装前预热，
 * 否则准备阶段会把动作文件的下载耗时写进音轨时间戳。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const renderer = path.join(root, 'src/renderer/src')

test('preloadModels warms entrance, exit, talk and motion clips', async () => {
  const loaded = []
  class FakeModel {
    internalModel = {
      motionManager: {
        loadMotion: async (name) => {
          loaded.push(name)
          return { name }
        }
      }
    }
    entryMotionCandidates() {
      return ['entry-fallback']
    }
    static async from() {
      return new FakeModel()
    }
    initialize() {}
  }
  class Cubism2InternalModel {}
  class Texture {
    static async fromURL() {
      return {}
    }
  }
  const context = vm.createContext({ console })
  const mocks = new Map([
    [path.join(renderer, 'model/AdvancedModel.ts'), { default: FakeModel }],
    [path.join(renderer, 'utils/ResourceUrl.ts'), { resourceUrl: (value) => value }],
    ['pixi-live2d-display-advanced', { Cubism2InternalModel }],
    ['pixi.js', { Texture, Resource: class {}, Ticker: { shared: {} } }]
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
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(path.resolve(path.dirname(filename), `${name}.ts`))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const StoryManager = load('managers/StoryManager.ts').default
  const manager = new StoryManager({
    models: [{ id: 1, model: 'a.model3.json' }],
    images: [],
    snippets: [
      { type: 'LayoutAppear', data: { modelId: 1, motion: 'entry-motion', facial: 'entry-face' } },
      { type: 'LayoutClear', data: { modelId: 1, motion: 'exit-motion' } },
      { type: 'Talk', data: { modelId: 1, motion: 'talk-motion', facial: 'talk-face' } },
      {
        type: 'Motion',
        data: {
          modelId: 1,
          motion: 'motion-snippet',
          facial: 'motion-face',
          actions: [{ at: 0.5, modelId: 1, motion: 'action-motion', facial: 'action-face' }]
        }
      }
    ]
  })
  await manager.preloadModels()
  assert.deepEqual(
    new Set(loaded),
    new Set([
      'entry-motion',
      'entry-face',
      'exit-motion',
      'talk-motion',
      'talk-face',
      'motion-snippet',
      'motion-face',
      'action-motion',
      'action-face',
      'entry-fallback'
    ])
  )
})

test('preloadModels warms the entry fallback even when no snippet names a body motion', async () => {
  const loaded = []
  class FakeModel {
    internalModel = {
      motionManager: {
        loadMotion: async (name) => {
          loaded.push(name)
          return { name }
        }
      }
    }
    entryMotionCandidates() {
      return ['w-normal-nod01', 'w-normal-sigh01']
    }
    static async from() {
      return new FakeModel()
    }
    initialize() {}
  }
  class Cubism2InternalModel {}
  class Texture {
    static async fromURL() {
      return {}
    }
  }
  const context = vm.createContext({ console })
  const mocks = new Map([
    [path.join(renderer, 'model/AdvancedModel.ts'), { default: FakeModel }],
    [path.join(renderer, 'utils/ResourceUrl.ts'), { resourceUrl: (value) => value }],
    ['pixi-live2d-display-advanced', { Cubism2InternalModel }],
    ['pixi.js', { Texture, Resource: class {}, Ticker: { shared: {} } }]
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
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(path.resolve(path.dirname(filename), `${name}.ts`))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const StoryManager = load('managers/StoryManager.ts').default
  const manager = new StoryManager({
    models: [{ id: 7, model: 'a.model3.json' }],
    images: [],
    snippets: [
      {
        type: 'LayoutAppear',
        data: { modelId: 7, motion: '', facial: 'face_smile_01' }
      }
    ]
  })
  await manager.preloadModels()
  assert.deepEqual(
    new Set(loaded),
    new Set(['face_smile_01', 'w-normal-nod01', 'w-normal-sigh01'])
  )
})

test('an uncached motion load holds the export clock until the file arrives', async () => {
  const context = vm.createContext({ console, setTimeout, clearTimeout })
  const mocks = new Map([['tslog', { Logger: class {} }]])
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
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(path.resolve(path.dirname(filename), `${name}.ts`))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const gate = load('managers/video-export/ExportMotionLoadGate.ts')
  gate.resetExportMotionLoads()
  assert.equal(gate.isExportMotionLoadPending(), false)
  gate.beginExportMotionLoad()
  let released = false
  const held = gate.waitForExportMotionLoads().then(() => {
    released = true
  })
  await Promise.resolve()
  assert.equal(released, false)
  assert.equal(gate.isExportMotionLoadPending(), true)
  gate.endExportMotionLoad()
  await held
  assert.equal(released, true)
  assert.equal(gate.isExportMotionLoadPending(), false)
})

test('a stalled motion load cannot freeze the pump: timeout and start-reset both release it', async () => {
  const context = vm.createContext({ console, setTimeout, clearTimeout })
  const mocks = new Map([['tslog', { Logger: class {} }]])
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
      assert.ok(name.startsWith('.'), `Unexpected platform dependency: ${name}`)
      return load(path.resolve(path.dirname(filename), `${name}.ts`))
    }
    compiled.get(filename).runInContext(context)(exports, require)
    return exports
  }

  const gate = load('managers/video-export/ExportMotionLoadGate.ts')

  // 1) 超时兜底：加载永远不回来也必须放行，且计数归零
  gate.resetExportMotionLoads()
  gate.beginExportMotionLoad()
  const startedAt = Date.now()
  const released = await gate.waitForExportMotionLoads(20)
  assert.equal(released, false)
  assert.ok(Date.now() - startedAt >= 15, '超时等待应至少持续到超时时刻')
  assert.equal(gate.isExportMotionLoadPending(), false, '超时后必须强制归零')
  assert.equal(await gate.waitForExportMotionLoads(20), true, '归零后的新等待立即放行')

  // 2) 页面复用：上一单泄漏的计数在下一单开始时被清掉
  gate.beginExportMotionLoad()
  assert.equal(gate.isExportMotionLoadPending(), true)
  gate.resetExportMotionLoads()
  assert.equal(gate.isExportMotionLoadPending(), false)
  assert.equal(await gate.waitForExportMotionLoads(20), true)
})
