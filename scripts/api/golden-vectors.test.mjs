import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createRendererLoader } from '../export/lib/renderer-loader.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const vectorsDir = path.join(root, 'test-vectors')

const {
  LIMITER_KNEE,
  LIMITER_CEILING,
  softLimitSample,
  floatToI16SoftLimited
} = require('../../out-host/common/audio/limiter.js')
const { StorySchema } = require('../../out-host/common/types/Story.js')
const { bakeStoryPlan } = require('../../out-host/common/export/storyPlan.js')
const {
  normalizeRawExportTiming,
  StoryTimingLimitError
} = require('../../out-host/common/export/normalizeStoryTiming.js')
const {
  SNIPPET_DELAY_MAX_SECONDS,
  RAW_EXPORT_MAX_WAIT_DURATION_MS
} = require('../../out-host/common/export/timingLimits.js')
const timing = require('../../out-host/common/official/timing.js')
const {
  normalizeWaitDurationMs,
  waitDelayToMs,
  WAIT_MAX_DURATION_MS
} = require('../../out-host/host/ai/validate.js')

function readVector(name) {
  // JSON.parse only — never eval anything from fixture files.
  return JSON.parse(fs.readFileSync(path.join(vectorsDir, name), 'utf8'))
}

function decodeNonFinite(input) {
  if (typeof input === 'number') return input
  if (input === 'NaN') return NaN
  if (input === 'Infinity') return Infinity
  if (input === '-Infinity') return -Infinity
  throw new Error(`Unknown non-finite sentinel: ${String(input)}`)
}

test('P2-8 golden audio-soft-limiter.json matches S JS float and PCM16 limiters', (t) => {
  const doc = readVector('audio-soft-limiter.json')
  assert.equal(doc.knee, LIMITER_KNEE)
  assert.equal(doc.ceiling, LIMITER_CEILING)
  const maxI16Ceiling = Math.floor(LIMITER_CEILING * 32768)

  let maxErr = 0
  for (const c of doc.cases) {
    const x = decodeNonFinite(c.input)
    const y = softLimitSample(x)
    const q = floatToI16SoftLimited(x)
    assert.ok(Math.abs(q) <= maxI16Ceiling, `i16 ${q} must stay within +/-${maxI16Ceiling}`)
    assert.ok(Math.abs(y) <= LIMITER_CEILING + doc.tolerance, `float ${y} must stay within ceiling`)
    if (typeof c.input === 'string') {
      assert.equal(y, 0, `non-finite ${c.input} must map to 0`)
      assert.equal(q, 0, `non-finite ${c.input} i16 must map to 0`)
    } else {
      const err = Math.abs(y - c.expected)
      maxErr = Math.max(maxErr, err)
      assert.ok(
        err <= doc.tolerance,
        `softLimitSample(${x}) = ${y}, expected ${c.expected}, err ${err} > ${doc.tolerance}`
      )
    }
  }
  console.log(`[P2-8] JS softLimitSample golden max_abs_err = ${maxErr.toExponential(12)}`)
  t.diagnostic(`JS softLimitSample max_abs_err=${maxErr.toExponential(6)}`)
})

test('P2-8 golden bridge-header-16b.json matches TS writeBinaryHeader encoding and decode roundtrip', () => {
  const doc = readVector('bridge-header-16b.json')
  const loader = createRendererLoader()
  const {
    writeBinaryHeader,
    BINARY_WS_HEADER_BYTES,
    BINARY_WS_KIND_WRITE_FILE_AT,
    BINARY_WS_KIND_PIPE_FRAME,
    BINARY_WS_KIND_REPEAT_FRAME
  } = loader.load('managers/video-export/BinaryWsClient.ts')

  assert.equal(BINARY_WS_HEADER_BYTES, doc.headerBytes)
  assert.equal(BINARY_WS_KIND_WRITE_FILE_AT, doc.kinds.writeFileAt)
  assert.equal(BINARY_WS_KIND_PIPE_FRAME, doc.kinds.pipeFrame)
  assert.equal(BINARY_WS_KIND_REPEAT_FRAME, doc.kinds.repeatFrame)
  assert.equal(BigInt(doc.appendOffsetDecimal), 0xffffffffffffffffn)

  for (const c of doc.cases) {
    const offsetBig = BigInt(c.offsetOrCountDecimal)
    const buf = new Uint8Array(doc.headerBytes)
    writeBinaryHeader(buf, c.streamId, c.kind, offsetBig, c.flags)
    assert.equal(Buffer.from(buf).toString('hex'), c.hex, `encode hex mismatch for ${c.name}`)

    // Decode hex independently through DataView and re-encode via production writer to prove roundtrip.
    const raw = Buffer.from(c.hex, 'hex')
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const streamId = dv.getUint32(0, true)
    const kind = dv.getUint8(4)
    const flags = dv.getUint8(5)
    const reserved = dv.getUint16(6, true)
    const offset = dv.getBigUint64(8, true)
    assert.equal(streamId, c.streamId, `${c.name} streamId`)
    assert.equal(kind, c.kind, `${c.name} kind`)
    assert.equal(flags, c.flags, `${c.name} flags`)
    assert.equal(reserved, 0, `${c.name} reserved`)
    assert.equal(offset.toString(), c.offsetOrCountDecimal, `${c.name} offsetOrCount`)

    const reencoded = new Uint8Array(doc.headerBytes)
    writeBinaryHeader(reencoded, streamId, kind, offset, flags)
    assert.equal(
      Buffer.from(reencoded).toString('hex'),
      c.hex,
      `roundtrip hex mismatch for ${c.name}`
    )
  }
})

test('P2-8 golden lipsync-60hz.json matches TS 60Hz buildLipSyncEnvelope timingBounds and spot checks', (t) => {
  const doc = readVector('lipsync-60hz.json')
  const loader = createRendererLoader(new Map([['../../../common/official/timing', timing]]))
  const { buildLipSyncEnvelope } = loader.load('utils/LipSyncEnvelope.ts')

  const { sampleRate, totalSamples, segments } = doc.signal
  const pcm = new Float32Array(totalSamples)
  for (const seg of segments) {
    if (seg.type === 'sine') {
      for (let i = seg.startSample; i < seg.endSampleExclusive; i++) {
        pcm[i] =
          seg.amplitude *
          Math.sin((2 * Math.PI * seg.frequencyHz * (i - seg.phaseOriginSample)) / sampleRate)
      }
    }
  }

  const env = buildLipSyncEnvelope([pcm], sampleRate, { targetValueScale: 1.0 })
  const values = Array.from(env.values)
  const b = doc.timingBounds

  for (let i = b.mustBeZeroStepRange[0]; i < b.mustBeZeroStepRange[1]; i++) {
    assert.equal(values[i], 0, `step ${i} must be exact 0`)
  }
  const firstNz = values.findIndex((v) => v > 0)
  assert.ok(
    firstNz >= b.firstNonZeroStepRange[0] && firstNz <= b.firstNonZeroStepRange[1],
    `firstNonZero ${firstNz} out of ${b.firstNonZeroStepRange}`
  )
  const [mFrom, mTo] = b.activeMeanStepRange
  const activeMean = values.slice(mFrom, mTo).reduce((a, v) => a + v, 0) / (mTo - mFrom)
  assert.ok(
    activeMean >= b.activeMeanRange[0] && activeMean <= b.activeMeanRange[1],
    `activeMean ${activeMean}`
  )
  for (let i = b.quietTailStepRange[0]; i <= b.quietTailStepRange[1] && i < values.length; i++) {
    assert.ok(
      values[i] <= b.quietTailMaxValue,
      `quietTail[${i}]=${values[i]} > ${b.quietTailMaxValue}`
    )
  }
  if (env.releaseStep >= 0) {
    assert.ok(values[env.releaseStep] <= b.releaseStepIfPresentMaxValue)
  }

  assert.equal(doc.snReferenceSpotChecks.targetValueScale, 1.0)
  const tol = doc.snReferenceSpotChecks.tolerance
  let maxErr = 0
  for (const pt of doc.snReferenceSpotChecks.points) {
    const err = Math.abs(values[pt.step] - pt.expected)
    maxErr = Math.max(maxErr, err)
    assert.ok(
      err <= tol,
      `TS lipsync spot step ${pt.step}: actual ${values[pt.step]}, expected ${pt.expected}, err ${err} > ${tol}`
    )
  }
  console.log(
    `[P2-8] TS buildLipSyncEnvelope golden spot max_abs_err = ${maxErr.toExponential(12)}`
  )
  t.diagnostic(`TS lipsync max_abs_err=${maxErr.toExponential(6)}`)
})

test('P2-8 golden wait-and-delay-units.json asserts S delay(seconds)/Wait(ms) unit contract and AI bounds', () => {
  const doc = readVector('wait-and-delay-units.json')
  const s = doc.sContracts
  assert.equal(s.snippetDelayUnit, 'seconds')
  assert.equal(s.snippetDelayMaxSeconds, SNIPPET_DELAY_MAX_SECONDS)
  assert.equal(s.snippetDelayMaxSeconds, 15)
  assert.equal(s.waitDataDurationUnit, 'ms')
  assert.equal(s.aiWaitMaxDurationMs, WAIT_MAX_DURATION_MS)
  assert.equal(s.aiWaitMaxDurationMs, 8000)
  assert.equal(s.rawWaitMaxDurationMs, RAW_EXPORT_MAX_WAIT_DURATION_MS)
  assert.equal(s.rawWaitMaxDurationMs, 30000)

  // StorySchema snippet.delay (.min(0)) rejects negative delays (-1, -0.001).
  for (const neg of [-1, -0.001]) {
    const res = StorySchema.safeParse({
      models: [],
      images: [],
      snippets: [{ type: 'Talk', delay: neg, data: { speaker: 'miku', content: 'hi' } }]
    })
    assert.equal(res.success, false, `StorySchema must reject snippet.delay=${neg}`)
    if (!res.success) assert.equal(res.error.name, 'ZodError')
    assert.throws(
      () =>
        normalizeRawExportTiming({
          models: [],
          images: [],
          snippets: [{ type: 'Talk', delay: neg, data: { speaker: 'miku', content: 'hi' } }]
        }),
      StoryTimingLimitError
    )
  }

  // Non-Wait snippet.delay stays seconds in [0, 15] and clamps to <=15s above 15.
  for (const raw of doc.rawProbeInputs) {
    assert.ok(
      typeof raw === 'number' && Number.isFinite(raw),
      `rawProbeInputs are finite numbers: ${raw}`
    )
    if (raw >= 0) {
      const out = normalizeRawExportTiming({
        models: [],
        images: [],
        snippets: [{ type: 'Talk', delay: raw, data: { speaker: 'miku', content: 'hi' } }]
      })
      assert.equal(typeof out.story.snippets[0].delay, 'number')
      assert.ok(out.story.snippets[0].delay <= s.snippetDelayMaxSeconds)
      if (raw <= s.snippetDelayMaxSeconds) {
        assert.equal(out.story.snippets[0].delay, raw, `delay ${raw}s preserved without x1000`)
      }
    }
  }

  // Wait.data.duration is milliseconds: 5 stays 5ms after raw normalization and bakes as 5ms in storyPlan.
  const waitSnippet = StorySchema.parse({
    models: [],
    images: [],
    snippets: [{ type: 'Wait', delay: 0, data: { duration: 5 } }]
  }).snippets[0]
  const normalizedWait = normalizeRawExportTiming({
    models: [],
    images: [],
    snippets: [waitSnippet]
  }).story.snippets[0]
  assert.equal(normalizedWait.data.duration, 5, 'Wait 5ms must not be multiplied by 1000')
  assert.equal(normalizedWait.delay, 0)
  const plan = bakeStoryPlan([normalizedWait], [], { exportFps: 60, ttsEnabled: false })
  assert.equal(
    plan.entries[0].durationFrames,
    timing.framesForSeconds(5 / 1000),
    'storyPlan must interpret Wait data.duration=5 as 5ms, not 5s'
  )
  assert.notEqual(plan.entries[0].durationFrames, timing.framesForSeconds(5))

  // AI boundary normalizers: finite, >=0, and capped at 8000ms / 15000ms over all probe inputs.
  for (const raw of doc.rawProbeInputs) {
    const w = normalizeWaitDurationMs(raw)
    const d = waitDelayToMs(raw)
    assert.ok(
      Number.isFinite(w) && w >= 0 && w <= s.aiWaitMaxDurationMs,
      `normalizeWaitDurationMs(${raw})=${w}`
    )
    assert.ok(
      Number.isFinite(d) && d >= 0 && d <= s.snippetDelayMaxSeconds * 1000,
      `waitDelayToMs(${raw})=${d}`
    )
  }

  // aiContinuityScan: adjacent waitDelayToMs deltas in [15, 30] stay < maxAdjacentDeltaMs (no 1000x cliff).
  const scan = doc.aiContinuityScan
  let prev = waitDelayToMs(scan.from)
  let maxAdjacent = 0
  for (let x = scan.from + scan.step; x <= scan.to + 1e-9; x += scan.step) {
    const cur = waitDelayToMs(x)
    const delta = Math.abs(cur - prev)
    maxAdjacent = Math.max(maxAdjacent, delta)
    assert.ok(
      delta < scan.maxAdjacentDeltaMs,
      `waitDelayToMs delta ${delta} at ${x} >= ${scan.maxAdjacentDeltaMs}`
    )
    prev = cur
  }

  // normalizeWaitDurationMs continuity on [0, 30] step 0.25 (linear segment max delta = 250ms < 1000ms).
  let prevW = normalizeWaitDurationMs(0)
  for (let x = 0.25; x <= 30 + 1e-9; x += 0.25) {
    const curW = normalizeWaitDurationMs(x)
    assert.ok(
      Math.abs(curW - prevW) < 1000,
      `normalizeWaitDurationMs adjacent jump at ${x}: ${prevW} -> ${curW}`
    )
    prevW = curW
  }
})
