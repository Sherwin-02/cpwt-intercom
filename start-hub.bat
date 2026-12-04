@echo off
rem CPWT Crew Intercom: start the hub server and open the hub page in Chrome.
rem Double-click this file on the church PC. Keep the black window open during the event.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org and try again. & pause & exit /b 1)
start "" cmd /c "timeout /t 2 >nul & start chrome http://localhost:8080/#hub"
node server\hub-server.mjs
pause
