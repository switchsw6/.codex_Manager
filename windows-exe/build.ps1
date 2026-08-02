$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

& (Join-Path $PSScriptRoot "..\sync_sources.ps1")
Set-Location $PSScriptRoot

$venv = Join-Path $PSScriptRoot ".venv-build"
$python = Join-Path $venv "Scripts\python.exe"

if (-not (Test-Path $python)) {
    python -m venv $venv
}

& $python -m pip install --upgrade pip
& $python -m pip install -r requirements-build.txt
& $python -m PyInstaller --noconfirm --clean .codex_Manager.spec

Write-Host ""
Write-Host "Build complete: $PSScriptRoot\dist\.codex_Manager.exe" -ForegroundColor Green
