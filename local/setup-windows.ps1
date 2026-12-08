# AmbientClean local engine - one-time setup for Windows.
# Installs into %LOCALAPPDATA%\AmbientClean (not OneDrive, not this folder).
#
# Windows PowerShell 5.1 treats any stderr output from a native program as an
# error under ErrorActionPreference=Stop (pip prints harmless warnings there),
# so we use "Continue" and check exit codes instead.

$ErrorActionPreference = "Continue"
$root   = Join-Path $env:LOCALAPPDATA "AmbientClean"
$venv   = Join-Path $root "venv"
$python = Join-Path $venv "Scripts\python.exe"
$here   = Split-Path -Parent $MyInvocation.MyCommand.Path

function Invoke-Step($what, [scriptblock]$cmd) {
    Write-Host ""
    Write-Host "==> $what" -ForegroundColor Cyan
    & $cmd
    if ($LASTEXITCODE -ne 0) {
        Write-Host "FAILED: $what (exit code $LASTEXITCODE)" -ForegroundColor Red
        exit 1
    }
}

New-Item -ItemType Directory -Force $root | Out-Null

if (-not (Test-Path $python)) {
    foreach ($v in @("3.12", "3.11", "3.13", "3.10")) {
        & py "-$v" -m venv $venv 2>&1 | Out-Null
        if (Test-Path $python) { break }
    }
    if (-not (Test-Path $python)) {
        Write-Host "Python 3.10-3.13 not found. Install Python 3.12 from https://www.python.org/downloads/windows/ and run this again." -ForegroundColor Red
        exit 1
    }
    Write-Host "Created Python environment in $venv"
}

$hasNvidia = $null -ne (Get-Command nvidia-smi -ErrorAction SilentlyContinue)

# torch/torchvision/torchaudio must be a matching set from PyTorch's own index,
# pinned with a constraints file: otherwise a dependency (onnx2torch -> newest
# torchvision) makes pip swap in the CPU-only torch from PyPI. onnxruntime-gpu
# 1.24+ targets CUDA 13, which needs a newer NVIDIA driver than many laptops
# have, so it's pinned to the last CUDA 12 build.
$constraints = Join-Path $root "constraints.txt"
$pins = "torch==2.6.0`ntorchvision==0.21.0`ntorchaudio==2.6.0"
if ($hasNvidia) { $pins += "`nonnxruntime-gpu==1.23.2" }
Set-Content -Encoding ascii $constraints $pins

Invoke-Step "Upgrading pip" { & $python -m pip install --upgrade pip --quiet }

if ($hasNvidia) {
    Invoke-Step "Installing PyTorch for NVIDIA GPUs (about 2.5 GB)" {
        & $python -m pip install torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124
    }
    Invoke-Step "Installing audio-separator (GPU)" { & $python -m pip install "audio-separator[gpu]" -c $constraints }
} else {
    Write-Host ""
    Write-Host "No NVIDIA GPU found. The local engine will run on the CPU, which is usually" -ForegroundColor Yellow
    Write-Host "SLOWER than the in-browser engine. It still gives you the 'Best' models." -ForegroundColor Yellow
    Invoke-Step "Installing PyTorch (CPU)" {
        & $python -m pip install torch==2.6.0 torchvision==0.21.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cpu
    }
    Invoke-Step "Installing audio-separator (CPU)" { & $python -m pip install "audio-separator[cpu]" -c $constraints }
}

Invoke-Step "Installing the local engine server" {
    & $python -m pip install -r (Join-Path $here "requirements.txt") -c $constraints
}
Invoke-Step "Checking the GPU" {
    & $python -c "import torch; print('PyTorch', torch.__version__, '| NVIDIA CUDA:', torch.cuda.is_available())"
}

Write-Host ""
Write-Host "Setup complete. Double-click start-windows.bat to run the AmbientClean local engine." -ForegroundColor Green
