@echo off
rem The phis command on Windows, the counterpart of the `phis` script beside it.
rem
rem It takes its own directory as the phis root when PHIS_ROOT is unset, which is right in a checkout;
rem the installed command (windows\phis-cli.cmd) sets PHIS_ROOT to the stage before it calls this one.
rem The bundle lives one directory below the app root, so the root it would derive from its own location
rem is wrong; this directory is the app root in a checkout and in the installation alike.
setlocal

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "DIST_ENTRY=%ROOT_DIR%\dist\phis.mjs"
set "SOURCE_ENTRY=%ROOT_DIR%\src\cli\phis.mts"

if not defined PHIS_ROOT set "PHIS_ROOT=%ROOT_DIR%"
if not defined PHIS_APP_ROOT set "PHIS_APP_ROOT=%ROOT_DIR%"

where node >nul 2>nul
if errorlevel 1 (
  echo node is required to run phis. 1>&2
  exit /b 1
)

if exist "%DIST_ENTRY%" goto run_dist
if not exist "%SOURCE_ENTRY%" (
  echo phis: neither %DIST_ENTRY% nor %SOURCE_ENTRY% exists. 1>&2
  exit /b 1
)

node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --experimental-strip-types "%SOURCE_ENTRY%" %*
exit /b %ERRORLEVEL%

:run_dist
node "%DIST_ENTRY%" %*
exit /b %ERRORLEVEL%
