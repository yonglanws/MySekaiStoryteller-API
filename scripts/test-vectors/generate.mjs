// Independent formula-based generator for cross-repo golden vectors (P2-8).
// Pure data output; no code is evaluated from JSON by consumers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Default output is <repo>/test-vectors regardless of cwd; pass an explicit CLI arg to override.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const defaultOutDir = path.join(repoRoot, 'test-vectors');
const outDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultOutDir;
fs.mkdirSync(outDir, { recursive: true });

const round12 = (v) => (Number.isFinite(v) ? Number(v.toPrecision(15)) : v);

// ---------------------------------------------------------------------------
// 1. audio-soft-limiter.json
// Spec: KNEE=0.75, CEILING=0.8912509, RANGE=CEILING-KNEE.
// non-finite -> 0; |x|<=KNEE -> x; else sign(x)*min(CEILING, KNEE+RANGE*tanh((|x|-KNEE)/RANGE)).
// ---------------------------------------------------------------------------
const KNEE = 0.75;
const CEILING = 0.8912509;
const RANGE = CEILING - KNEE;
function softLimit(x) {
  if (!Number.isFinite(x)) return 0;
  if (Math.abs(x) <= KNEE) return x;
  return Math.sign(x) * Math.min(CEILING, KNEE + RANGE * Math.tanh((Math.abs(x) - KNEE) / RANGE));
}
const limiterInputs = [-2, -1.5, -0.8912509, -0.75, -0.5, 0, 0.5, 0.75, 0.8912509, 1.0, 1.5, 2, 'NaN', 'Infinity', '-Infinity'];
const softLimiterDoc = {
  schema: 'theater-golden/v1/audio-soft-limiter',
  description: '-1 dBFS tanh soft-knee peak limiter. JSON string sentinels "NaN"/"Infinity"/"-Infinity" decode to IEEE non-finite numbers. Expected y computed from spec formula (not copied from any repo source).',
  knee: KNEE,
  ceiling: CEILING,
  tolerance: 1e-5,
  cases: limiterInputs.map((input) => {
    const x = typeof input === 'string' ? Number(input) : input;
    return { input, expected: softLimit(x) };
  }),
};

// ---------------------------------------------------------------------------
// 2. duck-envelope.json
// Spec: per span: start=min(s,N); end=(e==null?N:min(max(e,start),N));
// span [start,end) min level; release if e!=null from clamped end to min(N, end+releaseSamples)
// with curve SquareReverse(p=1.5) for voice / linear (p=1) for se and x=j/releaseSamples.
// Note: Bandori uses x=(i+1)/N; max deviation between i/N and (i+1)/N is <= 0.35*1.5/24000 ~ 2.2e-5,
// so case tolerance 5e-4 covers both conventions while catching wrong level/curve/bounds.
// ---------------------------------------------------------------------------
function evalDuck(spans, N, sr, levelOverride = null, curveExpOverride = null, bConvention = false) {
  const gains = new Float64Array(N).fill(1.0);
  for (const span of spans) {
    const kind = span.kind === 'se' ? 'se' : 'voice';
    const level = levelOverride ?? (kind === 'se' ? 0.8 : 0.65);
    const p = curveExpOverride ?? (kind === 'se' ? 1.0 : 1.5);
    const releaseSamples = Math.max(1, Math.round(0.5 * sr));
    const start = Math.min(span.startSample, N);
    const end = span.endSample == null ? N : Math.min(Math.max(span.endSample, start), N);
    for (let i = start; i < end; i++) {
      if (level < gains[i]) gains[i] = level;
    }
    if (span.endSample != null && releaseSamples > 0) {
      const releaseStart = end;
      const releaseEnd = Math.min(N, releaseStart + releaseSamples);
      for (let idx = releaseStart; idx < releaseEnd; idx++) {
        const i = idx - releaseStart + (bConvention ? 1 : 0);
        const x = Math.min(1, Math.max(0, i / releaseSamples));
        const curve = 1 - Math.pow(1 - x, p);
        const v = level + (1 - level) * curve;
        if (v < gains[idx]) gains[idx] = v;
      }
    }
  }
  return Array.from(gains);
}

const N_DUCK = 48000;
const duckSpecs = [
  {
    name: 'normal-voice',
    spans: [{ startSample: 12000, endSample: 18000, kind: 'voice' }],
    pointIndices: [0, 11999, 12000, 15000, 17999, 18000, 24000, 29999, 30000, 47999],
    rangeAssertions: [
      { from: 0, to: 12000, min: 1.0, max: 1.0 },
      { from: 12000, to: 18000, min: 0.65, max: 0.65 },
      { from: 42000, to: 48000, min: 1.0, max: 1.0 },
    ],
  },
  {
    name: 'overlapping-voice-and-se',
    spans: [
      { startSample: 6000, endSample: 15000, kind: 'voice' },
      { startSample: 9000, endSample: 21000, kind: 'se' },
    ],
    pointIndices: [5999, 6000, 9500, 14999, 15000, 21000, 25000, 30000, 45000],
    rangeAssertions: [{ from: 9000, to: 15000, min: 0.65, max: 0.65 }],
  },
  {
    name: 'start-greater-than-end',
    spans: [{ startSample: 30000, endSample: 10000, kind: 'voice' }],
    pointIndices: [0, 29999, 30000, 36000, 48000 - 1],
    rangeAssertions: [{ from: 0, to: 30000, min: 1.0, max: 1.0 }],
  },
  {
    name: 'end-beyond-total',
    spans: [{ startSample: 40000, endSample: 999999, kind: 'voice' }],
    pointIndices: [0, 39999, 40000, 45000, 47999],
    rangeAssertions: [
      { from: 0, to: 40000, min: 1.0, max: 1.0 },
      { from: 40000, to: 48000, min: 0.65, max: 0.65 },
    ],
  },
  {
    name: 'both-beyond-total',
    spans: [{ startSample: 999000, endSample: 1000000, kind: 'voice' }],
    pointIndices: [0, 24000, 47999],
    rangeAssertions: [{ from: 0, to: 48000, min: 1.0, max: 1.0 }],
  },
  {
    name: 'open-ended-voice',
    spans: [{ startSample: 12000, endSample: null, kind: 'voice' }],
    pointIndices: [0, 11999, 12000, 30000, 47999],
    rangeAssertions: [
      { from: 0, to: 12000, min: 1.0, max: 1.0 },
      { from: 12000, to: 48000, min: 0.65, max: 0.65 },
    ],
  },
];
const duckDoc = {
  schema: 'theater-golden/v1/duck-envelope',
  description: 'BGM duck envelope spans. endSample null = open-ended to buffer end. Case tolerance 5e-4 covers both release x=i/N and x=(i+1)/N conventions (difference <=2.2e-5 at sr=48000); rangeAssertions apply with tolerance too. Maps kind voice -> level 0.65 curve 1-(1-x)^1.5, kind se -> level 0.80 curve linear; repos whose internal API applies voice curve to BGM only should map spans of kind voice onto their voice duck function and kind se spans onto their SE-equivalent duck function (for mixed cases assert min semantics).',
  sampleRate: 48000,
  totalSamples: N_DUCK,
  tolerance: 5e-4,
  cases: duckSpecs.map((c) => {
    const g = evalDuck(c.spans, N_DUCK, 48000);
    return {
      name: c.name,
      spans: c.spans,
      samplePoints: c.pointIndices.map((index) => ({ index, expected: round12(g[index]) })),
      minExpected: round12(g.reduce((a, b) => Math.min(a, b), Infinity)),
      maxExpected: round12(g.reduce((a, b) => Math.max(a, b), -Infinity)),
      rangeAssertions: c.rangeAssertions,
    };
  }),
};

// Self-check rangeAssertions consistency against formula g for every duck case.
for (let ci = 0; ci < duckSpecs.length; ci++) {
  const spec = duckSpecs[ci];
  const g = evalDuck(spec.spans, N_DUCK, 48000);
  const docCase = duckDoc.cases[ci];
  for (const ra of docCase.rangeAssertions) {
    for (let i = ra.from; i < ra.to; i++) {
      if (!(g[i] >= ra.min - duckDoc.tolerance && g[i] <= ra.max + duckDoc.tolerance)) {
        throw new Error(`rangeAssertions inconsistent with spec formula in ${spec.name}: index ${i} has g=${g[i]} outside [${ra.min}, ${ra.max}]`);
      }
    }
  }
}

// Verify B convention passes within tolerance
for (const c of duckDoc.cases) {
  const spec = duckSpecs.find((s) => s.name === c.name);
  const gB = evalDuck(spec.spans, N_DUCK, 48000, null, null, true);
  const expectedArr = evalDuck(spec.spans, N_DUCK, 48000);
  for (let i = 0; i < N_DUCK; i++) {
    if (Math.abs(gB[i] - expectedArr[i]) > duckDoc.tolerance) {
      throw new Error(`B convention exceeds duck tolerance in ${c.name} at ${i}`);
    }
  }
}
// Mutation sensitivity check (must fail against golden points)
{
  const badLevel = evalDuck(duckSpecs[0].spans, N_DUCK, 48000, 0.8);
  const golden = evalDuck(duckSpecs[0].spans, N_DUCK, 48000);
  if (!(Math.abs(badLevel[15000] - golden[15000]) > duckDoc.tolerance)) throw new Error('duck mutation check failed');
}

// ---------------------------------------------------------------------------
// 3. lipsync-60hz.json
// ---------------------------------------------------------------------------
const srLip = 48000;
function synthPcm() {
  const n = srLip * 3; // 3.0s
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = i < 24000 ? 0 : i < 72000 ? 0.4 * Math.sin((2 * Math.PI * 440 * (i - 24000)) / srLip) : 0;
  }
  return out;
}
function sNOfficialLipEnvelope(pcm, sampleRate, tvs = 1.0) {
  const samples = pcm.length;
  const stepSamples = Math.floor(sampleRate / 60);
  const maxSteps = Math.ceil(samples / stepSamples) + 64;
  const values = [];
  let prev = 0;
  for (let step = 0; step < maxSteps; step++) {
    const end = Math.floor((step / 60) * sampleRate);
    const begin = Math.max(0, end - stepSamples);
    let rms = 0;
    if (begin < samples && end > begin) {
      const stop = Math.min(end, samples);
      let energy = 0;
      for (let i = begin; i < stop; i++) energy += pcm[i] * pcm[i];
      rms = Math.sqrt(energy / Math.max(1, stop - begin));
    }
    const a = rms * tvs;
    const shaped = a * Math.pow(a + 1, tvs * 1.75);
    const target = rms <= 0 || !Number.isFinite(rms) || shaped < 0.06 ? 0 : Math.min(1, Math.max(0.2, shaped));
    const kt = prev < 0.1 ? 0.6 : Math.abs(target - prev) < 0.1 ? 0.2 : 0.25;
    let value = target * kt + prev * (1 - kt);
    prev = value;
    if (begin >= samples && value < 0.001) {
      values.push(0);
      break;
    }
    values.push(value);
  }
  return values;
}
const pcm = synthPcm();
const refLip = sNOfficialLipEnvelope(pcm, srLip, 1.0);
const spotSteps = [0, 28, 29, 30, 31, 32, 33, 34, 35, 40, 60, 89, 90, 91, 92, 95, 100, 105, 110, 115, 120].filter((s) => s < refLip.length);
const lipDoc = {
  schema: 'theater-golden/v1/lipsync-60hz',
  description: 'Deterministic synthetic signal: 0.5s silence, 1.0s sine 440Hz amplitude 0.4 (phase = 2*PI*440*(i-24000)/48000), 1.5s silence at 48kHz mono. Tests synthesize PCM from this spec directly (never eval formula strings). timingBounds are universal timing invariants across S/N 60Hz envelopes and B/N precomputed tracks; snReferenceSpotChecks assert the S/N official 60Hz RMS curve (targetValueScale=1.0) at tolerance 1e-3.',
  signal: {
    sampleRate: 48000,
    channels: 1,
    totalSamples: 144000,
    fps: 60,
    segments: [
      { type: 'silence', startSample: 0, endSampleExclusive: 24000 },
      { type: 'sine', startSample: 24000, endSampleExclusive: 72000, frequencyHz: 440, amplitude: 0.4, phaseOriginSample: 24000 },
      { type: 'silence', startSample: 72000, endSampleExclusive: 144000 },
    ],
  },
  timingBounds: {
    mustBeZeroStepRange: [0, 29],
    firstNonZeroStepRange: [30, 33],
    activeMeanStepRange: [40, 88],
    activeMeanRange: [0.15, 1.0],
    quietTailStepRange: [130, 178],
    quietTailMaxValue: 0.001,
    releaseStepIfPresentMaxValue: 0.002,
  },
  snReferenceSpotChecks: {
    targetValueScale: 1.0,
    tolerance: 1e-3,
    points: spotSteps.map((step) => ({ step, expected: round12(refLip[step]) })),
  },
};

// ---------------------------------------------------------------------------
// 4. bridge-header-16b.json
// Layout: 0..4 u32 LE streamId, 4 u8 kind, 5 u8 flags, 6..8 u16 reserved(0), 8..16 u64 LE offsetOrCount.
// ---------------------------------------------------------------------------
const headerCasesSpec = [
  { name: 'write-file-at-zero-offset', streamId: 1, kind: 1, flags: 0, offset: '0' },
  { name: 'write-file-at-append-sentinel', streamId: 7, kind: 1, flags: 0, offset: '18446744073709551615' },
  { name: 'pipe-frame-default', streamId: 42, kind: 2, flags: 0, offset: '1' },
  { name: 'pipe-frame-dedup-flag', streamId: 3, kind: 2, flags: 2, offset: '5' },
  { name: 'repeat-frame-count', streamId: 99, kind: 3, flags: 0, offset: '37' },
  { name: 'chunk-first', streamId: 12, kind: 4, flags: 1, offset: '0' },
  { name: 'chunk-last-large-seq', streamId: 12, kind: 4, flags: 2, offset: '1234567890123' },
  { name: 'max-u32-stream-and-64bit-count', streamId: 4294967295, kind: 2, flags: 0, offset: '72623859724405768' }, // 0x0102030405060708
];
function encodeHeaderHex(c) {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(c.streamId >>> 0, 0);
  b.writeUInt8(c.kind & 0xff, 4);
  b.writeUInt8(c.flags & 0xff, 5);
  b.writeUInt16LE(0, 6);
  b.writeBigUInt64LE(BigInt(c.offset), 8);
  return b.toString('hex');
}
const bridgeDoc = {
  schema: 'theater-golden/v1/bridge-header-16b',
  description: '16-byte little-endian bridge frame header. offsetOrCountDecimal is an unsigned decimal integer string (64-bit safe, includes u64::MAX append sentinel and values > 2^53? note all here <=2^63, parse via BigInt). Bytes 6..8 reserved are 0 on encode.',
  headerBytes: 16,
  kinds: { writeFileAt: 1, pipeFrame: 2, repeatFrame: 3, pipeFrameChunk: 4 },
  flags: { writeFileAt: 0, chunkFirst: 1, pipeDedup: 2, chunkLast: 2 },
  appendOffsetDecimal: '18446744073709551615',
  cases: headerCasesSpec.map((c) => ({
    name: c.name,
    streamId: c.streamId,
    kind: c.kind,
    flags: c.flags,
    reserved: 0,
    offsetOrCountDecimal: c.offset,
    hex: encodeHeaderHex(c),
  })),
};

// ---------------------------------------------------------------------------
// 5. wait-and-delay-units.json
// ---------------------------------------------------------------------------
const waitDoc = {
  schema: 'theater-golden/v1/wait-and-delay-units',
  description: 'Cross-repo timing unit safety invariants at AI/raw normalization boundaries. Each repo asserts its own declared unit contract (S: snippet.delay seconds, Wait.data.duration ms, raw API caps; B: *Sec fields in seconds with storySchema bounds; N: all-seconds snippet delays/durations) plus universal non-negativity, finiteness, upper bound, and continuity (no thousand-fold step cliff) properties.',
  rawProbeInputs: [-100, -1, -0.001, 0, 0.001, 0.5, 1, 2.5, 5, 6, 10, 15, 19.99, 20, 30, 500, 1000, 86400, 1e9],
  aiContinuityScan: {
    targetDescription: 'S host AI waitDelayToMs (and analogous raw delay-to-ms heuristic) scanned in ms-equivalent output',
    from: 15,
    to: 30,
    step: 0.5,
    maxAdjacentDeltaMs: 2000,
  },
  sContracts: {
    snippetDelayUnit: 'seconds',
    snippetDelayMaxSeconds: 15,
    waitDataDurationUnit: 'ms',
    aiWaitMaxDurationMs: 8000,
    rawWaitMaxDurationMs: 30000,
  },
  bContracts: {
    durationUnit: 'seconds',
    nonNegativeRequired: true,
    maxVideoSeconds: 900,
    recommendedWaitBeatMaxSec: 30,
  },
  nContracts: {
    durationUnit: 'seconds',
    nonNegativeRequired: true,
  },
};

function checkTimingBounds(vals, bounds, label) {
  for (let i = bounds.mustBeZeroStepRange[0]; i < bounds.mustBeZeroStepRange[1]; i++) {
    if (!(vals[i] === 0)) throw new Error(`${label}: expected exact 0 at ${i}, got ${vals[i]}`);
  }
  let firstNz = -1;
  for (let i = 0; i < vals.length; i++) if (vals[i] > 0) { firstNz = i; break; }
  if (!(firstNz >= bounds.firstNonZeroStepRange[0] && firstNz <= bounds.firstNonZeroStepRange[1])) {
    throw new Error(`${label}: firstNonZero ${firstNz} out of range`);
  }
  const mean = (a, b) => vals.slice(a, b).reduce((x, y) => x + y, 0) / (b - a);
  const actMean = mean(bounds.activeMeanStepRange[0], bounds.activeMeanStepRange[1]);
  if (!(actMean >= bounds.activeMeanRange[0] && actMean <= bounds.activeMeanRange[1])) {
    throw new Error(`${label}: activeMean ${actMean} out of range`);
  }
  for (let i = bounds.quietTailStepRange[0]; i <= bounds.quietTailStepRange[1] && i < vals.length; i++) {
    if (!(vals[i] <= bounds.quietTailMaxValue)) throw new Error(`${label}: quietTail[${i}]=${vals[i]} > ${bounds.quietTailMaxValue}`);
  }
}
checkTimingBounds(refLip, lipDoc.timingBounds, 'S-reference');

const files = {
  'audio-soft-limiter.json': softLimiterDoc,
  'duck-envelope.json': duckDoc,
  'lipsync-60hz.json': lipDoc,
  'bridge-header-16b.json': bridgeDoc,
  'wait-and-delay-units.json': waitDoc,
};

for (const [name, doc] of Object.entries(files)) {
  fs.writeFileSync(path.join(outDir, name), JSON.stringify(doc, null, 2) + '\n', 'utf8');
}
console.log(`Wrote ${Object.keys(files).length} vector files to ${outDir}`);

// Determinism self-check: re-serialize and compare exact bytes.
for (const [name, doc] of Object.entries(files)) {
  const onDisk = fs.readFileSync(path.join(outDir, name), 'utf8');
  if (onDisk !== JSON.stringify(doc, null, 2) + '\n') throw new Error(`Non-deterministic serialization: ${name}`);
}
// Sensitivity proof: wrong ceiling 0.95 fails limiter tolerance on input 2.
const mutatedCeilingY = 0.75 + (0.95 - 0.75) * Math.tanh((2 - 0.75) / (0.95 - 0.75));
if (Math.abs(mutatedCeilingY - softLimit(2)) <= softLimiterDoc.tolerance) {
  throw new Error('Limiter ceiling mutation was NOT caught by vectors!');
}
console.log('Determinism + mutation sensitivity self-checks PASSED.');
console.log('Ref lipsync length:', refLip.length, 'last nonzero index:', refLip.reduce((acc, v, i) => (v !== 0 ? i : acc), -1));
