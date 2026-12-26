import type { ILogObj, Logger } from 'tslog'
import type { LlmSettings, RagSettings } from '../config'
import { l2Normalize } from './vectorIndex'

export interface EmbeddingClientConfig {
  enabled: boolean
  baseUrl: string
  apiKeyEnv: string
  model: string
  dimensions: number
  queryInstruct: string
  timeoutMs: number
  batchSize: number
  /** Max retries for retryable failures (network/timeout/408/429/5xx), clamped 0..3, default 1. */
  maxRetries?: number
}

function clampMaxRetries(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(3, Math.max(0, Math.floor(value)))
}

class EmbeddingHttpError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable: boolean) {
    super(message)
    this.name = 'EmbeddingHttpError'
    this.retryable = retryable
  }
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  return err
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal.reason))
      return
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = (): void => {
      cleanup()
      reject(makeAbortError(signal?.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface OpenAiEmbeddingResponse {
  data?: Array<{
    index?: number
    embedding?: number[]
  }>
  error?: { message?: string }
}

const QUERY_LRU_MAX = 256
const QWEN3_EMBED_PATTERN = /qwen3.*embed/i
export const PJSK_DEFAULT_QUERY_INSTRUCT =
  'Given a Project SEKAI story writing prompt or scene query, retrieve relevant official Project SEKAI story scenes, character dialogues, and worldview details'

/**
 * 合并 `llm.rag` 与 `llm` 的继承项：
 * `rag.baseUrl` / `rag.apiKeyEnv` 留空时自动复用 `llm.baseUrl` / `llm.apiKeyEnv`。
 * 默认模型升级为 `qwen3-embedding-8b`，并在未显式设置 `queryInstruct` 时自动启用 PJSK 领域查询指令。
 */
export function resolveEmbeddingConfig(
  llm:
    | Pick<LlmSettings, 'baseUrl' | 'apiKeyEnv' | 'rag'>
    | { baseUrl: string; apiKeyEnv: string; rag?: Partial<RagSettings> }
): EmbeddingClientConfig {
  const rag = llm.rag ?? {}
  const baseUrl = (rag.baseUrl?.trim() || llm.baseUrl || '').replace(/\/+$/, '')
  const apiKeyEnv = rag.apiKeyEnv?.trim() || llm.apiKeyEnv || 'MSS_LLM_API_KEY'
  const model = rag.model?.trim() || 'qwen3-embedding-8b'
  const explicitInstruct = typeof rag.queryInstruct === 'string' ? rag.queryInstruct.trim() : ''
  const queryInstruct =
    explicitInstruct || (QWEN3_EMBED_PATTERN.test(model) ? PJSK_DEFAULT_QUERY_INSTRUCT : '')
  return {
    enabled: rag.enabled !== false,
    baseUrl,
    apiKeyEnv,
    model,
    dimensions:
      typeof rag.dimensions === 'number' && rag.dimensions > 0 ? Math.floor(rag.dimensions) : 0,
    queryInstruct,
    timeoutMs: typeof rag.timeoutMs === 'number' && rag.timeoutMs > 0 ? rag.timeoutMs : 30_000,
    batchSize:
      typeof rag.batchSize === 'number' && rag.batchSize >= 1
        ? Math.min(128, Math.floor(rag.batchSize))
        : 32,
    maxRetries: clampMaxRetries((rag as { retries?: unknown }).retries)
  }
}

/**
 * OpenAI 兼容 `/embeddings` 客户端（默认 `qwen3-embedding-8b`，无原生依赖）。
 *
 * - 文档直接送原文；
 * - 查询仅在 `queryInstruct` 非空时拼接 `Instruct: ...\nQuery: ...`（非 Qwen3 模型如 `bge-m3` 默认空串不加前缀）；
 * - 所有输出向量自动 L2 归一化为 `Float32Array`，可直接做余弦点积或 SQ8 量化；
 * - 内置查询 LRU 缓存，避免同一次生成或相邻请求重复嵌入相同查询。
 */
export class EmbeddingClient {
  readonly config: EmbeddingClientConfig
  private readonly logger?: Pick<Logger<ILogObj>, 'info' | 'warn' | 'debug'>
  private readonly queryCache = new Map<string, Float32Array>()

  constructor(
    config: EmbeddingClientConfig,
    logger?: Pick<Logger<ILogObj>, 'info' | 'warn' | 'debug'>
  ) {
    this.config = config
    this.logger = logger
  }

  get enabled(): boolean {
    return this.config.enabled && Boolean(this.config.baseUrl) && Boolean(this.config.model)
  }

  get model(): string {
    return this.config.model
  }

  private apiKey(): string {
    return (process.env[this.config.apiKeyEnv] ?? '').trim()
  }

  formatQuery(query: string): string {
    const clean = query.trim()
    if (!clean) return ''
    if (/^Instruct:/i.test(clean)) return clean
    const instruct =
      this.config.queryInstruct.trim() ||
      (QWEN3_EMBED_PATTERN.test(this.config.model) ? PJSK_DEFAULT_QUERY_INSTRUCT : '')
    if (!instruct) return clean
    return `Instruct: ${instruct}\nQuery: ${clean}`
  }

  async embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const results: Float32Array[] = new Array(texts.length)
    const batchSize = this.config.batchSize
    for (let offset = 0; offset < texts.length; offset += batchSize) {
      const slice = texts.slice(offset, offset + batchSize)
      const vectors = await this.requestEmbeddings(slice, signal)
      for (let i = 0; i < vectors.length; i++) {
        results[offset + i] = vectors[i]
      }
    }
    return results
  }

  async embedQueries(queries: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (queries.length === 0) return []
    const formatted = queries.map((q) => this.formatQuery(q))
    const results: Float32Array[] = new Array(formatted.length)
    const missingIdx: number[] = []
    const missingTexts: string[] = []

    formatted.forEach((text, idx) => {
      const key = `${this.config.model}:${this.config.dimensions}:${text}`
      const hit = this.queryCache.get(key)
      if (hit) {
        // 刷新 LRU 顺序
        this.queryCache.delete(key)
        this.queryCache.set(key, hit)
        results[idx] = hit
      } else {
        missingIdx.push(idx)
        missingTexts.push(text)
      }
    })

    if (missingTexts.length > 0) {
      const fetched = await this.embedDocuments(missingTexts, signal)
      for (let i = 0; i < missingIdx.length; i++) {
        const idx = missingIdx[i]
        const vec = fetched[i]
        results[idx] = vec
        const key = `${this.config.model}:${this.config.dimensions}:${formatted[idx]}`
        if (this.queryCache.size >= QUERY_LRU_MAX) {
          const oldest = this.queryCache.keys().next().value
          if (oldest !== undefined) this.queryCache.delete(oldest)
        }
        this.queryCache.set(key, vec)
      }
    }
    return results
  }

  private async requestEmbeddings(inputs: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (!this.enabled) {
      throw new Error('EmbeddingClient is disabled or missing baseUrl/model')
    }
    const url = `${this.config.baseUrl}/embeddings`
    const payload: Record<string, unknown> = {
      model: this.config.model,
      input: inputs,
      encoding_format: 'float'
    }
    if (this.config.dimensions > 0) {
      payload.dimensions = this.config.dimensions
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const key = this.apiKey()
    if (key) headers.authorization = `Bearer ${key}`

    const maxRetries = clampMaxRetries(this.config.maxRetries ?? 1)
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw makeAbortError(signal.reason)
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, this.config.timeoutMs)
      const onAbort = (): void => controller.abort()
      signal?.addEventListener('abort', onAbort, { once: true })

      let backoffMs = 0
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal
        })
        if (!response.ok) {
          const errText = await response.text().catch(() => '')
          const retryable =
            response.status === 408 || response.status === 429 || response.status >= 500
          throw new EmbeddingHttpError(
            `Embedding HTTP ${response.status}: ${errText.slice(0, 200)}`,
            retryable
          )
        }
        const json = (await response.json()) as OpenAiEmbeddingResponse
        if (!Array.isArray(json.data) || json.data.length !== inputs.length) {
          throw new Error(
            `Embedding response size mismatch: expected ${inputs.length}, got ${json.data?.length ?? 0}`
          )
        }
        const ordered = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        return ordered.map((item, idx) => {
          if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
            throw new Error(`Embedding vector[${idx}] is empty`)
          }
          return l2Normalize(Float32Array.from(item.embedding))
        })
      } catch (error) {
        if (signal?.aborted) {
          throw makeAbortError(signal.reason ?? error)
        }
        const isRetryable =
          error instanceof EmbeddingHttpError
            ? error.retryable
            : timedOut ||
              (error instanceof Error && error.name === 'AbortError') ||
              error instanceof TypeError ||
              (error instanceof Error && /fetch failed/i.test(error.message))
        if (!isRetryable || attempt >= maxRetries) {
          this.logger?.debug?.(
            `[RAG] Embedding request failed (${this.config.model}): ${
              error instanceof Error ? error.message : String(error)
            }`
          )
          throw error
        }
        backoffMs = 300 * 2 ** attempt
        this.logger?.debug?.(
          `[RAG] Embedding attempt ${attempt + 1} failed, retrying in ${backoffMs}ms: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      // Backoff runs AFTER per-attempt timer/listener cleanup and aborts immediately on external signal.
      await sleepWithSignal(backoffMs, signal)
    }
  }
}
