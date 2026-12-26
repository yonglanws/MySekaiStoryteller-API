# Cross-repo golden numeric vectors (P2-8)

Pure numeric/protocol test fixtures shared by SekaiTheater (S), NotesTheater (N), and BandoriTheater (B) so that core formulas cannot drift across repositories without failing tests. **JSON data only — never evaluate strings from these files as code.**

Master generator (in S): `scripts/test-vectors/generate.mjs` (Node, zero external dependencies, deterministic output). N and B carry identical copies of the five JSON files plus this README.

## Files

1. `audio-soft-limiter.json` — `-1 dBFS` tanh soft-knee limiter (`KNEE = 0.75`, `CEILING = 0.8912509`, `RANGE = CEILING - KNEE`; non-finite → `0`; `|x| <= KNEE` passthrough; otherwise `sign(x) * min(CEILING, KNEE + RANGE * tanh((|x| - KNEE) / RANGE))`).
   - `"NaN"` / `"Infinity"` / `"-Infinity"` strings in `input` decode to IEEE non-finite numbers.
   - Compare with `abs(actual - expected) <= tolerance` (`1e-5`); for non-finite sentinels assert `actual === 0`.
2. `duck-envelope.json` — BGM duck envelope spans (`voice`: level `0.65`, curve `1 - (1-x)^1.5`; `se`: level `0.80`, linear curve). `endSample: null` means open-ended to buffer end (`start = min(s, N)`, `end = e == null ? N : min(max(e, start), N)`; release runs from clamped `end` only when `endSample !== null`).
   - Tolerance `5e-4` covers both `x = i/N` and `x = (i+1)/N` ramp conventions (maximum difference at 48 kHz is `<= 2.2e-5`). `samplePoints`, `minExpected`, `maxExpected`, and `rangeAssertions` are all compared with `tolerance`.
   - Mixed voice+se spans combine by per-sample `min`. Repos with separate voice/se envelope functions (B) should compose voice spans with their voice duck envelope and se spans with their SE duck envelope using per-sample `min`, or verify voice-only cases directly with `duck_gain = 0.65` (`SquareReverse`) and se-only cases with `0.80` (`Linear`).
3. `lipsync-60hz.json` — deterministic synthetic mono PCM spec: `0.5 s` silence, `1.0 s` sine (`440 Hz`, amplitude `0.4`, `phase = 2*PI*440*(i - 24000)/48000`), `1.5 s` silence at `48 kHz` (`144000` samples).
   - All repos assert `timingBounds` on their own 60 Hz envelope/track (`values` array ordered by 60 Hz step index).
   - S and N additionally assert `snReferenceSpotChecks` (official 60 Hz RMS curve at `targetValueScale = 1.0`, tolerance `1e-3`).
4. `bridge-header-16b.json` — 16-byte little-endian frame header: bytes `0..4` `u32 LE streamId`, `4` `u8 kind`, `5` `u8 flags`, `6..8` `u16 LE reserved (0)`, `8..16` `u64 LE offsetOrCount` (`BigInt(offsetOrCountDecimal)`).
   - Encoding must produce the exact 16 bytes given in `hex`; decoding `hex` must yield the listed fields (including `u64::MAX` append sentinel and values `> 2^53` where applicable — compare 64-bit field as `bigint` decimal string).
   - Kinds: `writeFileAt = 1`, `pipeFrame = 2`, `repeatFrame = 3`, `pipeFrameChunk = 4`.
5. `wait-and-delay-units.json` — timing unit safety properties (`nonNegative`, finite, upper bounds, and `aiContinuityScan` continuity without thousand-fold cliffs). Each repo asserts its own declared unit contract (`S`: `delay` seconds / `Wait.data.duration` ms; `B`: `*Sec` seconds; `N`: seconds).

## Source & license note

Expected numeric values and byte sequences are mathematical facts produced from independent formula specifications (`Math.tanh`, `Math.pow`, `Math.sin`, LE integer encodings), not copied from any repository's source code. Each repository runs these vectors in its own test suite (`node:test` / Vitest / Rust `#[test]` with `serde_json`).
