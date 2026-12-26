/**
 * PLAN SNAPSHOT — 与 doc/moesekai-parity-plan.md 同步维护。
 *
 * 动作追踪是导出日志的核心：每个 cue 的 request → loaded → started，
 * 以及上一段动作被下一 cue 打断时的 playedMs/clipDurationMs。
 * 这些数据用来证明“动作切换忽快忽慢”不是加载延迟或等待整段剪辑造成的。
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

function fixture() {
  const context = vm.createContext({
    console,
    performance: { now: () => Date.now() },
    Date,
    setTimeout,
    clearTimeout,
    AbortController
  })
  class Logger {
    info() {}
    error() {}
    debug() {}
    warn() {}
    getSubLogger() {
      return this
    }
  }
  class Live2DModel {
    destroy() {}
  }
  class Cubism2InternalModel {}
  class Cubism4InternalModel {}
  class AlphaFilter {
    constructor(alpha) {
      this.alpha = alpha
    }
  }
  class VisualEffectManager {
    createAll() {}
    applyEffect() {}
    disableAll() {}
  }
  const mocks = new Map([
    [
      'pixi-live2d-display-advanced',
      { Live2DModel, Cubism2InternalModel, Cubism4InternalModel, MotionPriority: { FORCE: 3 } }
    ],
    ['pixi.js', { AlphaFilter }],
    [path.join(renderer, 'utils/Logger.ts'), { default: () => new Logger() }],
    [
      path.join(renderer, 'managers/AnimationManager.ts'),
      {
        default: {
          linear: async () => {},
          delay: async () => {},
          in_ticker: async () => {},
          isExporting: () => true
        }
      }
    ],
    [path.join(renderer, 'managers/VisualEffectManager.ts'), { VisualEffectManager }]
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
  return { load }
}

function makeBodyManager() {
  const manager = {
    playing: false,
    finished: true,
    state: { setReserved() {} },
    stopCalls: 0,
    stopAllMotions() {
      manager.stopCalls++
    },
    async startMotion() {
      manager.playing = true
      manager.finished = false
      return true
    },
    isFinished() {
      return manager.finished
    }
  }
  return manager
}

test('AdvancedModel records request/loaded/started/interrupted with clip duration', async () => {
  const f = fixture()
  const { default: AdvancedModel } = f.load('model/AdvancedModel.ts')
  const { motionTrace } = f.load('managers/video-export/MotionTraceCollector.ts')
  motionTrace.reset()

  const body = makeBodyManager()
  const facial = makeBodyManager()
  const model = Object.create(AdvancedModel.prototype)
  model._metadata = { id: 7 }
  model.destroyed = false
  model.actionController = new AbortController()
  model.channelGeneration = [0, 0]
  model.bodyChainArmed = false
  model.bodyChainGeneration = -1
  model.bodyChainTimer = null
  model.recentBodyMotions = []
  model.bodyIgnoredParamIds = []
  model.currentBodyMotion = null
  model.currentBodyStartedAt = 0
  model.currentBodyClipDurationMs = 0
  model.bodyFinishReported = true
  model.channelFadeSeconds = [0.5, 0.25]
  model.facialForceNext = false
  model.firstBodyCue = true
  model.defaultMotionName = null
  model.blinkState = { status: 'ready', doSleep: false, opening: 1 }
  model.internalModel = {
    parallelMotionManager: [body, facial],
    motionManager: {
      async loadMotion(name) {
        return {
          getDuration: () => 2.6,
          name
        }
      }
    }
  }
  model.logger = { info() {}, warn() {}, error() {}, debug() {} }

  await model.startCharacterChannel(0, 'w-normal-nod01', [], undefined, undefined, true)
  let events = Array.from(motionTrace.snapshot())
  assert.deepEqual(
    events.map((event) => event.event),
    ['request', 'loaded', 'started']
  )
  assert.equal(events[2].name, 'w-normal-nod01')
  assert.equal(events[2].clipDurationMs, 2600)
  assert.equal(events[2].snippetIndex, -1, '没有活动 snippet 时带 -1')
  assert.equal(events[2].fadeMs, 0, '新模型第一段 clip 没有旧姿势可混合')
  assert.equal(body.stopCalls, 0, '动作切换不能先 stopAllMotions')

  // 第一段还在播时来第二 cue：必须记录 interrupted，playedMs 可计算。
  body.playing = true
  body.finished = false
  await model.startCharacterChannel(0, 'w-cute-smile01', [], undefined, undefined, true, 42)
  events = Array.from(motionTrace.snapshot())
  const interrupted = events.find((event) => event.event === 'interrupted')
  assert.ok(interrupted, JSON.stringify(events))
  assert.equal(interrupted.name, 'w-cute-smile01', 'name = 新动作')
  assert.equal(interrupted.previous, 'w-normal-nod01', 'previous = 被打断的旧动作')
  assert.ok(interrupted.playedMs >= 0)
  assert.equal(interrupted.clipDurationMs, 2600)

  const started = events.filter((event) => event.event === 'started')
  assert.deepEqual(
    started.map((event) => event.name),
    ['w-normal-nod01', 'w-cute-smile01']
  )
  assert.equal(started[1].fadeMs, 500, '不同类别动作使用 0.5s 交叉淡化')
  assert.equal(started[1].snippetIndex, 42, '显式 index 覆盖异步上下文，后台 cue 也能正确归因')
  assert.equal(interrupted.snippetIndex, 42)
  assert.equal(body.stopCalls, 0, '整个切换过程都没有清空旧动作')
})

test('AdvancedModel tags standing-pose replacement with standingPose flag and skips finished clips', async () => {
  const f = fixture()
  const { default: AdvancedModel } = f.load('model/AdvancedModel.ts')
  const { motionTrace } = f.load('managers/video-export/MotionTraceCollector.ts')
  motionTrace.reset()

  const body = makeBodyManager()
  const facial = makeBodyManager()
  const model = Object.create(AdvancedModel.prototype)
  model._metadata = { id: 8 }
  model.destroyed = false
  model.actionController = new AbortController()
  model.channelGeneration = [0, 0]
  model.bodyChainArmed = false
  model.bodyChainGeneration = -1
  model.bodyChainTimer = null
  model.recentBodyMotions = []
  model.bodyIgnoredParamIds = []
  model.currentBodyMotion = null
  model.currentBodyStartedAt = 0
  model.currentBodyClipDurationMs = 0
  model.currentBodyIsStandingPose = false
  model.bodyFinishReported = true
  model.channelFadeSeconds = [0.5, 0.25]
  model.facialForceNext = false
  model.firstBodyCue = true
  model.defaultMotionName = null
  model.blinkState = { status: 'ready', doSleep: false, opening: 1 }
  model.internalModel = {
    parallelMotionManager: [body, facial],
    motionManager: {
      definitions: {
        'w-normal-nod01': [{}],
        'w-cute-smile01': [{}],
        'w-normal-glad01': [{}]
      },
      motionGroups: {
        'w-normal-nod01': [{ getDuration: () => 2.6, name: 'w-normal-nod01' }],
        'w-cute-smile01': [{ getDuration: () => 2.6, name: 'w-cute-smile01' }],
        'w-normal-glad01': [{ getDuration: () => 2.6, name: 'w-normal-glad01' }]
      },
      async loadMotion(name) {
        return {
          getDuration: () => 2.6,
          name
        }
      }
    }
  }
  model.logger = { info() {}, warn() {}, error() {}, debug() {} }

  await model.startStandingPose(false, 1)
  let events = Array.from(motionTrace.snapshot())
  assert.equal(events.filter((event) => event.event === 'started').length, 1)
  assert.equal(model.currentBodyMotion, 'w-normal-nod01')

  // LayoutAppear 静态站姿被第一句动作替换：记录 standingPose=true 的轨迹供汇总层精确剔除，不计真实腰斩。
  body.playing = true
  body.finished = false
  await model.startCharacterChannel(0, 'w-cute-smile01', [], undefined, undefined, true, 2)
  events = Array.from(motionTrace.snapshot())
  const afterStanding = events.filter((event) => event.event === 'interrupted')
  assert.equal(afterStanding.length, 1, 'standing pose replacement records tagged trace event')
  assert.equal(
    afterStanding[0].standingPose,
    true,
    'standing pose replacement has standingPose === true'
  )

  // 已播满 clipDurationMs 的正常换动作：不新增中断记录。
  model.currentBodyStartedAt = Date.now() - 3000
  model.currentBodyClipDurationMs = 2600
  await model.startCharacterChannel(0, 'w-normal-glad01', [], undefined, undefined, true, 3)
  events = Array.from(motionTrace.snapshot())
  assert.equal(
    events.filter((event) => event.event === 'interrupted').length,
    1,
    'completed clip replacement must not record additional interrupted'
  )

  // 真正中途打断仍要记录，并带正确的 previous 和 standingPose=false。
  model.currentBodyStartedAt = Date.now() - 300
  model.currentBodyClipDurationMs = 2600
  await model.startCharacterChannel(0, 'w-normal-nod01', [], undefined, undefined, true, 4)
  events = Array.from(motionTrace.snapshot())
  const interrupted = events.filter((event) => event.event === 'interrupted')
  assert.equal(interrupted.length, 2)
  const real = interrupted.find((event) => event.standingPose !== true)
  assert.ok(real)
  assert.equal(real.name, 'w-normal-nod01')
  assert.equal(real.previous, 'w-normal-glad01')
  assert.equal(real.standingPose, false)
  assert.ok(real.playedMs >= 250)
})

test('startStandingPose fallback holds resting pose, skips blink sleep, allows immediate Talk motion & same-name replay', async () => {
  const f = fixture()
  const { default: AdvancedModel } = f.load('model/AdvancedModel.ts')
  const { motionTrace } = f.load('managers/video-export/MotionTraceCollector.ts')
  motionTrace.reset()

  const entry = {
    _motion: { _motionData: { duration: 2.933, loop: false }, getDuration: () => 2.933 },
    started: false,
    startTime: 0,
    endTime: 99,
    fadeInStart: 0,
    isStarted() {
      return this.started
    },
    setIsStarted(v) {
      this.started = v
    },
    isFinished() {
      return false
    },
    isTriggeredFadeOut() {
      return false
    },
    getStartTime() {
      return this.startTime
    },
    setStartTime(t) {
      this.startTime = t
    },
    setFadeInStartTime(t) {
      this.fadeInStart = t
    },
    getEndTime() {
      return this.endTime
    },
    setEndTime(t) {
      this.endTime = t
    },
    setLastCheckEventSeconds() {}
  }
  const queue = {
    _motions: [],
    startMotion() {
      this._motions.push(entry)
      return 1
    },
    stopAllMotions() {
      this._motions.length = 0
    },
    doUpdateMotion() {
      return true
    }
  }
  const body = {
    queueManager: queue,
    state: { setReserved() {} },
    playing: false,
    finished: true,
    isFinished() {
      return this.finished
    },
    _startMotion() {},
    async startMotion() {
      this._startMotion({}, undefined, [])
      this.playing = true
      this.finished = false
      return true
    }
  }
  const facial = makeBodyManager()
  const model = Object.create(AdvancedModel.prototype)
  model._metadata = { id: 9 }
  model.destroyed = false
  model.actionController = new AbortController()
  model.channelGeneration = [0, 0]
  model.bodyChainArmed = false
  model.bodyChainGeneration = -1
  model.bodyChainTimer = null
  model.recentBodyMotions = []
  model.bodyIgnoredParamIds = []
  model.currentBodyMotion = null
  model.currentBodyStartedAt = 0
  model.currentBodyClipDurationMs = 0
  model.currentBodyIsStandingPose = false
  model.pendingStaticStandingPose = false
  model.staticStandingPoseEntries = new WeakSet()
  model.channelHeldEntries = [new WeakSet(), new WeakSet()]
  model.channelFinishFiredEntries = [new WeakSet(), new WeakSet()]
  model.channelEntryCounts = [0, 0]
  model.playableBlendLayers = [
    { inputs: [], blendElapsed: 0, blendTime: 0 },
    { inputs: [], blendElapsed: 0, blendTime: 0 }
  ]
  model.playableLayerLastTime = [null, null]
  model.oneShotWaitDepth = 0
  model.bodyFinishReported = true
  model.channelFadeSeconds = [0.5, 0.25]
  model.facialForceNext = false
  model.firstBodyCue = true
  model.defaultMotionName = null
  model.blinkState = { status: 'ready', doSleep: false, opening: 1 }
  model.internalModel = {
    parallelMotionManager: [body, facial],
    motionManager: {
      definitions: { 'w-normal-nod01': [{}] },
      motionGroups: { 'w-normal-nod01': [entry._motion] },
      async loadMotion() {
        return entry._motion
      }
    }
  }
  model.logger = { info() {}, warn() {}, error() {}, debug() {} }
  model.installCrossfade(0)
  model.installHoldLastFrameHook(0)

  await model.startStandingPose(false, 8)
  assert.equal(model.currentBodyIsStandingPose, true)
  assert.equal(model.bodyFinishReported, true)
  assert.equal(model.blinkState.doSleep, false, 'static standing pose must not put blink to sleep')
  assert.equal(
    model.recentBodyMotions.length,
    0,
    'static standing pose must not pollute recentBodyMotions'
  )
  assert.equal(
    model.getEarlyBodyInterruptRemainingMs(),
    0,
    'must never delay first Talk motion by clip*0.5'
  )
  assert.equal(model.staticStandingPoseEntries.has(entry), true)

  // First update snaps straight to resting end-frame (duration - 1e-4)
  entry.started = true
  queue.doUpdateMotion({}, 10.0)
  assert.ok(Math.abs(entry.startTime - (10.0 - (2.933 - 1e-4))) < 1e-6)
  assert.equal(model.channelHeldEntries[0].has(entry), true)

  const startedStanding = motionTrace.snapshot().find((e) => e.event === 'started')
  assert.equal(startedStanding.fadeMs, 0)
  assert.equal(startedStanding.reason, 'static standing pose')

  // Subsequent Talk requesting the exact same motion name (w-normal-nod01) MUST play, not be skipped
  await model.startCharacterChannel(0, 'w-normal-nod01', [], undefined, undefined, true, 11)
  const startedEvents = motionTrace.snapshot().filter((e) => e.event === 'started')
  assert.equal(
    startedEvents.length,
    2,
    'real Talk nod01 after static standing pose must not be skipped'
  )
  assert.equal(model.currentBodyIsStandingPose, false)
  assert.equal(model.blinkState.doSleep, true)
})
