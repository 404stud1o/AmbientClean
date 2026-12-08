// Processing worker: AI separation (browser WebGPU or local engine), then the
// filter chain. Runs off the main thread so the page stays responsive.

import * as ort from "../vendor/ort/ort.webgpu.min.mjs";
import { mdxSeparate } from "./mdx.js";
import { processChain, detectHum } from "./dsp.js";
import { planAISteps, resolvePreset } from "./presets.js";
import { localSeparate } from "./engine-local.js";

const BASE = new URL("../", import.meta.url);
ort.env.wasm.wasmPaths = new URL("vendor/ort/", BASE).href;
// Multi-threaded wasm needs cross-origin isolation, which GitHub Pages can't
// enable; WebGPU doesn't need it.
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

let manifest = null;
let gpuOk = null;
const cancelled = new Set();

async function hasWebGPU() {
  if (gpuOk !== null) return gpuOk;
  try { gpuOk = !!(navigator.gpu && (await navigator.gpu.requestAdapter())); } catch { gpuOk = false; }
  return gpuOk;
}

async function getManifest() {
  if (!manifest) manifest = await (await fetch(new URL("models/models.json", BASE))).json();
  return manifest;
}

/** Fetch a model once, then serve it from the Cache API on later visits. */
async function fetchModel(file, bytes, progress) {
  const url = new URL(`models/${file}`, BASE).href;
  let cache = null;
  try { cache = await caches.open("ambientclean-models-v1"); } catch { /* not available */ }
  const hit = cache && (await cache.match(url));
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Couldn't download the AI model (${r.status}).`);
  const total = +r.headers.get("content-length") || bytes;
  const reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    progress(`Downloading AI model (${Math.round(got / 1e6)} of ${Math.round(total / 1e6)} MB, first time only)`, got / total);
  }
  const buf = new Uint8Array(got);
  let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  try { await cache?.put(url, new Response(buf, { headers: { "Content-Type": "application/octet-stream" } })); } catch { /* quota */ }
  return buf;
}

async function browserSeparate(kind, L, R, progress, isCancelled) {
  const m = (await getManifest())[kind];
  const bytes = await fetchModel(m.file, m.bytes, progress);
  // WebGPU first (only if an adapter exists); if creating the session OR a run
  // fails on the GPU (driver reset, out of memory), redo the step on wasm.
  const eps = (await hasWebGPU()) ? ["webgpu", "wasm"] : ["wasm"];
  let lastErr;
  for (const ep of eps) {
    progress(ep === "webgpu" ? "Starting the AI model on your GPU" : "Starting the AI model (CPU - slower)", 0);
    let session;
    try {
      session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
      const run = async (data, dims) => (await session.run({ input: new ort.Tensor("float32", data, dims) })).output.data;
      return { ...(await mdxSeparate(run, m, L, R, { onProgress: f => progress(null, f), isCancelled })), ep };
    } catch (e) {
      if (e?.name === "AbortError") throw e;
      lastErr = e;
      if (ep === "webgpu") { gpuOk = false; console.warn("WebGPU failed, retrying on CPU:", e); }
    } finally {
      await session?.release().catch(() => {});
    }
  }
  throw lastErr;
}

self.onmessage = async ({ data: msg }) => {
  if (msg.type === "cancel") { cancelled.add(msg.jobId); return; }
  if (msg.type !== "process") return;
  const { jobId, options: o, engine } = msg;
  let { L, R } = msg;
  const isCancelled = () => cancelled.has(jobId);
  const local = engine.kind === "local";
  const t0 = performance.now();

  const ai = planAISteps(o, local);
  const stages = [...ai.map(s => s.label), "Filtering noise"];
  let stage = 0;
  const post = (message, frac) =>
    self.postMessage({ type: "progress", jobId, stages, stage, message: message ?? stages[stage], frac: frac ?? 0 });

  try {
    const origL = L, origR = R;
    let curL = L, curR = R, device = null;
    const skipped = [];

    if (msg.separated) {
      // The page already ran the AI on the local engine (loopback requests
      // are made from the page itself, where the browser can ask permission).
      curL = msg.separated.L; curR = msg.separated.R; device = "local";
      stage = ai.length;
    } else if (local && ai.length) {
      const steps = ai.map(s => ({ kind: s.kind, quality: o.quality }));
      const out = await localSeparate(engine.url, steps, L, R, {
        isCancelled,
        onProgress: p => { if (p.step != null) stage = Math.min(p.step, ai.length - 1); post(p.message || null, p.frac || 0); },
      });
      curL = out.L; curR = out.R; device = "local";
      stage = ai.length;
    } else {
      for (const step of ai) {
        post(null, 0);
        const out = await browserSeparate(step.kind, curL, curR, post, isCancelled);
        curL = out.L; curR = out.R; device = out.ep;
        stage++;
      }
      if (o.noise.includes("hiss") && o.content === "talk") skipped.push("AI hiss removal (local engine only, filters used instead)");
    }
    if (isCancelled()) throw new DOMException("Cancelled", "AbortError");

    // Blend a little of what was removed back in, so it still sounds live.
    const pre = resolvePreset(o);
    if (ai.length && pre.atmosphere > 0) {
      const a = pre.atmosphere / 100;
      const n = Math.min(curL.length, origL.length);
      const mL = new Float32Array(origL.length), mR = new Float32Array(origL.length);
      for (let i = 0; i < n; i++) { mL[i] = curL[i] + a * (origL[i] - curL[i]); mR[i] = curR[i] + a * (origR[i] - curR[i]); }
      curL = mL; curR = mR;
    } else if (curL === origL) {
      curL = Float32Array.from(origL); curR = Float32Array.from(origR);   // filters work in place
    }

    post("Filtering noise", 0);
    const humHz = o.noise.includes("hum") ? detectHum(origL, origR) : null;
    processChain(curL, curR, o, { humHz, onStage: (m, f) => post(m, f ?? 0) });

    self.postMessage(
      {
        type: "done", jobId, L: curL, R: curR,
        info: { humHz, aiUsed: ai.map(s => s.label), device, skipped, elapsed: (performance.now() - t0) / 1000 },
      },
      [curL.buffer, curR.buffer],
    );
  } catch (e) {
    const aborted = e?.name === "AbortError";
    self.postMessage({ type: aborted ? "cancelled" : "error", jobId, message: aborted ? "Cancelled" : String(e?.message || e) });
  } finally {
    cancelled.delete(jobId);
  }
};
