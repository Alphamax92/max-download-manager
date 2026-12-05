@echo off
echo Installing MDM as a Desktop Application...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-shortcuts.ps1"
pause
