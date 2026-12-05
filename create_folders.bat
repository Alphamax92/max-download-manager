@echo off
set "MDM_DIR=%USERPROFILE%\Downloads\MDM"
mkdir "%MDM_DIR%\Programs" 2>nul
mkdir "%MDM_DIR%\Compressed" 2>nul
mkdir "%MDM_DIR%\Video" 2>nul
mkdir "%MDM_DIR%\Music" 2>nul
mkdir "%MDM_DIR%\Documents" 2>nul
mkdir "%MDM_DIR%\Torrents" 2>nul
mkdir "%MDM_DIR%\General" 2>nul
echo Created MDM organized directories in %MDM_DIR%
dir "%MDM_DIR%"
