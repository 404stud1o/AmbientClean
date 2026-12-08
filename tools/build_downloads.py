"""Build docs/downloads/404stud1o-AmbientClean-LocalEngine.zip, the local engine download.

Layout inside the zip (one folder, so it unzips cleanly):

    404stud1o-AmbientClean-LocalEngine/
        start-windows.bat, start-mac.command, setup-*, server.py, engine.py, ...
        web/        the AmbientClean page (without the browser AI models), so the
                    engine also works opened directly at http://127.0.0.1:8765

Usage:
    python tools/build_downloads.py [--pages-origin https://NAME.github.io]

--pages-origin locks the engine to your GitHub Pages site instead of the
default "any *.github.io" pattern. Run it again after changing local/ or docs/.
"""
from __future__ import annotations

import argparse
import json
import stat
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCAL, DOCS = ROOT / "local", ROOT / "docs"
OUT = DOCS / "downloads" / "404stud1o-AmbientClean-LocalEngine.zip"
TOP = "404stud1o-AmbientClean-LocalEngine"

SKIP_DIRS = {"__pycache__", "models", "downloads", "_test"}
EXECUTABLE = {".sh", ".command"}
LF_ONLY = {".sh", ".command"}
CRLF_ONLY = {".bat", ".ps1"}


def files(base: Path):
    for p in sorted(base.rglob("*")):
        if p.is_file() and not (set(p.relative_to(base).parts[:-1]) & SKIP_DIRS) and p.suffix != ".pyc":
            yield p


def add(z: zipfile.ZipFile, src: Path, arc: str, data: bytes | None = None):
    data = src.read_bytes() if data is None else data
    if src.suffix in LF_ONLY:
        data = data.replace(b"\r\n", b"\n")
    elif src.suffix in CRLF_ONLY:                              # cmd.exe and PowerShell 5.1 prefer CRLF
        data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
    info = zipfile.ZipInfo(arc, date_time=time.localtime()[:6])
    mode = 0o755 if src.suffix in EXECUTABLE else 0o644
    info.external_attr = (stat.S_IFREG | mode) << 16          # keeps the exec bit for macOS unzip
    info.create_system = 3                                    # "Unix", so the mode above is honoured
    info.compress_type = zipfile.ZIP_DEFLATED
    z.writestr(info, data)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pages-origin", help="e.g. https://yourname.github.io (no path)")
    a = ap.parse_args()

    cfg = json.loads((LOCAL / "config.json").read_text(encoding="utf-8"))
    if a.pages_origin:
        origin = a.pages_origin.rstrip("/")
        cfg["allowed_origins"] = [origin]
        cfg.setdefault("pages_url", origin)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT, "w") as z:
        for p in files(LOCAL):
            data = (json.dumps(cfg, indent=2) + "\n").encode() if p.name == "config.json" else None
            add(z, p, f"{TOP}/{p.relative_to(LOCAL).as_posix()}", data)
        for p in files(DOCS):
            add(z, p, f"{TOP}/web/{p.relative_to(DOCS).as_posix()}")
    n = len(zipfile.ZipFile(OUT).namelist())
    print(f"Wrote {OUT.relative_to(ROOT)}: {n} files, {OUT.stat().st_size / 1e6:.1f} MB; allowed_origins={cfg['allowed_origins']}")


if __name__ == "__main__":
    main()
