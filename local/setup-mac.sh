#!/bin/bash
# AmbientClean local engine - one-time setup for macOS (Apple Silicon).
# Installs into ~/Library/Application Support/AmbientClean.
set -uo pipefail
cd "$(dirname "$0")"

ROOT="$HOME/Library/Application Support/AmbientClean"
VENV="$ROOT/venv"
PY_VENV="$VENV/bin/python"

step() { printf '\n\033[36m==> %s\033[0m\n' "$1"; }
fail() { printf '\n\033[31m%s\033[0m\n' "$1"; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This script is for macOS. On Windows, use start-windows.bat."

ARCH="$(uname -m)"
# A terminal running under Rosetta reports x86_64 even on Apple Silicon.
if [ "$ARCH" != "arm64" ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null)" = "1" ]; then
  fail "This Terminal is running under Rosetta. Quit it, untick 'Open using Rosetta' in Terminal's Get Info, and run this again."
fi
if [ "$ARCH" != "arm64" ]; then
  fail "The local engine needs an Apple Silicon Mac (M1 or newer).
PyTorch no longer publishes builds for Intel Macs, so please use the in-browser
engine on the AmbientClean website instead (Chrome or Safari 26+ recommended)."
fi

mkdir -p "$ROOT"

if [ ! -x "$PY_VENV" ]; then
  PY=""
  for c in python3.12 python3.11 python3.13 python3.10 \
           /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 /opt/homebrew/bin/python3.13 \
           /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 \
           /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,13) else 1)' 2>/dev/null; then
      PY="$c"; break
    fi
  done
  [ -n "$PY" ] || fail "Python 3.10-3.13 is needed (the one that comes with macOS is too old).
Install Python 3.12 from https://www.python.org/downloads/macos/
or with Homebrew:  brew install python@3.12
then run this again."
  step "Creating Python environment with $("$PY" --version)"
  "$PY" -m venv "$VENV" || fail "Couldn't create the Python environment."
fi

# Pin the PyTorch trio so no dependency can swap torch for another version.
CONSTRAINTS="$ROOT/constraints.txt"
printf 'torch==2.6.0\ntorchvision==0.21.0\ntorchaudio==2.6.0\n' > "$CONSTRAINTS"

step "Upgrading pip"
"$PY_VENV" -m pip install --upgrade pip --quiet || fail "pip upgrade failed"
step "Installing PyTorch with Apple Metal support (about 300 MB)"
"$PY_VENV" -m pip install torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 || fail "PyTorch install failed"
step "Installing audio-separator"
"$PY_VENV" -m pip install "audio-separator[cpu]" -c "$CONSTRAINTS" || fail "audio-separator install failed"
step "Installing the local engine server"
"$PY_VENV" -m pip install -r requirements.txt -c "$CONSTRAINTS" || fail "Server install failed"
step "Checking the GPU"
"$PY_VENV" -c "import torch; print('PyTorch', torch.__version__, '| Apple Metal (MPS):', torch.backends.mps.is_available())"

printf '\n\033[32mSetup complete. Run start-mac.command to start the AmbientClean local engine.\033[0m\n'
