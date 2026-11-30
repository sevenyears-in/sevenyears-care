@echo off
REM Seven Years vision engine: runs forever, restarts itself after any crash.
cd /d "%~dp0"
:loop
".venv\Scripts\python.exe" -m sy_vision.engine --settings settings.json
echo Engine stopped (%date% %time%) - restarting in 15 seconds >> sy-vision.log
timeout /t 15 /nobreak > nul
goto loop
