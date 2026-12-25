@echo off
setlocal
cd /d "%~dp0"

echo ===================================================
echo   VREconder Isolated Pilot Stopper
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

node prototype\lan_secure_origin\pilot-launcher.mjs --stop %*
set EXIT_CODE=%ERRORLEVEL%

echo.
echo ===================================================
if %EXIT_CODE% neq 0 (
    echo [ERROR] VREconder Pilot stop exited with exit code: %EXIT_CODE%
) else (
    echo [INFO] VREconder Pilot stop completed.
)
echo ===================================================
echo.
if "%VRECONDER_NO_PAUSE%"=="" pause
exit /b %EXIT_CODE%
