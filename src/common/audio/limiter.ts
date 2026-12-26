/**
 * Shared -1 dBFS soft-knee audio limiter (browser + pure tests; Rust twin in mss-audio mix.rs).
 * Pure module: zero Node/DOM/WebAudio imports so it can be used from both web and host builds.
 *
 * Linear up to `LIMITER_KNEE` (0.75 ≈ -2.5 dBFS), then a tanh knee asymptotically approaching
 * `LIMITER_CEILING` (0.8912509 ≈ -1 dBFS), so summed stems never hard-clip into square waves.
 */
export const LIMITER_KNEE = 0.75
export const LIMITER_CEILING = 0.8912509
export const LIMITER_RANGE = LIMITER_CEILING - LIMITER_KNEE

/** Returns a bounded float sample in [-LIMITER_CEILING, LIMITER_CEILING] (non-finite -> 0). */
export function softLimitSample(x: number): number {
  if (!Number.isFinite(x)) return 0
  const ax = Math.abs(x)
  if (ax <= LIMITER_KNEE) return x
  const sign = x < 0 ? -1 : 1
  const limited = LIMITER_KNEE + LIMITER_RANGE * Math.tanh((ax - LIMITER_KNEE) / LIMITER_RANGE)
  return sign * Math.min(LIMITER_CEILING, limited)
}

/**
 * Soft-limits then quantizes to a signed PCM16 integer.
 * Uses half-away-from-zero rounding on both signs to match Rust `f32::round()` (and avoids
 * the −0.5 LSB bias of truncating `as i16` / bare Int16Array assignment).
 */
export function floatToI16SoftLimited(x: number): number {
  // floor(0.8912509 * 32768) = 29204: rounding at the asymptotic ceiling must never round up
  // past -1 dBFS (0.8912509 * 32768 = 29204.5095 would otherwise round to 29205 on negatives).
  const maxCeilingInt = Math.floor(LIMITER_CEILING * 32768)
  const limited = softLimitSample(x)
  const scaled = limited < 0 ? limited * 32768 : limited * 32767
  const rounded = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled)
  return Math.max(-maxCeilingInt, Math.min(maxCeilingInt, rounded))
}
