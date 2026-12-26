import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRendererLoader } from '../export/lib/renderer-loader.mjs'

const W = 16
const H = 16
const PACK_W = W / 4
const PACK_H = (H * 3) / 2
const FRAME_BYTES = PACK_W * PACK_H * 4

function makeMockGl() {
  const C = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    PIXEL_PACK_BUFFER: 0x88eb,
    PIXEL_PACK_BUFFER_BINDING: 0x88eb,
    STREAM_READ: 0x88e4,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_BINDING_2D: 0x8069,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_BINDING: 0x8ca6,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    PACK_ALIGNMENT: 0x0d05,
    PACK_ROW_LENGTH: 0x0d02,
    PACK_SKIP_PIXELS: 0x0d03,
    PACK_SKIP_ROWS: 0x0d04,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    ACTIVE_TEXTURE: 0x84e0,
    VIEWPORT: 0x0ba2,
    CURRENT_PROGRAM: 0x8b8d,
    VERTEX_ARRAY_BINDING: 0x809d,
    ARRAY_BUFFER_BINDING: 0x8894,
    SCISSOR_TEST: 0x0c11,
    BLEND: 0x0be2,
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    COLOR_WRITEMASK: 0x0c23,
    TRIANGLE_STRIP: 0x0005,
    FLOAT: 0x1406,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    ALREADY_SIGNALED: 0x911a,
    CONDITION_SATISFIED: 0x911c,
    WAIT_FAILED: 0x911d
  }

  const state = {
    pboBinding: null,
    arrayBufBinding: null,
    fboBinding: null,
    programBinding: null,
    vaoBinding: null,
    activeTex: C.TEXTURE0,
    viewport: [0, 0, 64, 64],
    colorMask: [true, true, true, true],
    params: {
      [C.PACK_ALIGNMENT]: 4,
      [C.PACK_ROW_LENGTH]: 0,
      [C.PACK_SKIP_PIXELS]: 0,
      [C.PACK_SKIP_ROWS]: 0,
      [C.UNPACK_FLIP_Y_WEBGL]: 0
    },
    tex0: { name: 'external-tex' }
  }

  const buffers = new Map()
  const buffersByBufferData = []
  let syncSeq = 0
  let activePboWriteCount = 0
  const stats = {
    deleteCounts: new Map(),
    syncsCreated: [],
    readPixelsAllTight: [],
    readPixelsNonPboCount: 0
  }
  const faults = {
    drawArrays: false,
    readPixels: false,
    flush: false,
    getBufferSubData: false,
    clientWaitSync: false
  }

  const gl = {
    ...C,
    __state: state,
    __stats: stats,
    __faults: faults,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => {},
    createVertexArray: () => ({}),
    deleteVertexArray: () => {},
    createBuffer: () => {
      const b = { id: buffersByBufferData.length + 1 }
      buffersByBufferData.push(b)
      return b
    },
    deleteBuffer: () => {},
    createTexture: () => ({}),
    deleteTexture: () => {},
    createFramebuffer: () => ({}),
    deleteFramebuffer: () => {},
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    shaderSourceDummy: () => {},
    getProgramInfoLog: () => '',
    getShaderInfoLog: () => '',
    bindVertexArray(v) {
      state.vaoBinding = v
    },
    bindBuffer(target, buf) {
      if (target === C.PIXEL_PACK_BUFFER) {
        state.pboBinding = buf
        if (buf && !buffers.has(buf)) buffers.set(buf, new Uint8Array(FRAME_BYTES))
      } else if (target === C.ARRAY_BUFFER) {
        state.arrayBufBinding = buf
      }
    },
    bufferData(target, size) {
      if (target === C.PIXEL_PACK_BUFFER && state.pboBinding) {
        buffers.set(state.pboBinding, new Uint8Array(size))
      }
    },
    activeTexture(t) {
      state.activeTex = t
    },
    bindTexture(target, tex) {
      if (target === C.TEXTURE_2D) state.tex0 = tex
    },
    texParameteri: () => {},
    texImage2D: () => {},
    texSubImage2D: () => {},
    bindFramebuffer(_target, fbo) {
      state.fboBinding = fbo
    },
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => C.FRAMEBUFFER_COMPLETE,
    useProgram(p) {
      state.programBinding = p
    },
    getUniformLocation: () => ({}),
    uniform1i: () => {},
    viewport(x, y, w, h) {
      state.viewport = [x, y, w, h]
    },
    enable() {},
    disable() {},
    colorMask(...mask) {
      state.colorMask = mask
    },
    pixelStorei(param, value) {
      state.params[param] = value
    },
    getParameter(param) {
      switch (param) {
        case C.PIXEL_PACK_BUFFER_BINDING:
          return state.pboBinding
        case C.ARRAY_BUFFER_BINDING:
          return state.arrayBufBinding
        case C.FRAMEBUFFER_BINDING:
          return state.fboBinding
        case C.CURRENT_PROGRAM:
          return state.programBinding
        case C.VERTEX_ARRAY_BINDING:
          return state.vaoBinding
        case C.ACTIVE_TEXTURE:
          return state.activeTex
        case C.VIEWPORT:
          return Int32Array.from(state.viewport)
        case C.TEXTURE_BINDING_2D:
          return state.tex0
        case C.COLOR_WRITEMASK:
          return state.colorMask.slice()
        case C.SCISSOR_TEST:
        case C.BLEND:
        case C.DEPTH_TEST:
        case C.CULL_FACE:
          return Boolean(state.params[param] ?? false)
        default:
          return state.params[param] ?? 0
      }
    },
    drawArrays() {
      if (faults.drawArrays) throw new Error('mock drawArrays failure')
    },
    readPixels(_x, _y, w, h, _fmt, _type, dstOrOffset) {
      if (faults.readPixels) throw new Error('mock readPixels failure')
      const align = state.params[C.PACK_ALIGNMENT] || 1
      const rowLength = state.params[C.PACK_ROW_LENGTH] || w
      const unpadded = rowLength * 4
      const stride = Math.ceil(unpadded / align) * align
      const skipBytes =
        state.params[C.PACK_SKIP_ROWS] * stride + state.params[C.PACK_SKIP_PIXELS] * 4
      const tight =
        state.params[C.PACK_ALIGNMENT] === 4 &&
        state.params[C.PACK_ROW_LENGTH] === 0 &&
        state.params[C.PACK_SKIP_PIXELS] === 0 &&
        state.params[C.PACK_SKIP_ROWS] === 0
      stats.readPixelsAllTight.push(tight)

      const byteAt = (r, c, ch) => (r * 31 + c * 17 + ch * 53 + r * c * 3) & 0xff
      if (typeof dstOrOffset === 'number') {
        activePboWriteCount++
        const buf = buffers.get(state.pboBinding)
        if (!buf) throw new Error('readPixels into unallocated PBO')
        for (let r = 0; r < h; r++) {
          for (let c = 0; c < w; c++) {
            for (let ch = 0; ch < 4; ch++) {
              const idx = dstOrOffset + skipBytes + r * stride + c * 4 + ch
              if (idx < 0 || idx >= buf.length) {
                throw new Error(
                  `GL_INVALID_OPERATION: PBO overflow at byte ${idx} of ${buf.length}`
                )
              }
              buf[idx] = byteAt(r, c, ch)
            }
          }
        }
      } else {
        stats.readPixelsNonPboCount++
        const out = dstOrOffset
        for (let r = 0; r < h; r++) {
          for (let c = 0; c < w; c++) {
            for (let ch = 0; ch < 4; ch++) {
              const idx = skipBytes + r * stride + c * 4 + ch
              if (idx < 0 || idx >= out.length) {
                throw new Error(`GL_INVALID_OPERATION: client readPixels overflow at byte ${idx}`)
              }
              out[idx] = byteAt(r, c, ch)
            }
          }
        }
      }
    },
    fenceSync() {
      const s = { id: ++syncSeq }
      stats.syncsCreated.push(s)
      return s
    },
    flush() {
      if (faults.flush) throw new Error('mock flush failure')
    },
    clientWaitSync() {
      if (faults.clientWaitSync) throw new Error('mock clientWaitSync failure')
      return C.ALREADY_SIGNALED
    },
    deleteSync(s) {
      stats.deleteCounts.set(s, (stats.deleteCounts.get(s) || 0) + 1)
    },
    getBufferSubData(_target, srcByteOffset, dst, dstOffset = 0, length) {
      if (faults.getBufferSubData) throw new Error('mock getBufferSubData failure')
      const src = buffers.get(state.pboBinding)
      if (!src) throw new Error('no PBO bound for getBufferSubData')
      dst.set(src.subarray(srcByteOffset, srcByteOffset + length), dstOffset)
    },
    __pboWriteCount: () => activePboWriteCount
  }
  return gl
}

let ownGlToServe = null
const { GpuYuv420Converter } = createRendererLoader(new Map(), {
  OffscreenCanvas: class {
    constructor() {}
    getContext() {
      return ownGlToServe
    }
  }
}).load('managers/video-export/GpuYuv420Converter.ts')

function createOwn(width, height, ring, pixelFormat = 'yuv420p') {
  ownGlToServe = makeMockGl()
  const conv = GpuYuv420Converter.create(width, height, ring, pixelFormat)
  assert.ok(conv, 'converter creation must succeed on mock GL')
  return { conv, gl: ownGlToServe }
}

function pollutePackAndPbo(gl) {
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 1234)
  gl.pixelStorei(gl.PACK_SKIP_PIXELS, 7)
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 3)
  gl.pixelStorei(gl.PACK_ALIGNMENT, 8)
  const externalPbo = { id: 'external-dummy-pbo' }
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, externalPbo)
  return externalPbo
}

function assertFullStateRestored(gl, expectedPbo) {
  assert.equal(gl.getParameter(gl.PACK_ROW_LENGTH), 1234, 'PACK_ROW_LENGTH restored')
  assert.equal(gl.getParameter(gl.PACK_SKIP_PIXELS), 7, 'PACK_SKIP_PIXELS restored')
  assert.equal(gl.getParameter(gl.PACK_SKIP_ROWS), 3, 'PACK_SKIP_ROWS restored')
  assert.equal(gl.getParameter(gl.PACK_ALIGNMENT), 8, 'PACK_ALIGNMENT restored')
  assert.equal(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING), expectedPbo, 'PBO binding restored')
}

function assertCleanSlots(conv) {
  for (const slot of conv.pboSlots) {
    assert.equal(slot.inUse, false, 'slot.inUse must not remain stuck true')
    assert.equal(slot.sync, null, 'slot.sync must be released')
  }
  assert.equal(conv.pendingSlots.length, 0, 'pendingSlots must not retain failed frames')
}

async function collectSharedTextureRun(conv, count = 5) {
  const frames = []
  const tex = { name: 'src-tex' }
  for (let i = 0; i < count; i++) {
    const res = await conv.enqueueTextureAsync(tex)
    if (res) frames.push(Array.from(res))
  }
  for (const res of await conv.drainAllAsync()) frames.push(Array.from(res))
  return frames
}

test('GpuYuv420Converter shared enqueueTextureAsync restores polluted PACK_* and external PBO with identical pixels', async () => {
  const baselineConv = GpuYuv420Converter.createShared(makeMockGl(), W, H, 2, 'yuv420p')
  const baseline = await collectSharedTextureRun(baselineConv)
  assert.equal(baseline.length, 5)
  baselineConv.dispose()

  const gl = makeMockGl()
  const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
  const externalPbo = pollutePackAndPbo(gl)
  const frames = []
  const tex = { name: 'src-tex' }
  for (let i = 0; i < 5; i++) {
    const res = await conv.enqueueTextureAsync(tex)
    if (res) frames.push(Array.from(res))
    assertFullStateRestored(gl, externalPbo)
  }
  for (const res of await conv.drainAllAsync()) frames.push(Array.from(res))
  assertFullStateRestored(gl, externalPbo)
  assert.deepEqual(frames, baseline, 'read pixels must match unpolluted baseline exactly')
  assert.ok(
    gl.__stats.readPixelsAllTight.every(Boolean),
    'every readPixels ran under tight PACK_* params'
  )
  conv.dispose()
})

test('GpuYuv420Converter zero-PBO direct read branches restore PACK_* and external PBO with baseline pixels', async () => {
  const baseSharedGl = makeMockGl()
  const baseShared = GpuYuv420Converter.createShared(baseSharedGl, W, H, 0, 'yuv420p')
  const baseTexOut = Array.from(await baseShared.enqueueTextureAsync({ name: 'src-tex' }))
  baseShared.dispose()

  const gl = makeMockGl()
  const conv = GpuYuv420Converter.createShared(gl, W, H, 0, 'yuv420p')
  const externalPbo = pollutePackAndPbo(gl)
  const out = await conv.enqueueTextureAsync({ name: 'src-tex' })
  assert.deepEqual(Array.from(out), baseTexOut)
  assertFullStateRestored(gl, externalPbo)
  assert.ok(gl.__stats.readPixelsAllTight.every(Boolean))
  conv.dispose()

  // Non-shared zero-PBO enqueueAsync -> convertSync path with external PBO + polluted PACK_*.
  const { conv: ownBase, gl: ownBaseGl } = createOwn(W, H, 0)
  const ownBaseline = Array.from(await ownBase.enqueueAsync({ width: W, height: H }))
  ownBase.dispose()
  assert.equal(ownBaseGl.__stats.readPixelsNonPboCount > 0, true)

  const { conv: ownConv, gl: ownGl } = createOwn(W, H, 0)
  const ownExternalPbo = pollutePackAndPbo(ownGl)
  const ownOut = await ownConv.enqueueAsync({ width: W, height: H })
  assert.deepEqual(Array.from(ownOut), ownBaseline)
  assertFullStateRestored(ownGl, ownExternalPbo)
  assert.ok(ownGl.__stats.readPixelsAllTight.every(Boolean))
  ownConv.dispose()
})

test('GpuYuv420Converter non-shared enqueueAsync PBO ring restores polluted PACK_* and external PBO with baseline pixels', async () => {
  const { conv: baseConv } = createOwn(W, H, 2)
  const baseline = []
  for (let i = 0; i < 5; i++) {
    const r = await baseConv.enqueueAsync({ width: W, height: H })
    if (r) baseline.push(Array.from(r))
  }
  for (const r of await baseConv.drainAllAsync()) baseline.push(Array.from(r))
  baseConv.dispose()
  assert.equal(baseline.length, 5)

  const { conv, gl } = createOwn(W, H, 2)
  const externalPbo = pollutePackAndPbo(gl)
  const frames = []
  for (let i = 0; i < 5; i++) {
    const r = await conv.enqueueAsync({ width: W, height: H })
    if (r) frames.push(Array.from(r))
    assertFullStateRestored(gl, externalPbo)
  }
  for (const r of await conv.drainAllAsync()) frames.push(Array.from(r))
  assertFullStateRestored(gl, externalPbo)
  assert.deepEqual(frames, baseline)
  conv.dispose()
})

test('GpuYuv420Converter draw/readPixels/flush exceptions run finally, restore GL state and clean uncommitted fences once', async () => {
  // drawArrays failure on enqueueTextureAsync
  {
    const gl = makeMockGl()
    const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
    const externalPbo = pollutePackAndPbo(gl)
    gl.__faults.drawArrays = true
    await assert.rejects(conv.enqueueTextureAsync({ name: 'tex' }), /drawArrays failure/)
    assertFullStateRestored(gl, externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.syncsCreated.length, 0)
    conv.dispose()
  }
  // readPixels failure on enqueueTextureAsync
  {
    const gl = makeMockGl()
    const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
    const externalPbo = pollutePackAndPbo(gl)
    gl.__faults.readPixels = true
    await assert.rejects(conv.enqueueTextureAsync({ name: 'tex' }), /readPixels failure/)
    assertFullStateRestored(gl, externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.syncsCreated.length, 0)
    conv.dispose()
  }
  // flush failure AFTER fenceSync created on enqueueTextureAsync: fence must be deleteSync'd exactly once
  {
    const gl = makeMockGl()
    const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
    const externalPbo = pollutePackAndPbo(gl)
    gl.__faults.flush = true
    await assert.rejects(conv.enqueueTextureAsync({ name: 'tex' }), /flush failure/)
    assertFullStateRestored(gl, externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.syncsCreated.length, 1)
    assert.equal(
      gl.__stats.deleteCounts.get(gl.__stats.syncsCreated[0]),
      1,
      'uncommitted fence deleted once'
    )
    conv.dispose()
  }
  // non-shared enqueueAsync draw failure restores polluted PACK_* and external PBO
  {
    const { conv, gl } = createOwn(W, H, 2)
    const externalPbo = pollutePackAndPbo(gl)
    gl.__faults.drawArrays = true
    await assert.rejects(conv.enqueueAsync({ width: W, height: H }), /drawArrays failure/)
    assertFullStateRestored(gl, externalPbo)
    assertCleanSlots(conv)
    conv.dispose()
  }
  // non-shared enqueueAsync flush failure cleans fence and restores state
  {
    const { conv, gl } = createOwn(W, H, 2)
    const externalPbo = pollutePackAndPbo(gl)
    gl.__faults.flush = true
    await assert.rejects(conv.enqueueAsync({ width: W, height: H }), /flush failure/)
    assertFullStateRestored(gl, externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.deleteCounts.get(gl.__stats.syncsCreated[0]), 1)
    conv.dispose()
  }
})

test('readSlot failures restore previous external PBO binding (not null), release slot and delete fence once', async () => {
  // getBufferSubData throws
  {
    const gl = makeMockGl()
    const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
    await conv.enqueueTextureAsync({ name: 'tex' }) // fills slot 0
    const fence = conv.pboSlots[0].sync
    assert.ok(fence)
    const externalPbo = { id: 'external-pbo-set-between-enqueue-and-read' }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, externalPbo)
    gl.__faults.getBufferSubData = true
    await assert.rejects(conv.drainAllAsync(), /getBufferSubData failure/)
    assert.equal(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING), externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.deleteCounts.get(fence), 1)
    conv.dispose()
  }
  // clientWaitSync throws inside waitSync
  {
    const gl = makeMockGl()
    const conv = GpuYuv420Converter.createShared(gl, W, H, 2, 'yuv420p')
    await conv.enqueueTextureAsync({ name: 'tex' })
    const fence = conv.pboSlots[0].sync
    const externalPbo = { id: 'external-pbo-before-read-2' }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, externalPbo)
    gl.__faults.clientWaitSync = true
    await assert.rejects(conv.drainAllAsync(), /clientWaitSync failure/)
    assert.equal(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING), externalPbo)
    assertCleanSlots(conv)
    assert.equal(gl.__stats.deleteCounts.get(fence), 1)
    conv.dispose()
  }
})
