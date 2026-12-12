@echo off
cd /d "%~dp0"
echo Starting KoalaqVision Studio Web UI on http://127.0.0.1:10770/web/ ...
python run_web.py %*
pause
