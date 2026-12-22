@echo off
title co-watch - going online
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js isn't installed. Get it from https://nodejs.org and run this again.
) else (
  node online.js on
)
echo.
pause
