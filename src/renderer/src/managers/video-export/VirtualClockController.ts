import { Ticker } from 'pixi.js'
import * as FakeTimers from '@sinonjs/fake-timers'
import { STORY_FPS } from '../../../../common/official/timing'
import { ExportLogger } from './ExportLogger'

/** 假时钟计时器里这份步进要用的字段；其余字段不依赖。 */
interface FakeTimerEntry {
  id: number
  callAt: number
  createdAt: number
  func?: (...args: unknown[]) => void
  args?: unknown[]
}

/** 单个故事步内允许排空的同帧续体上限；正常动画远低于此，超出说明有 0ms 轮询死等。 */
export const SAME_FRAME_TIMER_CAP = 1024

/**
 * 虚拟时钟控制器（fast 导出模式核心）。
 *
 * 用 @sinonjs/fake-timers 接管页面内的计时 API（setTimeout/setInterval/
 * requestAnimationFrame/performance.now/Date），然后由帧泵按**固定 1/60 故事步**
 * 推进虚拟时间。
 *
 * 关键点（对齐 sse-core time.rs 的固定 1/60 与 sse-live2d runtime 的每步 update）：
 * - 导出期间 Ticker.shared 不启动、autoStart=false，rAF 不再驱动模型；
 *   帧泵每个故事步显式调用一次 `Ticker.shared.update(该步虚拟时刻)`。
 * - 每次 update 的 elapsedMS 精确等于 1000/60，deltaTime 恒为 1（不再受 16ms rAF 影响）。
 * - 故事步数由帧泵按 `floor((k+1)×60/fps) − floor(k×60/fps)` 累加，非整除帧率
 *   不会用 ceil 放大剧情时间。
 *
 * 注意：
 * - fetch / decodeAudioData / WebSocket 等真实异步不受虚拟时钟影响；
 *   所有网络/解码类工作必须在 install() 之前完成。
 * - uninstall 时恢复 Ticker.shared 的 autoStart 与运行状态。
 */
export class VirtualClockController {
  private readonly logger = new ExportLogger('VirtualClock')
  private clock: FakeTimers.Clock | null = null
  private wasTickerStarted: boolean = false
  private wasTickerAutoStart: boolean = true
  /** 安装前的真实 performance.now（用于统计真实耗时） */
  private readonly realNow: () => number
  /** 安装前的真实 setTimeout（TTS 等待等不能走虚拟时钟） */
  private readonly nativeSetTimeout: typeof setTimeout
  /** 非钳制的同帧宏任务让步通道（避免 Chromium setTimeout(0) 被钳制到 4–8ms） */
  private readonly sameFrameYieldResolvers: Array<() => void> = []
  private sameFrameChannel: MessageChannel | null = null
  /** 已推进的故事步数。整数毫秒按累计步数取，不能按单次调用重数。 */
  private storyStepsTaken = 0
  /** 故事步耗时分解（真实墙钟毫秒，用于定位导出瓶颈） */
  private readonly stepProfile = {
    steps: 0,
    tickerMs: 0,
    timerMs: 0,
    sameFrameAwaitMs: 0,
    flushMs: 0,
    onStepMs: 0,
    scanMs: 0,
    clockTickMs: 0,
    callbackMs: 0,
    timerFires: 0,
    maxPendingTimers: 0
  }

  /** 读取并清零故事步耗时分解 */
  takeStepProfile(): typeof this.stepProfile {
    const snapshot = { ...this.stepProfile }
    for (const key of Object.keys(this.stepProfile) as Array<keyof typeof this.stepProfile>) {
      this.stepProfile[key] = 0
    }
    return snapshot
  }

  /**
   * 诊断：假时钟里 pending 定时器按「来源」聚合，定位是谁在往时钟里堆定时器。
   * 55 实测 prepare 期间 pending 定时器涨到 1.2 万个，clock.tick 因此每步要 11ms。
   */
  private logPendingTimerSources(atStep: number): void {
    const timers = (this.clock as unknown as { timers?: Map<number, FakeTimerEntry> } | null)
      ?.timers
    if (!timers) return
    const histogram = new Map<string, number>()
    for (const entry of timers.values()) {
      let key = 'unknown'
      try {
        const fn = entry?.func as
          | (((...args: unknown[]) => unknown) & { name?: string; toString?: () => string })
          | undefined
        const source = String(fn?.toString?.() ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 110)
        const type = (entry as unknown as { type?: string })?.type ?? 'timeout'
        key = `${type} len=${fn?.length ?? '?'} ${fn?.name || 'anon'} :: ${source}`
      } catch {
        /* ignore */
      }
      histogram.set(key, (histogram.get(key) ?? 0) + 1)
    }
    const top = [...histogram.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
    this.logger.warn(
      `[Export] 步 ${atStep} pending 定时器 ${timers.size} 个，来源 top${top.length}：`
    )
    for (const [key, count] of top) {
      this.logger.warn(`[Export]   ${count} × ${key}`)
    }
  }

  constructor() {
    this.realNow = performance.now.bind(performance)
    this.nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
  }

  private fastSameFrameYield(): Promise<void> {
    if (typeof MessageChannel !== 'undefined') {
      if (!this.sameFrameChannel) {
        this.sameFrameChannel = new MessageChannel()
        this.sameFrameChannel.port1.onmessage = () => {
          const resolve = this.sameFrameYieldResolvers.shift()
          if (resolve) resolve()
        }
        // Avoid keeping Node event loop alive if a test/process exits early
        const port1 = this.sameFrameChannel.port1 as unknown as { unref?: () => void }
        const port2 = this.sameFrameChannel.port2 as unknown as { unref?: () => void }
        port1.unref?.()
        port2.unref?.()
      }
      return new Promise<void>((resolve) => {
        this.sameFrameYieldResolvers.push(resolve)
        this.sameFrameChannel!.port2.postMessage(null)
      })
    }
    return new Promise<void>((resolve) => {
      this.nativeSetTimeout(resolve, 0)
    })
  }

  install(): void {
    if (this.clock) {
      this.logger.warn('Virtual clock already installed')
      return
    }

    const wasStarted = Ticker.shared.started
    this.wasTickerAutoStart = Ticker.shared.autoStart
    // 停掉 Ticker.shared 并禁止自动重启：导出期间只允许帧泵显式 update
    try {
      Ticker.shared.autoStart = false
      Ticker.shared.stop()
    } catch {
      /* ignore */
    }

    let installedClock: FakeTimers.Clock | null = null
    try {
      installedClock = FakeTimers.install({
        toFake: [
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'requestAnimationFrame',
          'cancelAnimationFrame',
          'performance',
          'Date'
        ],
        shouldAdvanceTime: false
      })
      this.clock = installedClock
      this.wasTickerStarted = wasStarted
      this.storyStepsTaken = 0
      this.resetTickerTimebase()
      this.logPendingTimerSources(0)

      // 不再 start()：Ticker 的 rAF 会按假时钟 16ms 的频率回调，破坏固定 1/60 步进。
      // 帧泵通过 advanceStorySteps() 显式驱动。
    } catch (error) {
      // 安装抛错时必须立即回滚假时钟，避免污染全局计时器或卡死 Ticker.shared
      this.clock = null
      try {
        Ticker.shared.stop()
        Ticker.shared.autoStart = this.wasTickerAutoStart
      } catch {
        /* ignore */
      }
      if (installedClock) {
        try {
          installedClock.uninstall()
        } catch {
          /* ignore */
        }
      }
      this.resetTickerTimebase()
      if (wasStarted) {
        try {
          Ticker.shared.start()
        } catch {
          /* ignore */
        }
      }
      throw error
    }

    this.logger.info(`Virtual clock installed (fixed ${STORY_FPS}Hz story steps)`)
  }

  private resetTickerTimebase(): void {
    const ticker = Ticker.shared as unknown as { lastTime: number; _lastFrame?: number }
    ticker.lastTime = -1
    if (typeof ticker._lastFrame === 'number') {
      ticker._lastFrame = -1
    }
  }

  /**
   * 这一步开始前就排好、且到期点不超过 `deadline` 的计时器。
   * `tickAsync(FRAME_MS)` 做不到这个区分：它在回调的微任务里看到新注册的
   * `setTimeout(0)`（假时钟在 tick 期间把它记成 1ms）会当场再跑一次，
   * 开场每个瞬时片段因此多走 2 个故事步（实测 8 步 = 133ms）。
   */
  /** 第 `count` 个故事步结束时的整数毫秒：16,33,50,67,83,100…，30 步正好 500。 */
  private storyMillis(count: number): number {
    return Math.round((count * 1000) / 60)
  }

  private timersDueBy(deadline: number): FakeTimerEntry[] {
    const clockWithTimers = this.clock as unknown as {
      timers?: Map<number, FakeTimerEntry>
      timerHeap?: { peek?: () => FakeTimerEntry | undefined }
    } | null
    const timers = clockWithTimers?.timers
    if (!timers || typeof timers.values !== 'function') return []
    // Fast path: when fake-timers exposes a min-heap top beyond deadline, no timer is due (O(1)).
    const top = clockWithTimers?.timerHeap?.peek?.()
    if (top && typeof top.callAt === 'number' && top.callAt > deadline) return []
    const due: FakeTimerEntry[] = []
    for (const entry of timers.values()) {
      if (entry && typeof entry.callAt === 'number' && entry.callAt <= deadline) due.push(entry)
    }
    if (due.length > 1) {
      due.sort((a, b) => a.callAt - b.callAt)
    }
    return due
  }

  /**
   * 推进 `steps` 个固定 1/60 故事步；每步只调用一次 Ticker.shared.update。
   * 虚拟时刻取最近的整数毫秒（16,17,16,17,17…），30 步正好 500ms。
   * 直接 `tick(1000/60)` 时 30 步只有 499ms，正好落在帧边界的等待会被算到下一帧。
   */
  async advanceStorySteps(
    steps: number,
    onStep?: (nowMs: number) => boolean | void
  ): Promise<void> {
    if (!this.clock) throw new Error('Virtual clock not installed')
    const count = Math.max(0, Math.floor(steps))
    const ticker = Ticker.shared as Ticker & { lastTime: number }
    const clockWithHeap = this.clock as unknown as {
      timers?: Map<number, FakeTimerEntry>
      timerHeap?: { remove: (timer: FakeTimerEntry) => void }
    }
    for (let i = 0; i < count; i++) {
      const stepStart = this.realNow()
      const startNow = this.clock.now
      this.storyStepsTaken += 1
      const target = this.storyMillis(this.storyStepsTaken)
      // 有时长的计时器只认步进前就排好的：tickAsync 会把这一步里才注册的
      // setTimeout(500) 当场跑掉，短剧本每条瞬时片段因此多 33ms。
      // setTimeout(0) 例外。假时钟在 tick 期间把它记成 1ms，而它表达的是
      // 「这一帧的续体」；不在本帧触发的话，瞬时片段的启动会整体晚一帧。
      const scanStart = this.realNow()
      const due = this.timersDueBy(target + 1e-6)
      this.stepProfile.scanMs += this.realNow() - scanStart
      const pendingTimers = clockWithHeap.timers?.size ?? 0
      if (pendingTimers > this.stepProfile.maxPendingTimers) {
        this.stepProfile.maxPendingTimers = pendingTimers
      }
      const fired = new Set<number>()
      const timersStart = this.realNow()
      // 同帧续体（回调里再排的 ≤1ms 定时器）必须排空，但绝不能无限：
      // 0ms 轮询在假时钟里永远看不到时间前进，会把自己无限重排。超限就停在本步，
      // 剩余计时器留给下一故事步，宁可动画晚一帧也不让帧泵死在这一步里。
      let sameFrameFires = 0
      while (true) {
        if (++sameFrameFires > SAME_FRAME_TIMER_CAP) {
          this.logger.warn(
            `同帧续体超过 ${SAME_FRAME_TIMER_CAP} 次仍未排空（疑似 0ms 轮询死等），本步停止排空`
          )
          break
        }
        let entry = due.find((candidate) => !fired.has(candidate.id))
        if (!entry) {
          entry = this.timersDueBy(this.clock.now + 1e-6).find(
            (candidate) => !fired.has(candidate.id) && candidate.callAt - candidate.createdAt <= 1
          )
        }
        if (!entry || !clockWithHeap.timers?.has(entry.id)) {
          if (!entry) break
          fired.add(entry.id)
          continue
        }
        fired.add(entry.id)
        const delayMs = entry.callAt - entry.createdAt
        // callAt 用 parseInt(delay) 截断了不足 1ms 的余量。delay=500 在 166.667
        // 注册会落到 666 而不是 667，30 步的 500ms 保持因此少 1 帧。
        const dueAt =
          delayMs <= 1
            ? Math.round(entry.createdAt)
            : Math.min(target, Math.round(entry.createdAt + delayMs))
        if (dueAt > this.clock.now) {
          // 这里只是把时间推到该定时器的到期时刻，定时器马上由下面的代码自己触发；
          // clock.tick() 在 pending 定时器上万时每次都要全堆扫描，纯浪费。
          ;(this.clock as unknown as { now: number }).now = dueAt
        }
        clockWithHeap.timerHeap?.remove(entry)
        clockWithHeap.timers.delete(entry.id)
        // tick() 结束会清掉 duringTick。回调里的 setTimeout(0) 必须仍被记成 1ms，
        // 才算「本帧续体」；标志要在推进时刻之后再设。
        const clockState = this.clock as unknown as { duringTick: boolean }
        clockState.duringTick = true
        const callbackStart = this.realNow()
        try {
          entry.func?.apply(null, entry.args ?? [])
        } finally {
          clockState.duringTick = false
        }
        this.stepProfile.callbackMs += this.realNow() - callbackStart
        this.stepProfile.timerFires += 1
        // 回调的第一层续体（Promise resolve / .then / async-await）都在微任务队列，
        // 无需每次触发都让出宏任务给 Chromium 渲染调度器（55 实测每次宏任务让步耗 22.7ms，
        // 4510 次白烧 102.4s = 整段导出的 51%！）。先用纯微任务排空续体，仅每 64 次触发或
        // 同一帧内超时才做一次宏任务让步，兼顾事件循环响应与零调度器停顿。
        const awaitStart = this.realNow()
        for (let k = 0; k < 16; k++) await Promise.resolve()
        if ((this.stepProfile.timerFires & 63) === 0) {
          await this.fastSameFrameYield()
        }
        this.stepProfile.sameFrameAwaitMs += this.realNow() - awaitStart
      }
      this.stepProfile.timerMs += this.realNow() - timersStart
      if (this.clock.now < target) {
        // 本步到期计时器已经由上面的排空循环精确触发。此时若堆顶仍远在 target 之后，
        // 再调 clock.tick() 只会走 fake-timers 的 firstTimerInRange：堆顶不在区间时它会
        // 遍历整个堆（55 上 pending 定时器涨到 1.2 万，于是每步白扫 1.2 万条，全程 132s）。
        // 堆顶未到期时直接把 now 推到 target，语义等价（sinon 自己也是直接赋值 clock.now），
        // 只有确实有计时器落在 (now, target] 时才走 tick。
        const heap = this.clock as unknown as {
          timerHeap?: { peek?: () => FakeTimerEntry | undefined }
          now: number
        }
        let pendingDue = false
        try {
          pendingDue = this.timersDueBy(target + 1e-6).some((entry) => !fired.has(entry.id))
        } catch {
          pendingDue = true
        }
        if (!pendingDue) {
          heap.now = target
        } else {
          const tickStart = this.realNow()
          this.clock.tick(target - this.clock.now)
          this.stepProfile.clockTickMs += this.realNow() - tickStart
        }
      }
      const now = this.clock.now
      ticker.lastTime = now - (target - Math.round(startNow))
      const tickerStart = this.realNow()
      ticker.update(now)
      this.stepProfile.tickerMs += this.realNow() - tickerStart
      const onStepStart = this.realNow()
      const stepChanged = onStep?.(now)
      this.stepProfile.onStepMs += this.realNow() - onStepStart
      this.stepProfile.steps += 1
      if (
        this.storyStepsTaken === 64 ||
        this.storyStepsTaken === 512 ||
        this.storyStepsTaken === 4096
      ) {
        this.logPendingTimerSources(this.storyStepsTaken)
      }
      // 仅在本步有计时器触发或动画完成（或旧调用方未返回布尔值）时冲刷深层微任务链；
      // handler.resolve() 之后还有 runSnippet/finally/.then 多层续体，LayoutClear 串
      // delay→hide→move，64 次微任务可确保结束时间落在同一故事帧（0ms 漂移）。
      if (fired.size > 0 || stepChanged !== false) {
        const flushStart = this.realNow()
        for (let k = 0; k < 64; k++) await Promise.resolve()
        this.stepProfile.flushMs += this.realNow() - flushStart
      }
      void stepStart
    }
  }

  /** 推进虚拟时间 deltaMs 并等待期间触发的计时器回调完成 */
  async tick(deltaMs: number): Promise<void> {
    if (!this.clock) throw new Error('Virtual clock not installed')
    await this.clock.tickAsync(deltaMs)
  }

  /** 当前虚拟时间（等价于 performance.now()，只是语义更明确） */
  now(): number {
    return this.clock ? this.clock.performance.now() : this.realNow()
  }

  /** 真实墙钟时间（不受虚拟时钟影响），用于耗时统计 */
  realTimeMs(): number {
    return this.realNow()
  }

  /** 真实墙钟 sleep；虚拟时钟暂停时必须用这个，否则 setTimeout 永不触发 */
  realSleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.nativeSetTimeout(resolve, ms)
    })
  }

  uninstall(restoreStarted?: boolean): void {
    const clock = this.clock
    if (!clock) return
    // 先置空再卸载，即使后续抛出也不会二次卸载或留下悬挂状态
    this.clock = null
    const shouldRestart = restoreStarted ?? this.wasTickerStarted
    const restoreAutoStart = this.wasTickerAutoStart
    this.wasTickerStarted = false
    this.wasTickerAutoStart = true

    let tickerErr: unknown = null
    try {
      // 先停再卸，避免卸载瞬间 Ticker 又向假时钟注册 rAF
      Ticker.shared.stop()
    } catch (error) {
      tickerErr = error
    }

    try {
      clock.uninstall()
    } finally {
      this.resetTickerTimebase()
      try {
        Ticker.shared.autoStart = restoreAutoStart
      } catch {
        /* ignore */
      }
      const hasListeners = (Ticker.shared as unknown as { count?: number }).count ?? 0
      if (shouldRestart || (Ticker.shared.autoStart && hasListeners > 0)) {
        try {
          Ticker.shared.start()
        } catch (error) {
          tickerErr = tickerErr ?? error
        }
      }
    }

    if (tickerErr) {
      this.logger.warn('Failed to restore Ticker.shared cleanly during uninstall', tickerErr)
    }
    this.logger.info('Virtual clock uninstalled')
  }
}
