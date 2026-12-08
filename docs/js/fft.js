// Mixed-radix complex FFT (kissfft structure: radix 4, 2, 3 + generic),
// plus helpers to transform two real signals with one complex FFT.
//
// The MDX models use non-power-of-two sizes (5120, 6144, 7680), so a plain
// radix-2 FFT isn't enough.

const plans = new Map();

export function getFFT(n) {
  let p = plans.get(n);
  if (!p) plans.set(n, (p = new FFT(n)));
  return p;
}

export class FFT {
  constructor(n) {
    this.n = n;
    this.twRe = new Float64Array(n);
    this.twIm = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const a = (-2 * Math.PI * k) / n;
      this.twRe[k] = Math.cos(a);
      this.twIm[k] = Math.sin(a);
    }
    // factors as [p1, m1, p2, m2, ...] with m_i = n / (p1 * ... * p_i)
    const f = [];
    let m = n, p = 4;
    while (m > 1) {
      while (m % p) {
        if (p === 4) p = 2;
        else if (p === 2) p = 3;
        else p += 2;
        if (p * p > m) p = m;
      }
      m /= p;
      f.push(p, m);
    }
    this.factors = f;
    const maxP = Math.max(...f.filter((_, i) => i % 2 === 0));
    this.scRe = new Float64Array(maxP);
    this.scIm = new Float64Array(maxP);
    this.tmpRe = new Float64Array(n);
    this.tmpIm = new Float64Array(n);
  }

  /** Out-of-place forward DFT: X[k] = sum x[j] e^{-2 pi i jk/n}. */
  forward(inRe, inIm, outRe, outIm) {
    this._work(outRe, outIm, 0, inRe, inIm, 0, 1, 0);
  }

  /** Out-of-place inverse DFT, scaled by 1/n. */
  inverse(inRe, inIm, outRe, outIm) {
    const n = this.n, tr = this.tmpRe, ti = this.tmpIm;
    for (let i = 0; i < n; i++) { tr[i] = inRe[i]; ti[i] = -inIm[i]; }
    this._work(outRe, outIm, 0, tr, ti, 0, 1, 0);
    const s = 1 / n;
    for (let i = 0; i < n; i++) { outRe[i] *= s; outIm[i] = -outIm[i] * s; }
  }

  _work(oRe, oIm, oOff, iRe, iIm, iOff, fstride, fi) {
    const p = this.factors[fi], m = this.factors[fi + 1];
    if (m === 1) {
      for (let q = 0; q < p; q++) {
        oRe[oOff + q] = iRe[iOff + q * fstride];
        oIm[oOff + q] = iIm[iOff + q * fstride];
      }
    } else {
      for (let q = 0; q < p; q++) {
        this._work(oRe, oIm, oOff + q * m, iRe, iIm, iOff + q * fstride, fstride * p, fi + 2);
      }
    }
    if (p === 2) this._b2(oRe, oIm, oOff, fstride, m);
    else if (p === 4) this._b4(oRe, oIm, oOff, fstride, m);
    else if (p === 3) this._b3(oRe, oIm, oOff, fstride, m);
    else this._bg(oRe, oIm, oOff, fstride, m, p);
  }

  _b2(re, im, o, fs, m) {
    const twr = this.twRe, twi = this.twIm;
    for (let k = 0; k < m; k++) {
      const a = o + k, b = a + m, t = k * fs;
      const tr = re[b] * twr[t] - im[b] * twi[t];
      const ti = re[b] * twi[t] + im[b] * twr[t];
      re[b] = re[a] - tr; im[b] = im[a] - ti;
      re[a] += tr; im[a] += ti;
    }
  }

  _b4(re, im, o, fs, m) {
    const twr = this.twRe, twi = this.twIm;
    for (let k = 0; k < m; k++) {
      const i0 = o + k, i1 = i0 + m, i2 = i1 + m, i3 = i2 + m;
      const t1 = k * fs, t2 = 2 * t1, t3 = 3 * t1;
      const s0r = re[i1] * twr[t1] - im[i1] * twi[t1], s0i = re[i1] * twi[t1] + im[i1] * twr[t1];
      const s1r = re[i2] * twr[t2] - im[i2] * twi[t2], s1i = re[i2] * twi[t2] + im[i2] * twr[t2];
      const s2r = re[i3] * twr[t3] - im[i3] * twi[t3], s2i = re[i3] * twi[t3] + im[i3] * twr[t3];
      const s5r = re[i0] - s1r, s5i = im[i0] - s1i;
      const f0r = re[i0] + s1r, f0i = im[i0] + s1i;
      const s3r = s0r + s2r, s3i = s0i + s2i;
      const s4r = s0r - s2r, s4i = s0i - s2i;
      re[i2] = f0r - s3r; im[i2] = f0i - s3i;
      re[i0] = f0r + s3r; im[i0] = f0i + s3i;
      re[i1] = s5r + s4i; im[i1] = s5i - s4r;
      re[i3] = s5r - s4i; im[i3] = s5i + s4r;
    }
  }

  _b3(re, im, o, fs, m) {
    const twr = this.twRe, twi = this.twIm;
    const epi = twi[fs * m]; // sin(-2pi/3)
    for (let k = 0; k < m; k++) {
      const i0 = o + k, i1 = i0 + m, i2 = i1 + m;
      const t1 = k * fs, t2 = 2 * t1;
      const s1r = re[i1] * twr[t1] - im[i1] * twi[t1], s1i = re[i1] * twi[t1] + im[i1] * twr[t1];
      const s2r = re[i2] * twr[t2] - im[i2] * twi[t2], s2i = re[i2] * twi[t2] + im[i2] * twr[t2];
      const s3r = s1r + s2r, s3i = s1i + s2i;
      const s0r = (s1r - s2r) * epi, s0i = (s1i - s2i) * epi;
      const mr = re[i0] - 0.5 * s3r, mi = im[i0] - 0.5 * s3i;
      re[i0] += s3r; im[i0] += s3i;
      re[i2] = mr + s0i; im[i2] = mi - s0r;
      re[i1] = mr - s0i; im[i1] = mi + s0r;
    }
  }

  _bg(re, im, o, fs, m, p) {
    const twr = this.twRe, twi = this.twIm, n = this.n, scr = this.scRe, sci = this.scIm;
    for (let u = 0; u < m; u++) {
      for (let q = 0, k = u; q < p; q++, k += m) { scr[q] = re[o + k]; sci[q] = im[o + k]; }
      for (let q1 = 0, k = u; q1 < p; q1++, k += m) {
        let ar = scr[0], ai = sci[0], tw = 0;
        for (let q = 1; q < p; q++) {
          tw += fs * k;
          if (tw >= n) tw %= n;
          ar += scr[q] * twr[tw] - sci[q] * twi[tw];
          ai += scr[q] * twi[tw] + sci[q] * twr[tw];
        }
        re[o + k] = ar; im[o + k] = ai;
      }
    }
  }
}

/**
 * Real FFT of two real frames at once. a, b: length-n real inputs.
 * Writes the non-negative-frequency halves (n/2+1 bins) to aRe/aIm, bRe/bIm.
 */
export class RealPairFFT {
  constructor(n) {
    this.n = n;
    this.fft = getFFT(n);
    this.zr = new Float64Array(n); this.zi = new Float64Array(n);
    this.Zr = new Float64Array(n); this.Zi = new Float64Array(n);
  }

  forward(a, b, aRe, aIm, bRe, bIm) {
    const n = this.n, zr = this.zr, zi = this.zi, Zr = this.Zr, Zi = this.Zi;
    for (let i = 0; i < n; i++) { zr[i] = a[i]; zi[i] = b[i]; }
    this.fft.forward(zr, zi, Zr, Zi);
    const h = n >> 1;
    for (let k = 0; k <= h; k++) {
      const j = k === 0 ? 0 : n - k;
      const xr = Zr[k], xi = Zi[k], yr = Zr[j], yi = -Zi[j]; // y = conj(Z[n-k])
      aRe[k] = 0.5 * (xr + yr); aIm[k] = 0.5 * (xi + yi);
      // (Z - conj(Z[n-k])) / (2i)
      bRe[k] = 0.5 * (xi - yi); bIm[k] = -0.5 * (xr - yr);
    }
  }

  /** Inverse of forward(): half spectra in, two real length-n frames out. */
  inverse(aRe, aIm, bRe, bIm, a, b) {
    const n = this.n, h = n >> 1, Zr = this.Zr, Zi = this.Zi, zr = this.zr, zi = this.zi;
    for (let k = 0; k <= h; k++) {
      // Like numpy/torch irfft: imaginary parts of DC and Nyquist are ignored.
      const edge = k === 0 || k === h;
      const ar = aRe[k], ai = edge ? 0 : aIm[k], br = bRe[k], bi = edge ? 0 : bIm[k];
      Zr[k] = ar - bi; Zi[k] = ai + br;              // A + iB
      if (!edge) { Zr[n - k] = ar + bi; Zi[n - k] = br - ai; } // conj(A) + i conj(B)
    }
    this.fft.inverse(Zr, Zi, zr, zi);
    for (let i = 0; i < n; i++) { a[i] = zr[i]; b[i] = zi[i]; }
  }
}
