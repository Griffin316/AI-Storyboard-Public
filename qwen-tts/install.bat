@echo off
setlocal
title Install Qwen3-TTS for AI Storyboard
set "SRC=%~dp0"
set "DEST=%LOCALAPPDATA%\AI Storyboard\qwen-tts"

echo.
echo   Qwen3-TTS voice server for AI Storyboard
echo   ----------------------------------------
echo   Installs to:  %DEST%
echo   Needs:        an NVIDIA graphics card and about 25 GB of free disk space
echo   Downloads:    Python, PyTorch and three voice models, about 20 GB in all
echo.
echo   Running this again later updates the server and skips what is already there.
echo.

if not exist "%DEST%" mkdir "%DEST%"
copy /Y "%SRC%server.py" "%DEST%\server.py" >nul
if errorlevel 1 goto :copyfail
copy /Y "%SRC%start.bat" "%DEST%\start.bat" >nul

rem ---- step 1: uv, a small tool that installs Python and packages -------------------
where uv >nul 2>nul
if not errorlevel 1 goto :haveuv
if exist "%USERPROFILE%\.local\bin\uv.exe" goto :pathuv
echo [1/4] Installing uv, a small tool that sets up Python (from astral.sh) ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
:pathuv
set "PATH=%USERPROFILE%\.local\bin;%PATH%"
:haveuv
where uv >nul 2>nul
if errorlevel 1 goto :uvfail

cd /d "%DEST%"

rem ---- step 2: a private Python, used by nothing else ---------------------------------
if exist ".venv\Scripts\python.exe" goto :havevenv
echo [2/4] Creating a private Python 3.12 ...
uv venv --python 3.12 .venv
if errorlevel 1 goto :fail
:havevenv

rem ---- step 3: Qwen3-TTS and the PyTorch build that matches the graphics card ---------
echo [3/4] Installing Qwen3-TTS and PyTorch for your graphics card (about 5 GB) ...
uv pip install --python ".venv\Scripts\python.exe" --torch-backend=auto qwen-tts
if errorlevel 1 goto :fail
".venv\Scripts\python.exe" -c "import sys, torch; ok = torch.cuda.is_available(); print('      PyTorch', torch.__version__, '- graphics card:', torch.cuda.get_device_name(0) if ok else 'NOT FOUND'); sys.exit(0 if ok else 3)"
if errorlevel 3 goto :nogpu
goto :models
:nogpu
echo.
echo   WARNING: PyTorch cannot see an NVIDIA graphics card, so voices will be very slow.
echo   Update the NVIDIA driver, then run this installer again.
echo.

rem ---- step 4: the voice models ---------------------------------------------------------
:models
echo [4/4] Downloading the three voice models (about 14 GB; this is the long part) ...
echo       A note that "SoX could not be found" is harmless.
".venv\Scripts\python.exe" server.py --download
if errorlevel 1 goto :fail

echo.
echo   INSTALLED.
echo   In Premiere: AI Storyboard, Settings, Text to speech, choose "Qwen3-TTS (local)",
echo   then press "Start / check server". The plugin starts the server by itself after that.
echo   To run it by hand instead: "%DEST%\start.bat"
echo.
pause
exit /b 0

:copyfail
echo.
echo   NOT INSTALLED: could not copy the server to %DEST%
echo.
pause
exit /b 1

:uvfail
echo.
echo   NOT INSTALLED: uv could not be installed or found.
echo   Install it from https://docs.astral.sh/uv/ and run this installer again.
echo.
pause
exit /b 1

:fail
echo.
echo   NOT INSTALLED: the step above failed. The messages above say why.
echo   It is safe to run this installer again; finished steps are skipped.
echo.
pause
exit /b 1
