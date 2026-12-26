import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createRendererLoader } from '../export/lib/renderer-loader.mjs'

const require = createRequire(import.meta.url)
const {
  LIMITER_KNEE,
  LIMITER_CEILING,
  softLimitSample,
  floatToI16SoftLimited
} = require('../../out-host/common/audio/limiter.js')
const rustExporter = require('../../out-host/host/export/rustExporter.js')

const CEILING_I16_MAX = LIMITER_CEILING * 32768

function readWavInt16Samples(wavBuf) {
  let offset = 12
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', offset, offset + 4)
    const size = wavBuf.readUInt32LE(offset + 4)
    if (id === 'data') {
      const samples = []
      for (let i = 0; i < size; i += 2) {
        samples.push(wavBuf.readInt16LE(offset + 8 + i))
      }
      return samples
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('data chunk not found in WAV')
}

function writeSineWav(filePath, amplitude, freqHz = 440, durationSec = 0.5, sampleRate = 48000) {
  const frames = Math.round(sampleRate * durationSec)
  const dataBytes = frames * 4
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVEfmt ', 8, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(2, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 4, 28)
  buf.writeUInt16LE(4, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767)
    buf.writeInt16LE(s, 44 + i * 4)
    buf.writeInt16LE(s, 44 + i * 4 + 2)
  }
  fs.writeFileSync(filePath, buf)
}

test('softLimitSample matches -1 dBFS soft-knee formula on boundary, non-finite and extreme inputs', () => {
  assert.equal(LIMITER_KNEE, 0.75)
  assert.equal(LIMITER_CEILING, 0.8912509)
  assert.equal(softLimitSample(0.5), 0.5)
  assert.equal(softLimitSample(-0.5), -0.5)
  assert.equal(softLimitSample(0.75), 0.75)
  assert.equal(softLimitSample(-0.75), -0.75)
  assert.equal(softLimitSample(Number.NaN), 0)
  assert.equal(softLimitSample(Number.POSITIVE_INFINITY), 0)
  assert.equal(softLimitSample(Number.NEGATIVE_INFINITY), 0)

  const l15 = softLimitSample(1.5)
  assert.ok(l15 > 0.75 && l15 <= LIMITER_CEILING, `1.5 -> ${l15} must be in (0.75, 0.8912509]`)
  assert.ok(softLimitSample(-1.5) < -0.75 && softLimitSample(-1.5) >= -LIMITER_CEILING)
  assert.ok(softLimitSample(1e9) <= LIMITER_CEILING && softLimitSample(1e9) > 0.89)
  assert.ok(Math.abs(softLimitSample(1e9) - LIMITER_CEILING) < 1e-9)

  // Continuity at knee and strict monotonicity above knee without ever crossing ceiling.
  assert.ok(Math.abs(softLimitSample(0.75 + 1e-7) - 0.75) < 1e-5)
  let prev = 0.75
  for (let x = 0.76; x <= 50; x += 0.5) {
    const y = softLimitSample(x)
    assert.ok(y >= prev && y <= LIMITER_CEILING)
    prev = y
  }
})

test('floatToI16SoftLimited rounds half-LSB away from zero instead of truncating', () => {
  assert.equal(floatToI16SoftLimited(-0.5 / 32768), -1)
  assert.equal(floatToI16SoftLimited(-1.5 / 32768), -2)
  assert.equal(floatToI16SoftLimited(0.4 / 32767), 0)
  assert.equal(floatToI16SoftLimited(0.6 / 32767), 1)
  assert.equal(floatToI16SoftLimited(0.5), Math.round(0.5 * 32767))
  assert.ok(Math.abs(floatToI16SoftLimited(100)) <= CEILING_I16_MAX)
  assert.ok(Math.abs(floatToI16SoftLimited(-100)) <= CEILING_I16_MAX)
})

test('AudioMuxer WAV and both direct int16 mix paths limit to -1 dBFS and round samples', async (t) => {
  const loader = createRendererLoader()
  const { AudioMuxer } = loader.load('managers/video-export/AudioMuxer.ts')
  const muxer = new AudioMuxer()

  // 1. audioBufferToWav path (DataView.setInt16)
  const samples = [0.5, -0.5, 1.5, -1.5, 10, -10, 0.75, -0.75, 0.6 / 32767, -0.5 / 32768]
  const channel = Float32Array.from(samples)
  const fakeAudioBuffer = {
    numberOfChannels: 1,
    sampleRate: 48000,
    length: channel.length,
    duration: channel.length / 48000,
    getChannelData: () => channel
  }
  const wavArrayBuf = await muxer.audioBufferToWav(fakeAudioBuffer)
  const wavBuf = Buffer.from(wavArrayBuf)
  const decoded = readWavInt16Samples(wavBuf)
  assert.equal(decoded.length, samples.length)
  for (const v of decoded) {
    assert.ok(Math.abs(v) <= CEILING_I16_MAX, `WAV sample ${v} exceeded -1 dBFS ceiling`)
  }
  assert.equal(decoded[0], Math.round(0.5 * 32767), '0.5 amplitude preserved')
  assert.equal(decoded[8], 1, 'positive half-LSB rounded up in WAV encoder')
  assert.equal(decoded[9], -1, 'negative half-LSB rounded away from zero in WAV encoder')

  // 2. mixToInt16Interleaved and mixToInt16Chunks fast paths
  const leftBuffer = Float32Array.from([0.5, 1.5, -1.5, 0.6 / 32767, -0.5 / 32768, 0.25])
  const rightBuffer = Float32Array.from([0.5, -2.0, 2.0, -0.5 / 32768, 0.6 / 32767, -0.25])
  muxer.mixIntoStereoBuffers = async () => ({ leftBuffer, rightBuffer, totalSamples: 6 })

  const directPcm = await muxer.mixToInt16Interleaved((6 / 48000) * 1000)
  const expectedInterleaved = [
    Math.round(0.5 * 32767),
    Math.round(0.5 * 32767),
    floatToI16SoftLimited(1.5),
    floatToI16SoftLimited(-2.0),
    floatToI16SoftLimited(-1.5),
    floatToI16SoftLimited(2.0),
    1,
    -1,
    -1,
    1,
    Math.round(0.25 * 32767),
    Math.round(-0.25 * 32767)
  ]
  assert.deepEqual(Array.from(directPcm), expectedInterleaved)

  const chunks = []
  for await (const chunk of muxer.mixToInt16Chunks((6 / 48000) * 1000, undefined, 2)) {
    chunks.push(...Array.from(chunk))
  }
  assert.deepEqual(chunks, Array.from(directPcm))
})

test('Rust mixAudioPlan WAV output applies -1 dBFS soft-knee ceiling to overdriven multi-track sum', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-limit-plan-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  // Three in-phase 0.8-amplitude tracks sum to 2.4 peak before limiting.
  const tracks = []
  for (let i = 0; i < 3; i++) {
    const p = path.join(dir, `loud-${i}.wav`)
    writeSineWav(p, 0.8, 440, 0.25)
    tracks.push({ path: p, startMs: 0, volume: 1.0 })
  }
  const outWav = path.join(dir, 'overdriven.wav')
  const res = await rustExporter.mixAudioPlan({
    durationMs: 250,
    outputPath: outWav,
    bgm: { enabled: false },
    se: { cues: [] },
    voices: tracks
  })
  assert.equal(res.ok, true)
  const samples = readWavInt16Samples(fs.readFileSync(outWav))
  assert.ok(samples.length > 0)
  let peakAbs = 0
  let sumSq = 0
  for (const v of samples) {
    peakAbs = Math.max(peakAbs, Math.abs(v))
    sumSq += (v / 32768) ** 2
  }
  const peakNorm = peakAbs / 32768
  const rms = Math.sqrt(sumSq / samples.length)
  assert.ok(peakAbs <= CEILING_I16_MAX, `Rust WAV peak ${peakNorm} exceeded ${LIMITER_CEILING}`)
  assert.ok(rms > 0.05, `Rust WAV signal must not be silent (rms=${rms})`)
  t.diagnostic(
    `Rust overdriven mix WAV peak=${peakNorm.toFixed(6)} (${(20 * Math.log10(peakNorm)).toFixed(3)} dBFS), RMS=${rms.toFixed(4)}`
  )
})
