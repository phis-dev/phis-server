@echo off
rem phis.cmd on the PATH of the Windows installation, the counterpart of debian/phis-cli.
rem
rem The wrapper in the server directory takes its own directory as the phis root when PHIS_ROOT is unset,
rem which is right in a checkout and wrong here: the program directory holds no config\, the stage does.
rem So the installed command defaults to the stage the installer creates and the service serves,
rem %ProgramData%\phis\stages\prod -- the same root the server falls back to in production. PHIS_ROOT or
rem --root picks another stage. The node the installation ships, beside this file, comes first on the PATH.
setlocal

if not defined PHIS_ROOT set "PHIS_ROOT=%ProgramData%\phis\stages\prod"
if exist "%~dp0node\node.exe" set "PATH=%~dp0node;%PATH%"

call "%~dp0server\phis.cmd" %*
exit /b %ERRORLEVEL%
