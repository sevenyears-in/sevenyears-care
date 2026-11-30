# Seven Years vision engine - one-time setup (run in PowerShell "as Administrator" in this folder).
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Get-Command py -ErrorAction SilentlyContinue)) { throw "Install Python 3.12 from python.org first (tick 'Add python.exe to PATH')." }
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
# Person-detection models (YOLOX, Apache-2.0) from the official release; checked against known fingerprints.
New-Item -ItemType Directory -Force models | Out-Null
$models = @{ "yolox_s.onnx" = "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063"; "yolox_tiny.onnx" = "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7" }
foreach ($m in $models.Keys) {
  if (-not (Test-Path "models\$m")) { Invoke-WebRequest "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/$m" -OutFile "models\$m" }
  if ((Get-FileHash "models\$m" -Algorithm SHA256).Hash.ToLower() -ne $models[$m]) { Remove-Item "models\$m"; throw "Model $m failed its checksum - run install.ps1 again." }
}
if (-not (Test-Path settings.json)) { Copy-Item settings.example.json settings.json; Write-Host "Edit settings.json (engine key and camera addresses), then run install.ps1 again." ; exit }
.\.venv\Scripts\python.exe tests\test_scenarios.py
.\.venv\Scripts\python.exe tests\test_perambra_mannequin.py
# Start automatically when the PC starts (even before anyone logs in) and keep running.
$action  = New-ScheduledTaskAction -Execute "$PSScriptRoot\start-engine.bat" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$set     = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "SevenYears Vision Engine" -Action $action -Trigger $trigger -Settings $set -User "SYSTEM" -RunLevel Highest -Force | Out-Null
Start-ScheduledTask -TaskName "SevenYears Vision Engine"
Write-Host "Installed and started. Log: $PSScriptRoot\sy-vision.log"
