@echo off
cd /d "%~dp0"
python -m pip install --disable-pip-version-check -r requirements.txt
if errorlevel 1 (
  echo Nuk u instalua cryptography. Kontrollo lidhjen me internetin dhe provo perseri.
  pause
  exit /b 1
)
python server.py
pause
