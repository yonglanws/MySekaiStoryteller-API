import { chromium, Browser, Page } from 'playwright'
import { ILogObj, Logger } from 'tslog'
import * as fs from 'node:fs'
import * as os from 'node:os'
import type { HostConfig, TtsCharacter } from '../config'
import type { WsHub, WorkerMessage } from '../bridge/wsHub'
import type { ExportDispatcher, ExportTask } from '../servers/VideoApiServer'
import type { ExportDiagnostics } from '../../common/types/ExportDiagnostics'
import { SegmentCoordinator } from '../export/segmentCoordinator'
import { DirectBrowser, resolveDirectChromiumExecutable } from './directChromium'

export interface PreparedSegmentPlan {
  totalFrames: number
  encodeFps: number
  audioFilePath?: string
  ttsWavs: Record<number, { filePath: string; durationMs: number }>
  diagnostics?: ExportDiagnostics
  timings?: Record<string, number>
}

export interface ExportResultPayload {
  taskId: string
  success: boolean
  videoPath?: string
  duration?: number
  frameCount?: number
  outputSize?: number
  /** 分段时间统计（页内埋点，毫秒） */
  timings?: Record<string, number>
  /** 逐句/逐动作/TTS/日志诊断，宿主落盘为 <video>.log.json */
  diagnostics?: ExportDiagnostics
  /** 分段准备阶段产物（segmentPrepareOnly=true） */
  prepared?: PreparedSegmentPlan
  /** 分段视频实际 codec 与色彩转换方式 */
  segmentCodec?: 'h264' | 'hevc'
  segmentConvert?: 'browser' | 'ffmpeg'
  error?: string
}

interface WorkerState {
  workerId: string
  browser: Browser | null
  page: Page | null
  ready: boolean
  wsConnected: boolean
  busy: boolean
  busyTaskId: string | null
  /** 当前任务是否为轻量 segmentPrepareOnly（不做帧渲染/编码，不计入浏览器回收次数） */
  busyIsPrep: boolean
  /** 累计完成的真实导出次数（用于负载均衡与统计） */
  exportsCompleted: number
  /** 自上次浏览器回收以来完成的真实导出次数（不含 __prep / __seg 子任务） */
  exportsSinceRecycle: number
  /** 累计回收次数 */
  recycleCount: number
  webglRenderer: string | null
  launching: boolean
  /** 正在主动回收，忽略旧页面关闭产生的断连通知 */
  recovering: boolean
  /** 任务截止时间或取消时间；再过 WATCHDOG_GRACE_MS 后强制回收 */
  taskDeadline: number | null
  /** 看门狗：是否已向该 worker 发过 abort */
  abortSent: boolean
  /** 失败重启定时器，stop/close 时需清理 */
  relaunchTimer: ReturnType<typeof setTimeout> | null
  /** 导出中 WS 短暂断开时的重连宽限定时器，重连或销毁时需清理 */
  wsReconnectTimer: ReturnType<typeof setTimeout> | null
}

interface ReadyWaiter {
  resolve: () => void
  cancel: () => void
}

const WORKER_READY_TIMEOUT_MS = 60000
const RELAUNCH_DELAY_MS = 30000
const BROWSER_CLOSE_TIMEOUT_MS = 5000
/** 导出进行中发生 WS 瞬断时的重连宽限（browser-bridge 每 2s 重连一次） */
const WS_RECONNECT_GRACE_MS = 45000
/** 看门狗巡检间隔 */
const WATCHDOG_INTERVAL_MS = 15000
/** 超过任务超时后、强制回收前的宽限（等待渲染端优雅退出） */
const WATCHDOG_GRACE_MS = 60000

let cachedDisableDevShmUsage: boolean | null = null
/**
 * 仅在 Linux 且 `/dev/shm` 不可用或小于 256MB（如默认 64MB 的容器）时启用 `--disable-dev-shm-usage`；
 * 当宿主机/容器已有充足 tmpfs `/dev/shm`（如 1–3.8GB）时直接走内存共享，避免无谓的磁盘/NVMe I/O。
 */
function shouldDisableDevShmUsage(): boolean {
  if (process.platform !== 'linux') return false
  if (cachedDisableDevShmUsage !== null) return cachedDisableDevShmUsage
  try {
    const st = fs.statfsSync('/dev/shm')
    cachedDisableDevShmUsage = st.bsize * st.blocks < 256 * 1024 * 1024
  } catch {
    cachedDisableDevShmUsage = true
  }
  return cachedDisableDevShmUsage
}

function baseLaunchArgs(config: HostConfig): string[] {
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-component-update',
    '--mute-audio',
    '--disk-cache-size=1048576',
    '--media-cache-size=1048576',
    '--disable-gpu-shader-disk-cache',
    ...(shouldDisableDevShmUsage() ? ['--disable-dev-shm-usage'] : []),
    '--force-color-profile=srgb',
    // 加速无头 WebGL 渲染与 WebCodecs 零拷贝硬件编码（不限帧率、启用 GPU 光栅化）
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    '--enable-zero-copy',
    '--disable-gpu-vsync',
    // 允许同机不同端口的原生 Rust 二进制 WebSocket (/bridge/rs-stream) 接入而不被 LNA 拦截
    '--disable-features=LocalNetworkAccessChecks'
  ]

  if (process.platform === 'linux') {
    args.push('--no-sandbox')
    if (config.render.linuxGpuAngle) {
      args.push('--use-angle=gl')
    }
  }
  args.push(
    ...config.render.extraChromeArgs
      .split(' ')
      .map((a) => a.trim())
      .filter(Boolean)
  )
  return args
}

export interface RenderPoolTaskHooks {
  onTaskStart?: (workerId: string, taskId: string) => void
  onTaskCancel?: (taskId: string) => void | Promise<void>
}

/**
 * 无头浏览器渲染池。
 * 每个工作进程 = 一个独立浏览器实例（独立 WebGL 上下文），页面加载 webrenderer
 * 后通过 WebSocket 接收 api:start-export 任务、回传 api:export-result。
 */
export class RenderPool implements ExportDispatcher {
  private readonly logger: Logger<ILogObj>
  private readonly config: HostConfig
  private readonly hub: WsHub
  private readonly workers = new Map<string, WorkerState>()
  private readonly readyWaiters = new Map<string, ReadyWaiter[]>()
  private readonly bufferedTasks: ExportTask[] = []
  private readonly maxBufferedTasks: number
  private readonly subTaskWaiters = new Map<string, (result: ExportResultPayload) => void>()
  private readonly segmentCoordinator: SegmentCoordinator
  private sharedBrowser: Browser | null = null
  private sharedBrowserVia: string | null = null
  private sharedBrowserLaunching: Promise<{ browser: Browser; via: string }> | null = null
  private sharedBrowserExportsSinceRecycle = 0
  private sharedBrowserRecycleCount = 0
  private sharedBrowserRecycling = false
  private stopping = false
  private watchdogInterval: ReturnType<typeof setInterval> | null = null

  onExportResult: ((taskId: string, result: ExportResultPayload) => void) | null = null

  constructor(
    logger: Logger<ILogObj>,
    config: HostConfig,
    hub: WsHub,
    private readonly catalog?: {
      get(): {
        models: Array<{ id: number; name: string; shortName?: string }>
      }
    },
    private readonly bridgeToken?: string,
    private readonly onWorkerCleanup?: (workerId: string) => void,
    private readonly taskHooks?: RenderPoolTaskHooks,
    options?: { maxBufferedTasks?: number }
  ) {
    this.logger = logger
    this.config = config
    this.hub = hub
    const configuredMaxBuffered = options?.maxBufferedTasks ?? this.config.video?.maxQueuedExports
    const fallbackMaxBuffered = Math.max(64, (this.config.render?.workers ?? 1) * 8)
    this.maxBufferedTasks =
      typeof configuredMaxBuffered === 'number' &&
      Number.isFinite(configuredMaxBuffered) &&
      configuredMaxBuffered >= 0
        ? Math.floor(configuredMaxBuffered)
        : fallbackMaxBuffered
    this.segmentCoordinator = new SegmentCoordinator(logger, {
      dispatchSubTask: (subTask) => this.dispatchSubTask(subTask),
      cancelSubTask: (subTaskId) => this.cancel(subTaskId),
      readyWorkerCount: () => Array.from(this.workers.values()).filter((w) => w.ready).length,
      idleWorkerCount: () =>
        Array.from(this.workers.values()).filter((w) => w.ready && !w.busy).length,
      canUseParallelSegments: () => this.hasEnoughFreeMemory(),
      onTaskComplete: (taskId, result) => this.onExportResult?.(taskId, result)
    })
  }

  async start(): Promise<void> {
    const launchArgs = baseLaunchArgs(this.config)
    const workerStates: WorkerState[] = []
    for (let i = 0; i < this.config.render.workers; i++) {
      const workerId = `w${i + 1}`
      const state = this.createWorkerState(workerId)
      this.workers.set(workerId, state)
      workerStates.push(state)
    }

    // 有界并发启动（每批最多 2 个），保留 w1..wN 顺序且大幅缩短多 worker 冷启动等待
    const LAUNCH_CONCURRENCY = 2
    for (let i = 0; i < workerStates.length; i += LAUNCH_CONCURRENCY) {
      const batch = workerStates.slice(i, i + LAUNCH_CONCURRENCY)
      await Promise.all(batch.map((worker) => this.launchWorker(worker, launchArgs)))
    }

    // 看门狗：渲染端挂起（不返回 export-result 也不崩溃）时强制回收 worker，
    // 否则 busy 永真，后续任务全部堆积在 bufferedTasks；
    // 同时兜底冲刷被内存护栏暂缓的缓冲任务
    this.watchdogInterval = setInterval(() => {
      this.checkWatchdog()
      if (this.bufferedTasks.length > 0) {
        this.flushBufferedTasks()
      }
      if (this.shouldRecycleSharedBrowser()) {
        void this.recycleSharedBrowser().catch((err) =>
          this.logger.error('[Pool] Shared browser idle recycle failed', err)
        )
      }
    }, WATCHDOG_INTERVAL_MS)
    this.watchdogInterval.unref?.()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval)
      this.watchdogInterval = null
    }
    this.bufferedTasks.length = 0
    await this.segmentCoordinator.cancelAll()
    for (const [subId, waiter] of this.subTaskWaiters.entries()) {
      this.subTaskWaiters.delete(subId)
      waiter({ taskId: subId, success: false, error: 'Render pool is stopping' })
    }
    for (const workerId of Array.from(this.readyWaiters.keys())) {
      this.cancelReadyWaiters(workerId)
    }
    await Promise.allSettled(
      Array.from(this.workers.values()).map((worker) => this.closeBrowser(worker))
    )
    if (this.sharedBrowser) {
      const browser = this.sharedBrowser
      this.sharedBrowser = null
      this.sharedBrowserVia = null
      await this.terminateBrowser(browser)
    }
    this.hub.closeAll()
    this.logger.info('[Pool] All render workers stopped')
  }

  private emitExportResult(taskId: string, result: ExportResultPayload): void {
    const waiter = this.subTaskWaiters.get(taskId)
    if (waiter) {
      this.subTaskWaiters.delete(taskId)
      waiter(result)
      return
    }
    this.onExportResult?.(taskId, result)
  }

  private dispatchSubTask(subTask: ExportTask): Promise<ExportResultPayload> {
    return new Promise((resolve) => {
      this.subTaskWaiters.set(subTask.taskId, resolve)
      this.dispatchDirect(subTask)
    })
  }

  stats(): Record<string, unknown> {
    const all = Array.from(this.workers.values())
    const availMb = this.getAvailableMemoryMb()
    return {
      configuredWorkers: this.config.render.workers,
      sharedBrowser: this.isSharedBrowserEnabled(),
      readyWorkers: all.filter((w) => w.ready).length,
      idleWorkers: all.filter((w) => w.ready && !w.busy).length,
      busyTaskIds: all.filter((w) => w.busyTaskId).map((w) => w.busyTaskId),
      bufferedTasks: this.bufferedTasks.length,
      webglRenderers: all.map((w) => ({ workerId: w.workerId, renderer: w.webglRenderer })),
      exportsCompleted: all.reduce((sum, w) => sum + w.exportsCompleted, 0),
      sharedBrowserExportsSinceRecycle: this.sharedBrowserExportsSinceRecycle,
      sharedBrowserRecycleCount: this.sharedBrowserRecycleCount,
      ...(availMb !== null ? { availableMemoryMb: Math.round(availMb) } : {})
    }
  }

  // ----- 生命周期 -----

  private createWorkerState(workerId: string): WorkerState {
    return {
      workerId,
      browser: null,
      page: null,
      ready: false,
      wsConnected: false,
      busy: false,
      busyTaskId: null,
      busyIsPrep: false,
      exportsCompleted: 0,
      exportsSinceRecycle: 0,
      recycleCount: 0,
      webglRenderer: null,
      launching: false,
      recovering: false,
      taskDeadline: null,
      abortSent: false,
      relaunchTimer: null,
      wsReconnectTimer: null
    }
  }

  private clearWsReconnectTimer(worker: WorkerState): void {
    if (worker.wsReconnectTimer) {
      clearTimeout(worker.wsReconnectTimer)
      worker.wsReconnectTimer = null
    }
  }

  private isBrowserAlive(worker: WorkerState): boolean {
    if (!worker.browser) return false
    const browser = worker.browser as unknown as {
      isConnected?: () => boolean
      connected?: boolean
    }
    if (typeof browser.isConnected === 'function') return browser.isConnected()
    return browser.connected !== false
  }

  private isBrowserAndPageAlive(worker: WorkerState): boolean {
    if (!this.isBrowserAlive(worker) || !worker.page) return false
    const page = worker.page as unknown as { isClosed?: () => boolean; closed?: boolean }
    if (typeof page.isClosed === 'function') return !page.isClosed()
    return page.closed !== true
  }

  private failBusyTask(worker: WorkerState, error: string): void {
    if (!worker.busyTaskId) return
    const taskId = worker.busyTaskId
    worker.busy = false
    worker.busyTaskId = null
    worker.busyIsPrep = false
    this.emitExportResult(taskId, { taskId, success: false, error })
  }

  private cancelReadyWaiters(workerId: string): void {
    const waiters = this.readyWaiters.get(workerId)
    if (!waiters) return
    this.readyWaiters.delete(workerId)
    for (const waiter of waiters) {
      waiter.cancel()
    }
  }

  private resolveDirectExecutable(): string | null {
    return resolveDirectChromiumExecutable(
      this.config.render.browserExecutablePath || '',
      typeof chromium.executablePath === 'function' ? () => chromium.executablePath() : undefined
    )
  }

  private async launchBrowser(
    launchArgs: string[],
    opts?: { remoteDebuggingPort?: boolean; initialUrl?: string }
  ): Promise<{ browser: Browser; via: string }> {
    if (process.env.MSS_DIRECT_CHROMIUM !== '0') {
      const directExec = this.resolveDirectExecutable()
      if (directExec) {
        const directBrowser = await DirectBrowser.launch({
          executablePath: directExec,
          baseArgs: launchArgs,
          remoteDebuggingPort: opts?.remoteDebuggingPort ?? true,
          initialUrl: opts?.initialUrl,
          disableDevShmUsage: shouldDisableDevShmUsage()
        })
        return {
          browser: directBrowser as unknown as Browser,
          via: opts?.remoteDebuggingPort ? 'direct-chromium-http' : 'direct-chromium'
        }
      }
    }

    const channels = this.config.render.browserExecutablePath
      ? [null]
      : [...this.config.render.browserChannels, null]

    const errors: string[] = []
    for (const channel of channels) {
      try {
        const disableShm = shouldDisableDevShmUsage()
        const browser = await chromium.launch({
          headless: true,
          channel: channel ?? undefined,
          executablePath: this.config.render.browserExecutablePath || undefined,
          ignoreDefaultArgs: disableShm ? undefined : ['--disable-dev-shm-usage'],
          args: launchArgs
        })
        return { browser, via: channel ?? 'bundled-chromium' }
      } catch (err) {
        errors.push(`${channel ?? 'bundled'}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    throw new Error(`Failed to launch any browser. Attempts:\n${errors.join('\n')}`)
  }

  private isSharedBrowserEnabled(): boolean {
    return this.config.render.sharedBrowser === true
  }

  private isBrowserInstanceAlive(browser: Browser | null): boolean {
    if (!browser) return false
    const b = browser as unknown as {
      isConnected?: () => boolean
      connected?: boolean
    }
    if (typeof b.isConnected === 'function') return b.isConnected()
    return b.connected !== false
  }

  private async acquireSharedBrowser(
    launchArgs: string[]
  ): Promise<{ browser: Browser; via: string }> {
    if (this.sharedBrowser && this.isBrowserInstanceAlive(this.sharedBrowser)) {
      return { browser: this.sharedBrowser, via: this.sharedBrowserVia ?? 'shared-chromium' }
    }
    if (this.sharedBrowserLaunching) {
      return await this.sharedBrowserLaunching
    }
    const launching = this.launchBrowser(launchArgs, { remoteDebuggingPort: true })
      .then((res) => {
        if (this.stopping) {
          void this.terminateBrowser(res.browser)
          return res
        }
        this.sharedBrowser = res.browser
        this.sharedBrowserVia = res.via
        res.browser.on('disconnected', () => {
          if (this.sharedBrowser === res.browser) {
            this.handleSharedBrowserDisconnected(res.browser)
          }
        })
        return res
      })
      .finally(() => {
        if (this.sharedBrowserLaunching === launching) {
          this.sharedBrowserLaunching = null
        }
      })
    this.sharedBrowserLaunching = launching
    return await launching
  }

  private handleSharedBrowserDisconnected(browser: Browser): void {
    if (this.stopping) return
    this.logger.warn('[Pool] Shared browser disconnected, relaunching all attached workers...')
    this.sharedBrowser = null
    this.sharedBrowserVia = null
    for (const worker of this.workers.values()) {
      if (worker.browser === browser) {
        this.clearWsReconnectTimer(worker)
        this.cancelReadyWaiters(worker.workerId)
        worker.browser = null
        worker.page = null
        worker.ready = false
        worker.wsConnected = false
        worker.taskDeadline = null
        worker.abortSent = false
        this.onWorkerCleanup?.(worker.workerId)
        this.failBusyTask(worker, `Render worker ${worker.workerId} crashed during export`)
        void this.launchWorker(worker).catch((err) =>
          this.logger.error(`[Pool] Worker ${worker.workerId} relaunch failed`, err)
        )
      }
    }
  }

  private async terminateBrowser(browser: Browser): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        browser.close(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            const proc = (
              browser as unknown as { process?: () => { kill?: (sig?: string) => void } | null }
            ).process?.()
            try {
              proc?.kill?.('SIGKILL')
            } catch {
              // ignore kill error
            }
            resolve()
          }, BROWSER_CLOSE_TIMEOUT_MS)
          timer.unref?.()
        })
      ])
    } catch {
      // ignore
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async launchWorker(worker: WorkerState, launchArgs?: string[]): Promise<void> {
    if (worker.relaunchTimer) {
      clearTimeout(worker.relaunchTimer)
      worker.relaunchTimer = null
    }
    if (this.stopping || worker.launching) return
    worker.launching = true
    worker.ready = false
    worker.wsConnected = false
    worker.webglRenderer = null

    const args = launchArgs || baseLaunchArgs(this.config)
    const useShared = this.isSharedBrowserEnabled()
    const workerUrl = this.buildWorkerUrl(worker.workerId)

    try {
      const { browser, via } = useShared
        ? await this.acquireSharedBrowser(args)
        : await this.launchBrowser(args, { remoteDebuggingPort: false, initialUrl: workerUrl })
      if (this.stopping) {
        if (!useShared) {
          await browser.close().catch(() => undefined)
        }
        return
      }
      worker.browser = browser

      if (!useShared) {
        browser.on('disconnected', () => {
          // 主动回收已把 worker.browser 清空；旧浏览器不能触发第二次重启。
          if (worker.browser === browser) this.handleBrowserDisconnected(worker)
        })
      }

      await this.openWorkerPage(worker)
      if (!this.stopping && worker.ready) {
        this.logger.info(
          `[Pool] Worker ${worker.workerId} ready (browser: ${via}${useShared ? ', shared' : ''}, recycle every ${
            this.config.render.workerRecycleExports || '∞'
          } exports)`
        )
      }
    } catch (err) {
      this.logger.error(`[Pool] Worker ${worker.workerId} launch failed`, err)
      await this.closeBrowser(worker)
      if (!this.stopping) {
        worker.relaunchTimer = setTimeout(() => {
          worker.relaunchTimer = null
          if (!this.stopping) {
            void this.launchWorker(worker).catch(() => undefined)
          }
        }, RELAUNCH_DELAY_MS)
        worker.relaunchTimer.unref?.()
      }
    } finally {
      worker.launching = false
    }

    if (!this.stopping && worker.browser && !worker.wsConnected && !worker.recovering) {
      this.logger.warn(`[Pool] Worker ${worker.workerId} disconnected during launch, recovering...`)
      void this.recoverWorker(worker)
    }
  }

  private handleUnexpectedPageLoss(worker: WorkerState, page: Page, reason: string): void {
    if (worker.page !== page || this.stopping || worker.recovering) return
    this.logger.warn(`[Pool] Worker ${worker.workerId} page ${reason}, recovering...`)
    this.clearWsReconnectTimer(worker)
    worker.page = null
    worker.ready = false
    worker.wsConnected = false
    worker.taskDeadline = null
    worker.abortSent = false
    this.onWorkerCleanup?.(worker.workerId)
    this.failBusyTask(worker, `Render worker ${worker.workerId} page ${reason} during export`)

    void this.recoverWorker(worker)
  }

  private buildWorkerUrl(workerId: string): string {
    const tokenQuery = this.bridgeToken ? `&token=${encodeURIComponent(this.bridgeToken)}` : ''
    return `http://127.0.0.1:${this.config.server.port}/?worker=${workerId}${tokenQuery}`
  }

  private async openWorkerPage(worker: WorkerState): Promise<void> {
    // 先关旧页：WS flap 后重复 newPage 会累积多个带 WebGL 上下文的页面
    if (worker.page) {
      const oldPage = worker.page
      worker.page = null
      try {
        await oldPage.close()
      } catch {
        /* 旧页可能已随导航/崩溃销毁 */
      }
    }

    const page = await worker.browser!.newPage()
    if (this.stopping) {
      await page.close().catch(() => undefined)
      return
    }
    worker.page = page
    worker.wsConnected = false

    const pageWithEvents = page as unknown as {
      on?: (event: string, fn: () => void) => void
    }
    pageWithEvents.on?.('crash', () => this.handleUnexpectedPageLoss(worker, page, 'crashed'))
    pageWithEvents.on?.('close', () => this.handleUnexpectedPageLoss(worker, page, 'closed'))

    const ready = this.waitForReady(worker.workerId)

    try {
      await page.goto(this.buildWorkerUrl(worker.workerId), {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      })

      await ready.promise
    } catch (err) {
      ready.cancel()
      if (worker.page === page) {
        worker.page = null
        await page.close().catch(() => undefined)
      }
      throw err
    }

    await this.probeWebGL(worker)
    if (this.stopping || worker.page !== page || !worker.wsConnected) return
    worker.ready = true
    this.flushBufferedTasks()
  }

  private waitForReady(workerId: string): { promise: Promise<void>; cancel: () => void } {
    let waiterEntry: ReadyWaiter | null = null
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const removeWaiter = (): void => {
      if (!waiterEntry) return
      const list = this.readyWaiters.get(workerId)
      if (list) {
        const idx = list.indexOf(waiterEntry)
        if (idx >= 0) list.splice(idx, 1)
        if (list.length === 0) this.readyWaiters.delete(workerId)
      }
    }

    let resolveFn!: () => void
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        removeWaiter()
        reject(new Error(`Worker ${workerId} not ready within ${WORKER_READY_TIMEOUT_MS}ms`))
      }, WORKER_READY_TIMEOUT_MS)

      waiterEntry = {
        resolve: () => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          timer = null
          resolve()
        },
        cancel: () => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          timer = null
          removeWaiter()
          resolve()
        }
      }

      const waiters = this.readyWaiters.get(workerId) || []
      waiters.push(waiterEntry)
      this.readyWaiters.set(workerId, waiters)
    })

    return {
      promise,
      cancel: () => {
        if (waiterEntry) waiterEntry.cancel()
        else if (!settled) {
          settled = true
          if (timer) clearTimeout(timer)
          resolveFn()
        }
      }
    }
  }

  private logWebGLRenderer(workerId: string, renderer: string): void {
    this.logger.info(`[Pool] Worker ${workerId} WebGL renderer: ${renderer}`)
    if (renderer === 'NO_WEBGL' || /swiftshader|software|llvmpipe/i.test(renderer)) {
      this.logger.warn(
        `[Pool] Worker ${workerId} is NOT using hardware GPU acceleration (renderer: ${renderer})!`
      )
    }
  }

  private async probeWebGL(worker: WorkerState): Promise<void> {
    if (!worker.page) return
    if ((worker.page as unknown as { isDirect?: boolean }).isDirect) {
      // Direct Chromium pages report their WebGL renderer over `/bridge/ws` (`bridge:webgl-info`)
      // to avoid ever opening a CDP session for `page.evaluate()`.
      return
    }
    try {
      // 探测代码以字符串形式注入执行（宿主 TS 环境无 DOM 类型）
      const renderer = (await worker.page.evaluate(`(() => {
        const canvas = document.createElement('canvas')
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
        if (!gl) return 'NO_WEBGL'
        const ext = gl.getExtension('WEBGL_debug_renderer_info')
        if (!ext) return String(gl.getParameter(gl.RENDERER))
        return String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || 'UNKNOWN')
      })()`)) as string
      worker.webglRenderer = renderer
      this.logWebGLRenderer(worker.workerId, renderer)
    } catch (err) {
      this.logger.warn(`[Pool] Worker ${worker.workerId} WebGL probe failed`, err)
    }
  }

  private handleBrowserDisconnected(worker: WorkerState): void {
    if (this.stopping) return
    this.logger.warn(`[Pool] Worker ${worker.workerId} browser disconnected, relaunching...`)
    this.clearWsReconnectTimer(worker)
    this.cancelReadyWaiters(worker.workerId)
    worker.browser = null
    worker.page = null
    worker.ready = false
    worker.wsConnected = false
    worker.taskDeadline = null
    worker.abortSent = false
    this.onWorkerCleanup?.(worker.workerId)
    this.failBusyTask(worker, `Render worker ${worker.workerId} crashed during export`)

    void this.launchWorker(worker).catch((err) =>
      this.logger.error(`[Pool] Worker ${worker.workerId} relaunch failed`, err)
    )
  }

  private async closeBrowser(worker: WorkerState): Promise<void> {
    if (worker.relaunchTimer) {
      clearTimeout(worker.relaunchTimer)
      worker.relaunchTimer = null
    }
    this.clearWsReconnectTimer(worker)
    this.cancelReadyWaiters(worker.workerId)
    this.onWorkerCleanup?.(worker.workerId)

    const page = worker.page
    const browser = worker.browser
    const isShared = Boolean(browser && browser === this.sharedBrowser)
    worker.browser = null
    worker.page = null
    worker.ready = false
    worker.wsConnected = false

    if (page) {
      try {
        await page.close()
      } catch {
        // ignore
      }
    }
    if (browser && !isShared) {
      await this.terminateBrowser(browser)
    }
  }

  // ----- 事件入口（main 接线到 WsHub）-----

  handleWorkerReady(workerId: string): void {
    const worker = this.workers.get(workerId)
    const wasReconnecting = Boolean(worker?.wsReconnectTimer)
    if (worker) {
      this.clearWsReconnectTimer(worker)
      worker.wsConnected = true
      if (
        !this.stopping &&
        !worker.launching &&
        !worker.recovering &&
        worker.page &&
        this.isBrowserAlive(worker)
      ) {
        worker.ready = true
      }
    }
    if (wasReconnecting) {
      this.logger.info(
        `[Pool] Worker ${workerId} bridge reconnected (busyTaskId=${worker?.busyTaskId ?? 'none'})`
      )
      if (worker && !worker.busy) {
        this.flushBufferedTasks()
      }
    } else {
      this.logger.info(`[Pool] Worker ${workerId} bridge connected`)
    }
    const waiters = this.readyWaiters.get(workerId)
    if (waiters) {
      this.readyWaiters.delete(workerId)
      for (const waiter of waiters) waiter.resolve()
    }
  }

  handleWorkerMessage(workerId: string, message: WorkerMessage): void {
    if (message.type === 'api:export-result') {
      const result = message.args[0] as ExportResultPayload
      this.logger.info(
        `[Pool] export-result fields: ${Object.keys(result || {}).join(',')} timings=${JSON.stringify(result?.timings ?? null)}`
      )
      const worker = this.workers.get(workerId)

      if (worker && worker.busyTaskId === result.taskId) {
        this.releaseWorker(worker)
        this.emitExportResult(result.taskId, result)
      } else {
        this.logger.warn(
          `[Pool] Export-result for unknown/mismatched task: worker=${workerId}, taskId=${result?.taskId}`
        )
      }
      return
    }

    if (message.type === 'bridge:webgl-info') {
      const worker = this.workers.get(workerId)
      if (worker) {
        const renderer = String(message.args?.[0] ?? 'UNKNOWN')
        worker.webglRenderer = renderer
        this.logWebGLRenderer(workerId, renderer)
      }
      return
    }

    if (message.type === 'electron:on-error') {
      this.logger.error(`[Pool] Worker ${workerId} reported error`, message.args[0])
    }
  }

  handleWorkerDisconnected(workerId: string): void {
    const worker = this.workers.get(workerId)
    if (worker) {
      worker.wsConnected = false
    }
    if (!worker || !worker.browser || this.stopping || worker.recovering || worker.launching) return

    // 导出进行中若浏览器与页面仍存活（如 frames-stream 高负载导致的 WS 瞬断），
    // 给页面侧 browser-bridge（每 2s 自动重连）保留宽限窗口，避免过早杀死正在渲染的浏览器。
    if (worker.busyTaskId && this.isBrowserAndPageAlive(worker)) {
      if (worker.wsReconnectTimer) return
      worker.ready = false
      this.logger.warn(
        `[Pool] Worker ${worker.workerId} WS disconnected during task ${worker.busyTaskId}, ` +
          `waiting up to ${WS_RECONNECT_GRACE_MS}ms for reconnect`
      )
      worker.wsReconnectTimer = setTimeout(() => {
        worker.wsReconnectTimer = null
        if (
          worker.wsConnected ||
          this.stopping ||
          worker.recovering ||
          worker.launching ||
          !worker.browser
        ) {
          return
        }
        this.logger.warn(
          `[Pool] Worker ${worker.workerId} WS failed to reconnect within ${WS_RECONNECT_GRACE_MS}ms, recovering...`
        )
        worker.ready = false
        worker.taskDeadline = null
        worker.abortSent = false
        this.onWorkerCleanup?.(workerId)
        this.failBusyTask(worker, `Render worker ${worker.workerId} connection lost during export`)
        void this.recoverWorker(worker)
      }, WS_RECONNECT_GRACE_MS)
      worker.wsReconnectTimer.unref?.()
      return
    }

    this.clearWsReconnectTimer(worker)
    worker.ready = false
    worker.taskDeadline = null
    worker.abortSent = false
    this.onWorkerCleanup?.(workerId)
    this.failBusyTask(worker, `Render worker ${worker.workerId} connection lost during export`)

    void this.recoverWorker(worker)
  }

  // ----- ExportDispatcher -----

  /** 释放 worker（含按导出次数回收），并冲刷排队的任务 */
  private releaseWorker(worker: WorkerState): void {
    this.clearWsReconnectTimer(worker)
    const wasPrep = worker.busyIsPrep
    const finishedTaskId = worker.busyTaskId ?? ''
    worker.busy = false
    worker.busyTaskId = null
    worker.busyIsPrep = false
    worker.taskDeadline = null
    worker.abortSent = false
    this.onWorkerCleanup?.(worker.workerId)

    // segmentPrepareOnly 与 __seg 分段子任务不计入回收计数，
    // 避免准备阶段或分段导出中途触发浏览器冷重启导致并行 worker 丢失与计数虚高。
    const isSubTask =
      wasPrep || (finishedTaskId !== '' && this.segmentCoordinator.isSubTask(finishedTaskId))
    if (!isSubTask) {
      worker.exportsCompleted++
      worker.exportsSinceRecycle++
      if (this.isSharedBrowserEnabled()) {
        this.sharedBrowserExportsSinceRecycle++
        if (this.shouldRecycleSharedBrowser()) {
          void this.recycleSharedBrowser().catch((err) =>
            this.logger.error('[Pool] Shared browser recycle failed', err)
          )
          return
        }
      }
      // 页面回收：按导出次数重建，防止 Live2D/Cubism 内存累积
      const recycleAt = this.config.render.workerRecycleExports
      if (recycleAt > 0 && worker.exportsSinceRecycle >= recycleAt) {
        const completedSinceRecycle = worker.exportsSinceRecycle
        worker.exportsSinceRecycle = 0
        worker.recycleCount++
        this.logger.info(
          `[Pool] Recycling worker ${worker.workerId} after ${completedSinceRecycle} exports (recycle #${worker.recycleCount}, lifetime=${worker.exportsCompleted})`
        )
        void this.recoverWorker(worker).catch((err) =>
          this.logger.error(`[Pool] Worker ${worker.workerId} recycle relaunch failed`, err)
        )
      }
    }

    this.flushBufferedTasks()
  }

  private shouldRecycleSharedBrowser(): boolean {
    if (!this.isSharedBrowserEnabled() || this.stopping || this.sharedBrowserRecycling) {
      return false
    }
    const threshold = this.config.render.sharedBrowserRecycleExports
    if (!threshold || threshold <= 0 || !this.sharedBrowser) return false
    if (this.sharedBrowserExportsSinceRecycle < threshold) return false
    if (this.bufferedTasks.length > 0) return false
    for (const w of this.workers.values()) {
      if (w.busy || w.launching || w.recovering) return false
    }
    return true
  }

  private async recycleSharedBrowser(): Promise<void> {
    if (this.stopping || this.sharedBrowserRecycling || !this.sharedBrowser) return
    this.sharedBrowserRecycling = true
    const count = this.sharedBrowserExportsSinceRecycle
    this.sharedBrowserExportsSinceRecycle = 0
    this.sharedBrowserRecycleCount++
    this.logger.info(
      `[Pool] Recycling shared browser after ${count} exports to release GPU DRM memory (recycle #${this.sharedBrowserRecycleCount})`
    )
    const allWorkers = Array.from(this.workers.values())
    for (const w of allWorkers) {
      w.recovering = true
      w.ready = false
      w.exportsSinceRecycle = 0
      this.clearWsReconnectTimer(w)
      this.cancelReadyWaiters(w.workerId)
      this.onWorkerCleanup?.(w.workerId)
    }
    const oldBrowser = this.sharedBrowser
    this.sharedBrowser = null
    this.sharedBrowserVia = null
    for (const w of allWorkers) {
      const p = w.page
      w.browser = null
      w.page = null
      w.wsConnected = false
      if (p) {
        await p.close().catch(() => undefined)
      }
    }
    await this.terminateBrowser(oldBrowser)
    try {
      const args = baseLaunchArgs(this.config)
      const LAUNCH_CONCURRENCY = 2
      for (let i = 0; i < allWorkers.length; i += LAUNCH_CONCURRENCY) {
        const batch = allWorkers.slice(i, i + LAUNCH_CONCURRENCY)
        await Promise.all(batch.map((w) => this.launchWorker(w, args)))
      }
    } finally {
      for (const w of allWorkers) {
        w.recovering = false
      }
      this.sharedBrowserRecycling = false
      this.flushBufferedTasks()
    }
  }

  dispatch(task: ExportTask): void {
    if (
      !this.stopping &&
      Date.now() < task.addedAt + task.timeoutMs &&
      !this.segmentCoordinator.isSubTask(task.taskId) &&
      this.segmentCoordinator.shouldUseParallelSegments(task)
    ) {
      this.segmentCoordinator.start(task)
      return
    }
    this.dispatchDirect(task)
  }

  private dispatchDirect(task: ExportTask): void {
    if (this.stopping || Date.now() >= task.addedAt + task.timeoutMs) {
      this.emitExportResult(task.taskId, {
        taskId: task.taskId,
        success: false,
        error: this.stopping
          ? 'Render pool is stopping'
          : 'Export timed out before rendering started'
      })
      return
    }

    const worker = this.pickIdleWorker()
    if (!worker || !this.hasEnoughFreeMemory()) {
      // 第二道防线：防止内部调用方绕过 VideoApiServer HTTP 队列无界塞入 bufferedTasks。
      if (this.bufferedTasks.length >= this.maxBufferedTasks) {
        const error = `Render pool buffered queue full (maxBufferedTasks=${this.maxBufferedTasks})`
        this.logger.error(`[Pool] Rejecting task ${task.taskId}: ${error}`)
        this.emitExportResult(task.taskId, { taskId: task.taskId, success: false, error })
        return
      }
      // 正常情况下 VideoApiServer 的并发上限保证有空闲 worker；此处仅兜底
      // （含内存护栏暂缓派发——由看门狗巡检周期内的 flushBufferedTasks 重试）
      this.bufferedTasks.push(task)
      this.logger.warn(
        `[Pool] No idle worker for task ${task.taskId}, buffered (buffered=${this.bufferedTasks.length})`
      )
      return
    }

    worker.busy = true
    worker.busyTaskId = task.taskId
    worker.busyIsPrep = task.videoConfig?.segmentPrepareOnly === true
    worker.abortSent = false
    worker.taskDeadline = task.addedAt + task.timeoutMs
    this.taskHooks?.onTaskStart?.(worker.workerId, task.taskId)

    const payload = {
      taskId: task.taskId,
      story: task.story,
      outputPath: task.outputPath,
      videoConfig: task.videoConfig,
      // TTS/BGM 配置由宿主统一下发，渲染器不再读配置文件。
      // 角色名按 models.yaml 展开"全名/短名"双别名——剧本 speaker 可能用任一形式
      tts: { ...this.config.tts, characters: this.expandTtsCharacterAliases() },
      bgm: { ...this.config.bgm }
    }

    const ttsCharacters = payload.tts.characters
    const weightedCharacters = ttsCharacters.filter(
      (character) => character.gptWeightsPath && character.sovitsWeightsPath
    ).length
    this.logger.info(
      `[Pool] TTS characters dispatched: total=${ttsCharacters.length}, withWeights=${weightedCharacters}`
    )

    const sent = this.hub.send(worker.workerId, { type: 'api:start-export', args: [payload] })
    if (!sent) {
      worker.ready = false
      worker.wsConnected = false
      worker.busy = false
      worker.busyTaskId = null
      worker.busyIsPrep = false
      worker.taskDeadline = null
      worker.abortSent = false
      this.onWorkerCleanup?.(worker.workerId)
      this.emitExportResult(task.taskId, {
        taskId: task.taskId,
        success: false,
        error: `Failed to send task to worker ${worker.workerId}`
      })
      void this.recoverWorker(worker)
    }
  }

  cancel(taskId: string): Promise<void> {
    if (this.segmentCoordinator.hasJob(taskId)) {
      return this.segmentCoordinator.cancel(taskId)
    }

    const bufferedIndex = this.bufferedTasks.findIndex((task) => task.taskId === taskId)
    if (bufferedIndex !== -1) {
      this.bufferedTasks.splice(bufferedIndex, 1)
      this.logger.info(`[Pool] Cancelled buffered task ${taskId}`)
      const subWaiter = this.subTaskWaiters.get(taskId)
      if (subWaiter) {
        this.subTaskWaiters.delete(taskId)
        subWaiter({
          taskId,
          success: false,
          error: 'Export cancelled by user'
        })
      }
      return this.taskHooks?.onTaskCancel
        ? Promise.resolve(this.taskHooks.onTaskCancel(taskId))
        : Promise.resolve()
    }

    // 通知渲染页中止当前导出。worker 保持 busy 直到收到 export-result，
    // 不会被派新任务；否则 HTTP 超时只取消等待，渲染还会跑完并写盘，
    // 白白阻塞下一个排队的任务（单 worker 时直接卡死）。
    for (const worker of this.workers.values()) {
      if (worker.busyTaskId === taskId) {
        if (!worker.abortSent) {
          // 取消从现在起计宽限，不能让无响应页面继续占用 worker 直到原任务超时。
          // 重复取消也不能延长宽限期。
          worker.taskDeadline = Math.min(worker.taskDeadline ?? Date.now(), Date.now())
          worker.abortSent = true
          const sent = this.hub.send(worker.workerId, { type: 'api:abort-export', args: [taskId] })
          this.logger.info(
            `[Pool] Abort sent to ${worker.workerId} for task ${taskId} (sent=${sent})`
          )
        }
        return this.taskHooks?.onTaskCancel
          ? Promise.resolve(this.taskHooks.onTaskCancel(taskId))
          : Promise.resolve()
      }
    }
    this.logger.info(`[Pool] Cancel requested for task ${taskId} (no busy worker)`)
    return this.taskHooks?.onTaskCancel
      ? Promise.resolve(this.taskHooks.onTaskCancel(taskId))
      : Promise.resolve()
  }

  /**
   * 看门狗巡检：渲染端挂起（既不返回 export-result 也不崩溃/断连）时，
   * 超期先补发 abort，宽限后仍无响应则强制回收页面并失败任务——
   * 避免单个卡死任务把 worker 永久占死、bufferedTasks 无限堆积。
   */
  private checkWatchdog(): void {
    const now = Date.now()
    for (const worker of this.workers.values()) {
      if (!worker.busy || worker.taskDeadline === null) continue

      if (now >= worker.taskDeadline + WATCHDOG_GRACE_MS) {
        const taskId = worker.busyTaskId
        this.logger.error(
          `[Pool] Worker ${worker.workerId} watchdog timeout for task ${taskId}, ` +
            `force-recycling page`
        )
        // 回调可能同步派发下一任务；先隔离旧 worker，避免把新任务派到即将关闭的页。
        this.clearWsReconnectTimer(worker)
        worker.ready = false
        worker.busy = false
        worker.busyTaskId = null
        worker.busyIsPrep = false
        worker.taskDeadline = null
        worker.abortSent = false
        if (taskId) {
          void Promise.resolve(this.taskHooks?.onTaskCancel?.(taskId)).catch(() => {})
          this.emitExportResult(taskId, {
            taskId,
            success: false,
            error: `Render worker ${worker.workerId} watchdog timeout (no export-result)`
          })
        }
        void this.recoverWorker(worker)
        continue
      }

      if (now >= worker.taskDeadline && !worker.abortSent) {
        this.logger.warn(
          `[Pool] Worker ${worker.workerId} task ${worker.busyTaskId} exceeded timeout, ` +
            `re-sending abort`
        )
        if (worker.busyTaskId) this.cancel(worker.busyTaskId)
      }
    }
  }

  /** 单次回收整个浏览器，释放失联页面/GPU 资源并避免断连回调重复重启。 */
  private async recoverWorker(worker: WorkerState): Promise<void> {
    if (this.stopping || worker.recovering) return
    worker.recovering = true
    worker.ready = false
    try {
      await this.closeBrowser(worker)
      await this.launchWorker(worker)
    } finally {
      worker.recovering = false
    }
  }

  /**
   * TTS 角色配置的名称别名展开：
   * config.tts.characters 里的 characterName 是用户配置的（通常为模型全名，如"晓山瑞希"），
   * 而剧本 Talk.speaker 可能用短名（"瑞希"，models.yaml shortName）或全名。
   * 为每个已配置角色补充短名条目，渲染端按 speaker 精确查找即可命中。
   */
  private expandTtsCharacterAliases(): TtsCharacter[] {
    const characters = this.config.tts.characters
    if (!this.catalog || characters.length === 0) return characters

    const models = this.catalog.get().models
    const shortNameByFullName = new Map<string, string>()
    for (const model of models) {
      if (model.shortName && !shortNameByFullName.has(model.name)) {
        shortNameByFullName.set(model.name, model.shortName)
      }
    }
    const existingKeys = new Set(characters.map((c) => `${c.characterName}\u0000${c.unit ?? ''}`))
    const expanded = [...characters]
    for (const entry of characters) {
      const shortName = shortNameByFullName.get(entry.characterName)
      const key = `${shortName ?? ''}\u0000${entry.unit ?? ''}`
      if (shortName && shortName !== entry.characterName && !existingKeys.has(key)) {
        existingKeys.add(key)
        expanded.push({ ...entry, characterName: shortName })
      }
    }
    if (expanded.length !== characters.length) {
      this.logger.info(
        `[Pool] TTS characters expanded with short-name aliases: ${expanded.map((c) => `${c.characterName}${c.unit ? `(${c.unit})` : ''}`).join(', ')}`
      )
    }
    return expanded
  }

  /**
   * 优先选择已完成导出次数最少的空闲 worker（次数相同时按 w1..wN 顺序），
   * 使多 worker 均匀分摊内存与回收节奏，避免所有 worker 同时进入回收或单个 worker 过载。
   */
  private pickIdleWorker(): WorkerState | null {
    if (this.sharedBrowserRecycling) return null
    let idle: WorkerState | null = null
    let bestExports = Number.MAX_SAFE_INTEGER

    for (const worker of this.workers.values()) {
      if (worker.ready && !worker.busy && worker.exportsCompleted < bestExports) {
        idle = worker
        bestExports = worker.exportsCompleted
      }
    }
    return idle
  }

  /**
   * 计算当前可用内存（MB），在 Linux Docker 容器中同时感知宿主机 `/proc/meminfo` 与 cgroup v2/v1 限额，
   * 取两者较小值，防止容器 cgroup 接近上限时误判内存充足导致 OOM kill。
   */
  private getAvailableMemoryMb(): number | null {
    try {
      if (process.platform === 'linux') {
        let availMb: number | null = null
        try {
          const meminfo = fs.readFileSync('/proc/meminfo', 'utf-8')
          const match = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/)
          if (match) {
            availMb = Number(match[1]) / 1024
          }
        } catch {
          // ignore
        }

        const cgroupAvailMb = this.readLinuxCgroupAvailableMb()
        if (cgroupAvailMb !== null) {
          availMb = availMb !== null ? Math.min(availMb, cgroupAvailMb) : cgroupAvailMb
        }
        return availMb ?? os.freemem() / (1024 * 1024)
      }
      return os.freemem() / (1024 * 1024)
    } catch {
      return null
    }
  }

  private readLinuxCgroupAvailableMb(): number | null {
    // cgroup v2
    try {
      const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf-8').trim()
      if (maxRaw && maxRaw !== 'max') {
        const limitBytes = Number(maxRaw)
        if (Number.isFinite(limitBytes) && limitBytes > 0 && limitBytes < 1e15) {
          const currentBytes = Number(
            fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf-8').trim()
          )
          if (Number.isFinite(currentBytes) && currentBytes >= 0) {
            let inactiveFileBytes = 0
            try {
              const stat = fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf-8')
              const match = stat.match(/^inactive_file\s+(\d+)/m)
              if (match) inactiveFileBytes = Number(match[1]) || 0
            } catch {
              // ignore
            }
            const workingSet = Math.max(0, currentBytes - inactiveFileBytes)
            return Math.max(0, limitBytes - workingSet) / (1024 * 1024)
          }
        }
      }
    } catch {
      // not cgroup v2 or unreadable
    }

    // cgroup v1 fallback
    try {
      const limitBytes = Number(
        fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf-8').trim()
      )
      if (Number.isFinite(limitBytes) && limitBytes > 0 && limitBytes < 1e15) {
        const usageBytes = Number(
          fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf-8').trim()
        )
        if (Number.isFinite(usageBytes) && usageBytes >= 0) {
          let inactiveFileBytes = 0
          try {
            const stat = fs.readFileSync('/sys/fs/cgroup/memory/memory.stat', 'utf-8')
            const match = stat.match(/^total_inactive_file\s+(\d+)/m)
            if (match) inactiveFileBytes = Number(match[1]) || 0
          } catch {
            // ignore
          }
          const workingSet = Math.max(0, usageBytes - inactiveFileBytes)
          return Math.max(0, limitBytes - workingSet) / (1024 * 1024)
        }
      }
    } catch {
      // not cgroup v1 or unreadable
    }
    return null
  }

  /**
   * 内存护栏（render.minFreeMemoryMb > 0 时生效）：
   * 可用内存过低时暂缓派发，避免 OOM killer 在导出中途杀掉 Chrome。
   * 探测失败时不拦截（宁可尝试也不无限搁置任务）。
   */
  private hasEnoughFreeMemory(): boolean {
    const minMb = this.config.render.minFreeMemoryMb
    if (minMb <= 0) return true
    const availMb = this.getAvailableMemoryMb()
    return availMb === null ? true : availMb >= minMb
  }

  private flushBufferedTasks(): void {
    if (this.stopping) return
    while (this.bufferedTasks.length > 0) {
      // 内存护栏未解除时不 shift，避免 dispatch 再次缓冲形成空转
      if (!this.hasEnoughFreeMemory()) return
      const worker = this.pickIdleWorker()
      if (!worker) return
      const task = this.bufferedTasks.shift()!
      this.dispatchDirect(task)
    }
  }
}
