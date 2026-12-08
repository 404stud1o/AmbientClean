// Classic DSP noise removal, all in plain JS so it runs identically everywhere:
// biquad filters (RBJ cookbook), a Linkwitz-Riley crossover, a low-band
// transient compressor for footsteps, a spectral denoiser, a de-esser,
// EBU R128 / BS.1770 loudness normalisation and a look-ahead limiter.

import { getFFT, RealPairFFT } from "./fft.js";
import { VOICES, LANGUAGES, resolvePreset } from "./presets.js";

export const SR = 44100;

// ---------------------------------------------------------------- biquads
function norm(b0, b1, b2, a0, a1, a2) {
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
export function highpass(f, q = Math.SQRT1_2, fs = SR) {
  const w = (2 * Math.PI * f) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  return norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
}
export function lowpass(f, q = Math.SQRT1_2, fs = SR) {
  const w = (2 * Math.PI * f) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  return norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
}
export function notch(f, q, fs = SR) {
  const w = (2 * Math.PI * f) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  return norm(1, -2 * c, 1, 1 + al, -2 * c, 1 - al);
}
export function peaking(f, bwOct, gainDb, fs = SR) {
  const A = 10 ** (gainDb / 40), w = (2 * Math.PI * f) / fs, s = Math.sin(w), c = Math.cos(w);
  const al = s * Math.sinh(((Math.LN2 / 2) * bwOct * w) / s);
  return norm(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A);
}
function shelfHigh(f, gainDb, q, fs) {           // pyloudnorm's K-weighting stage 1
  const A = 10 ** (gainDb / 40), w = (2 * Math.PI * f) / fs, c = Math.cos(w), al = Math.sin(w) / (2 * q), sA = Math.sqrt(A);
  return norm(
    A * (A + 1 + (A - 1) * c + 2 * sA * al), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - 2 * sA * al),
    A + 1 - (A - 1) * c + 2 * sA * al, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - 2 * sA * al,
  );
}

/** Run a biquad over x in place (transposed direct form II, double-precision state). */
export function biquad(x, [b0, b1, b2, a1, a2]) {
  let z1 = 0, z2 = 0;
  for (let i = 0, n = x.length; i < n; i++) {
    const v = x[i], y = b0 * v + z1;
    z1 = b1 * v - a1 * y + z2;
    z2 = b2 * v - a2 * y;
    x[i] = y;
  }
  return x;
}
const both = (L, R, c) => { biquad(L, c); biquad(R, c); };

/** Linkwitz-Riley 4th-order split: returns low band, x becomes the high band. */
function splitLR4(x, f) {
  const lo = Float32Array.from(x);
  const lp = lowpass(f), hp = highpass(f);
  biquad(lo, lp); biquad(lo, lp);
  biquad(x, hp); biquad(x, hp);
  return lo;
}

// ---------------------------------------------------------------- dynamics
/** Footsteps / bumps: squash fast transients in the low band only. */
function handlingCompressor(L, R, split, thr) {
  const lowL = splitLR4(L, split), lowR = splitLR4(R, split);
  const atk = Math.exp(-1 / (SR * 0.001)), rel = Math.exp(-1 / (SR * 0.12)), inv = 1 / 10 - 1;
  let env = 0;
  for (let i = 0; i < L.length; i++) {
    const v = Math.max(Math.abs(lowL[i]), Math.abs(lowR[i]));
    env = v > env ? atk * env + (1 - atk) * v : rel * env + (1 - rel) * v;
    const g = env > thr ? (env / thr) ** inv : 1;           // ratio 10:1
    L[i] += lowL[i] * g; R[i] += lowR[i] * g;               // recombine bands
  }
}

/** De-esser: tame the 6 kHz+ band when it rivals the rest of the voice. */
function deEss(L, R, intensity) {
  const hiL = Float32Array.from(L), hiR = Float32Array.from(R);
  const loL = splitLR4(hiL, 6000), loR = splitLR4(hiR, 6000);   // hi* now hold the high band
  const aH = Math.exp(-1 / (SR * 0.001)), rH = Math.exp(-1 / (SR * 0.05));
  const aL = Math.exp(-1 / (SR * 0.005)), rL = Math.exp(-1 / (SR * 0.1));
  let eh = 0, el = 0;
  const thresh = 0.5, floor = 0.5;   // at most -6 dB on sibilants
  for (let i = 0; i < L.length; i++) {
    const h = Math.max(Math.abs(hiL[i]), Math.abs(hiR[i])), l = Math.max(Math.abs(loL[i]), Math.abs(loR[i]));
    eh = h > eh ? aH * eh + (1 - aH) * h : rH * eh + (1 - rH) * h;
    el = l > el ? aL * el + (1 - aL) * l : rL * el + (1 - rL) * l;
    const r = eh / (el + 1e-6);
    const g = r > thresh ? Math.max(floor, (thresh / r) ** intensity) : 1;
    L[i] = loL[i] + hiL[i] * g; R[i] = loR[i] + hiR[i] * g;
  }
}

/** Spectral noise reduction (like ffmpeg afftdn with noise tracking).
 *  Noise per bin = minimum of the smoothed power over the last ~1.1 s
 *  (minimum statistics), then a Wiener-style gain with a floor of -reductionDb. */
function spectralDenoise(L, R, reductionDb, onProgress) {
  const n = 2048, hop = 512, h = n / 2 + 1, N = L.length;
  const win = new Float64Array(n);
  for (let i = 0; i < n; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
  const rf = new RealPairFFT(n);
  const a = new Float64Array(n), b = new Float64Array(n);
  const ar = new Float64Array(h), ai = new Float64Array(h), br = new Float64Array(h), bi = new Float64Array(h);
  const ps = new Float64Array(h), subMin = new Float64Array(h).fill(Infinity), gPrev = new Float64Array(h).fill(1);
  const U = 6, V = 16, ring = Array.from({ length: U }, () => new Float64Array(h).fill(Infinity));
  const g = new Float64Array(h), gs = new Float64Array(h);
  const gmin = 10 ** (-reductionDb / 20), over = 1.6, bias = 1.5;
  const total = N + 2 * n, outL = new Float32Array(total), outR = new Float32Array(total);
  const frames = Math.ceil((N + n) / hop);
  let ringIdx = 0;

  for (let f = 0; f < frames; f++) {
    const start = f * hop - n;                   // pad n samples before the signal
    for (let i = 0; i < n; i++) {
      const j = start + i, inside = j >= 0 && j < N;
      a[i] = inside ? L[j] * win[i] : 0; b[i] = inside ? R[j] * win[i] : 0;
    }
    rf.forward(a, b, ar, ai, br, bi);
    for (let k = 0; k < h; k++) {
      const p = ar[k] * ar[k] + ai[k] * ai[k] + br[k] * br[k] + bi[k] * bi[k];
      ps[k] = f === 0 ? p : 0.75 * ps[k] + 0.25 * p;
      if (ps[k] < subMin[k]) subMin[k] = ps[k];
      let noise = subMin[k];
      for (let u = 0; u < U; u++) if (ring[u][k] < noise) noise = ring[u][k];
      const est = noise * bias;
      g[k] = Math.max(gmin, 1 - (over * est) / (p + 1e-20));
      // fast attack when sound starts, slower release, to avoid "musical noise"
      g[k] = g[k] > gPrev[k] ? g[k] : 0.6 * gPrev[k] + 0.4 * g[k];
      gPrev[k] = g[k];
    }
    if ((f + 1) % V === 0) { ring[ringIdx].set(subMin); ringIdx = (ringIdx + 1) % U; subMin.fill(Infinity); }
    for (let k = 0; k < h; k++) gs[k] = (g[Math.max(0, k - 1)] + 2 * g[k] + g[Math.min(h - 1, k + 1)]) / 4;
    for (let k = 0; k < h; k++) { ar[k] *= gs[k]; ai[k] *= gs[k]; br[k] *= gs[k]; bi[k] *= gs[k]; }
    rf.inverse(ar, ai, br, bi, a, b);
    const o = start + n;                         // position in the padded output
    for (let i = 0; i < n; i++) { outL[o + i] += a[i] * win[i] * 0.5; outR[o + i] += b[i] * win[i] * 0.5; }
    if (f % 256 === 0) onProgress?.(f / frames);
  }
  // sqrt-Hann analysis x synthesis at 75 % overlap sums to 2 -> scaled by 0.5 above
  for (let i = 0; i < N; i++) { L[i] = outL[i + n]; R[i] = outR[i + n]; }
}

// ---------------------------------------------------------------- loudness
/** Integrated loudness, ITU-R BS.1770-4 (K-weighting, 400 ms blocks, gating). */
export function integratedLufs(L, R, fs = SR) {
  const k1 = shelfHigh(1681.974450955533, 3.999843853973347, 0.7071752369554193, fs);
  const k2 = highpass(38.13547087613982, 0.5003270373253953, fs);
  const kl = Float32Array.from(L), kr = Float32Array.from(R);
  both(kl, kr, k1); both(kl, kr, k2);
  const blk = Math.round(0.4 * fs), step = Math.round(0.1 * fs);
  const z = [];
  for (let s = 0; s + blk <= kl.length; s += step) {
    let e = 0;
    for (let i = s; i < s + blk; i++) e += kl[i] * kl[i] + kr[i] * kr[i];
    z.push(e / blk);
  }
  const lk = v => -0.691 + 10 * Math.log10(v + 1e-20);
  const abs = z.filter(v => lk(v) > -70);
  if (!abs.length) return -Infinity;
  const rel = lk(abs.reduce((x, y) => x + y, 0) / abs.length) - 10;
  const gated = abs.filter(v => lk(v) > rel);
  return lk(gated.reduce((x, y) => x + y, 0) / gated.length);
}

/** Look-ahead peak limiter (5 ms), stereo-linked. */
function limiter(L, R, limit = 0.95) {
  const N = L.length, la = Math.round(0.005 * SR), rel = Math.exp(-1 / (SR * 0.06));
  const need = new Float32Array(N);
  let any = false;
  for (let i = 0; i < N; i++) {
    const p = Math.max(Math.abs(L[i]), Math.abs(R[i]));
    need[i] = p > limit ? limit / p : 1;
    if (p > limit) any = true;
  }
  if (!any) return;
  // sliding-window minimum over the next `la` samples (monotonic deque)
  const minAhead = new Float32Array(N), dq = new Int32Array(N);
  let head = 0, tail = 0;
  for (let i = N - 1; i >= 0; i--) {
    while (tail > head && need[dq[tail - 1]] >= need[i]) tail--;
    dq[tail++] = i;
    while (dq[head] > i + la) head++;
    minAhead[i] = need[dq[head]];
  }
  // smooth: instant attack via look-ahead, exponential release
  let g = 1;
  for (let i = 0; i < N; i++) {
    const t = minAhead[i];
    g = t < g ? t : rel * g + (1 - rel) * t;
    L[i] *= g; R[i] *= g;
  }
}

// ---------------------------------------------------------------- hum
/** 50 or 60 if mains hum is clearly present (thin peaks on its harmonics). */
export function detectHum(L, R) {
  const n = 1 << 16, N = Math.min(L.length, SR * 180);
  if (N < n) return null;
  const fft = getFFT(n);
  const re = new Float64Array(n), im = new Float64Array(n), oR = new Float64Array(n), oI = new Float64Array(n);
  const spec = new Float64Array(n / 2 + 1);
  for (let s = 0; s + n <= N; s += n / 2) {
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
      re[i] = 0.5 * (L[s + i] + R[s + i]) * w; im[i] = 0;
    }
    fft.forward(re, im, oR, oI);
    for (let k = 0; k <= n / 2; k++) spec[k] += Math.hypot(oR[k], oI[k]);
  }
  const df = SR / n;
  const peakiness = f0 => {
    const r = [];
    for (const hN of [1, 2, 3]) {
      const f = f0 * hN, bin = x => Math.round(x / df);
      let peak = 0;
      for (let k = bin(f - 1); k <= bin(f + 1); k++) peak = Math.max(peak, spec[k]);
      const around = [];
      for (let k = bin(f - 8); k <= bin(f - 3); k++) around.push(spec[k]);
      for (let k = bin(f + 3); k <= bin(f + 8); k++) around.push(spec[k]);
      around.sort((x, y) => x - y);
      r.push(peak / (around[around.length >> 1] + 1e-9));
    }
    return r.sort((x, y) => x - y)[1];
  };
  const s50 = peakiness(50), s60 = peakiness(60);
  const [best, score] = s50 >= s60 ? [50, s50] : [60, s60];
  return score > 4 ? best : null;                    // ~12 dB above neighbours
}

// ---------------------------------------------------------------- chain
/**
 * Apply the whole filter chain in place.
 * Mirrors the stage order of a mastering chain: clean-up first, then tone,
 * then loudness, then the safety limiter last.
 */
export function processChain(L, R, o, { humHz, onStage } = {}) {
  const pre = resolvePreset(o), voice = VOICES[o.voice], lang = LANGUAGES[o.language];
  const noise = new Set(o.noise), s = o.strength / 100, music = o.content === "music";

  // 1. rumble / wind: high-pass (wind gets a steeper, higher cut)
  onStage?.("Cutting rumble");
  let hp = pre.highpass;
  if (noise.has("wind")) {
    hp = Math.max(hp, music ? 40 : 80);
    both(L, R, highpass(hp)); both(L, R, highpass(hp));   // 4th order
  } else if (noise.has("handling") || o.content === "talk") {
    both(L, R, highpass(hp));
  }

  // 2. mains hum: narrow notches on the fundamental + 3 harmonics
  if (noise.has("hum") && humHz) for (const k of [1, 2, 3, 4]) both(L, R, notch(humHz * k, 30));

  // 3. footsteps / bumps
  if (noise.has("handling")) {
    onStage?.("Removing footsteps & bumps");
    handlingCompressor(L, R, music ? 120 : 160, music ? 0.08 : 0.03);
  }

  // 4. steady hiss: spectral denoise (strength x genre x language ceiling)
  if (noise.has("hiss") || o.content === "talk") {
    const nr = pre.nr * (0.4 + 1.2 * s) * lang.nrScale;
    if (nr >= 1) {
      onStage?.("Reducing hiss");
      spectralDenoise(L, R, nr, f => onStage?.("Reducing hiss", f));
    }
  }

  // 5. voice presence EQ + language clarity band + de-esser
  if (pre.vocalEq) {
    onStage?.("Shaping the voice");
    for (const [f, w, gdb] of voice.eq) both(L, R, peaking(f, w, gdb));
    if (lang.clarity) {
      const [f, w, gdb] = lang.clarity;
      both(L, R, peaking(f, w, gdb * (music ? 0.6 : 1)));   // half strength on music
    }
    if (voice.deess > 0) deEss(L, R, voice.deess);
  }

  // 6. loudness normalisation (static gain to the target), then limiter
  if (o.normalize) {
    onStage?.("Evening out loudness");
    const lufs = integratedLufs(L, R);
    if (Number.isFinite(lufs)) {
      const gain = 10 ** (Math.min(20, pre.lufs - lufs) / 20);
      for (let i = 0; i < L.length; i++) { L[i] *= gain; R[i] *= gain; }
    }
  }
  limiter(L, R, 0.95);
}
