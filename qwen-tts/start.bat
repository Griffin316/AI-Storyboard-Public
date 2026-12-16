@echo off
title Qwen3-TTS voice server (AI Storyboard)
cd /d "%LOCALAPPDATA%\AI Storyboard\qwen-tts"
if not exist ".venv\Scripts\python.exe" goto :missing
echo Starting the Qwen3-TTS voice server. Leave this window open; close it to stop the server.
echo.
".venv\Scripts\python.exe" server.py %*
echo.
echo The server has stopped.
pause
exit /b 0

:missing
echo Qwen3-TTS is not installed yet. Run install.bat first.
pause
exit /b 1
