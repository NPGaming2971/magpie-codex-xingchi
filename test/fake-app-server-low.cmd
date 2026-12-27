@echo off
if /i "%~1"=="--version" (echo codex-cli 0.179.0& exit /b 0)
node "%~dp0fake-app-server.mjs" %*
