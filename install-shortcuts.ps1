$baseDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exePath = Join-Path $baseDir "node_modules\electron\dist\MDM.exe"
$icoPath = Join-Path $baseDir "assets\icon.ico"

$WshShell = New-Object -ComObject WScript.Shell

# 1. Desktop Shortcut
$desktopPath = [System.IO.Path]::Combine([System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::Desktop), "MDM.lnk")
$shortcutDesktop = $WshShell.CreateShortcut($desktopPath)
$shortcutDesktop.TargetPath = $exePath
$shortcutDesktop.Arguments = "."
$shortcutDesktop.WorkingDirectory = $baseDir
$shortcutDesktop.IconLocation = "$icoPath,0"
$shortcutDesktop.Description = "MDM - Modern Download Manager"
$shortcutDesktop.Save()
Write-Host "Created Desktop Shortcut: $desktopPath" -ForegroundColor Green

# 2. Start Menu Shortcut
$startMenuDir = [System.IO.Path]::Combine([System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::Programs))
if (-not (Test-Path $startMenuDir)) {
    New-Item -ItemType Directory -Path $startMenuDir -Force | Out-Null
}
$startMenuPath = Join-Path $startMenuDir "MDM.lnk"
$shortcutStart = $WshShell.CreateShortcut($startMenuPath)
$shortcutStart.TargetPath = $exePath
$shortcutStart.Arguments = "."
$shortcutStart.WorkingDirectory = $baseDir
$shortcutStart.IconLocation = "$icoPath,0"
$shortcutStart.Description = "MDM - Modern Download Manager"
$shortcutStart.Save()
Write-Host "Created Start Menu Shortcut: $startMenuPath" -ForegroundColor Green

Write-Host "MDM Shortcuts updated with clean working directory and arguments!" -ForegroundColor Cyan
