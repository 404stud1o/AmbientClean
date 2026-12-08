// MDX-Net source separation, ported from python-audio-separator
// (architectures/mdx_separator.py + uvr_lib_v5/stft.py) so the browser engine
// produces the same results as the local engine for the same ONNX model.
//
// One deliberate difference: audio-separator multiplies the separated stem by
// the input's peak level (`source = demix(mix) * peak`), so quiet recordings
// come out wrongly scaled and crowd leaks into the "clean" stem. Here the mix
// is scaled to the model's expected peak and the result scaled back exactly.

import { RealPairFFT } from "./fft.js";

const MODEL_PEAK = 0.9;

function periodicHann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

function symmetricHann(n) {           // numpy.hanning
  const w = new Float64Array(n);
  if (n === 1) { w[0] = 1; return w; }
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/** torch.stft / torch.istft (center=True, reflect pad) for one stereo chunk. */
class ChunkSTFT {
  constructor(nfft, hop, dimF, frames) {
    Object.assign(this, { nfft, hop, dimF, frames });
    this.bins = nfft / 2 + 1;
    this.len = hop * (frames - 1);                 // chunk length in samples
    this.win = periodicHann(nfft);
    this.rf = new RealPairFFT(nfft);
    this.a = new Float64Array(nfft); this.b = new Float64Array(nfft);
    this.aRe = new Float64Array(this.bins); this.aIm = new Float64Array(this.bins);
    this.bRe = new Float64Array(this.bins); this.bIm = new Float64Array(this.bins);
    this.padL = new Float64Array(this.len + nfft); this.padR = new Float64Array(this.len + nfft);
    this.olaL = new Float64Array(this.len + nfft); this.olaR = new Float64Array(this.len + nfft);
    // window-squared envelope is the same for every chunk: precompute 1/env
    const env = new Float64Array(this.len + nfft);
    for (let t = 0; t < frames; t++) for (let i = 0; i < nfft; i++) env[t * hop + i] += this.win[i] ** 2;
    this.invEnv = env.map(v => (v > 1e-11 ? 1 / v : 0));
  }

  /** L, R: chunk (length this.len) -> Float32Array [4, dimF, frames]. */
  forward(L, R, out) {
    const { nfft, hop, dimF, frames, len, win, padL, padR, a, b, aRe, aIm, bRe, bIm } = this;
    const p = nfft / 2;
    for (let i = 0; i < len; i++) { padL[i + p] = L[i]; padR[i + p] = R[i]; }
    for (let i = 1; i <= p; i++) {                 // reflect padding
      padL[p - i] = L[i]; padR[p - i] = R[i];
      padL[p + len - 1 + i] = L[len - 1 - i]; padR[p + len - 1 + i] = R[len - 1 - i];
    }
    const plane = dimF * frames;
    for (let t = 0; t < frames; t++) {
      const o = t * hop;
      for (let i = 0; i < nfft; i++) { a[i] = padL[o + i] * win[i]; b[i] = padR[o + i] * win[i]; }
      this.rf.forward(a, b, aRe, aIm, bRe, bIm);
      for (let f = 0; f < dimF; f++) {
        const idx = f * frames + t;
        out[idx] = aRe[f]; out[plane + idx] = aIm[f];
        out[2 * plane + idx] = bRe[f]; out[3 * plane + idx] = bIm[f];
      }
    }
    // MDX zeroes the three lowest bins before inference
    for (let c = 0; c < 4; c++) out.fill(0, c * plane, c * plane + 3 * frames);
    return out;
  }

  /** spec [4, dimF, frames] -> L, R (length this.len). Bins above dimF are zero. */
  inverse(spec, L, R) {
    const { nfft, hop, dimF, frames, len, win, olaL, olaR, a, b, aRe, aIm, bRe, bIm, bins, invEnv } = this;
    olaL.fill(0); olaR.fill(0);
    aRe.fill(0); aIm.fill(0); bRe.fill(0); bIm.fill(0);
    const plane = dimF * frames;
    for (let t = 0; t < frames; t++) {
      for (let f = 0; f < dimF && f < bins; f++) {
        const idx = f * frames + t;
        aRe[f] = spec[idx]; aIm[f] = spec[plane + idx];
        bRe[f] = spec[2 * plane + idx]; bIm[f] = spec[3 * plane + idx];
      }
      this.rf.inverse(aRe, aIm, bRe, bIm, a, b);
      const o = t * hop;
      for (let i = 0; i < nfft; i++) { olaL[o + i] += a[i] * win[i]; olaR[o + i] += b[i] * win[i]; }
    }
    const p = nfft / 2;
    for (let i = 0; i < len; i++) { L[i] = olaL[i + p] * invEnv[i + p]; R[i] = olaR[i + p] * invEnv[i + p]; }
  }
}

/**
 * Separate a stereo signal with an MDX model.
 * @param run      async (Float32Array input, dims) => Float32Array output (same dims)
 * @param params   one entry of models.json
 * @param L, R     Float32Array, 44.1 kHz
 * @returns        { L, R } of the stem to keep (params.keep)
 */
export async function mdxSeparate(run, params, L, R, { onProgress, isCancelled } = {}) {
  const { n_fft: nfft, dim_f: dimF, dim_t: frames, hop, compensate, keep } = params;
  const N = L.length;
  let peak = 0;
  for (let i = 0; i < N; i++) {
    const v = Math.max(Math.abs(L[i]), Math.abs(R[i]));
    if (v > peak) peak = v;
  }
  if (peak === 0) return { L: new Float32Array(N), R: new Float32Array(N) };
  const s = MODEL_PEAK / peak;

  const st = new ChunkSTFT(nfft, hop, dimF, frames);
  const trim = nfft / 2, chunk = st.len, gen = chunk - 2 * trim;
  const pad = gen + trim - (N % gen);
  const M = trim + N + pad;
  const mixL = new Float32Array(M), mixR = new Float32Array(M);
  for (let i = 0; i < N; i++) { mixL[trim + i] = L[i] * s; mixR[trim + i] = R[i] * s; }

  const step = Math.floor(0.75 * chunk);
  const resL = new Float32Array(M), resR = new Float32Array(M), div = new Float32Array(M);
  const partL = new Float64Array(chunk), partR = new Float64Array(chunk);
  const waveL = new Float64Array(chunk), waveR = new Float64Array(chunk);
  const spec = new Float32Array(4 * dimF * frames);
  const dims = [1, 4, dimF, frames];
  const total = Math.ceil(M / step);
  let window = symmetricHann(chunk);

  for (let i = 0, c = 0; i < M; i += step, c++) {
    if (isCancelled?.()) throw new DOMException("Cancelled", "AbortError");
    const end = Math.min(i + chunk, M), act = end - i;
    partL.fill(0); partR.fill(0);
    for (let j = 0; j < act; j++) { partL[j] = mixL[i + j]; partR[j] = mixR[i + j]; }
    st.forward(partL, partR, spec);
    const out = await run(spec, dims);
    st.inverse(out, waveL, waveR);
    if (window.length !== act) window = symmetricHann(act);
    for (let j = 0; j < act; j++) {
      const w = window[j];
      resL[i + j] += waveL[j] * w; resR[i + j] += waveR[j] * w; div[i + j] += w;
    }
    onProgress?.((c + 1) / total);
  }

  const outL = new Float32Array(N), outR = new Float32Array(N);
  const inv = 1 / s;
  for (let n = 0; n < N; n++) {
    const d = div[trim + n];
    const k = d > 1e-10 ? inv / d : 0;
    outL[n] = resL[trim + n] * k; outR[n] = resR[trim + n] * k;
  }
  if (keep === "primary") return { L: outL, R: outR };
  for (let n = 0; n < N; n++) {        // secondary = mix - primary * compensate
    outL[n] = L[n] - outL[n] * compensate;
    outR[n] = R[n] - outR[n] * compensate;
  }
  return { L: outL, R: outR };
}
