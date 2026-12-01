@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [Gudong TTS] 找不到 .venv。請先依 README.md 建立 Python 環境並安裝 requirements.txt。
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -m uvicorn server:app --host 127.0.0.1 --port 8000
