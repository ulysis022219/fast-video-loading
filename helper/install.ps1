# Registers the helper of the "Fast Video Loading" extension (native messaging host
# com.fastvideo.helper) for Chrome, Edge and Brave, for the current user.
#   powershell -ExecutionPolicy Bypass -File helper\install.ps1 -Id <extension id>[,<id>...]
# The extension id is shown on its Settings page (and on the browser's extensions page).
param([Parameter(Mandatory = $true)][string[]]$Id)
$ErrorActionPreference = "Stop"
$name = "com.fastvideo.helper"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path

$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python -or $python -like "*WindowsApps*") { $python = (Get-Command py -ErrorAction SilentlyContinue).Source }
if (-not $python) { throw "Python 3 not found. Install it from python.org first." }

$bat = Join-Path $dir "host.bat"
Set-Content -Path $bat -Encoding ascii -Value "@echo off`r`n`"$python`" -u `"$dir\native_host.py`" %*"

$ids = $Id | ForEach-Object { $_ -split "," } | Where-Object { $_.Trim() } | ForEach-Object { "chrome-extension://$($_.Trim())/" }
$manifest = [ordered]@{
  name            = $name
  description     = "Starts the Fast Video Loading helper (stproxy.py)"
  path            = $bat
  type            = "stdio"
  allowed_origins = @($ids)
}
$json = Join-Path $dir "$name.json"
$manifest | ConvertTo-Json | Set-Content -Path $json -Encoding ascii

foreach ($browser in "Google\Chrome", "Microsoft\Edge", "BraveSoftware\Brave-Browser", "Chromium") {
  $key = "HKCU:\Software\$browser\NativeMessagingHosts\$name"
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name "(default)" -Value $json
}
Write-Host "Helper registered for: $($ids -join ', ')"
Write-Host "Python: $python"
Write-Host "Turn on 'Use the helper app' in the extension's Settings (or press Check again there)."
