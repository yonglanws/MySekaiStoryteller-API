import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'
import vm from 'node:vm'
import { Logger } from 'tslog'
import { VideoApiServer } from '../../out-host/host/servers/VideoApiServer.js'
import { StorySchema } from '../../out-host/common/types/Story.js'
import { bakeStoryPlan } from '../../out-host/common/export/storyPlan.js'
import {
  normalizeRawExportTiming,
  StoryTimingLimitError
} from '../../out-host/common/export/normalizeStoryTiming.js'
import {
  MAX_STORY_DURATION_MS,
  MAX_STORY_FRAMES,
  RAW_EXPORT_MAX_WAIT_DURATION_MS,
  SNIPPET_DELAY_MAX_SECONDS
} from '../../out-host/common/export/timingLimits.js'
import * as timing from '../../out-host/common/official/timing.js'
import {
  normalizeSnippetDelaySeconds,
  normalizeWaitDurationMs,
  WAIT_MAX_DURATION_MS,
  waitDelayToMs
} from '../../out-host/host/ai/validate.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const renderer = path.join(root, 'src/renderer/src')
const nodeRequire = createRequire(import.meta.url)

/** Load pure renderer TS modules (TimelineCalculator) from src without host/DOM dependencies. */
function loadRendererTs(entryRelPath) {
  const context = vm.createContext({ console })
  const modules = new Map()
  const compiled = new Map()
  function resolveFile(base) {
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts'), base]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    }
    throw new Error(`Cannot resolve TS module ${base}`)
  }
  function load(target) {
    const filename = path.isAbsolute(target) ? target : path.resolve(renderer, target)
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
      return nodeRequire(name)
    }
    compiled.get(filename).runInContext(context)(module.exports, require, module)
    modules.set(filename, module.exports)
    return module.exports
  }
  return load(entryRelPath)
}

const calculator = loadRendererTs('utils/TimelineCalculator.ts')

function minimalDataFor(type, duration) {
  switch (type) {
    case 'Wait':
      return { duration }
    case 'CameraMove':
    case 'CameraZoom':
      return { x: 10, y: 5, scale: 1.1, duration }
    case 'DollyZoom':
      return { zoom: 1.2, duration }
    case 'FlashbackIn':
    case 'FlashbackOut':
    case 'BlurIn':
    case 'BlurOut':
      return { duration }
    case 'ShakeWindow':
      return { duration, intensity: 10 }
    case 'BackgroundBlur':
      return { mode: 'In', level: 2, duration }
    case 'SideFade':
      return { direction: 'Left', mode: 'In', duration }
    default:
      throw new Error(`Unhandled type ${type}`)
  }
}

test('Wait and strict-ms effect durations agree value-for-value between storyPlan and TimelineCalculator', () => {
  const types = [
    'Wait',
    ...[...timing.SCHEMA_MS_DURATION_SNIPPET_TYPES].filter((t) => t !== 'Wait')
  ]
  const durations = [0, 5, 10, 50, 500, 5000]
  for (const type of types) {
    for (const duration of durations) {
      const snippet = { type, wait: true, delay: 0, data: minimalDataFor(type, duration) }
      const tl = calculator.calculateTimeline([snippet], new Map(), {
        exportFps: 60,
        ttsEnabled: false
      })
      const plan = bakeStoryPlan([snippet], Array.from(tl.entries), {
        exportFps: 60,
        ttsEnabled: false
      })
      const expectedFrames = timing.framesForSeconds(duration / 1000)
      assert.equal(
        plan.entries[0].durationFrames,
        expectedFrames,
        `${type} duration=${duration}ms: storyPlan durationFrames`
      )
      assert.equal(
        tl.entries[0].durationMs,
        timing.framesToMs(expectedFrames),
        `${type} duration=${duration}ms: TimelineCalculator durationMs matches plan frames`
      )
      assert.equal(
        timing.msToFrameCount(tl.entries[0].durationMs),
        plan.entries[0].durationFrames,
        `${type} duration=${duration}ms: timeline durationMs -> frames matches storyPlan`
      )
      if (type === 'Wait' || type === 'CameraMove') {
        // 显式指定不经过 timeline 兜底时也必须一致
        const planNoTimeline = bakeStoryPlan([snippet], [])
        assert.equal(
          planNoTimeline.entries[0].durationFrames,
          expectedFrames,
          `${type} duration=${duration} storyPlan without timeline`
        )
      }
    }
  }
})

test('legacy BlackOut/BlackIn/ShakeScreen seconds-compat timing still agrees between plan and timeline', () => {
  for (const [type, data] of [
    ['BlackOut', { duration: 0.5, color: 'black' }],
    ['SideFade', { direction: 'Left', mode: 'In', duration: 1 }],
    ['BlackIn', { duration: 2, color: 'black' }],
    ['ShakeScreen', { duration: 2, amplitude: 0.01 }]
  ]) {
    const snippet = { type, wait: true, delay: 0, data }
    const tl = calculator.calculateTimeline([snippet], new Map())
    const plan = bakeStoryPlan([snippet], Array.from(tl.entries))
    assert.equal(plan.entries[0].durationFrames, timing.msToFrameCount(tl.entries[0].durationMs))
  }
})

test('AI timing heuristics are globally continuous and bounded on their respective caps', () => {
  // Blueprint contract: [15, 30] step 0.5 -> diff < 2000
  for (let x = 15; x < 30; x += 0.5) {
    assert.ok(Math.abs(waitDelayToMs(x + 0.5) - waitDelayToMs(x)) < 2000)
  }
  // Strictly stronger: global continuity on (0, 20000] and whole-domain bound checks.
  for (let x = 0; x <= 20000; x += 0.5) {
    const a = waitDelayToMs(x)
    const b = waitDelayToMs(x + 0.5)
    assert.ok(
      a >= 0 && a <= SNIPPET_DELAY_MAX_SECONDS * 1000,
      `waitDelayToMs(${x})=${a} out of bounds`
    )
    assert.ok(Math.abs(b - a) < 2000, `waitDelayToMs jump at ${x}: ${a} -> ${b}`)

    const wa = normalizeWaitDurationMs(x)
    const wb = normalizeWaitDurationMs(x + 0.5)
    assert.ok(
      wa >= 0 && wa <= WAIT_MAX_DURATION_MS,
      `normalizeWaitDurationMs(${x})=${wa} out of bounds`
    )
    assert.ok(Math.abs(wb - wa) < 2000, `normalizeWaitDurationMs jump at ${x}: ${wa} -> ${wb}`)

    const sa = normalizeSnippetDelaySeconds(x)
    const sb = normalizeSnippetDelaySeconds(x + 0.5)
    assert.ok(sa >= 0 && sa <= SNIPPET_DELAY_MAX_SECONDS)
    assert.ok(Math.abs(sb - sa) < 2, `normalizeSnippetDelaySeconds jump at ${x}: ${sa} -> ${sb}`)
  }
  assert.equal(normalizeWaitDurationMs(6), 6000)
  assert.equal(normalizeWaitDurationMs(600), 600)
  assert.equal(normalizeWaitDurationMs(30000), WAIT_MAX_DURATION_MS)
  assert.equal(waitDelayToMs(0.7), 700)
  assert.equal(waitDelayToMs(700), 700)
  assert.equal(waitDelayToMs(Number.NaN), 0)
  assert.equal(waitDelayToMs(Number.POSITIVE_INFINITY), 0)
  assert.equal(waitDelayToMs(-3), 0)
  assert.equal(normalizeWaitDurationMs(Number.NaN), 0)
  assert.equal(normalizeWaitDurationMs(-5), 0)
  assert.equal(normalizeSnippetDelaySeconds(700), 0.7)
  assert.equal(normalizeSnippetDelaySeconds(99999), SNIPPET_DELAY_MAX_SECONDS)
})

test('StorySchema rejects negative/non-finite/extreme delay and oversized arrays', () => {
  const talk = { type: 'Talk', delay: 0, data: { speaker: 'A', content: 'hi' } }
  for (const badDelay of [-5, -0.001, Number.NaN, Number.POSITIVE_INFINITY, 86401, 1e9]) {
    const result = StorySchema.safeParse({
      models: [],
      images: [],
      snippets: [{ ...talk, delay: badDelay }]
    })
    assert.equal(result.success, false, `delay ${String(badDelay)} must fail schema`)
  }
  const ok = StorySchema.parse({ models: [], images: [], snippets: [{ ...talk, delay: 86400 }] })
  assert.equal(ok.snippets[0].delay, 86400)
  const defaulted = StorySchema.parse({
    models: [],
    images: [],
    snippets: [{ type: 'Talk', data: { speaker: 'A', content: 'hi' } }]
  })
  assert.equal(defaulted.snippets[0].delay, 0)

  const tooManySnippets = { models: [], images: [], snippets: new Array(20001).fill(talk) }
  assert.equal(StorySchema.safeParse(tooManySnippets).success, false)
  assert.throws(
    () => normalizeRawExportTiming(tooManySnippets),
    (err) => {
      assert.ok(err instanceof StoryTimingLimitError)
      assert.equal(err.statusCode, 400)
      assert.equal(err.code, 'SNIPPETS_LIMIT_EXCEEDED')
      return true
    }
  )

  const model = { id: 1, model: 'm.model3.json' }
  assert.equal(
    StorySchema.safeParse({ models: new Array(2001).fill(model), images: [], snippets: [] })
      .success,
    false
  )
  const image = { id: 1, image: 'bg.jpg' }
  assert.equal(
    StorySchema.safeParse({ models: [], images: new Array(5001).fill(image), snippets: [] })
      .success,
    false
  )
})

test('normalizeRawExportTiming merges Wait delay strictly in seconds->ms without mutation and clamps non-Wait delay', () => {
  const input = StorySchema.parse({
    models: [],
    images: [],
    snippets: [
      { type: 'Wait', wait: true, delay: 0.5, data: { duration: 1000 } },
      { type: 'Talk', wait: true, delay: 86400, data: { speaker: 'A', content: 'hi' } }
    ]
  })
  const snapshot = structuredClone(input)
  const { story, warnings } = normalizeRawExportTiming(input)
  assert.deepEqual(input, snapshot, 'input story is not mutated')
  assert.equal(story.snippets[0].delay, 0)
  assert.equal(story.snippets[0].data.duration, 1500)
  assert.equal(story.snippets[1].delay, SNIPPET_DELAY_MAX_SECONDS)
  assert.ok(warnings.some((w) => w.code === 'WAIT_DELAY_MERGED' && w.snippetIndex === 0))
  assert.ok(warnings.some((w) => w.code === 'DELAY_CLAMPED' && w.snippetIndex === 1))

  assert.throws(
    () =>
      normalizeRawExportTiming({
        models: [],
        images: [],
        snippets: [
          { type: 'Wait', delay: 0, data: { duration: RAW_EXPORT_MAX_WAIT_DURATION_MS + 1 } }
        ]
      }),
    (err) =>
      err instanceof StoryTimingLimitError &&
      err.code === 'WAIT_DURATION_LIMIT_EXCEEDED' &&
      err.statusCode === 400
  )
})

test('framesForSeconds throws RangeError on non-finite and caps huge finite values at MAX_STORY_FRAMES', () => {
  assert.throws(() => timing.framesForSeconds(Number.NaN), RangeError)
  assert.throws(() => timing.framesForSeconds(Number.POSITIVE_INFINITY), RangeError)
  assert.throws(() => timing.framesForSeconds(Number.NEGATIVE_INFINITY), RangeError)
  assert.equal(timing.framesForSeconds(-10), 0)
  assert.equal(timing.framesForSeconds(0.5), 30)
  assert.equal(timing.framesForSeconds(1e12), MAX_STORY_FRAMES)
  assert.equal(timing.framesForSeconds(1e9), MAX_STORY_FRAMES)
  assert.ok(timing.framesForSeconds(1e12) <= MAX_STORY_FRAMES)
})

test('bakeStoryPlan and calculateTimeline clamp giant inputs to MAX_STORY_FRAMES / MAX_STORY_DURATION_MS', () => {
  const giantDelays = Array.from({ length: 40 }, () => ({
    type: 'Wait',
    wait: true,
    delay: 86400,
    data: { duration: 600000 }
  }))
  const plan = bakeStoryPlan(giantDelays, [], { exportFps: 60, ttsEnabled: false })
  assert.ok(plan.totalFrames <= MAX_STORY_FRAMES, `plan.totalFrames=${plan.totalFrames}`)
  assert.equal(plan.totalFrames, MAX_STORY_FRAMES)
  assert.ok(plan.warnings?.some((w) => w.code === 'STORY_FRAMES_LIMIT_EXCEEDED'))
  for (const entry of plan.entries) {
    assert.ok(entry.startFrame <= MAX_STORY_FRAMES)
    assert.ok(entry.endFrame <= MAX_STORY_FRAMES)
    assert.ok(entry.durationFrames <= MAX_STORY_FRAMES)
  }

  const infDelayPlan = bakeStoryPlan(
    [
      {
        type: 'Wait',
        wait: true,
        delay: Number.POSITIVE_INFINITY,
        data: { duration: Number.POSITIVE_INFINITY }
      }
    ],
    []
  )
  assert.ok(infDelayPlan.totalFrames <= MAX_STORY_FRAMES)
  assert.ok(Number.isFinite(infDelayPlan.totalMs))

  const tl = calculator.calculateTimeline(giantDelays, new Map())
  assert.ok(
    tl.totalDurationMs <= MAX_STORY_DURATION_MS,
    `timeline totalDurationMs=${tl.totalDurationMs}`
  )
  for (const entry of tl.entries) {
    assert.ok(entry.endTimeMs <= MAX_STORY_DURATION_MS)
  }
  assert.ok(tl.warnings && tl.warnings.length > 0)
})

async function createApiFixture(t) {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-timing-guard-'))
  const api = new VideoApiServer(new Logger({ type: 'hidden' }), {
    port: 0,
    host: '127.0.0.1',
    outputDir,
    video: { width: 1280, height: 720, fps: 30, encoder: 'libx264' },
    maxConcurrentExports: 50
  })
  const dispatched = []
  api.setDispatcher({
    dispatch: (task) => dispatched.push(task),
    cancel: () => {}
  })
  await api.start()
  const server = api.getHttpServer()
  const port = server.address().port
  t.after(async () => {
    const closed = server.listening ? once(server, 'close') : Promise.resolve()
    api.stop()
    server.closeAllConnections()
    await closed
    fs.rmSync(outputDir, { recursive: true, force: true })
  })

  function postExport(body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body)
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/v1/export',
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload)
        }
      })
      req.on('error', reject)
      req.on('response', (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }))
      })
      req.end(payload)
    })
  }

  return { api, dispatched, postExport }
}

test('POST /api/v1/export enforces schema/Wait limits with 400 and normalizes huge non-Wait delays', async (t) => {
  const fx = await createApiFixture(t)

  // 1. Negative delay -> schema 400, never dispatched
  const neg = await fx.postExport({
    wait: false,
    story: {
      models: [],
      images: [],
      snippets: [{ type: 'Talk', delay: -5, data: { speaker: '瑞希', content: '你好' } }]
    }
  })
  assert.equal(neg.status, 400)
  assert.equal(neg.body.success, false)
  assert.equal(fx.dispatched.length, 0)

  // 2. Huge non-Wait delay 86400 -> passes schema (.max(86400)) and is clamped to <= 15s
  const hugeDelay = await fx.postExport({
    wait: false,
    story: {
      models: [],
      images: [],
      snippets: [
        { type: 'Talk', wait: true, delay: 86400, data: { speaker: '瑞希', content: '你好' } }
      ]
    }
  })
  assert.equal(hugeDelay.status, 202)
  assert.equal(fx.dispatched.length, 1)
  const dispatchedStory = fx.dispatched[0].story
  assert.ok(dispatchedStory.snippets[0].delay <= SNIPPET_DELAY_MAX_SECONDS)
  assert.equal(dispatchedStory.snippets[0].delay, SNIPPET_DELAY_MAX_SECONDS)
  const plan = bakeStoryPlan(dispatchedStory.snippets, [], { exportFps: 30 })
  assert.ok(plan.totalFrames <= MAX_STORY_FRAMES)
  assert.ok(
    plan.totalFrames < 5000,
    `86400s delay must not produce a multi-day plan: ${plan.totalFrames}`
  )

  // 3. Wait data.duration above raw hard cap -> 400 with code, not queued
  const bigWait = await fx.postExport({
    wait: false,
    story: {
      models: [],
      images: [],
      snippets: [{ type: 'Wait', wait: true, delay: 0, data: { duration: 60000 } }]
    }
  })
  assert.equal(bigWait.status, 400)
  assert.equal(bigWait.body.success, false)
  assert.equal(bigWait.body.code, 'WAIT_DURATION_LIMIT_EXCEEDED')
  assert.match(bigWait.body.message, /30000/)
  assert.equal(fx.dispatched.length, 1)

  // 4. Wait positive delay (seconds) merged into data.duration (ms) and delay zeroed
  const waitDelay = await fx.postExport({
    wait: false,
    story: {
      models: [],
      images: [],
      snippets: [{ type: 'Wait', wait: true, delay: 0.5, data: { duration: 500 } }]
    }
  })
  assert.equal(waitDelay.status, 202)
  assert.equal(fx.dispatched.length, 2)
  const mergedWait = fx.dispatched[1].story.snippets[0]
  assert.equal(mergedWait.delay, 0)
  assert.equal(mergedWait.data.duration, 1000)

  // 5. Too many snippets -> 4xx from schema .max(20000)
  const tooMany = await fx.postExport({
    wait: false,
    story: {
      models: [],
      images: [],
      snippets: new Array(20001).fill({
        type: 'ChangeLayoutMode',
        wait: false,
        data: { mode: 'Normal' }
      })
    }
  })
  assert.equal(tooMany.status, 400)
  assert.equal(tooMany.body.success, false)
  assert.equal(fx.dispatched.length, 2)

  // 6. Programmatic exportStory throws typed StoryTimingLimitError (statusCode 400) before queueing
  await assert.rejects(
    fx.api.exportStory({
      models: [],
      images: [],
      snippets: [{ type: 'Wait', wait: true, delay: 0, data: { duration: 45000 } }]
    }),
    (err) => {
      assert.ok(err instanceof StoryTimingLimitError)
      assert.equal(err.statusCode, 400)
      assert.equal(err.code, 'WAIT_DURATION_LIMIT_EXCEEDED')
      return true
    }
  )
  assert.equal(fx.dispatched.length, 2)
})
