# Stops and removes the engine (Care keeps working; camera counts then show 'counting unavailable').
Stop-ScheduledTask -TaskName "SevenYears Vision Engine" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "SevenYears Vision Engine" -Confirm:$false -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*sy_vision.engine*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host "Engine stopped and removed from start-up."
