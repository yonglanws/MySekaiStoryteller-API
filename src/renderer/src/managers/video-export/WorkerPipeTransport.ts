import {
  DEFAULT_BINARY_WS_HIGH_WATER_BYTES,
  DEFAULT_BINARY_WS_LOW_WATER_BYTES
} from './BinaryWsClient'

export const WORKER_PIPE_CHUNK_BYTES = 32 * 1024
export const WORKER_PIPE_DEFAULT_WORKERS = 2
export const WORKER_PIPE_DEFAULT_MAX_IN_FLIGHT = 6

const WORKER_SCRIPT = `
'use strict';
let ws = null;
let streamId = 1;
let chunkBytes = 32768;
let highWater = 33554432;
let lowWater = 16777216;
let closed = false;
let ctrlResolvers = [];
let sendBuf = null;
let sendDv = null;
let queue = Promise.resolve();
let lastWarnAt = 0;

function sendCtrl(obj, timeoutMs) {
  return new Promise((resolve) => {
    if (!ws || closed || ws.readyState !== 1) {
      resolve({ ok: false, error: 'Worker WS not open' });
      return;
    }
    const done = (msg) => { clearTimeout(timer); resolve(msg); };
    const timer = setTimeout(() => {
      const idx = ctrlResolvers.indexOf(done);
      if (idx >= 0) ctrlResolvers.splice(idx, 1);
      resolve({ ok: false, error: 'Worker WS control ack timeout' });
    }, timeoutMs || 15000);
    ctrlResolvers.push(done);
    try { ws.send(JSON.stringify(obj)); } catch (err) {
      const idx = ctrlResolvers.indexOf(done);
      if (idx >= 0) ctrlResolvers.splice(idx, 1);
      clearTimeout(timer);
      resolve({ ok: false, error: String(err && err.message || err) });
    }
  });
}

async function waitReady() {
  if (!ws || closed || ws.readyState !== 1) throw new Error('Worker WS closed');
  if (ws.bufferedAmount > highWater) {
    const now = Date.now();
    if (now - lastWarnAt >= 5000) {
      lastWarnAt = now;
      self.postMessage({ type: 'warn', buffered: ws.bufferedAmount });
    }
    while (!closed && ws && ws.readyState === 1 && ws.bufferedAmount > lowWater) {
      await new Promise((r) => setTimeout(r, 2));
    }
    if (closed || !ws || ws.readyState !== 1) throw new Error('Worker WS closed during backpressure');
  }
}

async function handleFrame(msg) {
  const { buffer, offset, length, seq } = msg;
  try {
    const src = new Uint8Array(buffer, offset, length);
    if (!sendBuf || sendBuf.byteLength !== 16 + chunkBytes) {
      sendBuf = new Uint8Array(16 + chunkBytes);
      sendDv = new DataView(sendBuf.buffer);
    }
    const seqBig = BigInt(seq);
    for (let o = 0; o < length; o += chunkBytes) {
      const end = o + chunkBytes <= length ? o + chunkBytes : length;
      const chunkLen = end - o;
      const flags = (o === 0 ? 2 : 0) | (end >= length ? 1 : 0);
      await waitReady();
      sendDv.setUint32(0, streamId, true);
      sendDv.setUint8(4, 4);
      sendDv.setUint8(5, flags);
      sendDv.setUint16(6, 0, true);
      sendDv.setBigUint64(8, seqBig, true);
      sendBuf.set(src.subarray(o, end), 16);
      const pkt = chunkLen === chunkBytes ? sendBuf : sendBuf.subarray(0, 16 + chunkLen);
      ws.send(pkt);
    }
    self.postMessage({ type: 'done', seq, buffer }, [buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err && err.message || err), seq });
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === 'init') {
    streamId = msg.streamId || 1;
    chunkBytes = msg.chunkBytes || 32768;
    highWater = msg.highWaterBytes || 33554432;
    lowWater = msg.lowWaterBytes || 16777216;
    try {
      ws = new WebSocket(msg.wsUrl);
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('message', (e) => {
        try {
          const parsed = JSON.parse(String(e.data));
          const resolver = ctrlResolvers.shift();
          if (resolver) resolver(parsed);
        } catch {}
      });
      ws.addEventListener('error', () => {
        if (!closed) self.postMessage({ type: 'error', error: 'Worker WS transport error' });
      });
      ws.addEventListener('close', () => {
        const unexpected = !closed;
        closed = true;
        while (ctrlResolvers.length > 0) {
          const r = ctrlResolvers.shift();
          r({ ok: false, error: 'Worker WS closed' });
        }
        if (unexpected) self.postMessage({ type: 'error', error: 'Worker WS closed unexpectedly' });
      });
      await new Promise((resolve, reject) => {
        const onOpen = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('Worker WS handshake error')); };
        const onClose = () => { cleanup(); reject(new Error('Worker WS closed during handshake')); };
        const cleanup = () => {
          ws.removeEventListener('open', onOpen);
          ws.removeEventListener('error', onErr);
          ws.removeEventListener('close', onClose);
        };
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onErr);
        ws.addEventListener('close', onClose);
      });
      const ack = await sendCtrl({ op: 'attach-pipe', streamId, pipeToken: msg.pipeToken }, 10000);
      if (!ack || !ack.ok) {
        self.postMessage({ type: 'init-error', error: (ack && ack.error) || 'attach-pipe rejected' });
        return;
      }
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'init-error', error: String(err && err.message || err) });
    }
    return;
  }
  if (msg.type === 'frame') {
    queue = queue.then(() => handleFrame(msg));
    return;
  }
  if (msg.type === 'flush') {
    const id = msg.id;
    queue = queue.then(async () => {
      try {
        while (!closed && ws && ws.readyState === 1 && ws.bufferedAmount > 0) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const ack = await sendCtrl({ op: 'ping' }, 15000);
        if (!ack || !ack.ok) {
          self.postMessage({ type: 'flushed', id, ok: false, error: (ack && ack.error) || 'flush ping failed' });
          return;
        }
        self.postMessage({ type: 'flushed', id, ok: true });
      } catch (err) {
        self.postMessage({ type: 'flushed', id, ok: false, error: String(err && err.message || err) });
      }
    });
    return;
  }
  if (msg.type === 'close') {
    closed = true;
    try { if (ws) ws.close(); } catch {}
    ws = null;
    self.close();
  }
};
`

export interface WorkerPipeTransportOptions {
  wsUrl: string
  streamId: number
  pipeToken: string
  workerCount?: number
  chunkBytes?: number
  maxInFlight?: number
  highWaterBytes?: number
  lowWaterBytes?: number
  onRecycleBuffer?: (buffer: ArrayBuffer) => void
  onError?: (err: Error) => void
  onHighWater?: (bufferedBytes: number) => void
}

interface WorkerSlot {
  worker: Worker
  flushResolvers: Map<number, (err?: Error) => void>
}

/**
 * Multi-worker chunked binary WebSocket frame transport.
 *
 * Benchmarks on Chromium 139 (1920x1080 NV12, 3.11 MB/frame) show:
 * - Main-thread 1x WS (3.11 MB/msg): ~33.9 fps (29.5 ms/f)
 * - Worker 1x WS (32 KB chunks):     ~62.2 fps (16.1 ms/f)
 * - Worker 2x WS (32 KB chunks):    ~102.2 fps ( 9.8 ms/f)
 *
 * Main thread transfers ArrayBuffers zero-copy to Workers (`postMessage(..., [buf])`);
 * Workers slice into 32 KB `KIND_PIPE_FRAME_CHUNK` packets off-thread and transfer the
 * ArrayBuffer back for zero-alloc pool reuse.
 */
export class WorkerPipeTransport {
  private readonly workers: WorkerSlot[] = []
  private readonly maxInFlight: number
  private readonly onRecycleBuffer?: (buffer: ArrayBuffer) => void
  private readonly onError?: (err: Error) => void
  private readonly onHighWater?: (bufferedBytes: number) => void
  private nextSeq = 0
  private inFlight = 0
  private flushIdCounter = 1
  private slotWaiters: Array<() => void> = []
  private failedError: Error | null = null
  private closed = false
  private blobUrl: string | null = null

  private constructor(
    workers: WorkerSlot[],
    blobUrl: string | null,
    opts: WorkerPipeTransportOptions
  ) {
    this.workers = workers
    this.blobUrl = blobUrl
    this.maxInFlight = opts.maxInFlight ?? WORKER_PIPE_DEFAULT_MAX_IN_FLIGHT
    this.onRecycleBuffer = opts.onRecycleBuffer
    this.onError = opts.onError
    this.onHighWater = opts.onHighWater
  }

  static isSupported(): boolean {
    return (
      typeof Worker !== 'undefined' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function' &&
      typeof WebSocket !== 'undefined'
    )
  }

  static async create(opts: WorkerPipeTransportOptions): Promise<WorkerPipeTransport> {
    if (!WorkerPipeTransport.isSupported()) {
      throw new Error('Web Worker binary pipe transport not supported in this runtime')
    }
    const count = Math.max(1, opts.workerCount ?? WORKER_PIPE_DEFAULT_WORKERS)
    const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' })
    const blobUrl = URL.createObjectURL(blob)
    const slots: WorkerSlot[] = []
    let instance: WorkerPipeTransport | null = null

    try {
      await Promise.all(
        Array.from({ length: count }, async () => {
          const worker = new Worker(blobUrl)
          const slot: WorkerSlot = { worker, flushResolvers: new Map() }
          slots.push(slot)
          await new Promise<void>((resolve, reject) => {
            const onMessage = (ev: MessageEvent): void => {
              const data = ev.data as {
                type?: string
                error?: string
                seq?: number
                buffer?: ArrayBuffer
                id?: number
                ok?: boolean
                buffered?: number
              }
              if (!data) return
              if (data.type === 'ready') {
                resolve()
                return
              }
              if (data.type === 'init-error') {
                reject(new Error(data.error || 'Worker pipe init failed'))
                return
              }
              if (data.type === 'done') {
                if (data.buffer instanceof ArrayBuffer) {
                  instance?.onRecycleBuffer?.(data.buffer)
                }
                instance?.handleFrameDone()
                return
              }
              if (data.type === 'flushed' && typeof data.id === 'number') {
                const fn = slot.flushResolvers.get(data.id)
                slot.flushResolvers.delete(data.id)
                fn?.(data.ok === false ? new Error(data.error || 'Worker flush failed') : undefined)
                return
              }
              if (data.type === 'warn' && typeof data.buffered === 'number') {
                instance?.onHighWater?.(data.buffered)
                return
              }
              if (data.type === 'error') {
                const err = new Error(data.error || 'Worker pipe error')
                instance?.handleError(err)
              }
            }
            worker.addEventListener('message', onMessage)
            worker.addEventListener('error', (ev) => {
              const err = new Error(ev.message || 'Worker runtime error')
              reject(err)
              instance?.handleError(err)
            })
            worker.postMessage({
              type: 'init',
              wsUrl: opts.wsUrl,
              streamId: opts.streamId,
              pipeToken: opts.pipeToken,
              chunkBytes: opts.chunkBytes ?? WORKER_PIPE_CHUNK_BYTES,
              highWaterBytes: opts.highWaterBytes ?? DEFAULT_BINARY_WS_HIGH_WATER_BYTES,
              lowWaterBytes: opts.lowWaterBytes ?? DEFAULT_BINARY_WS_LOW_WATER_BYTES
            })
          })
        })
      )
      instance = new WorkerPipeTransport(slots, blobUrl, opts)
      return instance
    } catch (err) {
      for (const s of slots) {
        try {
          s.worker.postMessage({ type: 'close' })
        } catch {
          // ignore
        }
        try {
          s.worker.terminate()
        } catch {
          // ignore
        }
      }
      URL.revokeObjectURL(blobUrl)
      throw err
    }
  }

  private handleFrameDone(): void {
    if (this.inFlight > 0) this.inFlight--
    this.wakeSlotWaiters()
  }

  private handleError(err: Error): void {
    if (!this.failedError) {
      this.failedError = err
      this.onError?.(err)
    }
    this.wakeSlotWaiters()
    for (const s of this.workers) {
      for (const fn of s.flushResolvers.values()) {
        fn(err)
      }
      s.flushResolvers.clear()
    }
  }

  private wakeSlotWaiters(): void {
    if (this.slotWaiters.length === 0) return
    const waiters = this.slotWaiters.splice(0, this.slotWaiters.length)
    for (const w of waiters) w()
  }

  /** Transfers ownership of `frame.buffer` to the next Worker (zero-copy). */
  async sendFrame(frame: Uint8Array, isCancelled?: () => boolean): Promise<void> {
    if (this.closed) throw this.failedError ?? new Error('WorkerPipeTransport closed')
    if (this.failedError) throw this.failedError

    while (
      this.inFlight >= this.maxInFlight &&
      !this.closed &&
      !this.failedError &&
      !isCancelled?.()
    ) {
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve))
    }
    if (this.failedError) throw this.failedError
    if (this.closed || isCancelled?.()) return

    const seq = this.nextSeq++
    const slot = this.workers[seq % this.workers.length]
    const ab = frame.buffer as ArrayBuffer
    const offset = frame.byteOffset
    const length = frame.byteLength
    this.inFlight++
    slot.worker.postMessage({ type: 'frame', buffer: ab, offset, length, seq }, [ab])
  }

  /** Waits until every Worker has drained its queue and Rust has acknowledged receipt. */
  async drain(): Promise<void> {
    if (this.closed) return
    if (this.failedError) throw this.failedError
    const id = this.flushIdCounter++
    await Promise.all(
      this.workers.map(
        (slot) =>
          new Promise<void>((resolve, reject) => {
            slot.flushResolvers.set(id, (err) => {
              if (err) reject(err)
              else resolve()
            })
            slot.worker.postMessage({ type: 'flush', id })
          })
      )
    )
    if (this.failedError) throw this.failedError
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.wakeSlotWaiters()
    for (const s of this.workers) {
      for (const fn of s.flushResolvers.values()) {
        fn(new Error('WorkerPipeTransport closed'))
      }
      s.flushResolvers.clear()
      try {
        s.worker.postMessage({ type: 'close' })
      } catch {
        // ignore
      }
      try {
        s.worker.terminate()
      } catch {
        // ignore
      }
    }
    this.workers.length = 0
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl)
      this.blobUrl = null
    }
  }
}
