#!/bin/bash
# Start the AmbientClean local engine (runs setup the first time).
# Double-click in Finder, or in Terminal:  bash start-mac.command
cd "$(dirname "$0")"
VENV="$HOME/Library/Application Support/AmbientClean/venv"
if [ ! -x "$VENV/bin/python" ]; then
  echo "First run: installing the AmbientClean local engine (about 1.5 GB, once)."
  if ! bash ./setup-mac.sh; then
    read -r -p "Setup didn't finish. Press Enter to close."
    exit 1
  fi
fi
"$VENV/bin/python" server.py "$@"
