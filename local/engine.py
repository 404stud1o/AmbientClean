"""AmbientClean local AI engine: runs separation models on your own GPU.

The web page does everything else (decoding, filters, preview, saving). It sends
this engine plain stereo audio and gets back the cleaned stem, exactly like the
in-browser engine, just faster and with access to the larger "Best" models.
"""
from __future__ import annotations

import gc
import logging
import os
import platform
import shutil
import stat
import sys
import threading
from pathlib import Path

import numpy as np

log = logging.getLogger("ambientclean")


def data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    d = base / "AmbientClean"
    d.mkdir(parents=True, exist_ok=True)
    return d


DATA_DIR = data_dir()
MODELS_DIR = DATA_DIR / "models"
SR = 44100

# kind -> quality -> model file.  "fast" ONNX models are the same files the
# browser engine uses, so both engines give identical results for them.
MODELS = {
    "crowd": {
        "fast": "UVR-MDX-NET_Crowd_HQ_1.onnx",
        "best": "mel_band_roformer_crowd_aufr33_viperx_sdr_8.7144.ckpt",
    },
    "vocals": {
        "fast": "UVR-MDX-NET-Voc_FT.onnx",
        "best": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
    },
    "dereverb": {
        "fast": "Reverb_HQ_By_FoxJoy.onnx",
        "best": "UVR-DeEcho-DeReverb.pth",
    },
    "denoise": {
        "fast": "UVR-DeNoise-Lite.pth",
        "best": "UVR-DeNoise.pth",
    },
}


def ensure_ffmpeg() -> str:
    """audio-separator shells out to a program literally called `ffmpeg`.

    imageio-ffmpeg ships one under a versioned file name, so copy it to
    <data>/bin/ffmpeg(.exe) and put that folder first on PATH.
    """
    found = shutil.which("ffmpeg")
    if found:
        return found
    import imageio_ffmpeg

    src = Path(imageio_ffmpeg.get_ffmpeg_exe())
    bin_dir = DATA_DIR / "bin"
    bin_dir.mkdir(exist_ok=True)
    dst = bin_dir / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
    if not dst.exists() or dst.stat().st_size != src.stat().st_size:
        shutil.copyfile(src, dst)
        dst.chmod(dst.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")
    return str(dst)


def device_info() -> dict:
    """What hardware the models will run on."""
    info = {"os": platform.system(), "arch": platform.machine(), "device": "cpu", "name": "CPU"}
    try:
        import torch

        if torch.cuda.is_available():
            info.update(device="cuda", name=torch.cuda.get_device_name(0))
        elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            info.update(device="mps", name="Apple GPU (Metal)")
    except Exception as e:  # pragma: no cover
        info["error"] = f"{e.__class__.__name__}: {e}"
    return info


def _keep_stem(kind: str, stems: dict[str, np.ndarray]) -> np.ndarray:
    """Pick the stem we keep: the voice for "vocals", otherwise the "No X" stem."""
    names = {k.lower(): k for k in stems}
    if kind == "vocals":
        for low, k in names.items():
            if "vocal" in low and not low.startswith("no ") and "instrument" not in low:
                return stems[k]
    else:
        for low, k in names.items():
            if low.startswith("no ") or low in ("dry", "clean"):
                return stems[k]
    raise RuntimeError(f"Unexpected stems from {kind} model: {list(stems)}")


class Engine:
    """Keeps one model loaded at a time (a 4 GB GPU can't hold several)."""

    def __init__(self):
        self._sep = None
        self._loaded: str | None = None
        self._lock = threading.Lock()
        ensure_ffmpeg()

    def _load(self, model_file: str):
        if self._loaded == model_file:
            return self._sep
        self.unload()
        from audio_separator.separator import Separator

        sep = Separator(
            model_file_dir=str(MODELS_DIR),
            output_dir=str(DATA_DIR / "tmp"),
            log_level=logging.WARNING,
        )
        sep.load_model(model_filename=model_file)
        self._sep, self._loaded = sep, model_file
        return sep

    def unload(self):
        self._sep, self._loaded = None, None
        gc.collect()
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            elif getattr(torch, "mps", None) and torch.backends.mps.is_available():
                torch.mps.empty_cache()
        except Exception:
            pass

    def separate(self, kind: str, quality: str, audio: np.ndarray) -> np.ndarray:
        """audio: (frames, 2) float32 at 44.1 kHz -> kept stem, same shape.

        Level handling: audio-separator normalises input above 0.9 peak, and its
        MDX path then multiplies the result by the input peak
        (`source = demix(mix) * peak`), so stems come out mis-scaled and the
        "No X" stem gets some X mixed back in. We feed every model audio at
        exactly 0.9 peak (below any normalisation), rebuild MDX stems
        correctly, and scale the result back to the original level.
        """
        n = len(audio)
        peak = float(np.abs(audio).max())
        if peak == 0.0:
            return np.zeros_like(audio, dtype=np.float32)
        level = MODEL_PEAK / peak
        x = (audio * level).astype(np.float32)
        model_file = MODELS[kind]["best" if quality == "best" else "fast"]
        with self._lock:
            sep = self._load(model_file)
            stems = sep.separate_numpy(x, SR)
            inst = sep.model_instance
        stems = {k: _fit(v, n) for k, v in stems.items()}

        if model_file.endswith(".onnx"):            # MDX: undo `* peak`, rebuild secondary
            primary = stems[inst.primary_stem_name] / MODEL_PEAK
            want_primary = _keep_stem(kind, stems) is stems[inst.primary_stem_name]
            out = primary if want_primary else x - primary * float(inst.compensate)
        else:
            out = _keep_stem(kind, stems)
        return (out / level).astype(np.float32)


MODEL_PEAK = 0.9  # audio-separator's default normalization_threshold


def _fit(a: np.ndarray, n: int) -> np.ndarray:
    """Models occasionally return a few samples more or less than they got."""
    a = np.asarray(a, dtype=np.float32)
    if len(a) < n:
        a = np.pad(a, ((0, n - len(a)), (0, 0)))
    return a[:n]
