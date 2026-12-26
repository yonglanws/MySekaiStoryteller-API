import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  IncrementalSq8Cache,
  computeChunkHash,
  encodePjskSq8Buffer,
  l2Normalize,
  quantizeSq8Sym,
  writePjskSq8File
} from '../../out-host/host/rag/vectorIndex.js'

const MODEL = 'qwen3-embedding-8b'
const DIMS = 4

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

function expectedChecksum(model, dims, domain, hashes) {
  return sha256Hex(`${model}\0${dims}\0${domain}\0${hashes.join('\n')}`)
}

function makeVec(seed) {
  return l2Normalize(
    Float32Array.from([seed * 1.1 + 0.3, seed * 0.7 - 0.2, 0.9 - seed * 0.13, 0.4 + seed * 0.21])
  )
}

function baseEndOf(binBuf) {
  const count = binBuf.readUInt32LE(8)
  const dims = binBuf.readUInt32LE(12)
  return 16 + count * 4 + count * dims
}

function cacheDirOf(root, model = MODEL, dims = DIMS) {
  return new IncrementalSq8Cache(root, model, dims, 'pjsk').stats().dir
}

function writeDecoySidecar(dir, decoyHash) {
  fs.writeFileSync(
    path.join(dir, 'embed-cache.index.json'),
    JSON.stringify({
      schemaVersion: 1,
      domain: 'pjsk',
      model: MODEL,
      dims: DIMS,
      quant: 'sq8_sym',
      updatedAt: new Date().toISOString(),
      entries: { [decoyHash]: 0 }
    }),
    'utf8'
  )
}

test('IncrementalSq8Cache two-generation save/load is self-contained single file and preserves PJSK magic', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-sq8-p12-a-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const vecA1 = makeVec(1)
  const vecA2 = makeVec(2)
  const vecB1 = makeVec(5)
  const vecB2 = makeVec(7)
  const hA1 = computeChunkHash('genA-1')
  const hA2 = computeChunkHash('genA-2')
  const hB1 = computeChunkHash('genB-1')
  const hB2 = computeChunkHash('genB-2')

  // Gen A
  const a = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  a.putBatch([
    { chunkHash: hA1, vector: vecA1 },
    { chunkHash: hA2, vector: vecA2 }
  ])
  a.save()
  const dir = a.stats().dir
  const binPath = path.join(dir, 'embed-cache.sq8.bin')
  const jsonPath = path.join(dir, 'embed-cache.index.json')
  assert.equal(fs.existsSync(jsonPath), false, 'no sidecar .json after self-contained save')

  // Gen B (loads gen A then adds & overwrites and saves)
  const b = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  assert.equal(b.load(), true)
  assert.ok(b.dot(vecA1, hA1) > 0.99)
  b.putBatch([
    { chunkHash: hA2, vector: vecB1 },
    { chunkHash: hB1, vector: vecB2 },
    { chunkHash: hB2, vector: vecA2 }
  ])
  b.save()

  // Reopen from disk into a fresh instance
  const c = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  assert.equal(c.load(), true)
  assert.equal(c.size, 4)
  assert.equal(c.has(hA2), true)
  assert.ok(c.dot(vecA1, hA1) > 0.99, 'gen-A vector survived')
  assert.ok(c.dot(vecB1, hA2) > 0.99, 'overwritten hash maps to its new vector')
  assert.ok(c.dot(vecB2, hB1) > 0.99, 'gen-B new vector survived')
  assert.ok(c.dot(vecA2, hB2) > 0.99)
  assert.equal(fs.existsSync(jsonPath), false)
  const raw = fs.readFileSync(binPath)
  assert.equal(raw.toString('ascii', 0, 4), 'PJSK', 'first 4 bytes remain PJSK')
  assert.equal(raw.readUInt16LE(4), 1, 'PJSK version stays 1')
  assert.equal(raw.toString('ascii', baseEndOf(raw), baseEndOf(raw) + 4), 'SPJ2')
})

test('IncrementalSq8Cache ignores stale .json on self-contained load and rejects tampered trailers without fallback', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-sq8-p12-b-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const srcRoot = path.join(tmp, 'src')
  const src = new IncrementalSq8Cache(srcRoot, MODEL, DIMS, 'pjsk')
  const hashes = [computeChunkHash('b-1'), computeChunkHash('b-2'), computeChunkHash('b-3')]
  hashes.forEach((h, i) => src.put(h, makeVec(i + 3)))
  src.save()
  const srcDir = src.stats().dir
  const srcBin = fs.readFileSync(path.join(srcDir, 'embed-cache.sq8.bin'))

  // 1. Self-contained .bin alongside a stale gen-A .json: load must ignore .json completely.
  const ignoreDir = path.join(tmp, 'ignore-json')
  const ignoreCacheDir = cacheDirOf(ignoreDir)
  fs.mkdirSync(ignoreCacheDir, { recursive: true })
  fs.copyFileSync(
    path.join(srcDir, 'embed-cache.sq8.bin'),
    path.join(ignoreCacheDir, 'embed-cache.sq8.bin')
  )
  writeDecoySidecar(ignoreCacheDir, 'decoy-sidecar-hash')
  const ignored = new IncrementalSq8Cache(ignoreDir, MODEL, DIMS, 'pjsk')
  assert.equal(ignored.load(), true)
  assert.equal(ignored.has('decoy-sidecar-hash'), false, 'decoy .json entry must never be loaded')
  for (let i = 0; i < hashes.length; i++) {
    assert.ok(ignored.dot(makeVec(i + 3), hashes[i]) > 0.99)
  }

  const baseEnd = baseEndOf(srcBin)
  const jsonLen = srcBin.readUInt32LE(baseEnd + 4)
  const trailerObj = JSON.parse(srcBin.toString('utf8', baseEnd + 8, baseEnd + 8 + jsonLen))

  const encodeWithTrailerObj = (obj) => {
    const jb = Buffer.from(JSON.stringify(obj), 'utf8')
    const head = Buffer.alloc(8)
    head.write('SPJ2', 0, 'ascii')
    head.writeUInt32LE(jb.length, 4)
    return Buffer.concat([srcBin.subarray(0, baseEnd), head, jb])
  }

  const cases = [
    {
      name: 'bad checksum',
      buf: (() => {
        // Flip last hex char of checksum in-place (same JSON length) to test checksum value mismatch.
        const obj = {
          ...trailerObj,
          checksum: trailerObj.checksum.replace(/.$/, (ch) => (ch === '0' ? '1' : '0'))
        }
        return encodeWithTrailerObj(obj)
      })()
    },
    {
      name: 'hashes length less than N (with recomputed checksum)',
      buf: encodeWithTrailerObj(
        (() => {
          const hs = trailerObj.hashes.slice(0, -1)
          return {
            ...trailerObj,
            hashes: hs,
            checksum: expectedChecksum(MODEL, DIMS, 'pjsk', hs)
          }
        })()
      )
    },
    { name: 'truncated by 1 byte', buf: srcBin.subarray(0, srcBin.length - 1) },
    { name: 'extra trailing byte', buf: Buffer.concat([srcBin, Buffer.from([0x00])]) },
    {
      name: 'wrong trailer version',
      buf: encodeWithTrailerObj({ ...trailerObj, version: 3 })
    },
    {
      name: 'mismatched model (valid checksum for that model)',
      buf: encodeWithTrailerObj({
        ...trailerObj,
        model: 'other-model',
        checksum: expectedChecksum('other-model', DIMS, 'pjsk', trailerObj.hashes)
      })
    }
  ]

  for (const tc of cases) {
    const caseRoot = path.join(tmp, `tamper-${encodeURIComponent(tc.name)}`)
    const caseDir = cacheDirOf(caseRoot)
    fs.mkdirSync(caseDir, { recursive: true })
    fs.writeFileSync(path.join(caseDir, 'embed-cache.sq8.bin'), tc.buf)
    // Place a decoy valid .json next to it: fallback would wrongly return true!
    writeDecoySidecar(caseDir, hashes[0])
    const loader = new IncrementalSq8Cache(caseRoot, MODEL, DIMS, 'pjsk')
    assert.equal(loader.load(), false, `${tc.name} must make load() fail`)
    assert.equal(loader.size, 0, `${tc.name} must not load partial or .json entries`)
    assert.equal(loader.has(hashes[0]), false)
  }
})

test('IncrementalSq8Cache migrates legacy .bin + .json on next dirty save and removes .json', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-sq8-p12-c-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const dir = cacheDirOf(tmp)
  fs.mkdirSync(dir, { recursive: true })

  const v1 = makeVec(11)
  const v2 = makeVec(12)
  const h1 = computeChunkHash('legacy-1')
  const h2 = computeChunkHash('legacy-2')
  const q1 = quantizeSq8Sym(v1)
  const q2 = quantizeSq8Sym(v2)
  const rawData = new Int8Array(DIMS * 2)
  rawData.set(q1.data, 0)
  rawData.set(q2.data, DIMS)

  // Write legacy pure-base .bin via public writePjskSq8File and legacy .json sidecar.
  writePjskSq8File(path.join(dir, 'embed-cache.sq8.bin'), {
    count: 2,
    dims: DIMS,
    scales: Float32Array.from([q1.scale, q2.scale]),
    data: rawData
  })
  writeDecoySidecar(dir, 'placeholder')
  fs.writeFileSync(
    path.join(dir, 'embed-cache.index.json'),
    JSON.stringify({
      schemaVersion: 1,
      domain: 'pjsk',
      model: MODEL,
      dims: DIMS,
      quant: 'sq8_sym',
      updatedAt: new Date().toISOString(),
      entries: { [h1]: 0, [h2]: 1 }
    }),
    'utf8'
  )

  const pureBin = fs.readFileSync(path.join(dir, 'embed-cache.sq8.bin'))
  assert.equal(
    pureBin.length,
    baseEndOf(pureBin),
    'writePjskSq8File writes pure base format without trailer'
  )

  const legacy = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  assert.equal(legacy.load(), true, 'legacy sidecar load succeeds')
  assert.ok(legacy.dot(v1, h1) > 0.99)
  assert.ok(legacy.dot(v2, h2) > 0.99)

  // Mark dirty and save -> upgrades to single file and deletes .json.
  const h3 = computeChunkHash('legacy-3')
  const v3 = makeVec(13)
  legacy.put(h3, v3)
  legacy.save()
  assert.equal(fs.existsSync(path.join(dir, 'embed-cache.index.json')), false)
  const upgraded = fs.readFileSync(path.join(dir, 'embed-cache.sq8.bin'))
  assert.ok(upgraded.length > baseEndOf(upgraded), 'upgraded .bin now carries trailer')

  const reopened = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  assert.equal(reopened.load(), true)
  assert.equal(reopened.size, 3)
  assert.ok(reopened.dot(v1, h1) > 0.99)
  assert.ok(reopened.dot(v3, h3) > 0.99)
})

test('IncrementalSq8Cache tmp names carry random/counter suffix and concurrent process saves never clash or corrupt', async (t) => {
  const srcCode = fs.readFileSync(path.resolve('src/host/rag/vectorIndex.ts'), 'utf8')
  assert.ok(srcCode.includes('crypto.randomBytes'), 'tmp suffix uses random bytes')
  assert.ok(srcCode.includes('process.pid') && srcCode.includes('tmpWriteCounter'))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-sq8-p12-d-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const vectorIndexPath = path.resolve('out-host/host/rag/vectorIndex.js')
  const childScript = `
    const { IncrementalSq8Cache } = require(process.argv[1]);
    const tag = process.argv[2];
    const root = process.argv[3];
    const c = new IncrementalSq8Cache(root, ${JSON.stringify(MODEL)}, ${DIMS}, 'pjsk');
    const v = Float32Array.from([1, 0.5, 0.25, 0.75]);
    for (let i = 0; i < 6; i++) {
      c.put(tag + '-h' + i, v);
      c.put('shared-' + i, Float32Array.from([0.2 * i + 0.5, 1, 0.3, 0.4]));
      c.save();
    }
  `

  const runChild = (tag) => {
    const child = spawn(process.execPath, ['-e', childScript, vectorIndexPath, tag, tmp], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let errText = ''
    child.stderr.on('data', (d) => (errText += d.toString()))
    return once(child, 'exit').then(([code]) => ({ code, errText }))
  }

  const [r1, r2] = await Promise.all([runChild('procA'), runChild('procB')])
  assert.equal(r1.code, 0, `procA failed: ${r1.errText}`)
  assert.equal(r2.code, 0, `procB failed: ${r2.errText}`)
  assert.equal(r1.errText.includes('ENOENT'), false)
  assert.equal(r2.errText.includes('ENOENT'), false)

  const dir = cacheDirOf(tmp)
  const files = fs.readdirSync(dir)
  assert.deepEqual(
    files.filter((n) => n.endsWith('.tmp')),
    [],
    'no leftover .tmp files'
  )
  assert.equal(files.includes('embed-cache.index.json'), false)

  const finalCache = new IncrementalSq8Cache(tmp, MODEL, DIMS, 'pjsk')
  assert.equal(finalCache.load(), true)
  assert.ok(finalCache.size > 0)
  const binBuf = fs.readFileSync(path.join(dir, 'embed-cache.sq8.bin'))
  assert.equal(binBuf.toString('ascii', 0, 4), 'PJSK')
  assert.ok(binBuf.length > baseEndOf(binBuf), 'final file is valid self-contained single file')
  // encodePjskSq8Buffer still referenced & valid (type/layout helper smoke).
  assert.equal(
    encodePjskSq8Buffer({
      count: 0,
      dims: DIMS,
      scales: new Float32Array(0),
      data: new Int8Array(0)
    }).length,
    16
  )
})
