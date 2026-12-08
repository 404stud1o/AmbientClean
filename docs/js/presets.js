// Every user-facing option and the processing parameters it maps to.

export const NOISE_TYPES = {
  crowd: {
    label: "Crowd screaming and cheering",
    desc: "Fans screaming, cheering, singing along near the camera",
    engine: "AI", default: true,
  },
  applause: {
    label: "Applause and clapping",
    desc: "Clapping, whistles, lightstick tapping",
    engine: "AI", default: true,
  },
  chatter: {
    label: "People talking near you",
    desc: "Conversations around the camera. Reduced, but voices close to the mic can't always be fully separated from the main speaker.",
    engine: "AI", default: true,
  },
  handling: {
    label: "Footsteps, bumps and camera handling",
    desc: "Thumps from people walking past, touching or moving the phone",
    engine: "Filter", default: true,
  },
  wind: {
    label: "Wind and low rumble",
    desc: "Wind on the mic, air-con, venue rumble",
    engine: "Filter", default: true,
  },
  hum: {
    label: "Electrical hum",
    desc: "50/60 Hz buzz from speakers or lighting (frequency auto-detected)",
    engine: "Filter", default: false,
  },
  hiss: {
    label: "Hiss and steady background noise",
    desc: "Constant hiss or hall noise. Extra AI pass with the local engine.",
    engine: "Filter", default: false,
  },
  echo: {
    label: "Hall echo and reverb",
    desc: "Makes speech drier and clearer. Usually leave off for music.",
    engine: "AI", default: false,
  },
};

// Voice type. F0 ranges: male ~85-180 Hz, female ~165-255 Hz.
// eq: [centre Hz, width in octaves, gain dB]
export const VOICES = {
  male:   { label: "Male",          highpassTalk: 70,  eq: [[160, 1.0, 1.0], [3000, 1.2, 2.0]], deess: 0 },
  female: { label: "Female",        highpassTalk: 110, eq: [[280, 1.0, 0.8], [4200, 1.2, 2.5]], deess: 0.35 },
  mixed:  { label: "Mixed or group", highpassTalk: 75,  eq: [[3500, 1.4, 2.0]], deess: 0.2 },
};

export const CONTENT = {
  auto: "Not sure",
  talk: "Talking",
  music: "Music",
};

// Genre presets (content = music).
//   highpass: rumble cut (bass-heavy genres keep more low end)
//   nr: denoise depth in dB at 100% strength; distorted guitars and synth pads
//       look like noise to a denoiser, so those genres get less
//   vocalEq: apply the voice presence EQ;  atmosphere: default % of removed
//   crowd/hall sound mixed back in;  lufs: loudness target
export const GENRES = {
  kpop:      { label: "K-pop",                  highpass: 30, nr: 10, vocalEq: true,  atmosphere: 10, lufs: -14 },
  jpop:      { label: "J-pop / Anime / Idol",   highpass: 30, nr: 10, vocalEq: true,  atmosphere: 10, lufs: -14 },
  cantopop:  { label: "Cantopop",               highpass: 35, nr: 10, vocalEq: true,  atmosphere: 10, lufs: -14 },
  mandopop:  { label: "Mandopop / C-pop",       highpass: 35, nr: 10, vocalEq: true,  atmosphere: 10, lufs: -14 },
  pop:       { label: "Western pop",            highpass: 30, nr: 10, vocalEq: true,  atmosphere: 10, lufs: -14 },
  ballad:    { label: "Ballad / Acoustic",      highpass: 45, nr: 12, vocalEq: true,  atmosphere: 15, lufs: -16 },
  rock:      { label: "Rock / Band",            highpass: 35, nr: 5,  vocalEq: false, atmosphere: 15, lufs: -14 },
  metal:     { label: "Metal",                  highpass: 35, nr: 3,  vocalEq: false, atmosphere: 15, lufs: -14 },
  hiphop:    { label: "Hip-hop / R&B",          highpass: 25, nr: 8,  vocalEq: true,  atmosphere: 10, lufs: -14 },
  edm:       { label: "EDM / Dance",            highpass: 25, nr: 5,  vocalEq: false, atmosphere: 10, lufs: -14 },
  jazz:      { label: "Jazz",                   highpass: 35, nr: 8,  vocalEq: false, atmosphere: 20, lufs: -16 },
  classical: { label: "Classical / Orchestral", highpass: 30, nr: 6,  vocalEq: false, atmosphere: 25, lufs: -18 },
  other:     { label: "Other / not sure",       highpass: 35, nr: 8,  vocalEq: true,  atmosphere: 10, lufs: -14 },
};

export const TALK_PRESET = { nr: 14, atmosphere: 0, lufs: -16 };
export const AUTO_PRESET = { highpass: 40, nr: 8, vocalEq: true, atmosphere: 10, lufs: -15 };

// Language: a small clarity EQ on the consonant band that carries the most
// meaning, and how hard the denoiser may push. Tonal languages (Cantonese 6
// tones, Mandarin 4) carry meaning in pitch contours that aggressive spectral
// denoising smears, so they get a gentler ceiling (nrScale < 1).
export const LANGUAGES = {
  auto:      { label: "Not sure / mixed", clarity: null,             nrScale: 0.9 },
  cantonese: { label: "粵語 Cantonese",   clarity: [2500, 1.0, 1.5], nrScale: 0.75 }, // unreleased -p/-t/-k finals, tone onsets
  mandarin:  { label: "普通话 Mandarin",  clarity: [4500, 1.0, 1.5], nrScale: 0.8 },  // retroflex vs dental sibilants
  english:   { label: "English",          clarity: [5500, 1.0, 1.5], nrScale: 1.0 },  // fricatives s, f, th
  japanese:  { label: "日本語 Japanese",  clarity: [5000, 1.2, 1.2], nrScale: 0.9 },  // devoiced vowels
  korean:    { label: "한국어 Korean",    clarity: [3500, 1.0, 1.5], nrScale: 0.9 },  // lax/tense/aspirated stops
};

export const DEFAULT_OPTIONS = {
  voice: null,
  content: "auto",
  genre: "other",
  language: "auto",
  noise: Object.keys(NOISE_TYPES).filter(k => NOISE_TYPES[k].default),
  strength: 70,
  atmosphere: null,     // null = preset default
  keepMusic: true,
  quality: "fast",
  normalize: true,
};

/** Merge content/genre presets into one parameter set. */
export function resolvePreset(o) {
  let p;
  if (o.content === "talk") p = { highpass: VOICES[o.voice].highpassTalk, vocalEq: true, ...TALK_PRESET };
  else if (o.content === "music") p = { ...GENRES[o.genre] };
  else p = { ...AUTO_PRESET };
  if (o.atmosphere != null) p.atmosphere = o.atmosphere;
  return p;
}

/** Which AI passes to run, in order. `local` = local engine available. */
export function planAISteps(o, local) {
  const n = new Set(o.noise), steps = [];
  if (["crowd", "applause", "chatter"].some(k => n.has(k))) steps.push({ kind: "crowd", label: "Removing crowd noise" });
  if (o.content === "talk" && !o.keepMusic) steps.push({ kind: "vocals", label: "Isolating the main voice" });
  if (n.has("echo")) steps.push({ kind: "dereverb", label: "Removing hall echo" });
  if (local && n.has("hiss") && o.content === "talk") steps.push({ kind: "denoise", label: "Removing hiss" });
  return steps;
}
