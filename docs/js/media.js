// Reading audio out of a video/audio file, and writing the cleaned audio back
// next to the untouched video (packets are copied, never re-encoded).

import * as MB from "../vendor/mediabunny/mediabunny.min.mjs";
import { encodeWav } from "./wav.js";

export const SR = 44100;

/**
 * Decode a file's main audio track to 44.1 kHz stereo Float32 arrays.
 * Returns { L, R, duration, hasVideo, videoCodec, audioStart, input }.
 */
export async function decodeFile(file, onProgress = () => {}) {
  let input = null, videoTrack = null, audioTrack = null;
  try {
    input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    videoTrack = await input.getPrimaryVideoTrack();
    audioTrack = await input.getPrimaryAudioTrack();
  } catch { input = null; }

  const info = {
    input,
    hasVideo: !!videoTrack,
    videoCodec: videoTrack ? await videoTrack.getCodec() : null,
    audioStart: 0,
  };

  let raw = null;
  if (audioTrack && (await audioTrack.canDecode())) {
    try { raw = await decodeTrack(audioTrack, onProgress); } catch (e) { console.warn("Mediabunny decode failed, trying the browser decoder", e); }
  } else if (input && !audioTrack && videoTrack) {
    throw new Error("This video has no sound track.");
  }
  if (!raw) raw = await decodeWithWebAudio(file, onProgress);    // e.g. formats WebCodecs can't read
  info.audioStart = raw.start;

  onProgress("Preparing audio", 0.95);
  const { L, R } = await resample(raw.channels, raw.sampleRate);
  return { ...info, L, R, duration: L.length / SR };
}

async function decodeTrack(track, onProgress) {
  const sink = new MB.AudioSampleSink(track);
  const total = (await track.computeDuration()) || 1;
  const chans = [[], []];
  let sampleRate = 0, start = null;
  for await (const s of sink.samples()) {
    if (start === null) start = Math.max(0, s.timestamp);
    sampleRate = s.sampleRate;
    const n = s.numberOfFrames, nc = s.numberOfChannels;
    for (let c = 0; c < 2; c++) {
      const buf = new Float32Array(n);
      s.copyTo(buf, { planeIndex: Math.min(c, nc - 1), format: "f32-planar" });
      chans[c].push(buf);
    }
    onProgress("Reading audio", Math.min(0.95, (s.timestamp + s.duration) / total));
    s.close();
  }
  if (!sampleRate) throw new Error("No audio could be decoded.");
  return { channels: chans.map(concat), sampleRate, start: start ?? 0 };
}

async function decodeWithWebAudio(file, onProgress) {
  onProgress("Reading audio", 0.1);
  const ctx = new OfflineAudioContext(2, 1, SR);
  let buf;
  try { buf = await ctx.decodeAudioData(await file.arrayBuffer()); }
  catch { throw new Error("This browser can't read the audio in this file. Try Chrome or Edge, or convert it to MP4/M4A/WAV."); }
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  return { channels: [L, R], sampleRate: buf.sampleRate, start: 0 };
}

/** Resample to 44.1 kHz with the browser's own high-quality resampler. */
async function resample([L, R], rate) {
  if (rate === SR) return { L, R };
  const frames = Math.ceil(L.length * SR / rate);
  const ctx = new OfflineAudioContext(2, frames, SR);
  const src = ctx.createBufferSource();
  const b = ctx.createBuffer(2, L.length, rate);
  b.copyToChannel(L, 0); b.copyToChannel(R, 1);
  src.buffer = b; src.connect(ctx.destination); src.start();
  const out = await ctx.startRendering();
  return { L: out.getChannelData(0), R: out.getChannelData(1) };
}

function concat(parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// --------------------------------------------------------------------- export

/** Which audio codec this browser can encode, or null (then only WAV). */
let audioCodec;
export async function pickAudioCodec() {
  if (audioCodec !== undefined) return audioCodec;
  audioCodec = null;
  for (const c of ["aac", "opus"]) {
    try { if (await MB.canEncodeAudio(c, { numberOfChannels: 2, sampleRate: SR, bitrate: 256000 })) { audioCodec = c; break; } } catch { /* next */ }
  }
  return audioCodec;
}

/** Container for a video: MP4 when the video codec fits in MP4, else MKV. */
export function videoContainer(videoCodec) {
  const mp4 = new MB.Mp4OutputFormat();
  return mp4.getSupportedVideoCodecs().includes(videoCodec) ? { ext: "mp4", mime: "video/mp4" } : { ext: "mkv", mime: "video/x-matroska" };
}

/**
 * Write a new file: the original video packets + the cleaned audio.
 * kind: "video" | "audio" | "wav". Saves via the File System Access API when
 * the browser has it (streams straight to disk), else as a normal download.
 * Must be called from a click handler (the save dialog needs a user gesture).
 */
export async function saveResult(kind, job, onProgress = () => {}) {
  const base = job.file.name.replace(/\.[^.]+$/, "") + " (clean)";
  if (kind === "wav") {
    return saveBlob(new Blob([encodeWav(job.L, job.R, SR, "s24")], { type: "audio/wav" }), `${base}.wav`, "audio/wav", ".wav");
  }
  const codec = await pickAudioCodec();
  if (!codec) throw new Error("This browser can't encode AAC or Opus audio. Use the WAV download instead.");

  const isVideo = kind === "video";
  const cont = isVideo ? videoContainer(job.info.videoCodec) : { ext: "m4a", mime: "audio/mp4" };
  const name = `${base}.${cont.ext}`;

  // Ask where to save first (needs the click's user activation), then stream.
  const handle = await pickSaveFile(name, cont.mime, "." + cont.ext);
  if (handle === "cancelled") return false;
  const writable = handle ? await handle.createWritable() : null;
  const target = writable ? new MB.StreamTarget(writable, { chunked: true }) : new MB.BufferTarget();
  const format = cont.ext === "mkv" ? new MB.MkvOutputFormat()
    : new MB.Mp4OutputFormat({ fastStart: writable ? false : "in-memory" });

  const output = new MB.Output({ format, target });
  let vSrc = null, vTrack = null;
  if (isVideo) {
    vTrack = await job.info.input.getPrimaryVideoTrack();
    vSrc = new MB.EncodedVideoPacketSource(job.info.videoCodec);
    output.addVideoTrack(vSrc, { rotation: await vTrack.getRotation() });
  }
  const aSrc = new MB.AudioSampleSource({ codec, bitrate: codec === "aac" ? 256000 : 192000 });
  output.addAudioTrack(aSrc);

  try {
    await output.start();
    const { L, R } = job;
    const t0 = isVideo ? job.info.audioStart : 0;
    const CH = SR;                                  // 1-second audio chunks
    let pos = 0;
    const addAudioUntil = async t => {
      while (pos < L.length && t0 + pos / SR <= t) {
        const n = Math.min(CH, L.length - pos);
        const data = new Float32Array(n * 2);
        data.set(L.subarray(pos, pos + n), 0); data.set(R.subarray(pos, pos + n), n);
        const s = new MB.AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: SR, timestamp: t0 + pos / SR });
        await aSrc.add(s); s.close();
        pos += n;
        onProgress(Math.min(0.99, pos / L.length));
      }
    };

    if (isVideo) {
      // Interleave video and audio by time so the muxer never buffers much.
      const sink = new MB.EncodedPacketSink(vTrack);
      const decoderConfig = await vTrack.getDecoderConfig();
      let first = true;
      for await (const pkt of sink.packets()) {
        await addAudioUntil(pkt.timestamp + 1);
        await vSrc.add(pkt, first ? { decoderConfig } : undefined);
        first = false;
      }
    }
    await addAudioUntil(Infinity);
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  onProgress(1);
  if (!writable) {
    await downloadBlob(new Blob([target.buffer], { type: cont.mime }), name);
  }
  return true;
}

async function saveBlob(blob, name, mime, ext) {
  const handle = await pickSaveFile(name, mime, ext);
  if (handle === "cancelled") return false;
  if (handle) {
    const w = await handle.createWritable();
    await w.write(blob); await w.close();
  } else {
    await downloadBlob(blob, name);
  }
  return true;
}

/** Save-as dialog (Chromium). null = not available, "cancelled" = user closed it. */
async function pickSaveFile(suggestedName, mime, ext) {
  if (!("showSaveFilePicker" in window)) return null;
  try {
    return await window.showSaveFilePicker({ suggestedName, types: [{ description: ext.slice(1).toUpperCase(), accept: { [mime]: [ext] } }] });
  } catch (e) {
    if (e.name === "AbortError") return "cancelled";
    return null;                        // e.g. blocked in an iframe: fall back to a download
  }
}

async function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
