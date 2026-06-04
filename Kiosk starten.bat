@echo off
title Kiosk-Kasse Server
echo Starte Kiosk-Kasse...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Server-starten.ps1"
echo.
echo Server beendet. Fenster kann geschlossen werden.
pause
