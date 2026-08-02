$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$source = Join-Path $PSScriptRoot "python-script"
$target = Join-Path $PSScriptRoot "windows-exe"

Copy-Item -LiteralPath (Join-Path $source "app.py") -Destination (Join-Path $target "app.py") -Force
Copy-Item -LiteralPath (Join-Path $source "static\index.html") -Destination (Join-Path $target "static\index.html") -Force
Copy-Item -LiteralPath (Join-Path $source "static\app.js") -Destination (Join-Path $target "static\app.js") -Force
Copy-Item -LiteralPath (Join-Path $source "static\style.css") -Destination (Join-Path $target "static\style.css") -Force

Write-Host "Shared source synchronized to windows-exe." -ForegroundColor Green
