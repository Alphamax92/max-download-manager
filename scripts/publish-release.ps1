param(
  [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$pkg = Get-Content 'package.json' -Raw | ConvertFrom-Json
$version = $pkg.version
$tag = "v$version"

Write-Host "Building MDM v$version NSIS installer & OTA metadata..."
npm.cmd run dist
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($BuildOnly) {
  Write-Host "Build completed in $root\dist"
  exit 0
}

$exePath = Get-ChildItem -Path "dist" -Filter "MDM-Setup-*.exe" | Select-Object -First 1 -ExpandProperty FullName
$blockmapPath = Get-ChildItem -Path "dist" -Filter "MDM-Setup-*.exe.blockmap" | Select-Object -First 1 -ExpandProperty FullName
$ymlPath = Join-Path $root "dist\latest.yml"

if (-not $exePath -or -not (Test-Path $ymlPath)) {
  throw "Expected installer and latest.yml not found in dist/"
}

$assets = @($exePath, $ymlPath)
if ($blockmapPath -and (Test-Path $blockmapPath)) {
  $assets += $blockmapPath
}

Write-Host "Publishing release $tag to Alphamax92/mdm-releases..."
gh release view $tag --repo Alphamax92/mdm-releases 2>$null
if ($LASTEXITCODE -eq 0) {
  gh release upload $tag @assets --repo Alphamax92/mdm-releases --clobber
} else {
  gh release create $tag @assets --repo Alphamax92/mdm-releases --title "MDM $tag" --notes "Automated MDM release $tag (OTA enabled)"
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "Published MDM $tag OTA release cleanly!"
