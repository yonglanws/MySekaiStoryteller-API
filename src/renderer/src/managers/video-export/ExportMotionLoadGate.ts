/**
 * 导出中未进缓存的动作文件要走真实 XHR。帧泵在计数大于 0 时不得推进虚拟时间：
 * fetch 走墙钟，故事步走假时钟，两者叠在一起会把下载耗时写进片段时间戳。
 * 预览和非导出路径不调用这里。
 */
let depth = 0
const waiters: Array<() => void> = []

/**
 * 等待动作加载的兜底上限。正常几百个动作文件几十秒内到齐；超时说明下载/回调
 * 已经丢了（页面复用残留、XHR 悬挂等），此时必须放行帧泵——宁可个别片段
 * 时间戳失真并留下告警，也不允许整单导出永久冻死。
 */
export const EXPORT_MOTION_LOAD_TIMEOUT_MS = 60_000

function release(): void {
  if (depth !== 0) return
  const pending = waiters.splice(0, waiters.length)
  for (const wake of pending) wake()
}

export function beginExportMotionLoad(): void {
  depth++
}

export function endExportMotionLoad(): void {
  depth = Math.max(0, depth - 1)
  release()
}

export function isExportMotionLoadPending(): boolean {
  return depth > 0
}

/**
 * 等动作加载完成。返回 true = 计数归零正常放行；false = 超过 timeoutMs 被兜底放行
 * （计数已强制归零，调用方应记录告警）。
 */
export function waitForExportMotionLoads(
  timeoutMs: number = EXPORT_MOTION_LOAD_TIMEOUT_MS
): Promise<boolean> {
  if (depth === 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (released: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(released)
    }
    waiters.push(() => finish(true))
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        // 先以 false 结算自己的等待，再清空计数唤醒其他等待者（它们视为正常放行）
        finish(false)
        depth = 0
        release()
      }, timeoutMs)
    }
  })
}

/** 导出取消或退出导出模式时清掉悬挂的等待，避免下一轮帧泵停住。 */
export function resetExportMotionLoads(): void {
  depth = 0
  release()
}
