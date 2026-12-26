import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EmbedCacheIndexFile, RagDomain, Sq8IndexHeader, Sq8VectorMatrix } from './types'

const PJSK_MAGIC = 'PJSK'
const PJSK_VERSION = 1
const QUANT_SQ8_SYM = 2
const HEADER_BYTES = 16
export const SQ8_CACHE_TRAILER_MAGIC = 'SPJ2'
const SQ8_CACHE_TRAILER_VERSION = 2
let tmpWriteCounter = 0
const sharedSleepArray = new Int32Array(new SharedArrayBuffer(4))

interface Sq8CacheTrailerJson {
  version: number
  model: string
  dims: number
  domain: string
  hashes: string[]
  checksum: string
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(sharedSleepArray, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      // busy-wait fallback only if Atomics.wait is unavailable
    }
  }
}

function isRetriableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function makeTmpPath(targetPath: string): string {
  tmpWriteCounter = (tmpWriteCounter + 1) % 1_000_000
  const rand = crypto.randomBytes(6).toString('hex')
  return `${targetPath}.${process.pid}.${Date.now()}.${tmpWriteCounter}.${rand}.tmp`
}

function renameSyncWithRetry(tmpPath: string, targetPath: string): void {
  const maxAttempts = 8
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath)
      return
    } catch (err) {
      if (attempt === maxAttempts - 1 || !isRetriableFsError(err)) throw err
      sleepSyncMs(10 * (attempt + 1))
    }
  }
}

function removeFileWithRetry(filePath: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(filePath, { force: true })
      return
    } catch (err) {
      if (attempt === 4 || !isRetriableFsError(err)) return
      sleepSyncMs(10 * (attempt + 1))
    }
  }
}

function writeBufferAtomic(targetPath: string, buf: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = makeTmpPath(targetPath)
  try {
    fs.writeFileSync(tmpPath, buf)
    renameSyncWithRetry(tmpPath, targetPath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // ignore tmp cleanup failure
    }
    throw err
  }
}

function computeBaseSq8ByteLength(buf: Buffer): number | null {
  if (buf.byteLength < HEADER_BYTES) return null
  const count = buf.readUInt32LE(8)
  const dims = buf.readUInt32LE(12)
  return HEADER_BYTES + count * 4 + count * dims
}

function computeTrailerChecksum(
  model: string,
  dims: number,
  domain: string,
  hashes: string[]
): string {
  return crypto
    .createHash('sha256')
    .update(`${model}\0${dims}\0${domain}\0${hashes.join('\n')}`, 'utf8')
    .digest('hex')
}

function encodeTrailer(payload: Sq8CacheTrailerJson): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const trailer = Buffer.alloc(8 + jsonBytes.length)
  trailer.write(SQ8_CACHE_TRAILER_MAGIC, 0, 4, 'ascii')
  trailer.writeUInt32LE(jsonBytes.length, 4)
  jsonBytes.copy(trailer, 8)
  return trailer
}

/** 生成与 sekai-story-search 兼容的 32 字符十六进制文本哈希。 */
export function computeChunkHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)
}

/** 将模型名规范为安全的目录名（例如 `BAAI/bge-m3` -> `baai_bge-m3`）。 */
export function modelSlug(model: string): string {
  return (
    model
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'default'
  )
}

/** 原地或复制 L2 归一化为 Float32Array。 */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i]
  }
  const norm = Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm <= 1e-12) return vec
  const out = new Float32Array(vec.length)
  const inv = 1 / norm
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * inv
  }
  return out
}

/** 对单条 L2 归一化向量执行对称 INT8（sq8_sym）量化。 */
export function quantizeSq8Sym(vec: Float32Array): { scale: number; data: Int8Array } {
  let maxAbs = 0
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i])
    if (a > maxAbs) maxAbs = a
  }
  const scale = maxAbs > 1e-12 ? maxAbs / 127 : 0
  const data = new Int8Array(vec.length)
  if (scale > 0) {
    const inv = 1 / scale
    for (let i = 0; i < vec.length; i++) {
      const q = Math.round(vec[i] * inv)
      data[i] = q > 127 ? 127 : q < -127 ? -127 : q
    }
  }
  return { scale, data }
}

/** 计算 query (Float32Array) 与 SQ8 矩阵第 row 行的余弦相似度近似值。 */
export function dotSq8Row(query: Float32Array, matrix: Sq8VectorMatrix, row: number): number {
  const dims = matrix.dims
  if (query.length !== dims) return 0
  const scale = matrix.scales[row]
  if (!scale) return 0
  const base = row * dims
  const data = matrix.data
  let acc = 0
  for (let i = 0; i < dims; i++) {
    acc += query[i] * data[base + i]
  }
  return acc * scale
}

/** 编码 PJSK v1 `sq8_sym` 二进制格式：16B LE 头 + N*f32 scales + N*D*i8 矩阵。 */
export function encodePjskSq8Buffer(matrix: Sq8VectorMatrix): Buffer {
  const { count, dims, scales, data } = matrix
  const scaleBytes = count * 4
  const dataBytes = count * dims
  const buf = Buffer.allocUnsafe(HEADER_BYTES + scaleBytes + dataBytes)

  buf.write(PJSK_MAGIC, 0, 4, 'ascii')
  buf.writeUInt16LE(PJSK_VERSION, 4)
  buf.writeUInt16LE(QUANT_SQ8_SYM, 6)
  buf.writeUInt32LE(count, 8)
  buf.writeUInt32LE(dims, 12)

  for (let i = 0; i < count; i++) {
    buf.writeFloatLE(scales[i], HEADER_BYTES + i * 4)
  }
  Buffer.from(data.buffer, data.byteOffset, dataBytes).copy(buf, HEADER_BYTES + scaleBytes)
  return buf
}

/** 解析 PJSK v1 `sq8_sym` 二进制缓冲区。 */
export function parsePjskSq8Buffer(buf: Buffer): {
  header: Sq8IndexHeader
  matrix: Sq8VectorMatrix
} {
  if (buf.byteLength < HEADER_BYTES) {
    throw new Error(`Invalid PJSK SQ8 buffer: too short (${buf.byteLength} bytes)`)
  }
  const magic = buf.toString('ascii', 0, 4)
  const version = buf.readUInt16LE(4)
  const quantType = buf.readUInt16LE(6)
  const count = buf.readUInt32LE(8)
  const dims = buf.readUInt32LE(12)

  if (magic !== PJSK_MAGIC || version !== PJSK_VERSION || quantType !== QUANT_SQ8_SYM) {
    throw new Error(
      `Unsupported PJSK SQ8 header: magic=${magic}, version=${version}, quantType=${quantType}`
    )
  }
  const scaleBytes = count * 4
  const dataBytes = count * dims
  const expectedBytes = HEADER_BYTES + scaleBytes + dataBytes
  if (buf.byteLength < expectedBytes) {
    throw new Error(
      `Truncated PJSK SQ8 buffer: expected ${expectedBytes} bytes, got ${buf.byteLength}`
    )
  }

  const scalesOffset = HEADER_BYTES
  const dataOffset = HEADER_BYTES + scaleBytes
  const scales = new Float32Array(count)
  if ((buf.byteOffset + scalesOffset) % 4 === 0) {
    scales.set(new Float32Array(buf.buffer, buf.byteOffset + scalesOffset, count))
  } else {
    Buffer.from(scales.buffer).set(buf.subarray(scalesOffset, dataOffset))
  }
  const data = new Int8Array(dataBytes)
  data.set(new Int8Array(buf.buffer, buf.byteOffset + dataOffset, dataBytes))

  return {
    header: { magic, version, quantType, count, dims },
    matrix: { count, dims, scales, data }
  }
}

export function writePjskSq8File(filePath: string, matrix: Sq8VectorMatrix): void {
  writeBufferAtomic(filePath, encodePjskSq8Buffer(matrix))
}

export function readPjskSq8File(filePath: string): Sq8VectorMatrix {
  return parsePjskSq8Buffer(fs.readFileSync(filePath)).matrix
}

/**
 * 基于 `chunkHash` 的磁盘增量 SQ8 向量缓存：
 * - 目录结构：`<cacheDir>/<modelSlug>-<dims>d/`（未探测维度前用 `<cacheDir>/<modelSlug>/`）；
 * - 复用未变更的 `chunkHash` 向量，仅对新增文本调用 `/embeddings`；
 * - 全内存点积检索，零原生依赖。
 */
export class IncrementalSq8Cache {
  readonly baseDir: string
  readonly model: string
  readonly domain: RagDomain
  private dims: number
  private entries = new Map<string, number>()
  private scales: Float32Array = new Float32Array(0)
  private scalesCount = 0
  /** Contiguous base matrix loaded from disk (avoids N separate Int8Array allocations). */
  private baseData: Int8Array = new Int8Array(0)
  private baseCount = 0
  /** Rows appended or overwritten after load(). */
  private extraRows: Int8Array[] = []
  private dirty = false
  private loaded = false

  constructor(cacheDir: string, model: string, dims = 0, domain: RagDomain = 'pjsk') {
    this.baseDir = cacheDir
    this.model = model
    this.domain = domain
    this.dims = dims > 0 ? dims : 0
  }

  get dimension(): number {
    return this.dims
  }

  get size(): number {
    return this.entries.size
  }

  stats(): { size: number; dims: number; model: string; domain: RagDomain; dir: string } {
    return {
      size: this.entries.size,
      dims: this.dims,
      model: this.model,
      domain: this.domain,
      dir: this.resolveDir()
    }
  }

  private resolveDir(): string {
    const slug = `${this.domain}-${modelSlug(this.model)}`
    if (this.dims > 0) {
      return path.join(this.baseDir, `${slug}-${this.dims}d`)
    }
    // 自动发现已有 `<domain>-<slug>-<dims>d` 目录（按维度数值挑选，避免字典序误判）
    if (fs.existsSync(this.baseDir)) {
      const prefix = `${slug}-`
      const candidates = fs
        .readdirSync(this.baseDir)
        .map((name) => {
          if (!name.startsWith(prefix)) return null
          const suffix = name.slice(prefix.length)
          const match = /^(\d+)d$/.exec(suffix)
          return match ? { name, dims: Number(match[1]) } : null
        })
        .filter((item): item is { name: string; dims: number } => Boolean(item))
        .sort((a, b) => a.dims - b.dims)
      if (candidates.length > 0) {
        return path.join(this.baseDir, candidates[candidates.length - 1].name)
      }
    }
    return path.join(this.baseDir, slug)
  }

  private applyLoadedMatrix(matrix: Sq8VectorMatrix): void {
    this.dims = matrix.dims
    this.entries.clear()
    this.scales = matrix.scales
    this.scalesCount = matrix.count
    this.baseData = matrix.data
    this.baseCount = matrix.count
    this.extraRows = []
  }

  load(): boolean {
    if (this.loaded) return this.entries.size > 0
    this.loaded = true
    const dir = this.resolveDir()
    const indexPath = path.join(dir, 'embed-cache.index.json')
    const binPath = path.join(dir, 'embed-cache.sq8.bin')
    if (!fs.existsSync(binPath)) return false

    try {
      const fileBuf = fs.readFileSync(binPath)
      const baseEnd = computeBaseSq8ByteLength(fileBuf)
      if (baseEnd === null || fileBuf.length < baseEnd) return false

      if (fileBuf.length > baseEnd) {
        // Self-contained single-file v2: base PJSK matrix + SPJ2 trailer. Never read the .json sidecar.
        if (fileBuf.length < baseEnd + 8) {
          console.warn(
            `[RAG] SQ8 cache trailer truncated in ${binPath}; will rebuild incrementally`
          )
          return false
        }
        const magic = fileBuf.toString('ascii', baseEnd, baseEnd + 4)
        const jsonLen = fileBuf.readUInt32LE(baseEnd + 4)
        if (magic !== SQ8_CACHE_TRAILER_MAGIC || baseEnd + 8 + jsonLen !== fileBuf.length) {
          console.warn(
            `[RAG] SQ8 cache trailer magic/length mismatch in ${binPath}; will rebuild incrementally`
          )
          return false
        }
        const trailer = JSON.parse(
          fileBuf.toString('utf8', baseEnd + 8, baseEnd + 8 + jsonLen)
        ) as Partial<Sq8CacheTrailerJson>
        const matrix = parsePjskSq8Buffer(fileBuf.subarray(0, baseEnd)).matrix
        const hashes = trailer.hashes
        const expectedChecksum =
          Array.isArray(hashes) && hashes.every((h) => typeof h === 'string')
            ? computeTrailerChecksum(this.model, matrix.dims, this.domain, hashes as string[])
            : null
        if (
          trailer.version !== SQ8_CACHE_TRAILER_VERSION ||
          trailer.model !== this.model ||
          trailer.domain !== this.domain ||
          trailer.dims !== matrix.dims ||
          !Array.isArray(hashes) ||
          hashes.length !== matrix.count ||
          !hashes.every((h) => typeof h === 'string' && h.length > 0) ||
          trailer.checksum !== expectedChecksum
        ) {
          console.warn(
            `[RAG] SQ8 cache trailer validation failed in ${binPath}; will rebuild incrementally`
          )
          return false
        }
        this.applyLoadedMatrix(matrix)
        for (let row = 0; row < hashes.length; row++) {
          this.entries.set(hashes[row], row)
        }
        return this.entries.size > 0
      }

      // Legacy sidecar format (exact baseEnd length): one-time read of embed-cache.index.json.
      if (!fs.existsSync(indexPath)) return false
      const meta = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as EmbedCacheIndexFile
      if (meta.domain && meta.domain !== this.domain) return false
      if (meta.schemaVersion !== 1 || meta.model !== this.model || !meta.entries) return false
      const matrix = parsePjskSq8Buffer(fileBuf).matrix
      if (matrix.dims !== meta.dims) return false

      this.applyLoadedMatrix(matrix)
      for (const [hash, row] of Object.entries(meta.entries)) {
        if (Number.isInteger(row) && row >= 0 && row < matrix.count) {
          this.entries.set(hash, row)
        }
      }
      return this.entries.size > 0
    } catch (err) {
      console.warn(
        `[RAG] Failed to load SQ8 cache from ${binPath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return false
    }
  }

  has(chunkHash: string): boolean {
    return this.entries.has(chunkHash)
  }

  private get rowCount(): number {
    return this.baseCount + this.extraRows.length
  }

  private ensureScaleCapacity(needed: number): void {
    if (needed <= this.scales.length) return
    const nextCap = Math.max(needed, this.scales.length === 0 ? 64 : this.scales.length * 2)
    const next = new Float32Array(nextCap)
    next.set(this.scales.subarray(0, this.scalesCount))
    this.scales = next
  }

  private getRow(row: number): Int8Array | null {
    if (row < 0) return null
    if (row < this.baseCount) {
      const start = row * this.dims
      return this.baseData.subarray(start, start + this.dims)
    }
    return this.extraRows[row - this.baseCount] ?? null
  }

  dot(query: Float32Array, chunkHash: string): number | null {
    const row = this.entries.get(chunkHash)
    if (row === undefined) return null
    const scale = this.scales[row]
    if (!scale || this.dims !== query.length) return null
    let acc = 0
    if (row < this.baseCount) {
      const base = this.baseData
      const offset = row * this.dims
      for (let i = 0; i < query.length; i++) {
        acc += query[i] * base[offset + i]
      }
    } else {
      const data = this.extraRows[row - this.baseCount]
      if (!data) return null
      for (let i = 0; i < query.length; i++) {
        acc += query[i] * data[i]
      }
    }
    return acc * scale
  }

  put(chunkHash: string, vector: Float32Array): void {
    if (vector.length === 0) return
    if (this.dims === 0) {
      this.dims = vector.length
    } else if (this.dims !== vector.length) {
      // 模型维度变化时重置缓存，避免维度错位
      this.dims = vector.length
      this.entries.clear()
      this.scales = new Float32Array(0)
      this.scalesCount = 0
      this.baseData = new Int8Array(0)
      this.baseCount = 0
      this.extraRows = []
    }
    const { scale, data } = quantizeSq8Sym(l2Normalize(vector))
    const existing = this.entries.get(chunkHash)
    if (existing !== undefined) {
      this.scales[existing] = scale
      if (existing < this.baseCount) {
        this.baseData.set(data, existing * this.dims)
      } else {
        this.extraRows[existing - this.baseCount] = data
      }
    } else {
      const idx = this.rowCount
      this.ensureScaleCapacity(idx + 1)
      this.entries.set(chunkHash, idx)
      this.scales[idx] = scale
      this.scalesCount = idx + 1
      this.extraRows.push(data)
    }
    this.dirty = true
  }

  putBatch(items: Array<{ chunkHash: string; vector: Float32Array }>): void {
    for (const item of items) {
      this.put(item.chunkHash, item.vector)
    }
  }

  /**
   * 仅保留 `validHashes` 中的缓存向量并紧凑重建行索引（用于全量语料加载后清理过期哈希）。
   * 返回被清理的条目数。
   */
  prune(validHashes: Iterable<string>): number {
    if (this.entries.size === 0) return 0
    const validSet = validHashes instanceof Set ? validHashes : new Set(validHashes)
    let staleCount = 0
    let keepCount = 0
    for (const hash of this.entries.keys()) {
      if (validSet.has(hash)) keepCount += 1
      else staleCount += 1
    }
    if (staleCount === 0) return 0

    const nextEntries = new Map<string, number>()
    const nextScales = new Float32Array(keepCount)
    const nextData = new Int8Array(keepCount * this.dims)
    let outIdx = 0
    for (const [hash, rowIdx] of this.entries) {
      if (!validSet.has(hash)) continue
      const data = this.getRow(rowIdx)
      if (!data) continue
      nextEntries.set(hash, outIdx)
      nextScales[outIdx] = this.scales[rowIdx]
      nextData.set(data, outIdx * this.dims)
      outIdx += 1
    }
    this.entries = nextEntries
    this.scales = nextScales.subarray(0, outIdx)
    this.scalesCount = outIdx
    this.baseData = nextData.subarray(0, outIdx * this.dims)
    this.baseCount = outIdx
    this.extraRows = []
    this.dirty = true
    return staleCount
  }

  save(): void {
    if (!this.dirty || this.dims <= 0) return
    const dir = this.resolveDir()
    if (this.entries.size === 0 && !fs.existsSync(dir)) return
    fs.mkdirSync(dir, { recursive: true })

    // Pack rows densely in entries order so trailer `hashes` is 1:1 with slab rows (length === N).
    const hashes: string[] = []
    const scales = new Float32Array(this.entries.size)
    const data = new Int8Array(this.entries.size * this.dims)
    for (const [hash, srcRow] of this.entries) {
      const rowData = this.getRow(srcRow)
      if (!rowData) continue
      const outRow = hashes.length
      hashes.push(hash)
      scales[outRow] = this.scales[srcRow]
      data.set(rowData, outRow * this.dims)
    }

    const count = hashes.length
    const baseMatrix: Sq8VectorMatrix = {
      count,
      dims: this.dims,
      scales: scales.subarray(0, count),
      data: data.subarray(0, count * this.dims)
    }
    const baseBuf = encodePjskSq8Buffer(baseMatrix)
    const checksum = computeTrailerChecksum(this.model, this.dims, this.domain, hashes)
    const trailerBuf = encodeTrailer({
      version: SQ8_CACHE_TRAILER_VERSION,
      model: this.model,
      dims: this.dims,
      domain: this.domain,
      hashes,
      checksum
    })
    const fileBuf = Buffer.concat([baseBuf, trailerBuf])

    const binPath = path.join(dir, 'embed-cache.sq8.bin')
    writeBufferAtomic(binPath, fileBuf)
    // Remove legacy sidecar ONLY after the self-contained .bin rename has succeeded.
    removeFileWithRetry(path.join(dir, 'embed-cache.index.json'))
    this.dirty = false
  }
}
