@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "localNode=%CD%\.compose-tools\node-v26.15.1-win-x64"
if exist "%localNode%\node.exe" set "PATH=%localNode%;%PATH%"
cd 02_application || goto failed

if not exist "node_modules\@tauri-apps\cli\tauri.js" (
  echo Run npm ci in 02_application first.
  goto failed
)
if /i "%~1"=="test" goto review
if not "%~1"=="" (
  echo Usage: Start-Compose.cmd [test]
  goto failed
)
if defined SC2_COMPOSE_SMOKE_REPORT goto dev
tasklist.exe /FI "IMAGENAME eq sc2-adjutant-compose.exe" /NH | findstr.exe /I /L "sc2-adjutant-compose.exe" >nul
if not errorlevel 1 (
  echo Compose is running. Exit it from the tray first, or run Start-Compose.cmd test for an isolated session.
  goto failed
)

:dev
call npm.cmd run dev:compose
goto done

:review
call npm.cmd run review:compose -- -Dev

:done
if errorlevel 1 goto failed
popd
exit /b 0

:failed
popd
if not defined CI pause
exit /b 1
