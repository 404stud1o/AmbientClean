// Client for the AmbientClean local engine (local/server.py), which runs the same
// separation models natively on the user's GPU (CUDA or Apple Metal).
//
// From an https page (GitHub Pages), Chrome/Edge gate requests to 127.0.0.1
// behind the "loopback-network" permission (Local Network Access). Requests
// declare targetAddressSpace: "loopback" so the http:// URL isn't blocked as
// mixed content; other browsers ignore the option.

import { encodeWav, decodeWav } from "./wav.js";

export const LOCAL_URL = "http://127.0.0.1:8765";
const LOOPBACK = { targetAddressSpace: "loopback", mode: "cors" };

/** 'granted' | 'prompt' | 'denied'. Never queries the legacy 'local-network-access' name. */
export async function loopbackPermission() {
  if (!navigator.permissions?.query) return "prompt";
  try {
    return (await navigator.permissions.query({ name: "loopback-network" })).state;
  } catch {
    return "prompt";                     // browser without Local Network Access
  }
}

/** True when this page itself is served from this computer (no permission needed). */
export const servedLocally = () => ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

/** Ask the local engine who it is. Returns its health JSON, or null. */
export async function probeLocal(url = LOCAL_URL, timeoutMs = 2500) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${url}/api/health`, { ...LOOPBACK, signal: ctl.signal, cache: "no-store" });
    if (r.status === 403) return { ok: false, forbidden: true, ...(await r.json().catch(() => ({}))) };
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Run the AI steps on the local engine.
 * steps: [{ kind, quality }], L/R: Float32Array @ 44.1 kHz.
 */
export async function localSeparate(url, steps, L, R, { onProgress, isCancelled } = {}) {
  const body = encodeWav(L, R, 44100, "f32");
  const q = encodeURIComponent(JSON.stringify(steps));
  onProgress?.({ message: "Sending audio to the local engine", frac: 0 });
  const r = await fetch(`${url}/api/jobs?steps=${q}`, {
    ...LOOPBACK, method: "POST", body, headers: { "Content-Type": "audio/wav" },
  });
  if (!r.ok) throw new Error(`Local engine: ${(await r.json().catch(() => ({}))).detail || r.status}`);
  const { id } = await r.json();

  for (;;) {
    await new Promise(res => setTimeout(res, 500));
    if (isCancelled?.()) {
      await fetch(`${url}/api/jobs/${id}/cancel`, { ...LOOPBACK, method: "POST" }).catch(() => {});
      throw new DOMException("Cancelled", "AbortError");
    }
    const s = await (await fetch(`${url}/api/jobs/${id}`, { ...LOOPBACK, cache: "no-store" })).json();
    if (s.state === "error") throw new Error(`Local engine: ${s.error}`);
    if (s.state === "cancelled") throw new DOMException("Cancelled", "AbortError");
    onProgress?.({ step: s.step, message: s.message, frac: s.progress });
    if (s.state === "done") break;
  }
  const out = await fetch(`${url}/api/jobs/${id}/result`, { ...LOOPBACK, cache: "no-store" });
  if (!out.ok) throw new Error("Local engine: couldn't fetch the result");
  return decodeWav(await out.arrayBuffer());
}
