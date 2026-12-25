@echo off
setlocal
cd /d "%~dp0"

echo ===================================================
echo   VREconder Isolated Pilot Launcher (127.0.0.1)
echo ===================================================
echo Repository Root: %CD%
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js executable not found in PATH!
    echo Please install Node.js or add node.exe to your system PATH.
    echo.
    if "%VRECONDER_NO_PAUSE%"=="" pause
    exit /b 1
)

echo Starting VREconder Isolated Pilot...
echo.

node prototype\lan_secure_origin\pilot-launcher.mjs --start %*
set EXIT_CODE=%ERRORLEVEL%

echo.
echo ===================================================
if %EXIT_CODE% neq 0 (
    echo [ERROR] VREconder Pilot exited with exit code: %EXIT_CODE%
) else (
    echo [INFO] VREconder Pilot stopped gracefully.
)
echo ===================================================
echo.
if "%VRECONDER_NO_PAUSE%"=="" pause
exit /b %EXIT_CODE%
