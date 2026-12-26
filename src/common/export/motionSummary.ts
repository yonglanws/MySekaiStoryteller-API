import type { DiagnosticMotionEvent, ExportDiagnostics } from '../types/ExportDiagnostics'

export type MotionSummaryEvent = Pick<
  DiagnosticMotionEvent,
  'event' | 'name' | 'previous' | 'standingPose' | 'playedMs' | 'clipDurationMs'
>

export interface MotionSummaryCounts {
  motionEvents: number
  motionStarts: number
  motionInterrupts: number
}

/** LayoutAppear fallback standing-pose name heuristic (kept as fallback for older logs). */
export function isStandingPoseName(name: string | undefined): boolean {
  if (!name) return false
  return /(?:^|-)(?:default|stand)\d*$/i.test(name)
}

/**
 * Only real mid-play motion cuts count as motionInterrupts: excludes LayoutAppear static
 * standing poses and normal switches after the previous clip already played clipDurationMs.
 */
export function isRealMotionInterrupt(event: MotionSummaryEvent): boolean {
  if (event.event !== 'interrupted') return false
  if (event.standingPose === true) return false
  if (isStandingPoseName(event.previous ?? event.name)) return false
  if (
    typeof event.playedMs === 'number' &&
    typeof event.clipDurationMs === 'number' &&
    event.clipDurationMs > 0 &&
    event.playedMs >= event.clipDurationMs
  ) {
    return false
  }
  return true
}

/** Shared summary aggregation used by both single-piece ExportDiagnostics and segment merges. */
export function summarizeMotionEvents<T extends MotionSummaryEvent>(
  motions: readonly T[]
): MotionSummaryCounts & { interruptEvents: T[] } {
  let motionStarts = 0
  const interruptEvents: T[] = []
  for (const event of motions) {
    if (event.event === 'started') motionStarts++
    if (isRealMotionInterrupt(event)) interruptEvents.push(event)
  }
  return {
    motionEvents: motions.length,
    motionStarts,
    motionInterrupts: interruptEvents.length,
    interruptEvents
  }
}

export interface SegmentDiagnosticsEntry {
  segmentIndex: number
  startFrame?: number
  diagnostics?: ExportDiagnostics | null
}

/**
 * Merges motion trace from rendered segment results into the prepared diagnostics snapshot.
 * - Tags each merged event with its 0-based `segmentIndex` and sorts by `(segmentIndex, seq)`.
 * - Recomputes `summary.motionEvents` / `motionStarts` / `motionInterrupts` with shared rules.
 * - Merges segment anomalies with non-motion prepared anomalies (deduped, segment order); never
 *   re-runs cross-segment snippetIndex inference to avoid cross-boundary false positives.
 * - Falls back to `prepared.diagnostics.motions` when segments return no motions.
 */
export function mergeSegmentMotionDiagnostics(
  base: ExportDiagnostics | undefined,
  segmentEntries: readonly SegmentDiagnosticsEntry[]
): ExportDiagnostics | undefined {
  if (!base) return undefined

  const ordered = [...segmentEntries].sort(
    (a, b) => a.segmentIndex - b.segmentIndex || (a.startFrame ?? 0) - (b.startFrame ?? 0)
  )

  const tagged: DiagnosticMotionEvent[] = []
  for (const entry of ordered) {
    const segMotions = entry.diagnostics?.motions
    if (!Array.isArray(segMotions)) continue
    for (const ev of segMotions) {
      tagged.push({ ...ev, segmentIndex: entry.segmentIndex })
    }
  }

  const mergedMotions: DiagnosticMotionEvent[] =
    tagged.length > 0 ? tagged : (base.motions ?? []).map((ev) => ({ ...ev }))

  mergedMotions.sort(
    (a, b) => (a.segmentIndex ?? -1) - (b.segmentIndex ?? -1) || (a.seq ?? 0) - (b.seq ?? 0)
  )

  const counts = summarizeMotionEvents(mergedMotions)

  const anySegmentDiagnostics = ordered.some((e) => Boolean(e.diagnostics))
  let mergedAnomalies: string[]
  if (anySegmentDiagnostics) {
    const baseNonMotion = (base.anomalies ?? []).filter(
      (line) => !/动作 .+ 播放 \d+ms 就被打断/.test(line)
    )
    const segAnomalies: string[] = []
    for (const entry of ordered) {
      if (!entry.diagnostics || !Array.isArray(entry.diagnostics.anomalies)) continue
      for (const line of entry.diagnostics.anomalies) {
        if (typeof line === 'string') segAnomalies.push(line)
      }
    }
    mergedAnomalies = Array.from(new Set([...baseNonMotion, ...segAnomalies]))
  } else {
    mergedAnomalies = [...(base.anomalies ?? [])]
  }

  return {
    ...base,
    summary: {
      ...base.summary,
      motionEvents: counts.motionEvents,
      motionStarts: counts.motionStarts,
      motionInterrupts: counts.motionInterrupts,
      anomalies: mergedAnomalies.length
    },
    motions: mergedMotions,
    anomalies: mergedAnomalies
  }
}
