const nativeSetTimeout: typeof setTimeout = globalThis.setTimeout.bind(globalThis)

const fastYield: () => Promise<void> = (() => {
  if (typeof MessageChannel !== 'undefined') {
    const ch = new MessageChannel()
    const waiters: Array<() => void> = []
    ch.port1.onmessage = () => {
      waiters.shift()?.()
    }
    return () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve)
        ch.port2.postMessage(null)
      })
  }
  return () => new Promise<void>((resolve) => nativeSetTimeout(resolve, 0))
})()

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const FRAGMENT_SHADER_COMMON = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uTex;
uniform int uWidth;
uniform int uHeight;
uniform int uFlipY;

out vec4 fragColor;

float mapV(float v) {
  return uFlipY != 0 ? (1.0 - v) : v;
}

vec3 sampleChromaAvg(int cx, int cy, vec2 invSize) {
  // srcTexture 使用 GL_LINEAR，在 2x2 像素块几何中心单次采样等价于 4 点盒式平均，减少 75% 色度纹理带宽。
  float v = mapV((float(cy * 2) + 1.0) * invSize.y);
  vec2 uv = vec2((float(cx * 2) + 1.0) * invSize.x, v);
  return texture(uTex, uv).rgb;
}

float calcY(vec3 c) {
  return (16.0 + 219.0 * clamp(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0)) / 255.0;
}

float calcU(vec3 c) {
  return (128.0 + 224.0 * clamp(dot(c, vec3(-0.11457210605734, -0.38542789394266, 0.5)), -0.5, 0.5)) / 255.0;
}

float calcV(vec3 c) {
  return (128.0 + 224.0 * clamp(dot(c, vec3(0.5, -0.45415290830582, -0.04584709169418)), -0.5, 0.5)) / 255.0;
}
`

const FRAGMENT_SHADER_SRC = `${FRAGMENT_SHADER_COMMON}
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int ix = fc.x;
  int iy = fc.y;
  vec2 invSize = vec2(1.0 / float(uWidth), 1.0 / float(uHeight));
  int bIdx0 = ix * 4;

  if (iy < uHeight) {
    float v = mapV((float(iy) + 0.5) * invSize.y);
    fragColor = vec4(
      calcY(texture(uTex, vec2((float(bIdx0) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 1) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 2) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 3) + 0.5) * invSize.x, v)).rgb)
    );
    return;
  }

  int uRows = uHeight >> 2;
  int halfW = uWidth >> 1;
  bool isU = iy < uHeight + uRows;
  int relY = isU ? (iy - uHeight) : (iy - uHeight - uRows);
  int base = relY * uWidth + bIdx0;
  int cy0 = base / halfW;
  int cx0 = base - cy0 * halfW;

  vec3 c0 = sampleChromaAvg(cx0, cy0, invSize);
  int cx1 = cx0 + 1;
  int cy1 = cy0;
  if (cx1 >= halfW) { cx1 = 0; cy1 += 1; }
  vec3 c1 = sampleChromaAvg(cx1, cy1, invSize);
  int cx2 = cx1 + 1;
  int cy2 = cy1;
  if (cx2 >= halfW) { cx2 = 0; cy2 += 1; }
  vec3 c2 = sampleChromaAvg(cx2, cy2, invSize);
  int cx3 = cx2 + 1;
  int cy3 = cy2;
  if (cx3 >= halfW) { cx3 = 0; cy3 += 1; }
  vec3 c3 = sampleChromaAvg(cx3, cy3, invSize);

  if (isU) {
    fragColor = vec4(calcU(c0), calcU(c1), calcU(c2), calcU(c3));
  } else {
    fragColor = vec4(calcV(c0), calcV(c1), calcV(c2), calcV(c3));
  }
}
`

const FRAGMENT_SHADER_NV12_SRC = `${FRAGMENT_SHADER_COMMON}
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int ix = fc.x;
  int iy = fc.y;
  vec2 invSize = vec2(1.0 / float(uWidth), 1.0 / float(uHeight));
  int bIdx0 = ix * 4;

  if (iy < uHeight) {
    float v = mapV((float(iy) + 0.5) * invSize.y);
    fragColor = vec4(
      calcY(texture(uTex, vec2((float(bIdx0) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 1) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 2) + 0.5) * invSize.x, v)).rgb),
      calcY(texture(uTex, vec2((float(bIdx0 + 3) + 0.5) * invSize.x, v)).rgb)
    );
    return;
  }

  int cy = iy - uHeight;
  int cx0 = ix * 2;
  vec3 c0 = sampleChromaAvg(cx0, cy, invSize);
  vec3 c1 = sampleChromaAvg(cx0 + 1, cy, invSize);
  fragColor = vec4(calcU(c0), calcV(c0), calcU(c1), calcV(c1));
}
`

export type GpuYuvPixelFormat = 'yuv420p' | 'nv12'

interface PboSlot {
  buffer: WebGLBuffer
  sync: WebGLSync | null
  inUse: boolean
}

function getSourceDimensions(source: TexImageSource): { width: number; height: number } | null {
  const s = source as {
    videoWidth?: number
    videoHeight?: number
    naturalWidth?: number
    naturalHeight?: number
    codedWidth?: number
    codedHeight?: number
    displayWidth?: number
    displayHeight?: number
    width?: number
    height?: number
  }
  const width = s.videoWidth ?? s.naturalWidth ?? s.codedWidth ?? s.displayWidth ?? s.width
  const height = s.videoHeight ?? s.naturalHeight ?? s.codedHeight ?? s.displayHeight ?? s.height
  if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
    return { width, height }
  }
  return null
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

/**
 * Offscreen WebGL2 GPU pass that scales (via bilinear sampling) and packs any canvas
 * source directly into BT.709 limited-range `yuv420p` (`I420`, 1.5 bytes/pixel).
 */
export class GpuYuv420Converter {
  public readonly width: number
  public readonly height: number
  public readonly frameByteLength: number
  public readonly pixelFormat: GpuYuvPixelFormat
  public readonly isSharedContext: boolean
  private readonly packW: number
  private readonly packH: number

  private readonly gl: WebGL2RenderingContext
  private readonly program: WebGLProgram
  private readonly uFlipYLoc: WebGLUniformLocation | null
  private readonly vao: WebGLVertexArrayObject
  private readonly vbo: WebGLBuffer
  private readonly srcTexture: WebGLTexture | null
  private readonly fboTexture: WebGLTexture
  private readonly fbo: WebGLFramebuffer

  private readonly pboSlots: PboSlot[] = []
  private readonly syncOutputBuffer: Uint8Array
  private srcTexWidth = 0
  private srcTexHeight = 0
  private pboCursor = 0
  private pendingSlots: number[] = []
  private lastFlipY = -1
  private disposed = false

  static isSupportedDimensions(width: number, height: number): boolean {
    return width > 0 && height > 0 && width % 4 === 0 && height % 4 === 0
  }

  static create(
    width: number,
    height: number,
    pboRingSize = 2,
    pixelFormat: GpuYuvPixelFormat = 'yuv420p'
  ): GpuYuv420Converter | null {
    if (!GpuYuv420Converter.isSupportedDimensions(width, height)) return null
    try {
      const surface =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(1, 1)
          : typeof document !== 'undefined' && typeof document.createElement === 'function'
            ? Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
            : null
      if (!surface) return null
      const gl = surface.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      }) as WebGL2RenderingContext | null
      if (!gl) return null
      return GpuYuv420Converter.createWithContext(
        gl,
        width,
        height,
        pboRingSize,
        pixelFormat,
        false
      )
    } catch {
      return null
    }
  }

  /**
   * Reuses an existing WebGL2 context (e.g. PixiJS's renderer context) so rendered
   * RenderTexture frames convert straight to YUV420p/NV12 with ZERO cross-context
   * `texSubImage2D(canvas)` copy or implicit cross-context sync.
   */
  static createShared(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    pboRingSize = 4,
    pixelFormat: GpuYuvPixelFormat = 'yuv420p'
  ): GpuYuv420Converter | null {
    if (!GpuYuv420Converter.isSupportedDimensions(width, height)) return null
    if (!gl || typeof gl.createVertexArray !== 'function') return null
    return GpuYuv420Converter.createWithContext(gl, width, height, pboRingSize, pixelFormat, true)
  }

  private static createWithContext(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    pboRingSize: number,
    pixelFormat: GpuYuvPixelFormat,
    shared: boolean
  ): GpuYuv420Converter | null {
    try {
      if (!gl || typeof gl.fenceSync !== 'function' || typeof gl.getBufferSubData !== 'function') {
        return null
      }
      const saved = shared ? GpuYuv420Converter.captureGlState(gl) : null

      const fsSrc = pixelFormat === 'nv12' ? FRAGMENT_SHADER_NV12_SRC : FRAGMENT_SHADER_SRC
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC)
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
      if (!vs || !fs) {
        if (vs) gl.deleteShader(vs)
        if (fs) gl.deleteShader(fs)
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        return null
      }
      const program = gl.createProgram()
      if (!program) {
        gl.deleteShader(vs)
        gl.deleteShader(fs)
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        return null
      }
      gl.attachShader(program, vs)
      gl.attachShader(program, fs)
      gl.linkProgram(program)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program)
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        return null
      }

      const vao = gl.createVertexArray()
      const vbo = gl.createBuffer()
      const srcTexture = shared ? null : gl.createTexture()
      const fboTexture = gl.createTexture()
      const fbo = gl.createFramebuffer()
      if (!vao || !vbo || (!shared && !srcTexture) || !fboTexture || !fbo) {
        if (vao) gl.deleteVertexArray(vao)
        if (vbo) gl.deleteBuffer(vbo)
        if (srcTexture) gl.deleteTexture(srcTexture)
        if (fboTexture) gl.deleteTexture(fboTexture)
        if (fbo) gl.deleteFramebuffer(fbo)
        gl.deleteProgram(program)
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        return null
      }

      const packW = width / 4
      const packH = (height * 3) / 2
      const frameByteLength = packW * packH * 4

      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
      const posLoc = gl.getAttribLocation(program, 'aPos')
      gl.enableVertexAttribArray(posLoc)
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
      gl.bindVertexArray(null)

      gl.activeTexture(gl.TEXTURE0)
      if (srcTexture) {
        gl.bindTexture(gl.TEXTURE_2D, srcTexture)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      }

      gl.bindTexture(gl.TEXTURE_2D, fboTexture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, packW, packH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTexture, 0)
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteVertexArray(vao)
        gl.deleteBuffer(vbo)
        if (srcTexture) gl.deleteTexture(srcTexture)
        gl.deleteTexture(fboTexture)
        gl.deleteFramebuffer(fbo)
        gl.deleteProgram(program)
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        return null
      }

      gl.useProgram(program)
      gl.uniform1i(gl.getUniformLocation(program, 'uTex'), 0)
      gl.uniform1i(gl.getUniformLocation(program, 'uWidth'), width)
      gl.uniform1i(gl.getUniformLocation(program, 'uHeight'), height)
      const uFlipYLoc = gl.getUniformLocation(program, 'uFlipY')
      if (uFlipYLoc) gl.uniform1i(uFlipYLoc, 0)
      gl.useProgram(null)

      const pboSlots: PboSlot[] = []
      const ringCount = Math.max(0, pboRingSize)
      for (let i = 0; i < ringCount; i++) {
        const buffer = gl.createBuffer()
        if (!buffer) break
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
        gl.bufferData(gl.PIXEL_PACK_BUFFER, frameByteLength, gl.STREAM_READ)
        pboSlots.push({ buffer, sync: null, inUse: false })
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      if (saved) GpuYuv420Converter.restoreGlState(gl, saved)

      return new GpuYuv420Converter(
        width,
        height,
        packW,
        packH,
        frameByteLength,
        pixelFormat,
        shared,
        gl,
        program,
        uFlipYLoc,
        vao,
        vbo,
        srcTexture,
        fboTexture,
        fbo,
        pboSlots
      )
    } catch {
      return null
    }
  }

  private static captureGlState(gl: WebGL2RenderingContext): {
    activeTex: number
    tex0: WebGLTexture | null
    fbo: WebGLFramebuffer | null
    viewport: Int32Array
    program: WebGLProgram | null
    vao: WebGLVertexArrayObject | null
    arrayBuf: WebGLBuffer | null
    pbo: WebGLBuffer | null
    packAlign: number
    packRowLength: number
    packSkipPixels: number
    packSkipRows: number
    scissor: boolean
    blend: boolean
    depth: boolean
    cull: boolean
    colorMask: boolean[]
    flipY: boolean
  } {
    const activeTex = gl.getParameter(gl.ACTIVE_TEXTURE) as number
    gl.activeTexture(gl.TEXTURE0)
    const tex0 = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null
    gl.activeTexture(activeTex)
    return {
      activeTex,
      tex0,
      fbo: gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      viewport: gl.getParameter(gl.VIEWPORT) as Int32Array,
      program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
      arrayBuf: gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null,
      pbo: gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null,
      packAlign: gl.getParameter(gl.PACK_ALIGNMENT) as number,
      packRowLength: gl.getParameter(gl.PACK_ROW_LENGTH) as number,
      packSkipPixels: gl.getParameter(gl.PACK_SKIP_PIXELS) as number,
      packSkipRows: gl.getParameter(gl.PACK_SKIP_ROWS) as number,
      scissor: Boolean(gl.getParameter(gl.SCISSOR_TEST)),
      blend: Boolean(gl.getParameter(gl.BLEND)),
      depth: Boolean(gl.getParameter(gl.DEPTH_TEST)),
      cull: Boolean(gl.getParameter(gl.CULL_FACE)),
      colorMask: gl.getParameter(gl.COLOR_WRITEMASK) as boolean[],
      flipY: Boolean(gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL))
    }
  }

  private static restoreGlState(
    gl: WebGL2RenderingContext,
    s: ReturnType<typeof GpuYuv420Converter.captureGlState>
  ): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo)
    gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3])
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, s.tex0)
    gl.activeTexture(s.activeTex)
    gl.useProgram(s.program)
    gl.bindVertexArray(s.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuf)
    GpuYuv420Converter.restorePackReadbackState(gl, s)
    if (s.scissor) gl.enable(gl.SCISSOR_TEST)
    else gl.disable(gl.SCISSOR_TEST)
    if (s.blend) gl.enable(gl.BLEND)
    else gl.disable(gl.BLEND)
    if (s.depth) gl.enable(gl.DEPTH_TEST)
    else gl.disable(gl.DEPTH_TEST)
    if (s.cull) gl.enable(gl.CULL_FACE)
    else gl.disable(gl.CULL_FACE)
    gl.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3])
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, s.flipY ? 1 : 0)
  }

  private static setTightPackParams(gl: WebGL2RenderingContext): void {
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
    gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0)
    gl.pixelStorei(gl.PACK_SKIP_ROWS, 0)
  }

  private static capturePackReadbackState(gl: WebGL2RenderingContext): {
    pbo: WebGLBuffer | null
    packAlign: number
    packRowLength: number
    packSkipPixels: number
    packSkipRows: number
  } {
    return {
      pbo: gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null,
      packAlign: gl.getParameter(gl.PACK_ALIGNMENT) as number,
      packRowLength: gl.getParameter(gl.PACK_ROW_LENGTH) as number,
      packSkipPixels: gl.getParameter(gl.PACK_SKIP_PIXELS) as number,
      packSkipRows: gl.getParameter(gl.PACK_SKIP_ROWS) as number
    }
  }

  private static restorePackReadbackState(
    gl: WebGL2RenderingContext,
    s: {
      pbo: WebGLBuffer | null
      packAlign: number
      packRowLength: number
      packSkipPixels: number
      packSkipRows: number
    }
  ): void {
    // pixelStorei params do not depend on PBO binding; restore them first then restore caller's PBO binding.
    gl.pixelStorei(gl.PACK_ALIGNMENT, s.packAlign)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, s.packRowLength)
    gl.pixelStorei(gl.PACK_SKIP_PIXELS, s.packSkipPixels)
    gl.pixelStorei(gl.PACK_SKIP_ROWS, s.packSkipRows)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.pbo)
  }

  private constructor(
    width: number,
    height: number,
    packW: number,
    packH: number,
    frameByteLength: number,
    pixelFormat: GpuYuvPixelFormat,
    isSharedContext: boolean,
    gl: WebGL2RenderingContext,
    program: WebGLProgram,
    uFlipYLoc: WebGLUniformLocation | null,
    vao: WebGLVertexArrayObject,
    vbo: WebGLBuffer,
    srcTexture: WebGLTexture | null,
    fboTexture: WebGLTexture,
    fbo: WebGLFramebuffer,
    pboSlots: PboSlot[]
  ) {
    this.width = width
    this.height = height
    this.packW = packW
    this.packH = packH
    this.frameByteLength = frameByteLength
    this.pixelFormat = pixelFormat
    this.isSharedContext = isSharedContext
    this.gl = gl
    this.program = program
    this.uFlipYLoc = uFlipYLoc
    this.vao = vao
    this.vbo = vbo
    this.srcTexture = srcTexture
    this.fboTexture = fboTexture
    this.fbo = fbo
    this.pboSlots = pboSlots
    this.syncOutputBuffer = new Uint8Array(frameByteLength)
  }

  private drawPackQuad(sourceTex: WebGLTexture, flipY: boolean): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.viewport(0, 0, this.packW, this.packH)
    if (this.isSharedContext) {
      gl.disable(gl.SCISSOR_TEST)
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.CULL_FACE)
      gl.colorMask(true, true, true, true)
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, sourceTex)
    gl.useProgram(this.program)
    const flipInt = flipY ? 1 : 0
    if (this.uFlipYLoc && this.lastFlipY !== flipInt) {
      gl.uniform1i(this.uFlipYLoc, flipInt)
      this.lastFlipY = flipInt
    }
    gl.bindVertexArray(this.vao)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.bindVertexArray(null)
  }

  private renderToFbo(source: TexImageSource): void {
    if (!this.srcTexture) {
      throw new Error('Shared-context GpuYuv420Converter requires enqueueTextureAsync()')
    }
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.srcTexture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
    const dims = getSourceDimensions(source)
    if (
      dims &&
      dims.width === this.srcTexWidth &&
      dims.height === this.srcTexHeight &&
      typeof gl.texSubImage2D === 'function'
    ) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
      this.srcTexWidth = dims ? dims.width : 0
      this.srcTexHeight = dims ? dims.height : 0
    }
    this.drawPackQuad(this.srcTexture, false)
  }

  /** Synchronously converts and returns a reusable BT.709 I420 byte buffer. */
  public convertSync(source: TexImageSource): Uint8Array {
    if (this.disposed) throw new Error('GpuYuv420Converter disposed')
    const gl = this.gl
    const packState = GpuYuv420Converter.capturePackReadbackState(gl)
    try {
      this.renderToFbo(source)
      GpuYuv420Converter.setTightPackParams(gl)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      gl.readPixels(0, 0, this.packW, this.packH, gl.RGBA, gl.UNSIGNED_BYTE, this.syncOutputBuffer)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      return this.syncOutputBuffer
    } finally {
      GpuYuv420Converter.restorePackReadbackState(gl, packState)
    }
  }

  private async waitSync(sync: WebGLSync): Promise<void> {
    const gl = this.gl
    for (let guard = 0; guard < 1000 && !this.disposed; guard++) {
      const res = gl.clientWaitSync(sync, 0, 0)
      if (res === gl.ALREADY_SIGNALED || res === gl.CONDITION_SATISFIED) {
        return
      }
      if (res === gl.WAIT_FAILED) {
        this.warnSyncIssue('clientWaitSync returned WAIT_FAILED; proceeding with PBO readback')
        return
      }
      if (guard < 64) {
        await fastYield()
      } else {
        await new Promise<void>((resolve) => nativeSetTimeout(resolve, 0))
      }
    }
    if (!this.disposed) {
      this.warnSyncIssue('waitSync timed out after 1000 yields; proceeding with PBO readback')
    }
  }

  private lastSyncWarnAtMs = -Infinity

  private warnSyncIssue(reason: string): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now - this.lastSyncWarnAtMs < 5000) return
    this.lastSyncWarnAtMs = now
    console.warn(`[GpuYuv420Converter] ${reason}`)
  }

  private async readSlot(slotIndex: number, target?: Uint8Array): Promise<Uint8Array> {
    const slot = this.pboSlots[slotIndex]
    if (!slot || !slot.inUse) {
      throw new Error('PBO slot is empty')
    }
    const gl = this.gl
    const prevPbo = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null
    try {
      if (slot.sync) {
        await this.waitSync(slot.sync)
        gl.deleteSync(slot.sync)
        slot.sync = null
      }
      // getBufferSubData 不依赖 PACK_* 参数，只需绑定本槽 PBO；读后在 finally 恢复原 PBO 绑定。
      const out = target ?? new Uint8Array(this.frameByteLength)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer)
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out, 0, this.frameByteLength)
      return out
    } finally {
      // 异常或正常完成都清理本槽 fence 与 inUse，绝不滞留已占用的槽位。
      if (slot.sync) {
        try {
          gl.deleteSync(slot.sync)
        } catch {
          // ignore cleanup error
        }
        slot.sync = null
      }
      slot.inUse = false
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPbo)
    }
  }

  /**
   * Same-context zero-copy fast path: renders directly from a PixiJS/WebGL2 `WebGLTexture`
   * into the YUV420p/NV12 FBO + PBO ring, restoring all modified GL state immediately.
   */
  public async enqueueTextureAsync(
    sourceTex: WebGLTexture,
    reuseBuffer?: Uint8Array,
    flipY = false
  ): Promise<Uint8Array | null> {
    if (this.disposed) return null
    const gl = this.gl
    if (this.pboSlots.length === 0) {
      const out =
        reuseBuffer && reuseBuffer.byteLength === this.frameByteLength
          ? reuseBuffer
          : new Uint8Array(this.frameByteLength)
      const saved = this.isSharedContext ? GpuYuv420Converter.captureGlState(gl) : null
      const packState = saved ?? GpuYuv420Converter.capturePackReadbackState(gl)
      try {
        this.drawPackQuad(sourceTex, flipY)
        GpuYuv420Converter.setTightPackParams(gl)
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
        gl.readPixels(0, 0, this.packW, this.packH, gl.RGBA, gl.UNSIGNED_BYTE, out)
        return out
      } finally {
        if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
        else GpuYuv420Converter.restorePackReadbackState(gl, packState)
      }
    }

    const slotIdx = this.pboCursor
    this.pboCursor = (this.pboCursor + 1) % this.pboSlots.length
    const slot = this.pboSlots[slotIdx]

    const saved = this.isSharedContext ? GpuYuv420Converter.captureGlState(gl) : null
    const packState = saved ?? GpuYuv420Converter.capturePackReadbackState(gl)
    let committed = false
    try {
      this.drawPackQuad(sourceTex, flipY)
      GpuYuv420Converter.setTightPackParams(gl)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer)
      gl.readPixels(0, 0, this.packW, this.packH, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      slot.inUse = true
      gl.flush()
      committed = true
    } finally {
      if (!committed) {
        if (slot.sync) {
          try {
            gl.deleteSync(slot.sync)
          } catch {
            // ignore cleanup error
          }
          slot.sync = null
        }
        slot.inUse = false
      }
      if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
      else GpuYuv420Converter.restorePackReadbackState(gl, packState)
    }
    this.pendingSlots.push(slotIdx)

    if (this.pendingSlots.length >= this.pboSlots.length) {
      const oldestSlot = this.pendingSlots.shift()!
      return await this.readSlot(oldestSlot, reuseBuffer)
    }
    return null
  }

  /**
   * 下一次 `enqueueAsync()` 是否会产出已完成帧并写入 `reuseBuffer`。
   * PBO 环预热阶段（前 `pboRingSize - 1` 帧）返回 `false`，调用方可跳过缓冲池借出/分配，
   * 既避免预热空转消耗池内 3.11 MB 缓冲，也绝不干扰自定义/测试转换器对 `reuseBuffer` 的持有语义。
   */
  public get willYieldOnNextEnqueue(): boolean {
    if (this.disposed) return false
    return this.pboSlots.length === 0 || this.pendingSlots.length + 1 >= this.pboSlots.length
  }

  /**
   * Starts an asynchronous PBO readback for `source`; if the PBO ring is full,
   * completes and returns the oldest queued frame first.
   */
  public async enqueueAsync(
    source: TexImageSource,
    reuseBuffer?: Uint8Array
  ): Promise<Uint8Array | null> {
    if (this.disposed) return null
    if (this.pboSlots.length === 0) {
      const syncBytes = this.convertSync(source)
      if (reuseBuffer && reuseBuffer.byteLength === this.frameByteLength) {
        reuseBuffer.set(syncBytes)
        return reuseBuffer
      }
      return syncBytes.slice()
    }

    const slotIdx = this.pboCursor
    this.pboCursor = (this.pboCursor + 1) % this.pboSlots.length
    const slot = this.pboSlots[slotIdx]
    const gl = this.gl

    // Issue GPU YUV shader + PBO DMA + flush FIRST so frame N executes on GPU in parallel
    // while CPU harvests the oldest already-completed PBO slot (true GPU/CPU overlap).
    const saved = this.isSharedContext ? GpuYuv420Converter.captureGlState(gl) : null
    const packState = saved ?? GpuYuv420Converter.capturePackReadbackState(gl)
    let committed = false
    try {
      this.renderToFbo(source)
      GpuYuv420Converter.setTightPackParams(gl)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer)
      gl.readPixels(0, 0, this.packW, this.packH, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      slot.inUse = true
      gl.flush()
      committed = true
    } finally {
      if (!committed) {
        if (slot.sync) {
          try {
            gl.deleteSync(slot.sync)
          } catch {
            // ignore cleanup error
          }
          slot.sync = null
        }
        slot.inUse = false
      }
      if (saved) GpuYuv420Converter.restoreGlState(gl, saved)
      else GpuYuv420Converter.restorePackReadbackState(gl, packState)
    }
    this.pendingSlots.push(slotIdx)

    if (this.pendingSlots.length >= this.pboSlots.length) {
      const oldestSlot = this.pendingSlots.shift()!
      return await this.readSlot(oldestSlot, reuseBuffer)
    }

    return null
  }

  public async drainAllAsync(acquireBuffer?: () => Uint8Array): Promise<Uint8Array[]> {
    const out: Uint8Array[] = []
    while (this.pendingSlots.length > 0 && !this.disposed) {
      const slotIdx = this.pendingSlots.shift()!
      const buf = acquireBuffer ? acquireBuffer() : undefined
      out.push(await this.readSlot(slotIdx, buf))
    }
    return out
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const gl = this.gl
    for (const slot of this.pboSlots) {
      if (slot.sync) gl.deleteSync(slot.sync)
      gl.deleteBuffer(slot.buffer)
    }
    this.pboSlots.length = 0
    this.pendingSlots.length = 0
    gl.deleteFramebuffer(this.fbo)
    gl.deleteTexture(this.fboTexture)
    if (this.srcTexture) gl.deleteTexture(this.srcTexture)
    gl.deleteBuffer(this.vbo)
    gl.deleteVertexArray(this.vao)
    gl.deleteProgram(this.program)
  }
}
