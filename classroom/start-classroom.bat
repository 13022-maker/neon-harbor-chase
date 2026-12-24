@echo off
chcp 65001 >nul
rem Neon Harbor Chase classroom mode one-click start (Windows: double-click)
rem Starts the local server on HOST=0.0.0.0 PORT=8787 so student devices
rem on the same Wi-Fi can reach the teacher PC. Trusted LAN only; press
rem Ctrl+C to stop after the test. Do NOT set up port forwarding.
cd /d "%~dp0.."

if not defined PORT set PORT=8787
if not defined HOST set HOST=0.0.0.0

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. The classroom server needs Node to run.
  echo Download the LTS version from https://nodejs.org ^(22 or newer^),
  echo install it, then double-click this file again.
  pause
  exit /b 1
)

echo Node version:
node -v
echo Starting classroom server ^(HOST=%HOST% PORT=%PORT%^)...
echo Teacher room page: http://127.0.0.1:%PORT%/?class=1
echo The student join URL ^(LAN IP^) is shown under the QR code in the lobby.
echo If Windows Firewall asks, allow Node.js on Private networks.
echo To stop after the test, press Ctrl+C in this window.
echo.

rem Open the teacher page after a short delay
start /b cmd /c "timeout /t 1 /nobreak >nul & start http://127.0.0.1:%PORT%/?class=1"

node classroom\server.js
if errorlevel 1 (
  echo.
  echo Server failed to start. Common cause: port %PORT% is already in use.
  echo Try another port: set PORT=8788 then run this file again,
  echo or in PowerShell: $env:PORT=8788; .\classroom\start-classroom.bat
  pause
)
