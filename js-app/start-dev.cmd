@echo off
rem 界面验收用启动器：脱离调用方进程树常驻启动开发版应用（REM-06）
cd /d "%~dp0"
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0"
