import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const {
  isStandingPoseName,
  summarizeMotionEvents,
  mergeSegmentMotionDiagnostics
} = require('../../out-host/common/export/motionSummary.js')

function makeBaseDiagnostics() {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-26T00:00:00.000Z',
    export: {
      mode: 'fast',
      width: 1920,
      height: 1080,
      fps: 60,
      frameCount: 200,
      durationMs: 3333,
      segments: 2
    },
    summary: {
      models: 2,
      images: 0,
      snippets: 10,
      talks: 6,
      plannedDurationMs: 3333,
      actualDurationMs: 3333,
      avgAbsDriftMs: 0,
      ttsLines: 7,
      ttsTotalMs: 12000,
      motionEvents: 0,
      motionStarts: 0,
      motionInterrupts: 0,
      layoutAppears: 2,
      layoutClears: 2,
      logEntries: 10,
      anomalies: 2
    },
    snippets: [],
    tts: [],
    motions: [],
    anomalies: [
      'prepared non-motion anomaly',
      'snippets[1] 动作 w-old-nod 播放 100ms 就被打断（<400ms）'
    ],
    logs: []
  }
}

function started(seq, name = 'w-cute-smile01') {
  return { seq, at: 1000 + seq, modelId: 1, channel: 0, name, event: 'started', snippetIndex: 2 }
}

function interrupted(seq, extra = {}) {
  return {
    seq,
    at: 2000 + seq,
    modelId: 1,
    channel: 0,
    name: 'w-cute-smile01',
    previous: 'w-normal-nod01',
    event: 'interrupted',
    snippetIndex: 2,
    playedMs: 250,
    clipDurationMs: 2600,
    ...extra
  }
}

function makeSegADiag() {
  return {
    ...makeBaseDiagnostics(),
    motions: [
      // Intentionally scrambled seq order in array to verify (segmentIndex, seq) sorting.
      started(14),
      started(10),
      started(12),
      started(11),
      started(13),
      interrupted(15)
    ],
    summary: {
      ...makeBaseDiagnostics().summary,
      motionEvents: 6,
      motionStarts: 5,
      motionInterrupts: 1
    },
    anomalies: ['segA anomaly', 'shared anomaly']
  }
}

function makeSegBDiag() {
  return {
    ...makeBaseDiagnostics(),
    motions: [
      started(0),
      started(1),
      started(2),
      started(3),
      interrupted(4, { standingPose: true, previous: 'w-normal-default01' })
    ],
    summary: {
      ...makeBaseDiagnostics().summary,
      motionEvents: 5,
      motionStarts: 4,
      motionInterrupts: 0
    },
    anomalies: ['segB anomaly', 'shared anomaly']
  }
}

test('mergeSegmentMotionDiagnostics merges segment motions, segmentIndex order and summary counts', (t) => {
  const base = makeBaseDiagnostics()
  const segA = makeSegADiag()
  const segB = makeSegBDiag()

  const merged = mergeSegmentMotionDiagnostics(base, [
    // Deliberately pass segment entries out of order to verify sorting by segmentIndex.
    { segmentIndex: 1, startFrame: 100, diagnostics: segB },
    { segmentIndex: 0, startFrame: 0, diagnostics: segA }
  ])

  assert.ok(merged)
  assert.equal(
    merged.motions.length,
    11,
    '5 started + 1 interrupted + 4 started + 1 standing interrupted = 11'
  )
  assert.equal(merged.summary.motionEvents, 11)
  assert.equal(merged.summary.motionStarts, 9)
  assert.equal(
    merged.summary.motionInterrupts,
    1,
    'standing pose interrupt excluded from motionInterrupts'
  )
  assert.equal(merged.summary.ttsLines, 7, 'other summary fields preserved')
  assert.equal(merged.summary.anomalies, merged.anomalies.length)

  // Order: segment 0 events sorted by seq 10..15, then segment 1 events seq 0..4.
  assert.deepEqual(
    merged.motions.map((m) => m.segmentIndex),
    [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1]
  )
  assert.deepEqual(
    merged.motions.slice(0, 6).map((m) => m.seq),
    [10, 11, 12, 13, 14, 15]
  )
  assert.deepEqual(
    merged.motions.slice(6).map((m) => m.seq),
    [0, 1, 2, 3, 4]
  )

  assert.ok(merged.anomalies.includes('prepared non-motion anomaly'))
  assert.ok(merged.anomalies.includes('segA anomaly'))
  assert.ok(merged.anomalies.includes('segB anomaly'))
  assert.equal(
    merged.anomalies.filter((a) => a === 'shared anomaly').length,
    1,
    'duplicates removed'
  )
  assert.equal(
    merged.anomalies.some((a) => a.includes('w-old-nod 播放 100ms')),
    false,
    'prepare-stage motion anomaly not re-emitted alongside segment anomalies'
  )
  // Inputs not mutated
  assert.equal(segA.motions[0].segmentIndex, undefined)
  assert.equal(base.motions.length, 0)

  t.diagnostic(
    `before: segA motions=${segA.motions.length} (starts=5, realInterrupts=1), segB motions=${segB.motions.length} (starts=4, realInterrupts=0, standingPoseInterrupted=1)`
  )
  t.diagnostic(
    `after merge: motions=${merged.motions.length}, motionEvents=${merged.summary.motionEvents}, motionStarts=${merged.summary.motionStarts}, motionInterrupts=${merged.summary.motionInterrupts}`
  )
})

test('mergeSegmentMotionDiagnostics handles missing segment diagnostics and falls back to prepared motions', () => {
  const base = makeBaseDiagnostics()
  const segA = makeSegADiag()
  const partial = mergeSegmentMotionDiagnostics(base, [
    { segmentIndex: 0, diagnostics: segA },
    { segmentIndex: 1 } // segment B missing diagnostics
  ])
  assert.ok(partial)
  assert.equal(partial.motions.length, 6)
  assert.equal(partial.summary.motionStarts, 5)
  assert.equal(partial.summary.motionInterrupts, 1)

  // No segment provides motions -> fallback to base.motions without becoming undefined.
  const baseWithMotions = { ...makeBaseDiagnostics(), motions: [started(0), started(1)] }
  const fallback = mergeSegmentMotionDiagnostics(baseWithMotions, [
    { segmentIndex: 0, diagnostics: undefined },
    { segmentIndex: 1, diagnostics: { ...baseWithMotions, motions: [] } }
  ])
  assert.ok(fallback)
  assert.equal(fallback.motions.length, 2)
  assert.equal(fallback.summary.motionStarts, 2)

  assert.equal(isStandingPoseName('w-normal-default01'), true)
  assert.equal(isStandingPoseName('w-normal-stand02'), true)
  assert.equal(isStandingPoseName('w-normal-nod01'), false)
  assert.equal(isStandingPoseName(undefined), false)
  const counts = summarizeMotionEvents([
    started(0),
    interrupted(1, { standingPose: true }),
    interrupted(2)
  ])
  assert.equal(counts.motionEvents, 3)
  assert.equal(counts.motionStarts, 1)
  assert.equal(counts.motionInterrupts, 1)
})

test('SegmentCoordinator merges post-render segment diagnostics into final result diagnostics', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-seg-motion-p121-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const rustPath = require.resolve('../../out-host/host/export/rustExporter.js')
  const segCoordPath = require.resolve('../../out-host/host/export/segmentCoordinator.js')
  const prevRustCache = require.cache[rustPath]
  const prevSegCache = require.cache[segCoordPath]

  t.after(() => {
    if (prevRustCache) require.cache[rustPath] = prevRustCache
    else delete require.cache[rustPath]
    if (prevSegCache) require.cache[segCoordPath] = prevSegCache
    else delete require.cache[segCoordPath]
  })

  require.cache[rustPath] = {
    id: rustPath,
    filename: rustPath,
    loaded: true,
    exports: {
      bakeStoryPlanRust: async () => null,
      planRustSegments: async () => [
        { start: 0, end: 100 },
        { start: 100, end: 200 }
      ],
      runRustConcatSegments: async ({ outputPath }) => {
        fs.writeFileSync(outputPath, 'fake-concat-video')
        return { ok: true, fileSize: 4096 }
      }
    }
  }
  delete require.cache[segCoordPath]
  const { SegmentCoordinator } = require(segCoordPath)

  let doneResolve
  const donePromise = new Promise((resolve) => {
    doneResolve = resolve
  })
  const timeoutGuard = setTimeout(() => {
    // Prevent infinite hang on regression: reject via resolving failure marker.
    doneResolve({ success: false, error: 'coordinator timed out' })
  }, 10_000)
  t.after(() => clearTimeout(timeoutGuard))

  const prepared = {
    totalFrames: 200,
    encodeFps: 60,
    audioFilePath: path.join(tmp, 'mix.wav'),
    ttsWavs: {},
    diagnostics: makeBaseDiagnostics(),
    timings: { ttsSetupMs: 10, audioMs: 20 }
  }

  const coordinator = new SegmentCoordinator(
    { info() {}, warn() {}, error() {}, debug() {} },
    {
      readyWorkerCount: () => 2,
      idleWorkerCount: () => 2,
      canUseParallelSegments: () => true,
      cancelSubTask: async () => {},
      onTaskComplete: (_taskId, res) => doneResolve(res),
      dispatchSubTask: async (subTask) => {
        if (subTask.videoConfig.segmentPrepareOnly) {
          return { taskId: subTask.taskId, success: true, prepared }
        }
        const seg = subTask.videoConfig.segmentRange
        return {
          taskId: subTask.taskId,
          success: true,
          videoPath: seg.outputPath,
          frameCount: seg.endFrame - seg.startFrame,
          segmentCodec: 'h264',
          segmentConvert: 'browser',
          timings: { renderMs: 300, pumpMs: 310, tickMs: 5, snapshotMs: 2, encodeMs: 3 },
          diagnostics: seg.index === 0 ? makeSegADiag() : makeSegBDiag()
        }
      }
    }
  )

  const snippets = Array.from({ length: 6 }, (_, i) => ({
    type: 'Talk',
    delay: 2,
    data: { speaker: 'miku', content: `hello line ${i}`, modelId: 1 }
  }))
  coordinator.start({
    taskId: 'seg-motion-job',
    story: { models: [], images: [], snippets },
    outputPath: path.join(tmp, 'final.mp4'),
    addedAt: Date.now(),
    timeoutMs: 30_000,
    videoConfig: {
      width: 128,
      height: 128,
      fps: 60,
      fastFps: 60,
      codec: 'h264',
      audioBitrate: '128k',
      exportJobs: 2
    }
  })

  const finalResult = await donePromise
  assert.equal(finalResult.success, true, finalResult.error)
  const diag = finalResult.diagnostics
  assert.ok(diag, 'final result must carry merged diagnostics')
  assert.equal(diag.motions.length, 11)
  assert.equal(diag.summary.motionEvents, 11)
  assert.equal(diag.summary.motionStarts, 9)
  assert.equal(diag.summary.motionInterrupts, 1)
  assert.equal(diag.export.segments, 2)
  assert.equal(diag.export.frameCount, 200)
  assert.equal(diag.export.timings.pumpMs, 310)
  console.log(
    `[P1-21 evidence] coordinator merged: pre-merge prepared.motions=0 -> merged motions=${diag.motions.length}, motionEvents=${diag.summary.motionEvents}, motionStarts=${diag.summary.motionStarts}, motionInterrupts=${diag.summary.motionInterrupts}, segmentIndices=${diag.motions.map((m) => m.segmentIndex).join(',')}`
  )
})
