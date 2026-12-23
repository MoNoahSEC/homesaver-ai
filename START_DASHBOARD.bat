@echo off
title HomeSaver AI - Hardened Server + Cloudflare Tunnel
cd /d "%~dp0"
color 0B

echo ============================================================
echo   HomeSaver AI - Hardened Server + Auto-ESP32 + WebSocket
echo ============================================================
echo.

REM 1. Check if port 8080 is already in use (report instead of blindly killing — fixes M-10)
netstat -ano | findstr ":8080 " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo [WARN] Port 8080 is already in use by another process:
  netstat -ano | findstr ":8080 " | findstr "LISTENING"
  choice /C YN /M "Stop the existing process on port 8080 and continue?"
  if errorlevel 2 (
    echo Cancelled by user.
    pause
    exit /b 1
  )
  for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":8080 " ^| findstr "LISTENING"') do (
    taskkill /F /PID %%P >nul 2>&1
  )
)

REM 2. Start Ollama if installed and ensure qwen2.5:3b model is available (fixes M-10)
where ollama >nul 2>&1
if %errorlevel%==0 (
  start "" /min cmd /c "ollama serve >nul 2>&1"
  timeout /t 2 /nobreak >nul
  ollama list 2>nul | findstr /I "qwen2.5:3b" >nul 2>&1
  if errorlevel 1 (
    echo [AI] Pulling qwen2.5:3b model for local bilingual copilot...
    ollama pull qwen2.5:3b
  )
) else (
  echo [AI] Ollama not found in PATH — running in Local Guard mode.
)

REM 3. Auto-build ESP32 firmware merged.bin if missing or if .ino was updated
python -c "import os, sys; ino=r'HomeSaver_ESP32_BLE\HomeSaver_ESP32_BLE.ino'; out=r'firmware\merged.bin'; sys.exit(0 if (os.path.exists(out) and os.path.getmtime(out)>=os.path.getmtime(ino)) else 1)"
if errorlevel 1 (
  if exist "%~dp0.arduino-cli\arduino-cli.exe" (
    echo [0/2] Building latest ESP32 Firmware ^(firmware\merged.bin^)...
    call "%~dp0BUILD_FIRMWARE.bat"
  ) else (
    echo [INFO] .arduino-cli not found; skipping automatic firmware rebuild.
  )
)

REM 4. Start Hardened HomeSaver Python server
echo [1/2] Launching HomeSaver AI Hardened Server on port 8080...
start "HomeSaver Server (Port 8080)" cmd /k "color 0A & echo HomeSaver AI Hardened Server Starting... & python -u server.py"
timeout /t 2 /nobreak >nul

REM 5. Launch Cloudflare Tunnel cleanly
echo [2/2] Starting Cloudflare Tunnel (HTTP/2)...
echo.
python -u run_cloudflare.py
pause
