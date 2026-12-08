# AmbientClean

Clean up concert and fan-meet recordings. It removes screaming, cheering, clapping, nearby chatter, footsteps, camera-handling bumps, wind, hum and hiss, and keeps the main speaker's voice or the music.

Live at **https://404stud1o.github.io/AmbientClean/**. It's a static web page, all processing happens on the visitor's own device, and nothing is uploaded.

## Two ways the AI can run

| | **This browser** (default) | **Local engine** (optional download) |
|---|---|---|
| Install | Nothing | Small zip + one-time ~1.5–3 GB setup |
| Runs on | GPU via WebGPU (Chrome, Edge, Safari 26+); CPU fallback is slow | NVIDIA CUDA (Windows), Apple Metal (Apple Silicon Mac), or CPU |
| Fast models | Yes (the same MDX models; output is identical to the local engine) | Yes |
| Best models (Roformer / VR) | No | Yes |
| AI hiss removal | No (filters only) | Yes |

When the page loads, it detects the visitor's OS, CPU architecture, browser and GPU (`docs/js/platform.js`) and shows advice for that system:

- **Windows + NVIDIA:** the local engine is recommended.
- **Windows without NVIDIA:** the browser engine.
- **Apple Silicon Mac:** the browser engine is enough; the local engine adds the Best models.
- **Intel Mac:** browser only, because current PyTorch has no Intel Mac builds.
- **Phones:** use short clips.

### Local engine

The local engine is a small server on `127.0.0.1:8765` that runs the same models natively. It also serves its own copy of the page, so `http://127.0.0.1:8765` works offline and in any browser.

- **Windows:** unzip and double-click `start-windows.bat`. It needs Python 3.10–3.13.
- **macOS (Apple Silicon):** run this in Terminal:

  ```bash
  cd ~/Downloads/404stud1o-AmbientClean-LocalEngine && bash start-mac.command
  ```

  Running it from Terminal avoids Gatekeeper blocking a downloaded script.

Both install into a per-user folder (`%LOCALAPPDATA%\AmbientClean` or `~/Library/Application Support/AmbientClean`). Models download the first time each one is used.

From the public site, the page only contacts the local engine after you press **Connect**, or automatically if the browser has already granted the *local network access* permission. It only accepts requests from pages served by localhost and from the origins in `config.json`.

## File formats

The page reads anything the browser can decode: MP4, MOV, MKV, WEBM, M4A, MP3, WAV, FLAC, OGG and more.
Dolby AC-3 and E-AC-3 audio (camcorders, TV recordings, Blu-ray rips) is decoded in the page by a WASM
decoder that is fetched only when a file needs it. Formats no browser reads, such as DTS, WMA, APE and AMR,
go to the local engine's ffmpeg when it's connected (`POST /api/decode`, engine 1.1.0 or later).

Downloads: the video with the cleaned audio (MP4, or MKV when the video codec doesn't fit in MP4), and audio
only as M4A, MP3 (320 kbps), FLAC or WAV. MP3 and FLAC encoders, and an AAC encoder for browsers without one
(Firefox), are also fetched only on first use. They live in `docs/vendor/mediabunny-ext/`.

## Publish on GitHub Pages

The site is served from `docs/` on `main` (Settings → Pages → *Deploy from a branch* → `main`, `/docs`). The local engine only accepts `https://404stud1o.github.io` (see `local/config.json`). After changing `local/` or `docs/`, rebuild the download and commit it:

```bash
python tools/build_downloads.py --pages-origin https://404stud1o.github.io
```


The three browser models in `docs/models/` are 59–67 MB each. That is under GitHub's 100 MB per-file limit, and browsers cache them after the first use.

## What each option does

| Option | Effect |
|---|---|
| **Voice: male / female / mixed** (required) | Sets the rumble cut-off below the voice's pitch, a presence boost in its formant region, and de-essing for higher voices. |
| **Talking vs music** | **Talking:** stronger denoise, plus optional *voice-only* isolation (removes background music too). **Music:** uses the genre preset. |
| **Genre** | Bass-heavy genres keep more low end. Rock, metal and EDM get a lighter denoise, because distortion and synths look like noise to a denoiser. Classical and jazz keep more hall atmosphere. |
| **Language** | Adds a small clarity boost where that language's key consonant cues sit. Uses a gentler denoise for Cantonese and Mandarin so tones aren't smeared. |
| **Atmosphere** | Mixes a little of the removed crowd or hall sound back in, so it still sounds live. |

| Noise | Handled by |
|---|---|
| Crowd screaming, applause, nearby chatter | AI crowd-separation model |
| Hall echo | AI de-reverb model |
| Hiss | Spectral denoise filter (plus an AI denoise pass on the local engine for talking) |
| Footsteps, bumps, handling | Fast low-band compressor that squashes thumps and leaves the voice and music alone |
| Wind and rumble | High-pass filter |
| Electrical hum | Detects 50 or 60 Hz automatically, then notches it and its harmonics |

Video is never re-encoded. The original video packets are copied, and only the audio is replaced (AAC in MP4, or MKV for codecs MP4 can't hold).

**Limits:** someone shouting right next to the phone can be louder than the stage, and their voice shares the singer's frequencies. The AI reduces it a lot but can't always remove it completely.

## Layout

```
docs/                 the website (GitHub Pages root)
  js/app.js           page logic, job queue, engine choice
  js/platform.js      OS / CPU / GPU / browser detection and setup advice
  js/worker.js        processing worker (AI + filters)
  js/mdx.js, fft.js   MDX-Net separation (port of python-audio-separator's MDX path)
  js/dsp.js           filters, hum detection, loudness normalisation, limiter
  js/media.js         decoding and remuxing (Mediabunny)
  js/player.js        instant before/after player
  models/             browser models (ONNX)
  vendor/             onnxruntime-web, Mediabunny
  downloads/          404stud1o-AmbientClean-LocalEngine.zip (built by tools/build_downloads.py)
local/                the local engine (FastAPI + python-audio-separator)
tools/                build script for the download zip
```

## Credits and licences

- Separation models: [Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui) community models (UVR-MDX-NET Crowd HQ, Voc FT, Reverb HQ by FoxJoy; Roformer models by viperx and aufr33), via [python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator).
- [ONNX Runtime Web](https://onnxruntime.ai/) (MIT): `docs/vendor/ort/LICENSE.txt`.
- [Mediabunny](https://mediabunny.dev/) (MPL-2.0): `docs/vendor/mediabunny/LICENSE`.
- Mediabunny add-ons (MPL-2.0) with LGPL FFmpeg (AC-3, AAC), LGPL [LAME](https://lame.sourceforge.io/) (MP3) and libFLAC (BSD): `docs/vendor/mediabunny-ext/`.
- Icons: [Material Symbols](https://github.com/google/material-design-icons) Rounded (Apache-2.0), in `docs/icons.svg`; licence in `docs/vendor/material-symbols/LICENSE`.
