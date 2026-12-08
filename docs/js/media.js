// Reading audio out of a video/audio file, and writing the cleaned audio back
// next to the untouched video (packets are copied, never re-encoded).

import * as MB from "../vendor/mediabunny/mediabunny.min.mjs";
import { encodeWav } from "./wav.js";

export const SR = 44100;

// ------------------------------------------------------------- add-ons
// WASM codecs from Mediabunny's add-on packages, fetched only when a file or a
// download needs one: Dolby AC-3/E-AC-3 decoding, AAC encoding for browsers
// without a native encoder (Firefox), and MP3 and FLAC encoding.
const ADDONS = {
  ac3:  ["ac3", "registerAc3Decoder"],
  aac:  ["aac-encoder", "registerAacEncoder"],
  mp3:  ["mp3-encoder", "registerMp3Encoder"],
  flac: ["flac-encoder", "registerFlacEncoder"],
};
const registered = new Map();
function registerAddon(key) {
  if (!registered.has(key)) {
    const [file, fn] = ADDONS[key];
    const p = import(`../vendor/mediabunny-ext/${file}.min.mjs`).then(m => m[fn]());
    p.catch(() => registered.delete(key));               // let a later click retry
    registered.set(key, p);
  }
  return registered.get(key);
}

/** Can this track be decoded, loading the AC-3 add-on for Dolby audio if needed? */
async function canDecodeTrack(track) {
  if (await track.canDecode()) return true;
  if (!["ac3", "eac3"].includes(await track.getCodec())) return false;
  try { await registerAddon("ac3"); } catch (e) { console.warn("Couldn't load the AC-3 decoder", e); return false; }
  return track.canDecode();
}

const canEncode = (codec, bitrate) =>
  MB.canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: SR, bitrate }).catch(() => false);

/** Make sure `codec` can be encoded, loading its add-on when the browser has no encoder. */
async function ensureEncoder(codec, bitrate) {
  if (await canEncode(codec, bitrate)) return;
  if (ADDONS[codec]) {
    await registerAddon(codec);
    if (await canEncode(codec, bitrate)) return;
  }
  throw new Error(`This browser can't encode ${codec.toUpperCase()} audio. Use the WAV download instead.`);
}

/** Thrown when neither the browser nor the add-ons can read a file's audio. */
export class UnreadableAudioError extends Error {}

/**
 * Decode a file's main audio track to 44.1 kHz stereo Float32 arrays.
 * Returns { L, R, duration, hasVideo, videoCodec, audioStart, input }.
 * `fallback(file, onProgress)` is tried last, e.g. the local engine's ffmpeg;
 * it returns { channels: [L, R], sampleRate, start } or null.
 */
export async function decodeFile(file, onProgress = () => {}, { fallback } = {}) {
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
  if (audioTrack && (await canDecodeTrack(audioTrack))) {
    try { raw = await decodeTrack(audioTrack, onProgress); } catch (e) { console.warn("Mediabunny decode failed, trying the browser decoder", e); }
  } else if (input && !audioTrack && videoTrack) {
    throw new Error("This video has no sound track.");
  }
  if (!raw) raw = await decodeWithWebAudio(file, onProgress).catch(() => null);   // formats WebCodecs can't read
  if (!raw && fallback) {
    raw = await fallback(file, onProgress);
    // ffmpeg starts the audio at 0; keep it lined up with the video packets we copy
    if (raw && audioTrack) raw.start = Math.max(0, await audioTrack.getFirstTimestamp().catch(() => 0));
  }
  if (!raw) {
    const codec = audioTrack ? await audioTrack.getCodec().catch(() => null) : null;
    throw new UnreadableAudioError(`This browser can't read the ${codec ? codec.toUpperCase() + " " : ""}audio in this file.`);
  }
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
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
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

/**
 * Encoding for the audio in MP4/MKV/M4A: AAC from the browser (Windows' own
 * encoder stops at 192 kbps), else AAC from the add-on, loaded on the first
 * save. Opus only if WebAssembly is missing. null = only WAV can be saved.
 */
let lossy;
async function lossyEncoding() {
  if (lossy !== undefined) return lossy;
  for (const bitrate of [256000, 192000]) {
    if (await canEncode("aac", bitrate)) return (lossy = { codec: "aac", bitrate });
  }
  if (typeof WebAssembly === "object") return (lossy = { codec: "aac", bitrate: 256000 });
  return (lossy = (await canEncode("opus", 192000)) ? { codec: "opus", bitrate: 192000 } : null);
}
export const pickAudioCodec = async () => (await lossyEncoding())?.codec ?? null;

/** The audio-only downloads, besides the video. */
export const AUDIO_FORMATS = {
  m4a:  { ext: "m4a",  mime: "audio/mp4",  label: "M4A" },
  mp3:  { ext: "mp3",  mime: "audio/mpeg", label: "MP3",  codec: "mp3",  bitrate: 320000, format: () => new MB.Mp3OutputFormat() },
  flac: { ext: "flac", mime: "audio/flac", label: "FLAC", codec: "flac", format: () => new MB.FlacOutputFormat() },
  wav:  { ext: "wav",  mime: "audio/wav",  label: "WAV" },
};

/** Container for a video: MP4 when the video codec fits in MP4, else MKV. */
export function videoContainer(videoCodec) {
  const mp4 = new MB.Mp4OutputFormat();
  return mp4.getSupportedVideoCodecs().includes(videoCodec) ? { ext: "mp4", mime: "video/mp4" } : { ext: "mkv", mime: "video/x-matroska" };
}

/**
 * Write a new file: the original video packets + the cleaned audio.
 * kind: "video" or a key of AUDIO_FORMATS. Saves via the File System Access
 * API when the browser has it (streams straight to disk), else as a normal
 * download. Must be called from a click handler (the save dialog needs a user
 * gesture), so the save dialog opens before any add-on is fetched.
 */
export async function saveResult(kind, job, onProgress = () => {}) {
  const base = job.file.name.replace(/\.[^.]+$/, "") + " (clean)";
  if (kind === "wav") {
    return saveBlob(new Blob([encodeWav(job.L, job.R, SR, "s24")], { type: "audio/wav" }), `${base}.wav`, "audio/wav", ".wav");
  }
  const isVideo = kind === "video";
  const cont = isVideo ? videoContainer(job.info.videoCodec) : AUDIO_FORMATS[kind];
  const enc = cont.codec ? { codec: cont.codec, bitrate: cont.bitrate } : await lossyEncoding();
  if (!enc) throw new Error("This browser can't encode AAC or Opus audio. Use the WAV download instead.");
  const { codec, bitrate } = enc;
  const name = `${base}.${cont.ext}`;

  // Ask where to save first (needs the click's user activation), then stream.
  const handle = await pickSaveFile(name, cont.mime, "." + cont.ext);
  if (handle === "cancelled") return false;
  onProgress(0);
  await ensureEncoder(codec, bitrate);
  const writable = handle ? await handle.createWritable() : null;
  const target = writable ? new MB.StreamTarget(writable, { chunked: true }) : new MB.BufferTarget();
  const format = cont.format ? cont.format()
    : cont.ext === "mkv" ? new MB.MkvOutputFormat()
    : new MB.Mp4OutputFormat({ fastStart: writable ? false : "in-memory" });

  const output = new MB.Output({ format, target });
  let vSrc = null, vTrack = null;
  if (isVideo) {
    vTrack = await job.info.input.getPrimaryVideoTrack();
    vSrc = new MB.EncodedVideoPacketSource(job.info.videoCodec);
    output.addVideoTrack(vSrc, { rotation: await vTrack.getRotation() });
  }
  const aSrc = new MB.AudioSampleSource(codec === "flac" ? { codec } : { codec, bitrate });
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
