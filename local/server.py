"""AmbientClean local engine: a small HTTP server on 127.0.0.1 only.

The AmbientClean web page (GitHub Pages, or served by this server) sends it audio
and gets back the AI-separated stem. Nothing ever leaves this computer.
"""
from __future__ import annotations

import fnmatch
import io
import json
import logging
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
import webbrowser
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles

import engine as E

VERSION = "1.1.0"
HERE = Path(__file__).resolve().parent
CONFIG = json.loads((HERE / "config.json").read_text(encoding="utf-8")) if (HERE / "config.json").exists() else {}
HOST, PORT = "127.0.0.1", int(CONFIG.get("port", 8765))
# The web page: "web/" inside the downloadable zip, "../docs" in the repo.
DOCS = next((d for d in (HERE / "web", HERE.parent / "docs") if (d / "index.html").exists()), HERE / "web")
MAX_SECONDS = 3 * 3600

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    handlers=[logging.FileHandler(E.DATA_DIR / "ambientclean.log", encoding="utf-8"), logging.StreamHandler(sys.stdout)],
)
log = logging.getLogger("ambientclean")
app = FastAPI(title="AmbientClean local engine")
engine = E.Engine()
DEVICE = E.device_info()


# ---------------------------------------------------------------- CORS
# The page on GitHub Pages is a different origin, so the browser asks this
# server for permission. Only localhost pages and the origins listed in
# config.json are allowed.
def origin_allowed(origin: str | None) -> bool:
    if not origin:
        return True                                    # same-origin / non-browser
    if origin.startswith(("http://127.0.0.1", "http://localhost", "http://[::1]")):
        return True
    return any(fnmatch.fnmatch(origin, pat) for pat in CONFIG.get("allowed_origins", []))


@app.middleware("http")
async def cors(request: Request, call_next):
    origin = request.headers.get("origin")
    ok = origin_allowed(origin)
    if request.method == "OPTIONS":
        resp = Response(status_code=204 if ok else 403)
    elif not ok and request.url.path.startswith("/api/"):
        resp = JSONResponse(
            {"detail": f"This page ({origin}) isn't allowed to use the local engine. "
                       f"Add it to allowed_origins in {HERE / 'config.json'} and restart.",
             "origin": origin},
            status_code=403,
        )
        # let the page read the explanation
        resp.headers["Access-Control-Allow-Origin"] = origin
        return resp
    else:
        resp = await call_next(request)
    if ok and origin:
        resp.headers.update({
            "Access-Control-Allow-Origin": origin,
            "Vary": "Origin",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Expose-Headers": "X-Frames",
            "Access-Control-Max-Age": "600",
        })
    return resp


# ---------------------------------------------------------------- jobs
class Job:
    def __init__(self, audio: np.ndarray, steps: list[dict]):
        self.id = uuid.uuid4().hex[:12]
        self.audio = audio
        self.steps = steps
        self.state, self.step, self.message, self.progress = "queued", 0, "Waiting", 0.0
        self.error: str | None = None
        self.result: bytes | None = None
        self.cancel = threading.Event()
        self.created = time.time()

    def public(self):
        return {"id": self.id, "state": self.state, "step": self.step, "steps": len(self.steps),
                "message": self.message, "progress": round(self.progress, 3), "error": self.error}


JOBS: dict[str, Job] = {}
Q: "queue.Queue[Job]" = queue.Queue()
LABELS = {"crowd": "Removing crowd noise", "vocals": "Isolating the main voice",
          "dereverb": "Removing hall echo", "denoise": "Removing hiss"}


def worker():
    while True:
        job = Q.get()
        if job.cancel.is_set():
            job.state = "cancelled"
            continue
        job.state = "running"
        t0 = time.time()
        try:
            audio = job.audio
            for i, s in enumerate(job.steps):
                if job.cancel.is_set():
                    job.state = "cancelled"
                    break
                job.step, job.progress = i, i / len(job.steps)
                model = E.MODELS[s["kind"]][s.get("quality", "fast")]
                first = not (E.MODELS_DIR / model).exists()
                job.message = f"{LABELS[s['kind']]} ({'downloading model, first time only' if first else 'on ' + DEVICE['name']})"
                audio = engine.separate(s["kind"], s.get("quality", "fast"), audio)
            else:
                buf = io.BytesIO()
                sf.write(buf, audio, E.SR, format="WAV", subtype="FLOAT")
                job.result = buf.getvalue()
                job.state, job.progress, job.message = "done", 1.0, "Done"
                log.info("job %s: %s in %.1fs", job.id, [s["kind"] for s in job.steps], time.time() - t0)
        except Exception as e:
            log.error("job %s failed\n%s", job.id, traceback.format_exc())
            job.state, job.error = "error", f"{e.__class__.__name__}: {e}"
        finally:
            job.audio = None


threading.Thread(target=worker, daemon=True).start()


def reap():
    """Forget finished jobs after 15 minutes."""
    while True:
        time.sleep(60)
        for k, j in list(JOBS.items()):
            if j.state in ("done", "error", "cancelled") and time.time() - j.created > 900:
                JOBS.pop(k, None)


threading.Thread(target=reap, daemon=True).start()


# ---------------------------------------------------------------- API
@app.get("/api/health")
def health():
    return {
        "ok": True, "app": "ambientclean-local", "version": VERSION, "device": DEVICE,
        "models": {k: list(v) for k, v in E.MODELS.items()},
        "busy": any(j.state == "running" for j in JOBS.values()),
        "decode": True,                     # has /api/decode (ffmpeg), since 1.1.0
    }


# Containers and raw streams ffmpeg may open for /api/decode. Playlist-style
# demuxers (hls, concat, ...) are left out so a crafted file can't make ffmpeg
# read other files on this computer or fetch URLs.
DECODE_FORMATS = ",".join([
    "mov", "matroska", "mpegts", "mpeg", "avi", "asf", "flv", "ogg", "wav", "w64", "aiff", "caf", "flac", "mp3",
    "aac", "ac3", "eac3", "dts", "dtshd", "truehd", "mlp", "ape", "wv", "tta", "amr", "amrnb", "amrwb", "au",
    "mpc", "mpc8", "rm", "dsf", "iff", "shn", "tak", "wsaud", "xwma", "vqf", "voc", "aa",
])


@app.post("/api/decode")
async def decode(request: Request):
    """Turn any file ffmpeg can read into raw 44.1 kHz stereo float32 (interleaved).

    The page calls this for files the browser can't decode. The upload is
    streamed to a temp file (ffmpeg needs to seek in MP4/MKV), and the answer
    carries its frame count in X-Frames so the page can size its buffers.
    """
    tmp = E.DATA_DIR / "tmp"
    tmp.mkdir(exist_ok=True)
    fd, src = tempfile.mkstemp(dir=tmp, suffix=".in")
    out = src[:-3] + ".f32"
    cleanup = BackgroundTask(lambda: [Path(p).unlink(missing_ok=True) for p in (src, out)])
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                f.write(chunk)
        cmd = [E.ensure_ffmpeg(), "-nostdin", "-hide_banner", "-loglevel", "error",
               "-protocol_whitelist", "file", "-format_whitelist", DECODE_FORMATS, "-i", src,
               "-map", "0:a:0", "-vn", "-sn", "-dn", "-t", str(MAX_SECONDS),
               "-ac", "2", "-ar", str(E.SR), "-c:a", "pcm_f32le", "-f", "f32le", "-y", out]
        t0 = time.time()
        p = await run_in_threadpool(subprocess.run, cmd, capture_output=True, text=True, timeout=3600)
        size = Path(out).stat().st_size if Path(out).exists() else 0
        if p.returncode != 0 or not size:
            err = (p.stderr or "").strip().splitlines()
            log.warning("decode failed: %s", err[-3:] if err else p.returncode)
            reason = "it has no sound track" if "matches no streams" in (p.stderr or "") else "ffmpeg couldn't read it"
            raise HTTPException(415, f"Couldn't read the audio in this file ({reason})")
        log.info("decode: %.1f MB -> %.1f s of audio in %.1fs", Path(src).stat().st_size / 1e6, size / 8 / E.SR, time.time() - t0)
        Path(src).unlink(missing_ok=True)
        return FileResponse(out, media_type="application/octet-stream",
                            headers={"X-Frames": str(size // 8)}, background=cleanup)
    except BaseException:
        cleanup.func()
        raise


@app.post("/api/jobs")
async def create_job(request: Request, steps: str):
    try:
        plan = json.loads(steps)
        assert isinstance(plan, list) and plan
        for s in plan:
            assert s["kind"] in E.MODELS and s.get("quality", "fast") in ("fast", "best")
    except Exception:
        raise HTTPException(400, "steps must be a JSON list of {kind, quality}")
    body = await request.body()
    try:
        audio, sr = sf.read(io.BytesIO(body), dtype="float32", always_2d=True)
    except Exception as e:
        raise HTTPException(400, f"Expected a WAV file: {e}")
    if sr != E.SR:
        raise HTTPException(400, f"Expected {E.SR} Hz audio, got {sr}")
    if audio.shape[1] == 1:
        audio = np.repeat(audio, 2, axis=1)
    if len(audio) > MAX_SECONDS * sr:
        raise HTTPException(413, "Audio longer than 3 hours")
    job = Job(audio[:, :2], plan)
    JOBS[job.id] = job
    Q.put(job)
    return job.public()


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    return _job(job_id).public()


@app.post("/api/jobs/{job_id}/cancel")
def job_cancel(job_id: str):
    job = _job(job_id)
    job.cancel.set()
    return job.public()


@app.get("/api/jobs/{job_id}/result")
def job_result(job_id: str):
    job = _job(job_id)
    if job.state != "done" or job.result is None:
        raise HTTPException(409, "Not finished")
    data, job.result = job.result, None          # hand it over once, free memory
    JOBS.pop(job_id, None)
    return Response(data, media_type="audio/wav")


def _job(job_id: str) -> Job:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job")
    return job


# ---------------------------------------------------------------- page
# Python reads MIME types from the Windows registry, where .js is sometimes
# "text/plain"; browsers refuse to run module scripts served like that.
import mimetypes  # noqa: E402
for _ext, _type in ((".js", "text/javascript"), (".mjs", "text/javascript"), (".wasm", "application/wasm"),
                    (".json", "application/json"), (".css", "text/css"), (".svg", "image/svg+xml")):
    mimetypes.add_type(_type, _ext)

if (DOCS / "index.html").exists():
    app.mount("/", StaticFiles(directory=DOCS, html=True), name="site")
else:
    @app.get("/", response_class=HTMLResponse)
    def home():
        pages = CONFIG.get("pages_url", "")
        link = f'<p>Open <a href="{pages}">{pages}</a> and pick "Local engine".</p>' if pages else ""
        return f"<h1>AmbientClean local engine is running</h1><p>{DEVICE['name']}</p>{link}"


def main():
    url = f"http://{HOST}:{PORT}"
    print(f"\n  AmbientClean local engine {VERSION}  ->  {url}\n  AI runs on: {DEVICE['name']}\n  Keep this window open while you use AmbientClean.\n")
    if "--no-browser" not in sys.argv:
        target = url if (DOCS / "index.html").exists() else CONFIG.get("pages_url") or url
        threading.Timer(1.5, lambda: webbrowser.open(target)).start()
    import uvicorn
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")


if __name__ == "__main__":
    main()
