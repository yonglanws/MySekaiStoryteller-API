import * as fs from 'node:fs'
import path from 'node:path'
import { isStrictlyWithinRoot, normalizePathForCompare } from '../bridge/bridgeSecurity'

export interface TempSweepOptions {
  /** 要清扫的根目录（调用方传入 os.tmpdir() 或隔离的测试目录） */
  tmpDir: string
  /** 最大保留时长（毫秒）：按目录自身 mtime 与第一层子项 mtime 的最大值计算 */
  maxAgeMs: number
  nowMs?: number
  /** 目录/文件名前缀白名单（仅匹配 S 自建的 mss-* 专属前缀，不匹配通用 playwright_ 等） */
  prefixes?: readonly string[]
  /** 额外文件名正则（如孤立的 .mss-frames-video-*.mp4） */
  filePatterns?: readonly RegExp[]
  /** 活动注册路径：候选路径与其互为子路径或相等时一律跳过不删 */
  activePaths?: Iterable<string>
  /** 目录内第一层最多 stat 的子项数量（有界开销，默认 50） */
  maxChildrenToStat?: number
}

/**
 * 判断候选路径是否与任一活跃注册路径重叠（相等或互为祖先/子路径）。
 */
export function isTempPathRelatedToActive(
  candidatePath: string,
  activePaths: Iterable<string>
): boolean {
  const candidate = path.resolve(candidatePath)
  const normCandidate = normalizePathForCompare(candidate)
  for (const activeRaw of activePaths) {
    if (!activeRaw) continue
    const active = path.resolve(activeRaw)
    const normActive = normalizePathForCompare(active)
    if (normCandidate === normActive) return true
    if (isStrictlyWithinRoot(candidate, active) || isStrictlyWithinRoot(active, candidate)) {
      return true
    }
  }
  return false
}

/**
 * 清扫超期的导出临时目录/文件：
 * - 只处理 `prefixes` 或 `filePatterns` 命中的条目；
 * - 命中活跃路径注册表的条目一律跳过；
 * - 目录超期判定取 `max(dirStat.mtimeMs, 前 50 个第一层子项 mtimeMs 最大值)`，
 *   因此目录 mtime 虽旧、但内部子文件仍在持续写入的目录绝不会被误删。
 */
export function sweepStaleTempEntries(options: TempSweepOptions): {
  filesCleaned: number
  cleanedBytes: number
  skippedActive: number
} {
  const now = options.nowMs ?? Date.now()
  const prefixes = options.prefixes ?? []
  const filePatterns = options.filePatterns ?? []
  const activePaths = options.activePaths
    ? Array.from(options.activePaths).filter((p): p is string => Boolean(p))
    : []
  const maxChildren = options.maxChildrenToStat ?? 50

  let filesCleaned = 0
  let cleanedBytes = 0
  let skippedActive = 0

  let entries: string[]
  try {
    entries = fs.readdirSync(options.tmpDir)
  } catch {
    return { filesCleaned, cleanedBytes, skippedActive }
  }

  for (const name of entries) {
    const matched =
      prefixes.some((prefix) => name.startsWith(prefix)) || filePatterns.some((re) => re.test(name))
    if (!matched) continue

    const fullPath = path.join(options.tmpDir, name)
    try {
      if (isTempPathRelatedToActive(fullPath, activePaths)) {
        skippedActive++
        continue
      }
      const stats = fs.statSync(fullPath)
      if (!stats.isFile() && !stats.isDirectory()) continue

      let latestMtimeMs = stats.mtimeMs
      if (stats.isDirectory() && maxChildren > 0) {
        let children: string[] = []
        try {
          children = fs.readdirSync(fullPath).slice(0, maxChildren)
        } catch {
          children = []
        }
        for (const child of children) {
          try {
            const childStat = fs.statSync(path.join(fullPath, child))
            if (childStat.mtimeMs > latestMtimeMs) latestMtimeMs = childStat.mtimeMs
          } catch {
            // 子项被并发删除（ENOENT）时忽略
          }
        }
      }

      if (now - latestMtimeMs < options.maxAgeMs) continue

      if (stats.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true })
      } else {
        fs.unlinkSync(fullPath)
      }
      filesCleaned++
      cleanedBytes += stats.size
    } catch {
      // 并发删除或权限问题：忽略单项失败
    }
  }

  return { filesCleaned, cleanedBytes, skippedActive }
}
