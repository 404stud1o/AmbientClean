// AmbientClean page: options form, engine choice (browser or local engine),
// a sequential job queue, the before/after player and saving.

import { NOISE_TYPES, VOICES, CONTENT, GENRES, LANGUAGES, DEFAULT_OPTIONS, resolvePreset, planAISteps } from "./presets.js";
import { detectPlatform, describe, advice } from "./platform.js";
import { LOCAL_URL, probeLocal, loopbackPermission, servedLocally, localSeparate, localDecode } from "./engine-local.js";
import { decodeFile, saveResult, pickAudioCodec, videoContainer, AUDIO_FORMATS, UnreadableAudioError } from "./media.js";
import { createPlayer, activePlayer, setActivePlayer, fmt } from "./player.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
/** Inline icon from the Material Symbols sprite (docs/icons.svg). */
const icon = name => `<svg class="i" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;

const state = {
  files: [],
  voice: null, content: "auto", genre: "other", language: "auto", quality: "fast",
  engine: "browser",           // "browser" | "local"
  local: null,                 // health JSON once connected
  platform: null, advice: null,
};
const jobs = [];
let running = false;
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
const waiters = new Map();     // jobId -> { onProgress, resolve, reject }

/* ================================================================ setup */

function buildForm() {
  radioGroup($("#voice"), mapLabels(VOICES), () => state.voice, v => { state.voice = v; $("#voice").classList.remove("need"); syncAtmosphere(); });
  radioGroup($("#content"), CONTENT, () => state.content, v => { state.content = v; syncContent(); });
  radioGroup($("#genre"), mapLabels(GENRES), () => state.genre, v => { state.genre = v; syncAtmosphere(); });
  radioGroup($("#language"), mapLabels(LANGUAGES), () => state.language, v => { state.language = v; });
  radioGroup($("#quality"), { fast: "Fast", best: "Best (Slower)" }, () => state.quality, v => { state.quality = v; });

  const noise = $("#noise");
  for (const [key, n] of Object.entries(NOISE_TYPES)) {
    const card = document.createElement("label");
    card.className = "ncard";
    card.innerHTML = `<input type="checkbox" name="noise" value="${key}" ${n.default ? "checked" : ""}>
      <span class="t"></span><span class="kind">${n.engine}</span><span class="d"></span>`;
    $(".t", card).textContent = n.label;
    $(".d", card).textContent = n.desc;
    noise.append(card);
  }

  const strength = $("#strength");
  strength.oninput = () => ($("#strength_out").textContent = strength.value + "%");
  $("#atmosphere").oninput = () => ($("#atmosphere_out").textContent = $("#atmosphere").value + "%");
  $("#atmo_auto").onchange = syncAtmosphere;
  syncContent();

  const input = $("#files"), drop = $("#drop");
  input.onchange = () => { addFiles(input.files); input.value = ""; };
  drop.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  ["dragenter", "dragover"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", e => addFiles(e.dataTransfer.files));
  window.addEventListener("dragover", e => e.preventDefault());       // a missed drop shouldn't open the file
  window.addEventListener("drop", e => e.preventDefault());

  $("#form").onsubmit = submit;
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", e => { if (jobs.some(j => j.state === "running" || j.state === "queued")) e.preventDefault(); });
}

const mapLabels = obj => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, v.label]));

function radioGroup(el, entries, get, set) {
  el.replaceChildren();
  for (const [value, label] of Object.entries(entries)) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.dataset.value = value;
    b.textContent = label;
    b.onclick = () => { set(value); paint(); };
    el.append(b);
  }
  const paint = () => $$("button", el).forEach(b => b.setAttribute("aria-checked", String(b.dataset.value === get())));
  el.paint = paint;
  paint();
}

function syncContent() {
  $("#talk-extra").hidden = state.content !== "talk";
  $("#music-extra").hidden = state.content !== "music";
  syncAtmosphere();
}

function syncAtmosphere() {
  const auto = $("#atmo_auto").checked, atmo = $("#atmosphere");
  atmo.disabled = auto;
  if (auto) atmo.value = resolvePreset({ ...collectOptions(), voice: state.voice || "mixed", atmosphere: null }).atmosphere;
  $("#atmosphere_out").textContent = atmo.value + "%" + (auto ? " auto" : "");
}

function addFiles(list) {
  for (const f of list) if (!state.files.some(x => x.name === f.name && x.size === f.size)) state.files.push(f);
  renderPicked();
}

function renderPicked() {
  const ul = $("#picked");
  ul.replaceChildren();
  state.files.forEach((f, i) => {
    const li = document.createElement("li");
    const audio = f.type.startsWith("audio") || /\.(m4a|mp3|wav|flac|aac|ogg|opus)$/i.test(f.name);
    li.innerHTML = `${icon(audio ? "music_note" : "movie")}<span class="fname"></span><span class="fsize">${fmtSize(f.size)}</span><button type="button" class="icon-btn" aria-label="Remove">${icon("close")}</button>`;
    $(".fname", li).textContent = $(".fname", li).title = f.name;
    $("button", li).onclick = () => { state.files.splice(i, 1); renderPicked(); };
    ul.append(li);
  });
  $("#go").disabled = state.files.length === 0;
  $("#go").textContent = state.files.length > 1 ? `Clean ${state.files.length} files` : "Clean";
}

function collectOptions() {
  return {
    ...DEFAULT_OPTIONS,
    voice: state.voice, content: state.content, genre: state.genre, language: state.language,
    noise: $$('input[name="noise"]:checked').map(i => i.value),
    strength: +$("#strength").value,
    atmosphere: $("#atmo_auto").checked ? null : +$("#atmosphere").value,
    keepMusic: $("#keep_music").checked,
    quality: state.engine === "local" ? state.quality : "fast",
    normalize: $("#normalize").checked,
  };
}

/* ================================================================ engine
 * The browser engine needs nothing. The local engine is a small server on
 * 127.0.0.1. From a public https page, Chrome/Edge ask the user before the
 * page may talk to it ("Local network access"), so we only contact it on a
 * click, or automatically if permission was already granted or this page is
 * itself served by the local engine.
 */
async function initEngine() {
  $$("#engine-pick button").forEach(b => (b.onclick = () => selectEngine(b.dataset.value)));
  $("#connect").onclick = () => connectLocal(true);
  paintEngine();

  const p = (state.platform = await detectPlatform());
  const a = (state.advice = advice(p));
  $("#platform-line").textContent = describe(p);
  $("#browser-sub").textContent = p.webgpu ? "Your GPU, via WebGPU" : "CPU only, slower";
  $(".advice-title").textContent = a.title;
  $(".advice-body").innerHTML = a.body;
  if (a.steps.length) {
    $("#setup").hidden = false;
    $(".setup-steps").innerHTML = a.steps.map(s => `<li>${s}</li>`).join("");
    // Terminal commands get their own row with a copy button.
    for (const c of $$(".setup-steps code.copy")) {
      const row = document.createElement("span");
      row.className = "cmd";
      c.replaceWith(row);
      c.classList.remove("copy");
      row.innerHTML = `<button type="button" class="icon-btn" aria-label="Copy command">${icon("content_copy")}</button>`;
      row.prepend(c);
      const b = $("button", row);
      b.onclick = async () => {
        await navigator.clipboard.writeText(c.textContent).catch(() => {});
        b.innerHTML = icon("check");
        setTimeout(() => (b.innerHTML = icon("content_copy")), 1500);
      };
    }
    if (a.recommend === "local") $("#setup").open = true;
  }
  if (!a.localSupported) $("#connect").hidden = true;
  if (servedLocally() && location.port === new URL(LOCAL_URL).port) {   // on the local engine's own page
    $("#setup").hidden = true;
    $(".advice-title").textContent = "You're on the local engine's own copy of AmbientClean";
    $(".advice-body").textContent = "Everything runs on this computer. Keep the engine's window open while you work";
  }

  if (servedLocally()) {
    // The copy inside the local-engine download has no browser models.
    const hasModels = await fetch("models/models.json", { method: "HEAD" }).then(r => r.ok, () => false);
    if (!hasModels) {
      const b = $('#engine-pick button[data-value="browser"]');
      b.disabled = true;
      $("#browser-sub").textContent = "Use the website for this";
    }
    await connectLocal(false);
  } else if (a.localSupported && (await loopbackPermission()) === "granted") {
    await connectLocal(false);
  }
  paintEngine();
}

async function connectLocal(userClicked) {
  const btn = $("#connect"), msg = $("#local-msg");
  btn.classList.add("busy");
  msg.className = "local-msg";
  msg.textContent = "Looking for the local engine";
  const h = await probeLocal(LOCAL_URL);
  btn.classList.remove("busy");

  if (h?.ok && h.app === "ambientclean-local") {
    state.local = h;
    msg.className = "local-msg ok";
    msg.textContent = `Connected, running on ${h.device.device === "cuda" ? "CUDA" : h.device.device === "mps" ? "Apple Metal" : "the CPU"}`;
    btn.hidden = true;
    const pref = localStorage.getItem("ac-engine");
    if (userClicked || servedLocally() || pref === "local" || (pref === null && state.advice?.recommend === "local")) selectEngine("local");
  } else {
    state.local = null;
    if (state.engine === "local") selectEngine("browser");
    msg.className = "local-msg" + (userClicked ? " err" : "");
    if (h?.forbidden) {
      msg.textContent = h.detail || "The local engine refused this page. Add this site to allowed_origins in config.json and restart it.";
    } else if (userClicked) {
      const perm = await loopbackPermission();
      msg.textContent = perm === "denied"
        ? "Your browser is blocking this page from reaching the local engine. Click the site-settings icon left of the address bar and allow \"Local network access\", then try again."
        : `Couldn't reach the local engine. Is its window still open? You can also open ${LOCAL_URL} directly.`;
    } else {
      msg.textContent = "";
    }
  }
  paintEngine();
}

function selectEngine(kind) {
  if (kind === "local" && !state.local) return;
  state.engine = kind;
  localStorage.setItem("ac-engine", kind);
  paintEngine();
}

function paintEngine() {
  const localBtn = $('#engine-pick button[data-value="local"]');
  localBtn.disabled = !state.local;
  $("#local-sub").textContent = state.local ? state.local.device.name : "Not connected";
  $("#engine-pick").paint?.();
  $$("#engine-pick button").forEach(b => {
    const on = b.dataset.value === state.engine;
    b.setAttribute("aria-checked", String(on));
    b.classList.toggle("is-live", on);
  });

  // "Best" models and AI hiss removal exist only in the local engine.
  const best = $('#quality button[data-value="best"]');
  if (best) {
    best.disabled = state.engine !== "local";
    if (best.disabled && state.quality === "best") { state.quality = "fast"; $("#quality").paint(); }
  }
  $("#quality-hint").textContent = state.engine === "local"
    ? "Best uses larger Roformer and VR models, cleaner and about 3 to 6 times slower"
    : "Best quality requires the local engine";

  const dev = $("#device"), text = $(".device-text", dev);
  if (state.engine === "local" && state.local) {
    text.textContent = `Local Engine · ${state.local.device.name}`;
  } else if (state.platform) {
    text.textContent = state.platform.webgpu ? "This Browser · GPU" : "This Browser · CPU Only";
  }
  dev.title = `Where the AI runs: ${text.textContent}`;
  dev.classList.toggle("is-live", !!(state.local && state.engine === "local") || !!state.platform?.webgpu);
}

/* ================================================================ jobs */
function submit(e) {
  e.preventDefault();
  const msg = $("#form-msg");
  msg.className = "form-msg";
  if (!state.voice) {
    $("#voice").classList.add("need");
    $("#voice").scrollIntoView({ behavior: "smooth", block: "center" });
    msg.textContent = "Pick whether the main voice is male, female or mixed";
    msg.classList.add("err");
    return;
  }
  const opts = collectOptions();
  if (!opts.noise.length) {
    msg.textContent = "Tick at least one kind of noise to remove";
    msg.classList.add("err");
    return;
  }
  msg.textContent = "";
  for (const file of state.files.splice(0)) {
    const job = { id: crypto.randomUUID(), file, opts, engine: state.engine, state: "queued", cancelled: false };
    job.el = makeCard(job);
    jobs.push(job);
  }
  renderPicked();
  runQueue();
}

function makeCard(job) {
  const el = $("#job-tpl").content.firstElementChild.cloneNode(true);
  $("#jobs .empty")?.remove();
  $("#jobs").prepend(el);
  $(".job-name", el).textContent = $(".job-name", el).title = job.file.name;
  $(".job-meta", el).textContent = summary(job) + " · " + fmtSize(job.file.size);
  $(".job-msg", el).textContent = "Waiting";
  el.className = "job queued";
  $(".cancel", el).onclick = () => {
    if (job.state === "queued" || job.state === "running") {
      job.cancelled = true;
      worker.postMessage({ type: "cancel", jobId: job.id });
      if (job.state === "queued") finish(job, "cancelled", "Cancelled");
      else $(".job-msg", el).textContent = "Cancelling";
    } else {
      job.player?.destroy();
      el.remove();
      jobs.splice(jobs.indexOf(job), 1);
      job.L = job.R = job.before = null;
      if (!jobs.length) $("#jobs").innerHTML = `<div class="empty">${icon("graphic_eq")}<p>Cleaned clips appear here with a before and after comparison</p></div>`;
    }
  };
  return el;
}

async function runQueue() {
  if (running) return;
  running = true;
  try {
    for (let job; (job = jobs.find(j => j.state === "queued"));) await runJob(job);
  } finally {
    running = false;
  }
}

async function runJob(job) {
  const el = job.el;
  job.state = "running";
  el.className = "job running";
  $(".cancel", el).title = "Cancel";
  const local = job.engine === "local";
  const ai = planAISteps(job.opts, local);
  const stages = ["Reading audio", ...ai.map(s => s.label), "Filtering noise"];
  const show = (stage, message, frac) => {
    const done = stage + (frac || 0);
    $(".bar i", el).style.transform = `scaleX(${(done / stages.length).toFixed(4)})`;
    $(".job-msg", el).textContent = message || stages[stage];
    $(".stages", el).replaceChildren(...stages.map((s, i) => {
      const li = document.createElement("li");
      li.className = i < stage ? "done" : i === stage ? "now" : "";
      li.innerHTML = icon(i === stage ? "progress_activity" : "check");
      if (i > stage) li.firstChild.style.visibility = "hidden";
      li.append(s);
      return li;
    }));
  };
  const t0 = performance.now();
  try {
    show(0, "Reading audio", 0);
    // Formats the browser can't read (DTS, WMA, APE...) go to the local engine's ffmpeg when it's connected
    const fallback = state.local?.decode ? (file, p) => localDecode(LOCAL_URL, file, { onProgress: p }) : null;
    const media = await decodeFile(job.file, (m, f) => show(0, m, f), { fallback });
    if (job.cancelled) throw abort();
    job.info = media;
    job.before = { L: media.L, R: media.R };
    $(".job-meta", el).textContent = summary(job) + " · " + fmt(media.duration);

    let separated = null;
    if (local && ai.length) {
      // Talk to the local engine from the page (not the worker): that's where
      // the browser can show its "local network access" permission prompt.
      const h = await probeLocal(LOCAL_URL);
      if (!h?.ok) throw new Error("Lost the local engine. Is its window still open? Reconnect it above, or switch to This browser.");
      const out = await localSeparate(LOCAL_URL, ai.map(s => ({ kind: s.kind, quality: job.opts.quality })), media.L, media.R, {
        isCancelled: () => job.cancelled,
        onProgress: p => show(1 + Math.min(p.step ?? 0, ai.length - 1), p.message, p.frac),
      });
      separated = { L: out.L, R: out.R };
    }

    const res = await new Promise((resolve, reject) => {
      waiters.set(job.id, {
        resolve, reject,
        onProgress: m => show(separated ? 1 + ai.length : 1 + m.stage, m.message, m.frac),
      });
      worker.postMessage({
        type: "process", jobId: job.id, L: media.L, R: media.R, options: job.opts,
        engine: { kind: job.engine, url: LOCAL_URL }, separated,
      });
    });
    job.L = res.L; job.R = res.R;
    job.result = { ...res.info, elapsed: (performance.now() - t0) / 1000 };
    finish(job, "done");
  } catch (e) {
    if (e?.name === "AbortError" || job.cancelled) finish(job, "cancelled", "Cancelled");
    else {
      console.error(e);
      const m = e instanceof RangeError ? "This file is too long for the browser's memory. Trim or split it and try again."
        : e instanceof UnreadableAudioError ? e.message + " " + unreadableHint()
        : String(e?.message || e);
      finish(job, "error", m);
    }
  } finally {
    waiters.delete(job.id);
  }
}

worker.onmessage = ({ data: m }) => {
  const w = waiters.get(m.jobId);
  if (!w) return;
  if (m.type === "progress") w.onProgress(m);
  else if (m.type === "done") w.resolve(m);
  else if (m.type === "cancelled") w.reject(abort());
  else if (m.type === "error") w.reject(new Error(m.message));
};
worker.onerror = e => {
  console.error("worker error", e);
  for (const w of waiters.values()) w.reject(new Error("The processing engine crashed (" + (e.message || "out of memory?") + ")."));
};

const abort = () => new DOMException("Cancelled", "AbortError");

function finish(job, st, message) {
  const el = job.el;
  job.state = st;
  el.className = "job " + st;
  $(".cancel", el).title = $(".cancel", el).ariaLabel = "Remove from list";
  if (st !== "done") {
    $(".job-msg", el).textContent = message;
    job.before = null;
    return;
  }
  const box = $(".player", el);
  box.hidden = false;
  job.player = createPlayer(box, {
    before: job.before, after: { L: job.L, R: job.R },
    videoFile: job.info.hasVideo ? job.file : null, videoOffset: job.info.audioStart,
  });
  buildDownloads(job);
  buildNote(job);
}

async function buildDownloads(job) {
  const box = $(".downloads", job.el);
  const codec = await pickAudioCodec();
  const add = (kind, text, primary, into = box) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn" + (primary ? " light" : "");
    b.innerHTML = `${icon("download")}<span></span>`;
    const span = $("span", b);
    span.textContent = text;
    b.onclick = async () => {
      b.classList.add("busy");
      const label = span.textContent;
      try {
        await saveResult(kind, job, f => (span.textContent = `Saving ${Math.round(f * 100)}%`));
      } catch (e) {
        console.error(e);
        alertNote(job, `Couldn't save: ${e.message || e}`);
      } finally {
        span.textContent = label;
        b.classList.remove("busy");
      }
    };
    into.append(b);
  };
  if (job.info.hasVideo && codec) add("video", `${videoContainer(job.info.videoCodec).ext.toUpperCase()} Video`, true);
  const group = document.createElement("div");
  group.className = "dl-group";
  group.innerHTML = `<span class="dl-group-label">${job.info.hasVideo ? "Audio Only" : "Audio"}</span>`;
  box.append(group);
  for (const [kind, f] of Object.entries(AUDIO_FORMATS)) {
    if (kind === "m4a" && !codec) continue;
    add(kind, f.label, !job.info.hasVideo && kind === (codec ? "m4a" : "wav"), group);
  }
  if (!codec) alertNote(job, "This browser can't encode AAC or Opus audio, so M4A and the video can't be saved here. Chrome, Edge or Safari can save MP4 video.");
}

/** What to do about a file whose audio this browser can't read. */
function unreadableHint() {
  if (state.local && !state.local.decode) return "Download the local engine again: the new version reads it with ffmpeg.";
  if (state.local) return "The local engine couldn't read it either.";
  return "Connect the local engine above to read it with ffmpeg, or convert it to MP4, M4A or WAV.";
}

function buildNote(job) {
  const r = job.result, notes = [];
  if (r.aiUsed?.length) {
    const where = r.device === "local" ? `local engine (${state.local?.device.name || "GPU"})` : r.device === "webgpu" ? "your GPU" : "CPU";
    notes.push(`AI on ${where}: ${r.aiUsed.map(s => s.toLowerCase()).join(", ")}`);
  }
  if (r.humHz) notes.push(`removed ${r.humHz} Hz hum`);
  else if (job.opts.noise.includes("hum")) notes.push("no hum detected");
  for (const s of r.skipped || []) notes.push(s);
  notes.push(`took ${fmt(r.elapsed)} for ${fmt(job.info.duration)}`);
  $(".job-note", job.el).textContent = notes.join(" · ");
}

function alertNote(job, text) {
  const n = $(".job-note", job.el);
  n.textContent = text + (n.textContent ? " · " + n.textContent : "");
  n.classList.add("warn");
}

function summary(job) {
  const o = job.opts, parts = [VOICES[o.voice]?.label || "?"];
  if (o.content === "music") parts.push(GENRES[o.genre].label);
  else if (o.content === "talk") parts.push(o.keepMusic ? "Talking" : "Talking (Voice Only)");
  if (o.language !== "auto") parts.push(LANGUAGES[o.language].label);
  if (o.quality === "best") parts.push("Best Quality");
  parts.push(job.engine === "local" ? "Local Engine" : "This Browser");
  return parts.join(" · ");
}

/* ================================================================ keys */
function onKey(e) {
  let p = activePlayer();
  if (!p) {
    const first = jobs.find(j => j.player);
    if (!first) return;
    setActivePlayer((p = first.player));
  }
  const t = e.target, tag = t.tagName;
  if (tag === "INPUT" && t.type !== "range" && t.type !== "checkbox") return;
  if (tag === "SELECT" || tag === "TEXTAREA" || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === "Space" && tag !== "BUTTON") { e.preventDefault(); p.toggle(); }
  else if (e.key === "b" || e.key === "B") { e.preventDefault(); p.flip(); }
}

function fmtSize(b) {
  if (b > 1e9) return (b / 1e9).toFixed(2) + " GB";
  if (b > 1e6) return (b / 1e6).toFixed(1) + " MB";
  return Math.max(1, Math.round(b / 1e3)) + " KB";
}

// For testing and power users: ambientclean.addFiles([...files])
document.getElementById("footerYear").textContent = new Date().getFullYear();

// Theme switch (js/theme.js does the work and fires "themechange")
const themeBtn = $("#theme-toggle");
function syncThemeButton() {
  const dark = window.Theme?.effective() === "dark";
  themeBtn.setAttribute("aria-checked", String(dark));
  themeBtn.title = dark ? "Switch to Light Theme" : "Switch to Dark Theme";
}
themeBtn.addEventListener("click", () => window.Theme?.toggle());
window.addEventListener("themechange", syncThemeButton);
syncThemeButton();
// animate the switch only after the first paint, so it doesn't slide in on every load
requestAnimationFrame(() => requestAnimationFrame(() => themeBtn.classList.add("animate")));
window.ambientclean = { addFiles, state, jobs, selectEngine, connectLocal };

buildForm();
initEngine();
