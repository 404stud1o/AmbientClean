@echo off
title AmbientClean local engine
cd /d "%~dp0"
set "PY=%LOCALAPPDATA%\AmbientClean\venv\Scripts\python.exe"
if not exist "%PY%" (
  echo First run: installing the AmbientClean local engine. This downloads about 3 GB once.
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-windows.ps1"
  if errorlevel 1 ( pause & exit /b 1 )
)
"%PY%" server.py %*
pause
