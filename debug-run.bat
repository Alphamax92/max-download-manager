@echo off
cd /d "%~dp0"
"%~dp0node_modules\electron\dist\MDM.exe" . > "%~dp0debug.log" 2>&1
