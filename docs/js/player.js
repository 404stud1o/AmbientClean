// Before/after player. Both versions of the audio play from the same Web Audio
// clock; flipping only cross-fades two gain nodes, so the switch is instant
// and lands on exactly the same moment. The original video plays muted and is
// nudged back into sync with the audio clock when it drifts.
//
// The waveform shows both versions on top of each other: grey is the original,
// amber is the cleaned audio, so the grey that sticks out is what was removed.
// It is also the scrubber (a transparent range input sits on top of it).

let ctx = null;
let active = null;
const audioCtx = () => (ctx ||= new AudioContext({ latencyHint: "playback" }));
const icon = name => `<svg class="i" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;

/** Resolve CSS colour tokens (they may be light-dark() values) to concrete colours. */
function waveColors(el) {
  const get = v => { el.style.color = `var(${v})`; return getComputedStyle(el).color; };
  const c = { before: get("--wave-before"), after: get("--wave-after"), dim: get("--wave-dim"), head: get("--text") };
  el.style.color = "";
  return c;
}

export function createPlayer(box, { before, after, videoFile, videoOffset = 0 }) {
  const ac = audioCtx();
  const mk = ({ L, R }) => { const b = ac.createBuffer(2, L.length, 44100); b.copyToChannel(L, 0); b.copyToChannel(R, 1); return b; };
  const bufA = mk(before), bufB = mk(after);
  const duration = Math.min(bufA.duration, bufB.duration);
  const gA = ac.createGain(), gB = ac.createGain();
  gA.connect(ac.destination); gB.connect(ac.destination);
  gA.gain.value = 0; gB.gain.value = 1;

  const screen = box.querySelector(".screen");
  const playBtn = box.querySelector(".play"), seek = box.querySelector(".wave input"), time = box.querySelector(".time");
  const canvas = box.querySelector(".wave canvas");
  const abBtns = box.querySelectorAll(".abswitch button");
  let side = "b", srcs = [], startedAt = 0, offset = 0, playing = false, raf = 0, dragging = false;

  let video = null, videoUrl = null;
  if (videoFile) {
    videoUrl = URL.createObjectURL(videoFile);
    video = Object.assign(document.createElement("video"), { src: videoUrl, muted: true, playsInline: true, preload: "auto" });
    video.addEventListener("error", () => {
      screen.className = "screen no-preview";
      screen.textContent = "This browser can't preview this video. The comparison still works and the saved file is fine";
      video = null;
    }, { once: true });
    video.addEventListener("click", () => api.toggle());
    screen.replaceChildren(video);
  } else {
    screen.className = "screen audio-only";
  }

  // ---- waveform: peaks once, drawn to an offscreen layer per size, playhead per frame
  const BUCKETS = 800;
  const peaksA = peaks(before, BUCKETS), peaksB = peaks(after, BUCKETS);
  let layer = null, colors = waveColors(canvas);
  const g2d = canvas.getContext("2d");

  function renderLayer() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    canvas.width = w; canvas.height = h;
    layer = new OffscreenCanvas(w, h);
    const c = layer.getContext("2d"), mid = h / 2, amp = h * 0.42;
    const bar = Math.max(1, Math.round(2 * dpr)), gap = Math.max(1, Math.round(1 * dpr)), step = bar + gap;
    for (let x = 0; x < w; x += step) {
      const i = Math.min(BUCKETS - 1, Math.floor((x / w) * BUCKETS));
      const a = Math.max(1 * dpr, peaksA[i] * amp), b = Math.max(1 * dpr, peaksB[i] * amp);
      c.fillStyle = colors.before; c.fillRect(x, mid - a, bar, a * 2);
      c.fillStyle = colors.after;  c.fillRect(x, mid - b, bar, b * 2);
    }
    draw();
  }
  function draw(t = now()) {
    if (!layer) return;
    const w = canvas.width, h = canvas.height, x = duration ? Math.round((t / duration) * w) : 0;
    g2d.clearRect(0, 0, w, h);
    g2d.drawImage(layer, 0, 0);
    g2d.fillStyle = colors.dim;                       // dim what's still ahead a touch less than what's played
    g2d.fillRect(x, 0, w - x, h);
    g2d.fillStyle = colors.head;
    g2d.fillRect(Math.min(x, w - 2), 0, Math.max(1, Math.round(window.devicePixelRatio || 1)), h);
  }
  const ro = new ResizeObserver(() => renderLayer());
  ro.observe(canvas);
  const onTheme = () => { colors = waveColors(canvas); renderLayer(); };
  window.addEventListener("themechange", onTheme);

  const now = () => (playing ? Math.min(duration, offset + ac.currentTime - startedAt) : offset);

  function start(at) {
    stopSources();
    offset = Math.max(0, Math.min(at, duration));
    startedAt = ac.currentTime + 0.05;
    srcs = [[bufA, gA], [bufB, gB]].map(([buf, g]) => {
      const s = ac.createBufferSource();
      s.buffer = buf; s.connect(g); s.start(startedAt, offset);
      return s;
    });
    srcs[1].onended = () => { if (playing && now() >= duration - 0.05) { pause(); offset = 0; paint(); } };
  }
  function stopSources() { srcs.forEach(s => { s.onended = null; try { s.stop(); } catch { /* not started */ } }); srcs = []; }

  async function play() {
    if (active && active !== api) active.pause();
    active = api;
    await ac.resume();
    if (offset >= duration - 0.05) offset = 0;
    playing = true;
    start(offset);
    if (video) { video.currentTime = offset + videoOffset; video.play().catch(() => {}); }
    playBtn.innerHTML = icon("pause"); playBtn.setAttribute("aria-label", "Pause");
    cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
  }
  function pause() {
    offset = now(); playing = false;
    stopSources(); video?.pause();
    playBtn.innerHTML = icon("play_arrow"); playBtn.setAttribute("aria-label", "Play");
    cancelAnimationFrame(raf); paint();
  }
  function flip(to) {
    side = to || (side === "a" ? "b" : "a");
    const t = ac.currentTime;
    for (const [g, on] of [[gA, side === "a"], [gB, side === "b"]]) {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(on ? 1 : 0, t, 0.008);            // ~25 ms click-free crossfade
    }
    abBtns.forEach(b => { b.classList.toggle("on", b.dataset.ab === side); b.setAttribute("aria-checked", String(b.dataset.ab === side)); });
    active = api;
  }
  function paint() {
    const t = now();
    if (!dragging) seek.value = duration ? (t / duration) * 1000 : 0;
    time.textContent = `${fmt(t)} / ${fmt(duration)}`;
    if (!dragging) draw(t);
  }
  function tick() {
    const t = now();
    if (video && !video.seeking && Math.abs(video.currentTime - videoOffset - t) > 0.12) video.currentTime = t + videoOffset;
    paint();
    if (playing) raf = requestAnimationFrame(tick);
  }

  playBtn.onclick = () => api.toggle();
  abBtns.forEach(b => (b.onclick = () => flip(b.dataset.ab)));
  seek.oninput = () => {
    dragging = true;
    const t = seek.value / 1000 * duration;
    time.textContent = `${fmt(t)} / ${fmt(duration)}`;
    draw(t);
  };
  seek.onchange = () => {
    dragging = false;
    const t = (seek.value / 1000) * duration;
    if (playing) start(t); else offset = t;
    if (video) video.currentTime = t + videoOffset;
    paint();
  };
  paint();

  const api = {
    play, pause, flip,
    toggle: () => (playing ? pause() : play()),
    destroy() {
      pause(); ro.disconnect(); gA.disconnect(); gB.disconnect(); window.removeEventListener("themechange", onTheme);
      if (video) { video.removeAttribute("src"); video.load(); }
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      if (active === api) active = null;
    },
  };
  return api;
}

/** Peak level per bucket, scaled so the loud parts (99th percentile) reach 1. */
function peaks({ L, R }, n) {
  const out = new Float32Array(n), per = Math.max(1, Math.floor(L.length / n));
  for (let b = 0; b < n; b++) {
    let m = 0;
    for (let i = b * per, e = Math.min(L.length, i + per); i < e; i += 4) {
      const v = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (v > m) m = v;
    }
    out[b] = m;
  }
  const ref = Float32Array.from(out).sort()[Math.floor(n * 0.99)] || 1;
  for (let b = 0; b < n; b++) out[b] = Math.min(1, out[b] / ref);
  return out;
}

export const activePlayer = () => active;
export const setActivePlayer = p => { active = p; };

export function fmt(s) {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
