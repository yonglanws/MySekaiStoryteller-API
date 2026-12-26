import { createHash } from 'node:crypto'
import { ILogObj, Logger } from 'tslog'
import type { LlmSettings, LlmStageOverride } from '../config'

export interface LlmToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface LlmToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: LlmToolCall[]
  tool_call_id?: string
  name?: string
}

export interface ChatOptions {
  /** 要求服务返回 JSON 对象（OpenAI response_format） */
  json?: boolean
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
  /** OpenAI 兼容 function/tool calling 工具定义 */
  tools?: LlmToolDefinition[]
  toolChoice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } }
  /**
   * 流水线阶段名（如 cast / dialogue / emotion / direction / tts-translate）。
   * 命中 llm.stageModels 时按阶段切换模型、思考档位与 token 上限；未命中则用全局配置。
   */
  stage?: string
  /**
   * 提示词缓存键的种子：同一次生成里各阶段共用同一段稳定前缀时传同一个值
   * （storyWriter 传共享上下文前缀），prompt_cache_key 才会一致。
   */
  cacheKey?: string
}

export interface ChatUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export interface ChatResult {
  content: string
  model: string
  usage: ChatUsage | null
  latencyMs: number
  finishReason?: string
  toolCalls?: LlmToolCall[]
}

export interface ExtractJsonContext {
  finishReason?: string
  maxTokens?: number
  /** 输出被 max_tokens 截断时，尝试回收最后一个完整值之前的内容并自动闭合括号 */
  salvage?: boolean
}

export class LlmError extends Error {
  readonly status: number | null
  readonly retryable: boolean
  readonly toolCallingUnsupported: boolean

  constructor(
    message: string,
    status: number | null = null,
    retryable = false,
    toolCallingUnsupported = false
  ) {
    super(message)
    this.name = 'LlmError'
    this.status = status
    this.retryable = retryable
    this.toolCallingUnsupported = toolCallingUnsupported
  }
}

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const abortErr = (): Error =>
      signal?.reason instanceof Error ? signal.reason : new LlmError('LLM aborted', null, false)
    if (signal?.aborted) {
      reject(abortErr())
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
      reject(abortErr())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 从模型回复里提取 JSON。
 *
 * 兼容 ```json 代码块、前后解释文字和 BOM；对象与数组都支持。
 * 用括号配对扫描而不是贪婪正则，避免把解释里的 `}` 吃进来。
 */
export function extractJson(text: string, context?: ExtractJsonContext): unknown {
  const lengthSuffix =
    context?.finishReason === 'length'
      ? ` (finish_reason=length; output truncated at max_tokens=${context.maxTokens ?? 'unknown'} before complete JSON)`
      : ''
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  if (!cleaned) throw new Error(`empty model response${lengthSuffix}`)

  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(cleaned)
  const body = (fenced ? fenced[1] : cleaned).trim()

  const startObject = body.indexOf('{')
  const startArray = body.indexOf('[')
  let start = -1
  let open = ''
  let close = ''
  if (startObject === -1 && startArray === -1) {
    throw new Error(`no JSON value in model response${lengthSuffix}`)
  }
  if (startObject === -1) {
    start = startArray
    open = '['
    close = ']'
  } else if (startArray === -1) {
    start = startObject
    open = '{'
    close = '}'
  } else if (startObject < startArray) {
    start = startObject
    open = '{'
    close = '}'
  } else {
    start = startArray
    open = '['
    close = ']'
  }

  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < body.length; index++) {
    const char = body[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) {
        const candidate = body.slice(start, index + 1)
        try {
          return JSON.parse(candidate)
        } catch (error) {
          if (context?.salvage) {
            const recovered = repairTruncatedJson(body)
            if (recovered !== null) return recovered
          }
          throw new Error(`invalid JSON in model response${lengthSuffix}: ${String(error)}`)
        }
      }
    }
  }
  if (context?.salvage) {
    const recovered = repairTruncatedJson(body)
    if (recovered !== null) return recovered
  }
  throw new Error(`unterminated JSON in model response${lengthSuffix}`)
}

function nextNonWhitespace(text: string, from: number): string {
  for (let index = from; index < text.length; index++) {
    const char = text[index]
    if (char !== ' ' && char !== '\n' && char !== '\r' && char !== '\t') return char
  }
  return ''
}

/**
 * 回收被 max_tokens 截断的 JSON：记录每个完整值（字符串/数字/对象/数组）结束的位置，
 * 从最后一个「安全断点」截断并补上未闭合的 `}` / `]`。
 *
 * 例如 `{"lines":[{...},{...},{"id":"l3","emo` 会回收前两个完整对象：
 * `{"lines":[{...},{...}]}`。无法回收时返回 null。
 */
export function repairTruncatedJson(text: string): unknown | null {
  const cleaned = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
  if (!cleaned) return null
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(cleaned)
  const body = (fenced ? fenced[1] : cleaned).trim()
  const startObject = body.indexOf('{')
  const startArray = body.indexOf('[')
  if (startObject === -1 && startArray === -1) return null
  const start =
    startObject === -1
      ? startArray
      : startArray === -1
        ? startObject
        : Math.min(startObject, startArray)

  const stack: string[] = []
  const safePoints: Array<{ cut: number; stack: string[] }> = []
  const recordSafe = (cut: number): void => {
    if (stack.length === 0) return
    safePoints.push({ cut, stack: [...stack] })
  }
  // 数组元素对象里的半截字段（如 {"id":"l3"}）不能当安全断点，否则会产出缺字段的半成品对象；
  // 对象属性值（如 {"dramaticArc":"..."}）和纯数组元素可以安全回收。
  const canRecordPrimitiveSafePoint = (): boolean => {
    if (stack.length === 0) return false
    if (stack[stack.length - 1] === '[') return true
    if (stack.length >= 2 && stack[stack.length - 2] === '[') return false
    return true
  }

  let inString = false
  let escaped = false
  for (let index = start; index < body.length; index++) {
    const char = body[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') {
        inString = false
        const next = nextNonWhitespace(body, index + 1)
        if (
          canRecordPrimitiveSafePoint() &&
          (next === '' || next === ',' || next === '}' || next === ']')
        ) {
          recordSafe(index + 1)
        }
      }
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{' || char === '[') {
      stack.push(char)
      continue
    }
    if (char === '}' || char === ']') {
      const expected = char === '}' ? '{' : '['
      if (stack[stack.length - 1] !== expected) return null
      stack.pop()
      const next = nextNonWhitespace(body, index + 1)
      if (stack.length === 0) {
        if (next === '' || next === ',' || next === '}' || next === ']') {
          try {
            return JSON.parse(body.slice(start, index + 1))
          } catch {
            // fall through to safe points
          }
        }
      } else if (next === '' || next === ',' || next === '}' || next === ']') {
        recordSafe(index + 1)
      }
      continue
    }
    if (
      char === '-' ||
      (char >= '0' && char <= '9') ||
      char === 't' ||
      char === 'f' ||
      char === 'n'
    ) {
      let end = index
      while (end < body.length && !/[\s,\]}]/.test(body[end])) end++
      const token = body.slice(index, end)
      if (/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(token)) {
        const next = nextNonWhitespace(body, end)
        if (
          canRecordPrimitiveSafePoint() &&
          (next === '' || next === ',' || next === '}' || next === ']')
        ) {
          recordSafe(end)
        }
      }
      index = end - 1
    }
  }

  for (let index = safePoints.length - 1; index >= 0; index--) {
    const point = safePoints[index]
    const closers = point.stack
      .slice()
      .reverse()
      .map((open) => (open === '{' ? '}' : ']'))
      .join('')
    try {
      const parsed = JSON.parse(body.slice(start, point.cut) + closers)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // try an earlier safe point
    }
  }
  return null
}

interface ChatCompletionResponse {
  model?: string
  choices?: Array<{
    message?: {
      content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  error?: { message?: string; type?: string; code?: string | number }
}

interface LlmSemaphoreWaiter {
  signal?: AbortSignal
  onAbort?: () => void
  resolve: () => void
  reject: (err: Error) => void
}

/**
 * 内建 FIFO 并发信号量：只包住单次 HTTP 请求尝试，而非整条模型 fallback 链。
 * 排队等待时响应 AbortSignal（立即从队列移除并 reject）；release 跳过已取消 waiter。
 */
class LlmSemaphore {
  private inFlightCount = 0
  private readonly waiters: LlmSemaphoreWaiter[] = []

  constructor(private readonly maxConcurrent: number) {}

  get inFlight(): number {
    return this.inFlightCount
  }

  get queued(): number {
    return this.waiters.length
  }

  acquire(signal?: AbortSignal): Promise<void> {
    const abortError = (): Error =>
      new LlmError('LLM aborted while waiting for concurrency slot', null, false)
    if (signal?.aborted) return Promise.reject(abortError())
    if (this.inFlightCount < this.maxConcurrent) {
      this.inFlightCount++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: LlmSemaphoreWaiter = { signal, resolve, reject }
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter)
          if (idx !== -1) this.waiters.splice(idx, 1)
          reject(abortError())
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort)
      }
      if (next.signal?.aborted) {
        // 已取消的排队者不占令牌，继续唤醒下一个仍存活的 waiter
        next.reject(new LlmError('LLM aborted while waiting for concurrency slot', null, false))
        continue
      }
      // 令牌直接移交给下一个 waiter，inFlightCount 保持不变
      next.resolve()
      return
    }
    if (this.inFlightCount > 0) this.inFlightCount--
  }
}

/**
 * OpenAI Chat Completions 客户端。
 *
 * 密钥只从 apiKeyEnv 指定的环境变量读取；没有密钥时不发 Authorization
 * （本机 Ollama / vLLM 等通常不需要）。网络错误、429、5xx 自动退避重试；
 * 配置 fallbackModels 时主模型重试耗尽后自动落到备用模型。
 */
export class LlmClient {
  private readonly config: LlmSettings
  private readonly logger: Logger<ILogObj>
  private readonly responseCache = new Map<
    string,
    { result: ChatResult; storedAt: number; expiresAt: number }
  >()
  private readonly semaphore: LlmSemaphore | null

  constructor(config: LlmSettings, logger: Logger<ILogObj>) {
    this.config = config
    this.logger = logger
    const maxConcurrent = config.maxConcurrent ?? 0
    this.semaphore = maxConcurrent > 0 ? new LlmSemaphore(maxConcurrent) : null
  }

  /** 信号量观测：maxConcurrent 为 0 表示不限制；inFlight 为当前在飞 HTTP 尝试数，queued 为排队数。 */
  getConcurrencyStats(): { maxConcurrent: number; inFlight: number; queued: number } {
    const maxConcurrent = this.config.maxConcurrent ?? 0
    return {
      maxConcurrent,
      inFlight: this.semaphore?.inFlight ?? 0,
      queued: this.semaphore?.queued ?? 0
    }
  }

  get model(): string {
    return this.config.model
  }

  /** 主模型 + 备用模型去重后的请求链；model 为空或重复时自动剔除 */
  get modelChain(): string[] {
    return this.chainFor()
  }

  /** 阶段覆盖：精确阶段名 -> 去 agent-/retry/repair 归一键 -> '*' 通配；仅认 own 属性防原型链污染 */
  private stageOverride(stage?: string): LlmStageOverride | null {
    if (!stage) return null
    const table: Record<string, unknown> = (this.config.stageModels ?? {}) as Record<
      string,
      unknown
    >
    const toOverride = (raw: unknown): LlmStageOverride | null => {
      if (typeof raw === 'string') {
        const model = raw.trim()
        return model ? { model, fallbackModels: [], extraBody: {} } : null
      }
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as LlmStageOverride
      }
      return null
    }
    if (Object.hasOwn(table, stage)) {
      const exact = toOverride(table[stage])
      if (exact) return exact
    }
    const key = stage.replace(/^agent-/, '').replace(/-(?:retry|repair)$/, '')
    if (key !== stage && Object.hasOwn(table, key)) {
      const normalized = toOverride(table[key])
      if (normalized) return normalized
    }
    if (Object.hasOwn(table, '*')) {
      return toOverride(table['*'])
    }
    return null
  }

  /** 该阶段实际生效的 max_tokens（用于诊断信息，避免把全局上限误报成阶段上限） */
  maxTokensForStage(stage?: string): number {
    return this.stageOverride(stage)?.maxTokens ?? this.config.maxTokens
  }

  /** 指定阶段的模型链：阶段模型优先，其后接全局 fallbackModels（阶段自带 fallbackModels 追加在最前） */
  chainFor(stage?: string): string[] {
    const override = this.stageOverride(stage)
    const entries = [
      override?.model ?? this.config.model,
      ...(override?.fallbackModels ?? []),
      ...(this.config.fallbackModels ?? [])
    ]
    const seen = new Set<string>()
    const chain: string[] = []
    for (const entry of entries) {
      const name = (entry ?? '').trim()
      if (name && !seen.has(name)) {
        seen.add(name)
        chain.push(name)
      }
    }
    return chain
  }

  /** 阶段覆盖表（/health 透传用，只回阶段名，不回密钥类字段） */
  get stageNames(): string[] {
    return Object.keys(this.config.stageModels ?? {})
  }

  get enabled(): boolean {
    return this.config.enabled && this.config.model.trim().length > 0
  }

  get apiKey(): string {
    return (process.env[this.config.apiKeyEnv] ?? '').trim()
  }

  /**
   * 全局 extraBody 叠加 modelExtraBody 中该模型的覆盖，再叠加阶段覆盖（优先级：阶段 > 按模型 > 全局）。
   */
  private extraBodyFor(model: string, stage?: string): Record<string, unknown> {
    const modelOverrides = this.config.modelExtraBody?.[model]
    const stageOverrides = this.stageOverride(stage)?.extraBody
    return {
      ...this.config.extraBody,
      ...(modelOverrides ?? {}),
      ...(stageOverrides ?? {})
    }
  }

  /** 稳定的提示词前缀指纹：同一次生成里各阶段共用同一 system 前缀时指纹一致，用于 prompt_cache_key */
  private stablePrefixKey(messages: ChatMessage[], cacheKey?: string): string {
    const head =
      cacheKey && cacheKey.length > 0
        ? cacheKey
        : messages
            .slice(0, 2)
            .map((message) => `${message.role}:${(message.content ?? '').slice(0, 4000)}`)
            .join('\n')
    return createHash('sha1').update(head).digest('hex').slice(0, 32)
  }

  /**
   * 按模型链发起请求：主模型重试耗尽后依次落到 fallbackModels。
   * 用户主动中断与鉴权错误（401/403，同一 apiKeyEnv 换模型也无效）不换模型直接抛。
   */
  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    if (!this.enabled) {
      throw new LlmError('LLM is disabled or llm.model is empty', null, false)
    }
    if (messages.length === 0) throw new LlmError('LLM messages are empty', null, false)

    const cache = this.config.responseCache
    const cacheKey =
      cache?.enabled === true
        ? createHash('sha1')
            .update(
              JSON.stringify({
                chain: this.chainFor(options.stage),
                stage: options.stage ?? '',
                messages,
                temperature: options.temperature ?? null,
                maxTokens: options.maxTokens ?? null,
                json: options.json === true
              })
            )
            .digest('hex')
        : null
    if (cacheKey) {
      const hit = this.responseCache.get(cacheKey)
      if (hit && hit.expiresAt > Date.now()) {
        this.logger.info(
          `[AI] 阶段 ${options.stage ?? '-'} 命中响应缓存（${hit.result.model}，${Date.now() - hit.storedAt}ms 前写入）`
        )
        return { ...hit.result, latencyMs: 0 }
      }
      if (hit) this.responseCache.delete(cacheKey)
    }

    const chain = this.chainFor(options.stage)
    let lastError: LlmError | null = null
    let firstToolUnsupported: LlmError | null = null
    for (let index = 0; index < chain.length; index++) {
      if (options.signal?.aborted) throw new LlmError('LLM aborted', null, false)
      try {
        const result = await this.chatWithModel(chain[index], messages, options)
        if (cacheKey && cache) {
          if (this.responseCache.size >= cache.maxEntries) {
            const oldest = this.responseCache.keys().next().value
            if (oldest) this.responseCache.delete(oldest)
          }
          this.responseCache.set(cacheKey, {
            result,
            storedAt: Date.now(),
            expiresAt: Date.now() + cache.ttlMs
          })
        }
        return result
      } catch (error) {
        const candidate =
          error instanceof LlmError
            ? error
            : new LlmError(error instanceof Error ? error.message : String(error), null, true)
        lastError = candidate
        if (candidate.toolCallingUnsupported && !firstToolUnsupported) {
          firstToolUnsupported = candidate
        }
        if (options.signal?.aborted) throw candidate
        if (candidate.status === 401 || candidate.status === 403) throw candidate
        if (index >= chain.length - 1) {
          throw !candidate.toolCallingUnsupported && firstToolUnsupported
            ? firstToolUnsupported
            : candidate
        }
        this.logger.warn(
          `[AI] 模型 ${chain[index]} 请求失败，切换备用模型 ${chain[index + 1]}：${candidate.message}`
        )
      }
    }
    if (firstToolUnsupported && !(lastError && lastError.toolCallingUnsupported)) {
      throw firstToolUnsupported
    }
    throw lastError ?? new LlmError('LLM request failed', null, true)
  }

  private async chatWithModel(
    model: string,
    messages: ChatMessage[],
    options: ChatOptions = {}
  ): Promise<ChatResult> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const apiKey = this.apiKey
    const jsonRequested = options.json === true
    let tryJson = jsonRequested && this.config.jsonMode !== 'off'
    let jsonFallbackTried = false
    let lastError: Error | null = null
    const baseMaxTokens = options.maxTokens ?? this.maxTokensForStage(options.stage)

    for (let attempt = 0; attempt <= this.config.retries; attempt++) {
      if (options.signal?.aborted) throw new LlmError('LLM aborted', null, false)
      // 信号量包在单次 HTTP 尝试外：排队时间不计入本次 HTTP timeoutMs，重试退避 sleep 也不占令牌。
      let slotHeld = false
      if (this.semaphore) {
        await this.semaphore.acquire(options.signal)
        slotHeld = true
        if (options.signal?.aborted) {
          slotHeld = false
          this.semaphore.release()
          throw new LlmError('LLM aborted', null, false)
        }
      }
      const startedAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new Error(`LLM timeout after ${this.config.timeoutMs}ms`)),
        this.config.timeoutMs
      )
      const onAbort = (): void => controller.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const hasTools = Boolean(options.tools && options.tools.length > 0)
        const stageOverride = this.stageOverride(options.stage)
        const maxTokens =
          attempt > 0
            ? Math.min(131072, Math.round(baseMaxTokens * (1 + attempt * 0.5)))
            : baseMaxTokens
        const promptCache = this.config.promptCache ?? { style: 'off' }
        const serializedMessages = messages.map((message, index) => {
          const msg: Record<string, unknown> = {
            role: message.role,
            content: message.content ?? ''
          }
          // Anthropic 风格前缀缓存：把 system 拆成带 cache_control 的文本块，
          // 各阶段共用的稳定前缀（见 storyWriter 的 sharedPrefix）就能整段命中缓存。
          if (
            promptCache.style === 'anthropic' &&
            index === 0 &&
            message.role === 'system' &&
            typeof message.content === 'string' &&
            message.content.length > 0
          ) {
            msg.content = [
              { type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }
            ]
          }
          if (message.tool_calls?.length) msg.tool_calls = message.tool_calls
          if (message.tool_call_id) msg.tool_call_id = message.tool_call_id
          if (message.name) msg.name = message.name
          return msg
        })
        const body: Record<string, unknown> = {
          ...this.extraBodyFor(model, options.stage),
          model,
          messages: serializedMessages,
          temperature: options.temperature ?? stageOverride?.temperature ?? this.config.temperature,
          max_tokens: maxTokens,
          stream: false
        }
        if (promptCache.style === 'openai') {
          // OpenAI 兼容上游：prompt_cache_key 只影响缓存路由，不改语义。
          body.prompt_cache_key = this.stablePrefixKey(messages, options.cacheKey)
        }
        if (hasTools) {
          body.tools = options.tools
          body.tool_choice = options.toolChoice ?? 'auto'
        } else if (tryJson && this.config.jsonMode !== 'off') {
          body.response_format = { type: 'json_object' }
        }

        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            ...(this.config.modelHeaders?.[model] ?? {})
          },
          body: JSON.stringify(body),
          signal: controller.signal
        })

        const text = await response.text()
        if (!response.ok) {
          let message = `${url}: HTTP ${response.status}`
          try {
            const parsed = JSON.parse(text) as ChatCompletionResponse
            if (parsed.error?.message) message += ` - ${parsed.error.message}`
          } catch {
            if (text.trim()) message += ` - ${text.trim().slice(0, 300)}`
          }

          if (
            hasTools &&
            (response.status === 400 ||
              response.status === 404 ||
              response.status === 422 ||
              response.status === 501 ||
              /tool|function_call|not support|unrecognized/i.test(message))
          ) {
            throw new LlmError(message, response.status, false, true)
          }

          // auto：服务不支持 response_format 时去掉它再试一次（不消耗重试次数）
          if (
            !hasTools &&
            tryJson &&
            this.config.jsonMode === 'auto' &&
            !jsonFallbackTried &&
            (response.status === 400 || response.status === 422)
          ) {
            this.logger.info(
              '[AI] LLM rejected the JSON-mode request, retrying without response_format'
            )
            jsonFallbackTried = true
            tryJson = false
            attempt -= 1
            continue
          }

          const retryable = RETRY_STATUS.has(response.status)
          lastError = new LlmError(message, response.status, retryable)
          if (!retryable || attempt >= this.config.retries) throw lastError
        } else {
          let parsed: ChatCompletionResponse
          try {
            parsed = JSON.parse(text) as ChatCompletionResponse
          } catch (error) {
            throw new LlmError(`${url}: invalid JSON response: ${String(error)}`, null, true)
          }
          const choice = parsed.choices?.[0]
          const finishReason = choice?.finish_reason
          const rawToolCalls = choice?.message?.tool_calls
          const toolCalls: LlmToolCall[] = Array.isArray(rawToolCalls)
            ? rawToolCalls
                .filter((tc) => Boolean(tc?.function?.name))
                .map((tc, idx) => ({
                  id: tc.id || `call_${idx + 1}`,
                  type: 'function' as const,
                  function: {
                    name: String(tc.function!.name),
                    arguments:
                      typeof tc.function?.arguments === 'string'
                        ? tc.function.arguments
                        : JSON.stringify(tc.function?.arguments ?? {})
                  }
                }))
            : []
          const content = choice?.message?.content
          if (finishReason === 'length') {
            throw new LlmError(
              `${url}: output truncated (finish_reason=length; max_tokens=${maxTokens} reached before complete output)`,
              null,
              true
            )
          }
          if (
            toolCalls.length === 0 &&
            (typeof content !== 'string' || content.trim().length === 0)
          ) {
            throw new LlmError(`${url}: empty choice content`, null, true)
          }
          const latencyMs = Date.now() - startedAt
          const usage = parsed.usage
            ? {
                promptTokens: parsed.usage.prompt_tokens,
                completionTokens: parsed.usage.completion_tokens,
                totalTokens: parsed.usage.total_tokens
              }
            : null
          this.logger.debug(
            `[AI] LLM ${parsed.model ?? model} ok in ${latencyMs}ms` +
              (usage?.totalTokens ? `, ${usage.totalTokens} tokens` : '')
          )
          return {
            content: typeof content === 'string' ? content : '',
            model: parsed.model ?? model,
            usage,
            latencyMs,
            ...(finishReason ? { finishReason } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {})
          }
        }
      } catch (error) {
        const candidate =
          error instanceof LlmError
            ? error
            : new LlmError(error instanceof Error ? error.message : String(error), null, true)
        lastError = candidate
        if (candidate instanceof LlmError && !candidate.retryable) throw candidate
        if (options.signal?.aborted) throw candidate
        if (attempt >= this.config.retries) throw candidate
        this.logger.warn(
          `[AI] LLM request failed (attempt ${attempt + 1}/${this.config.retries + 1}): ${candidate.message}`
        )
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (slotHeld && this.semaphore) {
          slotHeld = false
          this.semaphore.release()
        }
      }

      await sleep(800 * 2 ** attempt + Math.random() * 400, options.signal)
    }

    throw lastError ?? new LlmError('LLM request failed', null, true)
  }

  async chatJson<T>(
    messages: ChatMessage[],
    options: ChatOptions = {}
  ): Promise<{ data: T; result: ChatResult }> {
    const result = await this.chat(messages, { ...options, json: true })
    const maxTokens = options.maxTokens ?? this.maxTokensForStage(options.stage)
    let data: T
    try {
      data = extractJson(result.content, { finishReason: result.finishReason, maxTokens }) as T
    } catch (error) {
      throw new LlmError(
        `LLM returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        null,
        false
      )
    }
    return { data, result }
  }
}
