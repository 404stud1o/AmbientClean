"""AmbientClean local engine: a small HTTP server on 127.0.0.1 only.

The AmbientClean web page (GitHub Pages, or served by this server) sends it audio
and gets back the AI-separated stem. Nothing ever leaves this computer.
"""
from __future__ import annotations

import fnmatch
import io
import json
import logging
import queue
import sys
import threading
import time
import traceback
import uuid
import webbrowser
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

import engine as E

VERSION = "1.0.0"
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
    }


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
