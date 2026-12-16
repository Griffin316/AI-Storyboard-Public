@echo off
title AI Storyboard diagnostics
rem Runs diagnose.ps1, which sits next to this file. It only reads settings; nothing is changed.
if not exist "%~dp0diagnose.ps1" goto :missing
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0diagnose.ps1"
echo.
pause
exit /b 0

:missing
echo diagnose.ps1 is missing. Unzip the whole folder first, then run this again.
pause
exit /b 1
