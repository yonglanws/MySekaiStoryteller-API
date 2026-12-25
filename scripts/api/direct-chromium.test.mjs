import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { Logger } from 'tslog'
import {
  DirectBrowser,
  buildDirectChromiumArgs,
  resolveDirectChromiumExecutable
} from '../../out-host/host/pool/directChromium.js'
import { RenderPool } from '../../out-host/host/pool/renderPool.js'

const silentLogger = new Logger({ type: 'hidden' })

test('buildDirectChromiumArgs preserves Vulkan/LNA features and toggles remote debugging port cleanly', () => {
  const sharedArgs = buildDirectChromiumArgs(
    [
      '--no-sandbox',
      '--disable-features=LocalNetworkAccessChecks',
      '--use-gl=angle',
      '--use-angle=vulkan',
      '--enable-features=Vulkan',
      '--no-sandbox'
    ],
    {
      profileDir: '/tmp/mss-chrome-test',
      remoteDebuggingPort: true,
      disableDevShmUsage: false
    }
  )

  assert.ok(sharedArgs.includes('--headless'))
  assert.ok(sharedArgs.includes('--enable-features=Vulkan'))
  assert.ok(sharedArgs.includes('--disable-features=LocalNetworkAccessChecks'))
  assert.ok(sharedArgs.includes('--remote-debugging-port=0'))
  assert.ok(sharedArgs.includes('--remote-debugging-address=127.0.0.1'))
  assert.equal(sharedArgs.includes('--disable-dev-shm-usage'), false)
  assert.equal(sharedArgs.filter((a) => a === '--no-sandbox').length, 1)
  assert.equal(sharedArgs.at(-1), 'about:blank')

  const standaloneArgs = buildDirectChromiumArgs(['--use-angle=vulkan'], {
    profileDir: '/tmp/mss-chrome-solo',
    remoteDebuggingPort: false,
    initialUrl: 'http://127.0.0.1:9881/?worker=w1&token=abc',
    disableDevShmUsage: true
  })

  assert.ok(standaloneArgs.includes('--disable-dev-shm-usage'))
  assert.equal(
    standaloneArgs.some((a) => a.startsWith('--remote-debugging-')),
    false
  )
  assert.equal(standaloneArgs.at(-1), 'http://127.0.0.1:9881/?worker=w1&token=abc')
})

test('resolveDirectChromiumExecutable prefers explicit existing path then falls back', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-exec-'))
  const binPath = path.join(tmpDir, 'fake-chrome')
  fs.writeFileSync(binPath, '')
  try {
    assert.equal(resolveDirectChromiumExecutable(binPath), binPath)
    assert.equal(
      resolveDirectChromiumExecutable('', () => binPath),
      binPath
    )
    assert.equal(
      resolveDirectChromiumExecutable(path.join(tmpDir, 'missing'), () => binPath),
      null
    )
    assert.equal(
      resolveDirectChromiumExecutable('', () => {
        throw new Error('not installed')
      }),
      null
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('DirectBrowser opens and closes targets via HTTP-only DevTools endpoint preserving query params', async (t) => {
  const requests = []
  let nextId = 1
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url })
    if (req.method === 'PUT' && req.url?.startsWith('/json/new?')) {
      const targetUrl = decodeURIComponent(req.url.slice('/json/new?'.length))
      const id = `TARGET_${nextId++}`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, url: targetUrl, type: 'page' }))
      return
    }
    if (req.method === 'GET' && req.url?.startsWith('/json/close/')) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('Target is closing')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  // Tiny node script simulating Chromium emitting DevTools listening URL on stderr and staying alive until SIGTERM
  const fakeScript = [
    `process.stderr.write("DevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake\\n");`,
    `setInterval(() => {}, 10000);`
  ].join('')

  const browser = await DirectBrowser.launch({
    executablePath: process.execPath,
    baseArgs: ['-e', fakeScript],
    remoteDebuggingPort: false
  })
  // Smoke-check standalone close removes temp profile
  assert.equal(browser.isConnected(), true)
  assert.equal(browser.devtoolsPort, null)
  const soloPage = await browser.newPage()
  assert.equal(soloPage.isDirect, true)
  await soloPage.goto('http://127.0.0.1:9881/?worker=w1')
  await assert.rejects(() => soloPage.evaluate('1+1'))
  await soloPage.close()
  await browser.close()
  assert.equal(browser.isConnected(), false)

  // Now check shared HTTP-only mode using a tiny wrapper script that ignores chromium flags
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-fake-chrome-'))
  const wrapperPath = path.join(
    tmpDir,
    process.platform === 'win32' ? 'fake-chrome.cjs' : 'fake-chrome.sh'
  )
  fs.writeFileSync(
    wrapperPath,
    `process.stderr.write("DevTools listening on ws://127.0.0.1:${port}/devtools/browser/fake\\n"); setInterval(() => {}, 10000);`
  )
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  // Launch directly with node executable + script path before flags? Node rejects unknown flags, so test openTarget/closeTarget directly on a minimal prototype-backed instance
  const fakeChild = new EventEmitter()
  fakeChild.exitCode = null
  fakeChild.signalCode = null
  fakeChild.kill = () => true
  const mockShared = Object.create(DirectBrowser.prototype)
  mockShared.devtoolsPort = port
  mockShared.connected = true
  mockShared.child = fakeChild
  mockShared.pages = new Set()

  const tid = await mockShared.openTarget('http://127.0.0.1:9881/?worker=w1&token=abc%2B123')
  assert.equal(tid, 'TARGET_1')
  await mockShared.closeTarget(tid)

  assert.equal(requests.length, 2)
  assert.equal(requests[0].method, 'PUT')
  assert.equal(
    decodeURIComponent(requests[0].url.slice('/json/new?'.length)),
    'http://127.0.0.1:9881/?worker=w1&token=abc%2B123'
  )
  assert.equal(requests[1].method, 'GET')
  assert.equal(requests[1].url, '/json/close/TARGET_1')
})

test('RenderPool updates webglRenderers when worker sends bridge:webgl-info', () => {
  const pool = new RenderPool(
    silentLogger,
    {
      server: { port: 9881 },
      render: {
        workers: 1,
        sharedBrowser: true,
        workerRecycleExports: 3,
        sharedBrowserRecycleExports: 0,
        browserChannels: [],
        browserExecutablePath: '',
        extraChromeArgs: '',
        linuxGpuAngle: false,
        minFreeMemoryMb: 0
      },
      tts: { characters: [] },
      bgm: { enabled: false }
    },
    { send: () => true, closeAll: () => undefined }
  )
  pool['workers'].set('w1', pool['createWorkerState']('w1'))
  pool.handleWorkerMessage('w1', {
    type: 'bridge:webgl-info',
    args: ['ANGLE (Intel, Vulkan 1.4.318 (Intel(R) UHD Graphics 630))']
  })
  assert.deepEqual(pool.stats().webglRenderers, [
    { workerId: 'w1', renderer: 'ANGLE (Intel, Vulkan 1.4.318 (Intel(R) UHD Graphics 630))' }
  ])
})
