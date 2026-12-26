import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createRendererLoader } from '../export/lib/renderer-loader.mjs'

const require = createRequire(import.meta.url)

const {
  sideFadePlan,
  safeSideFadePlan,
  safeWipeParams
} = require('../../out-host/common/official/sideFade.js')
const timing = require('../../out-host/common/official/timing.js')
const cameraBlur = require('../../out-host/common/official/cameraBlur.js')

test('P2-2 safeSideFadePlan falls back to Left/Out on unknown direction/mode while sideFadePlan still throws', (t) => {
  const warnSpy = t.mock.method(console, 'warn', () => {})
  try {
    // Original strict function keeps its throw contract untouched.
    assert.throws(() => sideFadePlan('diagonal', 'in', 1280, 720), /Unknown SideFade/i)
    assert.throws(() => sideFadePlan('left', 'sideways', 1280, 720), /Unknown SideFade/i)

    // Invalid direction 'Diagonal' -> left/out (effectType 30 = Left Out).
    const fallback = safeSideFadePlan('Diagonal', 'Out', 1280, 720, 2 / 3)
    assert.deepEqual([fallback.edge, fallback.mode, fallback.effectType], ['left', 'out', 30])
    // Valid mode is preserved alongside fallback edge, matching host validate.ts per-field rule:
    const validModeKept = safeSideFadePlan('Diagonal', 'In', 1280, 720, 2 / 3)
    assert.equal(validModeKept.edge, 'left')
    assert.equal(validModeKept.mode, 'in')
    assert.equal(validModeKept.effectType, 29)
    assert.equal(fallback.horizontal, true)

    // Invalid mode with valid direction -> keeps valid edge ('right'), falls back mode to 'out'.
    const badMode = safeSideFadePlan('Right', 'Sideways', 1280, 720, 2 / 3)
    assert.equal(badMode.edge, 'right')
    assert.equal(badMode.mode, 'out')
    assert.equal(badMode.effectType, 32)

    // Non-string / null / undefined inputs never throw and fall back to left/out.
    for (const bad of [undefined, null, 123, {}, 'Diagonal']) {
      const p = safeSideFadePlan(bad, bad, 1280, 720)
      assert.equal(p.edge, 'left')
      assert.equal(p.mode, 'out')
    }

    assert.equal(
      warnSpy.mock.callCount(),
      1 + 1 + 1 + 5,
      'console.warn called once per fallback occurrence'
    )

    // Valid params produce identical plan to strict sideFadePlan and never warn.
    const valid = safeSideFadePlan('Top', 'In', 1280, 720, 2 / 3)
    assert.deepEqual(valid, sideFadePlan('top', 'in', 1280, 720, 2 / 3))
    assert.equal(warnSpy.mock.callCount(), 8, 'no warn on valid SideFade params')
  } finally {
    warnSpy.mock.restore()
  }
})

test('P2-2 safeWipeParams falls back to right/in and warns once', (t) => {
  const warnSpy = t.mock.method(console, 'warn', () => {})
  try {
    assert.deepEqual(safeWipeParams('Diagonal', 'out'), { direction: 'right', mode: 'out' })
    assert.deepEqual(safeWipeParams(undefined, undefined), { direction: 'right', mode: 'in' })
    assert.deepEqual(safeWipeParams('LEFT', 'IN'), { direction: 'left', mode: 'in' })
    assert.deepEqual(safeWipeParams('right', 'out'), { direction: 'right', mode: 'out' })
    assert.equal(warnSpy.mock.callCount(), 2)
  } finally {
    warnSpy.mock.restore()
  }
})

function loadSpecialEffectLayer(probes, warnLogs) {
  class FakeSprite {
    constructor(tex) {
      this.texture = tex
      this.anchor = { set() {} }
      this.position = { set() {} }
      this.scale = { x: 1, y: 1 }
      this.width = 0
      this.height = 0
      this.visible = false
      this._x = 0
    }
    get x() {
      return this._x
    }
    set x(v) {
      this._x = v
      if (Array.isArray(this._xs)) this._xs.push(v)
    }
  }
  class FakeContainer {
    constructor() {
      this.position = { set() {} }
      this.children = []
      this.visible = false
    }
    addChild(c) {
      this.children.push(c)
      return c
    }
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c)
    }
  }
  const FakeTexture = class FakeTexture {}
  FakeTexture.from = () => ({ valid: false })
  FakeTexture.EMPTY = {}

  const mocks = new Map([
    [
      'pixi.js',
      {
        Application: class {},
        Container: FakeContainer,
        Rectangle: class {},
        Sprite: FakeSprite,
        Texture: FakeTexture,
        Ticker: { shared: { add() {}, remove() {} } }
      }
    ],
    ['./BaseLayer', { __esModule: true, default: class BaseLayer {} }],
    ['../../assets/ui/ui_se_black.svg', { __esModule: true, default: 'ui_se_black.svg' }],
    ['../components/SEBlack', { __esModule: true, default: class SEBlack {} }],
    ['../managers/AnimationManager', { __esModule: true, default: { delay: async () => {} } }],
    [
      '../effects/Ease',
      {
        runEasedTween: async (_duration, _ease, onUpdate) => {
          onUpdate(0)
          onUpdate(0.5)
          onUpdate(1)
        }
      }
    ],
    [
      '../effects/InappTextures',
      { inappUrl: (s) => String(s), loadInappTexture: async () => null }
    ],
    ['../effects/OfficialFilters', { CameraBlurFilter: class {} }],
    [
      '../effects/TriangleParticleEffect',
      { ScenarioEffectOverlay: class {}, SekaiTransitionParticles: class {} }
    ],
    ['../../../common/official/timing', timing],
    ['../../../common/official/cameraBlur', cameraBlur],
    ['../utils/EffectProbe', { recordEffectProbe: (kind, data) => probes.push({ kind, data }) }]
  ])

  // SpecialEffectLayer imports console via vm context global; route console.warn through our logger.
  const loader = createRendererLoader(mocks)
  loader.context.console = {
    ...console,
    warn: (...args) => warnLogs.push(args.map(String).join(' ')),
    log() {},
    info() {},
    error() {},
    debug() {}
  }
  return loader.load('layers/SpecialEffectLayer.ts').default
}

test('P2-2 SpecialEffectLayer playSideFade and wipe never throw on bypassed invalid params and use defaults', async (t) => {
  const probes = []
  const warnLogs = []
  const SpecialEffectLayer = loadSpecialEffectLayer(probes, warnLogs)
  t.mock.method(console, 'warn', () => {}) // silence if wrapper calls outer realm console

  const makeLayerThis = () => {
    const sideFadeContainer = new (class {
      constructor() {
        this.position = { set() {} }
        this.visible = false
        this.children = []
      }
      addChild(c) {
        this.children.push(c)
        return c
      }
      removeChild(c) {
        this.children = this.children.filter((x) => x !== c)
      }
    })()
    return Object.assign(Object.create(SpecialEffectLayer.prototype), {
      sideFadeGen: 0,
      app: { screen: { width: 1280, height: 720 }, renderer: { resolution: 1 } },
      sideFadeContainer,
      wipeBlackTexture: { valid: true, baseTexture: { valid: true } },
      sideFadeSprites: [],
      sideFadeSubtextures: new Map(),
      sideFadeEdgeLeft: null,
      sideFadeEdgeTop: null,
      wipeSprite: {
        texture: null,
        width: 0,
        height: 0,
        visible: false,
        y: 0,
        _xs: [],
        _x: 0,
        get x() {
          return this._x
        },
        set x(v) {
          this._x = v
          this._xs.push(v)
        }
      }
    })
  }

  // 1. Invalid SideFade direction 'Diagonal' -> fallback Left/Out (effectType 30), no throw.
  {
    const ctx = makeLayerThis()
    await SpecialEffectLayer.prototype.playSideFade.call(ctx, 'Out', 'Diagonal', 0)
    const probe = probes.at(-1)
    assert.equal(probe.kind, 'sidefade')
    assert.equal(probe.data.effectType, 30)
    assert.equal(probe.data.edge, 'left')
    assert.equal(probe.data.mode, 'out')
    assert.equal(ctx.sideFadeContainer.visible, true, 'Out mode keeps black panel visible')
  }

  // 2. Invalid SideFade mode with valid direction -> valid direction kept, mode Out fallback.
  {
    const ctx = makeLayerThis()
    await SpecialEffectLayer.prototype.playSideFade.call(ctx, 'Banana', 'Right', 0)
    const probe = probes.at(-1)
    assert.equal(probe.data.effectType, 32)
    assert.equal(probe.data.edge, 'right')
    assert.equal(probe.data.mode, 'out')
  }

  // 3. Valid SideFade Top/In -> effectType 33 unchanged.
  {
    const ctx = makeLayerThis()
    await SpecialEffectLayer.prototype.playSideFade.call(ctx, 'In', 'Top', 0)
    const probe = probes.at(-1)
    assert.equal(probe.data.effectType, 33)
    assert.equal(probe.data.edge, 'top')
    assert.equal(probe.data.mode, 'in')
  }

  // 4. Invalid Wipe direction/mode -> fallback right/in (start x = +w = 1000? screen width here 1280 -> start = w = 1280).
  {
    const ctx = makeLayerThis()
    await SpecialEffectLayer.prototype.wipe.call(ctx, 'Diagonal', 'bad-mode', 100)
    assert.ok(ctx.wipeSprite._xs.length >= 3)
    assert.equal(ctx.wipeSprite._xs[0], 1280, 'wipe right/in starts panel offscreen at +w')
    assert.equal(ctx.wipeSprite.visible, true, 'wipe mode in leaves cover visible')
  }

  // 5. Valid Wipe left/out still sweeps out to -w and hides sprite.
  {
    const ctx = makeLayerThis()
    await SpecialEffectLayer.prototype.wipe.call(ctx, 'left', 'out', 100)
    assert.equal(ctx.wipeSprite._xs[0], 0)
    assert.equal(ctx.wipeSprite.visible, false)
    assert.equal(ctx.wipeSprite.x, 0)
  }

  assert.ok(
    warnLogs.length >= 3,
    `renderer wrapper logged warnings for invalid params: ${warnLogs.length}`
  )
})
