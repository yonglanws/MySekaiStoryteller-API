import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import FakeTimers from '@sinonjs/fake-timers'

import * as rustExporter from '../../out-host/host/export/rustExporter.js'

const nodeRequire = createRequire(import.meta.url)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeMockPipe(outputPath, sessionId, napiMod) {
  // Private TS constructor compiles to an ordinary JS constructor; inject mock napiMod directly.
  return new rustExporter.RustFramesPipeSession({
    outputPath,
    frameBytes: 0,
    napiMod,
    sessionId,
    child: null
  })
}

function partialPathFor(outputPath) {
  const ext = path.extname(outputPath)
  if (!ext) return `${outputPath}.partial`
  return `${outputPath.slice(0, -ext.length)}.partial${ext}`
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('RustFramesPipeSession abort during NAPI finish prevents file resurrection and rejects finish', async (t) => {
  const dir = makeTempDir(t, 'mss-pipe-race-unit-')
  const outputPath = path.join(dir, 'cancelled.mp4')
  const abortCalls = []
  let finishCalled = 0
  const napiMod = {
    async finishPipeSessionAsync(id) {
      finishCalled++
      assert.equal(id, 77)
      // Simulate a slow native finalize/rename that completes 200ms later.
      await sleep(200)
      fs.writeFileSync(outputPath, 'fake-finished-video')
      return outputPath
    },
    abortPipeSession(id) {
      abortCalls.push(id)
      return true
    }
  }

  const session = makeMockPipe(outputPath, 77, napiMod)
  const finishOutcome = session.finish().then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, err })
  )

  await sleep(20)
  const abortP1 = session.abort()
  const abortP2 = session.abort() // idempotent double abort
  assert.equal(abortP1, abortP2, 'concurrent abort() calls share one abort promise')

  await assert.rejects(session.write(Buffer.from('later frame')), /pipe|abort|cancel/i)
  await abortP1

  const result = await finishOutcome
  assert.equal(result.ok, false, 'finish() must not resolve successfully after abort')
  assert.equal(finishCalled, 1)
  assert.deepEqual(abortCalls, [77], 'native abortPipeSession called exactly once with sessionId')
  assert.equal(fs.existsSync(outputPath), false, 'outputPath must not exist after abort settles')

  // Even after further time passes, nothing resurrects the cancelled output.
  await sleep(300)
  assert.equal(fs.existsSync(outputPath), false, 'outputPath must not reappear later')
})

test('RustFramesPipeSession NAPI finish timeout (fake timers) triggers abort and cleans output', async (t) => {
  const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] })
  t.after(() => clock.uninstall())

  const dir = makeTempDir(t, 'mss-pipe-timeout-unit-')
  const outputPath = path.join(dir, 'timeout.mp4')
  const abortCalls = []
  let rejectNative = null
  const napiMod = {
    finishPipeSessionAsync() {
      return new Promise((_, reject) => {
        rejectNative = reject
      })
    },
    abortPipeSession(id) {
      abortCalls.push(id)
      if (rejectNative) rejectNative(new Error('pipe session aborted'))
      return true
    }
  }
  const session = makeMockPipe(outputPath, 88, napiMod)

  const finishOutcome = session.finish(300_000).then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, err })
  )
  await clock.tickAsync(0) // let runFinish pass `await this.queue` and arm the timer
  assert.equal(clock.countTimers() > 0, true)

  await clock.tickAsync(300_000)
  const result = await finishOutcome
  assert.equal(result.ok, false, 'timed-out finish rejects')
  assert.deepEqual(abortCalls, [88], 'timeout path invoked native abortPipeSession once')

  await session.abort()
  assert.equal(fs.existsSync(outputPath), false)
  assert.equal(clock.countTimers(), 0, 'no lingering timers after timeout + abort settle')
})

test('RustFramesPipeSession timeout still rejects finish promptly even if native hangs forever', async (t) => {
  const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] })
  t.after(() => clock.uninstall())

  const dir = makeTempDir(t, 'mss-pipe-hang-unit-')
  const outputPath = path.join(dir, 'hung.mp4')
  fs.writeFileSync(outputPath, 'stale partial output')
  const abortCalls = []
  const napiMod = {
    finishPipeSessionAsync() {
      return new Promise(() => {}) // native never resolves and ignores abort
    },
    abortPipeSession(id) {
      abortCalls.push(id)
      return true
    }
  }
  const session = makeMockPipe(outputPath, 99, napiMod)

  const finishOutcome = session.finish(300_000).then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, err })
  )
  await clock.tickAsync(0)
  await clock.tickAsync(300_000)

  const result = await finishOutcome
  assert.equal(result.ok, false, 'finish rejects at timeout even if native promise never settles')
  assert.match(String(result.err?.message ?? result.err), /finish timeout|aborted/i)
  assert.deepEqual(abortCalls, [99])

  // abort() waits the bounded 5s fallback for hung native finish, then performs final rm(outputPath).
  const abortP = session.abort()
  await clock.tickAsync(5_000)
  await abortP
  assert.equal(fs.existsSync(outputPath), false)
  assert.equal(clock.countTimers(), 0)
})

function writeSlowFakeFfmpeg(dir, delayMs) {
  const jsPath = path.join(dir, 'slow_mux.js')
  fs.writeFileSync(
    jsPath,
    [
      "const fs = require('node:fs');",
      'const out = process.argv[process.argv.length - 1];',
      'process.stdin.resume();',
      "process.stdin.on('data', () => {});",
      "process.stdin.on('end', () => {",
      `  setTimeout(() => { try { fs.writeFileSync(out, 'muxed-video'); } catch {} process.exit(0); }, ${delayMs});`,
      '});'
    ].join('\n')
  )
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'fake-ffmpeg.cmd')
    fs.writeFileSync(cmdPath, `@echo off\r\nnode "${jsPath}" %*\r\n`)
    return cmdPath
  }
  const shPath = path.join(dir, 'fake-ffmpeg.sh')
  fs.writeFileSync(shPath, `#!/bin/sh\nexec node "${jsPath}" "$@"\n`)
  fs.chmodSync(shPath, 0o755)
  return shPath
}

function openRealNapi(t) {
  const addonPath = rustExporter.resolveRustNapiAddon()
  if (!addonPath || !fs.existsSync(addonPath)) return null
  try {
    return nodeRequire(addonPath)
  } catch (err) {
    t.diagnostic(`NAPI addon failed to load: ${err?.message ?? err}`)
    return null
  }
}

test('Real NAPI abortPipeSession returns true and cancels an in-flight finishPipeSessionAsync without output', async (t) => {
  const napi = openRealNapi(t)
  if (!napi) {
    t.skip('mss-export-napi.node not built/available')
    return
  }
  const dir = makeTempDir(t, 'mss-napi-race-real-')
  const ffmpegPath = writeSlowFakeFfmpeg(dir, 1500)
  const outputPath = path.join(dir, 'real.mp4')
  const sessionId = napi.openPipeSession(
    JSON.stringify({
      ffmpegPath,
      outputPath,
      width: 64,
      height: 64,
      fps: 30,
      format: 'yuv420p',
      codec: 'h264',
      encoder: 'libx264',
      crf: 23,
      gop: 120,
      faststart: false,
      rustYuvConvert: false,
      lowPower: false,
      dedup: false
    })
  )
  await napi.writePipeFrameAsync(sessionId, Buffer.alloc((64 * 64 * 3) / 2), 1, 1, false)

  const finOutcome = napi.finishPipeSessionAsync(sessionId).then(
    (v) => ({ ok: true, v }),
    (err) => ({ ok: false, err })
  )
  await sleep(200) // let native finish worker task enter compute() while slow muxer runs

  const firstAbort = napi.abortPipeSession(sessionId)
  assert.equal(firstAbort, true, 'abortPipeSession finds the handle in map even during finish')
  const result = await finOutcome
  assert.equal(result.ok, false, 'native finish rejects when aborted mid-finish')
  await sleep(200)
  assert.equal(fs.existsSync(outputPath), false, 'output file must not exist after aborted finish')
  assert.equal(fs.existsSync(partialPathFor(outputPath)), false, 'no .partial left behind')
  assert.equal(napi.abortPipeSession(sessionId), false, 'second abort is a harmless false no-op')
})

test('Real NAPI + RustFramesPipeSession wrapper: abort() during finish() deletes late output and rejects finish', async (t) => {
  const napi = openRealNapi(t)
  if (!napi) {
    t.skip('mss-export-napi.node not built/available')
    return
  }
  const dir = makeTempDir(t, 'mss-wrapper-race-real-')
  const ffmpegPath = writeSlowFakeFfmpeg(dir, 1200)
  const outputPath = path.join(dir, 'wrapped.mp4')

  const sessionId = napi.openPipeSession(
    JSON.stringify({
      ffmpegPath,
      outputPath,
      width: 64,
      height: 64,
      fps: 30,
      format: 'yuv420p',
      codec: 'h264',
      encoder: 'libx264',
      crf: 23,
      gop: 120,
      faststart: false,
      rustYuvConvert: false,
      lowPower: false,
      dedup: false
    })
  )
  const session = new rustExporter.RustFramesPipeSession({
    outputPath,
    frameBytes: (64 * 64 * 3) / 2,
    napiMod: napi,
    sessionId,
    child: null
  })
  await session.write(Buffer.alloc((64 * 64 * 3) / 2))

  const finishOutcome = session.finish().then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, err })
  )
  await sleep(180)
  await session.abort()
  const result = await finishOutcome
  assert.equal(result.ok, false, 'finish() must reject after abort()')
  await sleep(200)
  assert.equal(fs.existsSync(outputPath), false)
  assert.equal(fs.existsSync(partialPathFor(outputPath)), false)
})
