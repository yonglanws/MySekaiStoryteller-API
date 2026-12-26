import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { Logger } from 'tslog'
import { WebSocket } from 'ws'
import { WsHub } from '../../out-host/host/bridge/wsHub.js'

test('P0-1: /bridge/ws-bin survives socket error (TCP RST) and cleans up connection', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const logger = new Logger({ type: 'hidden' })
  const hub = new WsHub(
    logger,
    {
      onWorkerReady() {},
      onWorkerMessage() {},
      onWorkerDisconnected() {}
    },
    undefined
  )
  hub.attach(server)

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  t.after(async () => {
    hub.closeAll()
    await new Promise((resolve) => server.close(resolve))
  })

  const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge/ws-bin`)
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  assert.equal(hub.binarySockets.size, 1)

  // Force a TCP RST so the server-side ws emits an 'error' (ECONNRESET) before close.
  ws._socket.resetAndDestroy()

  const deadline = Date.now() + 3000
  while (hub.binarySockets.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(
    hub.binarySockets.size,
    0,
    'errored binary socket must be removed from wsHub tracking'
  )

  const health = await new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}/health`, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('error', reject)
  })
  assert.equal(health, 200, 'HTTP server must still respond after binary WS error')
})
