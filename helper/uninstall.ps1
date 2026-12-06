# Removes the helper registration made by install.ps1.
$name = "com.fastvideo.helper"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($browser in "Google\Chrome", "Microsoft\Edge", "BraveSoftware\Brave-Browser", "Chromium") {
  Remove-Item -Path "HKCU:\Software\$browser\NativeMessagingHosts\$name" -Recurse -ErrorAction SilentlyContinue
}
Remove-Item -Path (Join-Path $dir "$name.json"), (Join-Path $dir "host.bat") -ErrorAction SilentlyContinue
Write-Host "Helper unregistered."
