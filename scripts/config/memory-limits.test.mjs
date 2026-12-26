import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import * as yaml from 'js-yaml'
import { Logger } from 'tslog'

const require = createRequire(import.meta.url)
const { loadHostConfig } = require('../../out-host/host/config.js')
const { RenderPool } = require('../../out-host/host/pool/renderPool.js')

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const readRepo = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8')
const MB = 1024 * 1024

function measureHeapLimitMb(mode) {
  const script = "process.stdout.write(String(require('v8').getHeapStatistics().heap_size_limit))"
  if (mode === 'cli3072') {
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    return (
      Number(execFileSync(process.execPath, ['--max-old-space-size=3072', '-e', script], { env })) /
      MB
    )
  }
  if (mode === 'env3072') {
    const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' }
    return Number(execFileSync(process.execPath, ['-e', script], { env })) / MB
  }
  if (mode === 'cli1024') {
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    return (
      Number(execFileSync(process.execPath, ['--max-old-space-size=1024', '-e', script], { env })) /
      MB
    )
  }
  throw new Error(`unknown mode: ${mode}`)
}

test('P1-18 Dockerfile, all compose files and package.json start enforce --max-old-space-size=3072 and 6g mem_limit', () => {
  const dockerfile = readRepo('Dockerfile')
  assert.match(dockerfile, /NODE_OPTIONS=--max-old-space-size=3072/)
  assert.match(dockerfile, /只限制 V8|only limits V8/i, 'Dockerfile documents heap-only boundary')

  const composeFiles = [
    'docker-compose.yml',
    'docker-compose.intel.yml',
    'docker-compose.nvidia.yml'
  ]
  for (const rel of composeFiles) {
    const doc = yaml.load(readRepo(rel))
    const svc = doc?.services?.['mysekai-storyteller']
    assert.ok(svc, `${rel} defines service`)
    assert.equal(
      svc.environment?.NODE_OPTIONS,
      '${NODE_OPTIONS:---max-old-space-size=3072}',
      `${rel} environment sets overridable NODE_OPTIONS default 3072`
    )
  }

  const base = yaml.load(readRepo('docker-compose.yml'))
  const baseSvc = base.services['mysekai-storyteller']
  assert.equal(
    String(baseSvc.mem_limit),
    '6g',
    'base compose sets mem_limit: 6g paired with 3072MB heap'
  )
  assert.equal(
    baseSvc.deploy?.resources?.limits?.memory,
    undefined,
    'no conflicting deploy memory limit'
  )

  const pkg = JSON.parse(readRepo('package.json'))
  assert.equal(pkg.scripts.start, 'node --max-old-space-size=3072 out-host/host/main.js')
  assert.ok(pkg.scripts.start.includes('--max-old-space-size=3072'))
  assert.ok(
    !pkg.scripts.start.includes('NODE_OPTIONS='),
    'start script must not use POSIX inline env prefix'
  )
  assert.equal(pkg.license, 'GPL-3.0', 'license unchanged')

  const readme = readRepo('README.md')
  assert.ok(
    readme.includes('--max-old-space-size=3072'),
    'README documents NODE_OPTIONS heap ceiling'
  )
})

test('P1-18 real node child processes report equal heap_size_limit for CLI flag and NODE_OPTIONS (~3072MB+overhead)', () => {
  const cliMb = measureHeapLimitMb('cli3072')
  const envMb = measureHeapLimitMb('env3072')
  const mb1024 = measureHeapLimitMb('cli1024')

  console.log(
    `[P1-18] measured heap_size_limit: cli3072=${(cliMb * MB).toFixed(0)} bytes (${cliMb.toFixed(2)} MB), env3072=${(envMb * MB).toFixed(0)} bytes (${envMb.toFixed(2)} MB), cli1024=${(mb1024 * MB).toFixed(0)} bytes (${mb1024.toFixed(2)} MB)`
  )
  assert.equal(
    cliMb,
    envMb,
    'CLI --max-old-space-size=3072 and NODE_OPTIONS produce identical heap_size_limit'
  )
  assert.ok(
    cliMb >= 3072 && cliMb <= 3500,
    `heap_size_limit ${cliMb}MB in expected [3072, 3500]MB range`
  )
  const diffMb = cliMb - mb1024
  assert.ok(
    diffMb > 1900 && diffMb < 2200,
    `3072 vs 1024 heap delta ${diffMb.toFixed(2)}MB scales with setting`
  )
})

test('P1-18 minFreeMemoryMb defaults to 512 (env-overridable incl 0=off) and guardrail defers/resumes dispatch', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-mem-cfg-'))
  const saved = {
    MSS_CONFIG_PATH: process.env.MSS_CONFIG_PATH,
    MSS_MIN_FREE_MEMORY_MB: process.env.MSS_MIN_FREE_MEMORY_MB,
    MSS_MEMORY_PROFILE: process.env.MSS_MEMORY_PROFILE
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  process.env.MSS_CONFIG_PATH = path.join(tmpRoot, 'nonexistent-config.yaml')
  delete process.env.MSS_MIN_FREE_MEMORY_MB
  delete process.env.MSS_MEMORY_PROFILE
  assert.equal(
    loadHostConfig().render.minFreeMemoryMb,
    512,
    'schema default minFreeMemoryMb is 512'
  )

  process.env.MSS_MIN_FREE_MEMORY_MB = '1500'
  assert.equal(loadHostConfig().render.minFreeMemoryMb, 1500)
  process.env.MSS_MIN_FREE_MEMORY_MB = '0'
  assert.equal(loadHostConfig().render.minFreeMemoryMb, 0, 'explicit 0 still disables guardrail')

  // Guardrail behavior on RenderPool without launching browsers/timers (no pool.start()).
  let availMb = 100
  const sent = []
  const fakeWorker = { workerId: 'w1', busy: false, ready: true }
  const config = {
    server: { port: 9881 },
    render: { workers: 1, workerRecycleExports: 0, minFreeMemoryMb: 512 },
    tts: { characters: [] },
    bgm: { enabled: false }
  }
  const hub = {
    send(_workerId, message) {
      sent.push(message)
      return true
    },
    closeAll() {}
  }
  const pool = new RenderPool(new Logger({ type: 'hidden' }), config, hub)
  t.mock.method(pool, 'getAvailableMemoryMb', () => availMb)
  t.mock.method(pool, 'pickIdleWorker', () => fakeWorker)

  const makeTask = (taskId) => ({
    taskId,
    addedAt: Date.now(),
    timeoutMs: 60_000,
    story: { models: [], images: [], snippets: [] },
    outputPath: path.join(tmpRoot, `${taskId}.mp4`),
    videoConfig: {}
  })

  pool.dispatch(makeTask('low-mem-task'))
  assert.equal(
    pool.stats().bufferedTasks,
    1,
    'available memory 100MB < 512MB threshold defers dispatch'
  )
  assert.equal(sent.length, 0)

  availMb = 4096
  pool.flushBufferedTasks()
  assert.equal(pool.stats().bufferedTasks, 0, 'memory recovery drains buffered task')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'api:start-export')

  // Explicit minFreeMemoryMb = 0 disables guardrail completely.
  config.render.minFreeMemoryMb = 0
  availMb = 10
  fakeWorker.busy = false
  pool.dispatch(makeTask('guard-off-task'))
  assert.equal(pool.stats().bufferedTasks, 0)
  assert.equal(sent.length, 2, 'minFreeMemoryMb=0 dispatches even with low free memory')
})
