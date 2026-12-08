// Minimal WAV encode/decode (stereo). Float32 is used between the page and the
// local engine so nothing is lost; 24-bit PCM for files people download.

export function encodeWav(L, R, sampleRate, format = "f32") {
  const n = L.length, bytes = format === "f32" ? 4 : format === "s24" ? 3 : 2;
  const dataLen = n * 2 * bytes, buf = new ArrayBuffer(44 + dataLen), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + dataLen, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, format === "f32" ? 3 : 1, true);          // 3 = IEEE float, 1 = PCM
  v.setUint16(22, 2, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2 * bytes, true); v.setUint16(32, 2 * bytes, true); v.setUint16(34, bytes * 8, true);
  str(36, "data"); v.setUint32(40, dataLen, true);
  if (format === "f32") {
    const f = new Float32Array(buf, 44);
    for (let i = 0; i < n; i++) { f[2 * i] = L[i]; f[2 * i + 1] = R[i]; }
  } else if (format === "s24") {
    const u = new Uint8Array(buf, 44);
    for (let i = 0, o = 0; i < n; i++) {
      for (const x of [L[i], R[i]]) {
        const s = Math.max(-8388608, Math.min(8388607, Math.round(x * 8388607)));
        u[o++] = s & 255; u[o++] = (s >> 8) & 255; u[o++] = (s >> 16) & 255;
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      v.setInt16(44 + 4 * i, Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), true);
      v.setInt16(46 + 4 * i, Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), true);
    }
  }
  return buf;
}

export function decodeWav(buf) {
  const v = new DataView(buf);
  let p = 12, fmt = null, data = null;
  while (p + 8 <= buf.byteLength) {
    const id = String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
    const size = v.getUint32(p + 4, true);
    if (id === "fmt ") fmt = { tag: v.getUint16(p + 8, true), ch: v.getUint16(p + 10, true), sr: v.getUint32(p + 12, true), bits: v.getUint16(p + 22, true) };
    if (id === "data") { data = { off: p + 8, size: Math.min(size, buf.byteLength - p - 8) }; break; }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("Not a WAV file");
  const bytes = fmt.bits / 8, n = Math.floor(data.size / (bytes * fmt.ch));
  const L = new Float32Array(n), R = new Float32Array(n);
  const float = fmt.tag === 3 || (fmt.tag === 0xfffe && fmt.bits === 32);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < Math.min(2, fmt.ch); c++) {
      const o = data.off + (i * fmt.ch + c) * bytes;
      let x;
      if (float) x = v.getFloat32(o, true);
      else if (bytes === 2) x = v.getInt16(o, true) / 32768;
      else if (bytes === 3) x = (((v.getUint8(o + 2) << 24) | (v.getUint8(o + 1) << 16) | (v.getUint8(o) << 8)) >> 8) / 8388608;
      else x = v.getInt32(o, true) / 2147483648;
      (c === 0 ? L : R)[i] = x;
    }
    if (fmt.ch === 1) R[i] = L[i];
  }
  return { L, R, sampleRate: fmt.sr };
}
