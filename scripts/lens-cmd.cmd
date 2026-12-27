@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "ROOT_DIR=%SCRIPT_DIR%.."
set "CLI_PY=%ROOT_DIR%\src-tauri\src-python\lens\cli.py"
if not exist "%CLI_PY%" goto :no_cli
set "PY="
if defined LENS_PYTHON if exist "%LENS_PYTHON%" set "PY=%LENS_PYTHON%"
if not defined PY if exist "%ROOT_DIR%\..\python\python.exe" set "PY=%ROOT_DIR%\..\python\python.exe"
if not defined PY if exist "%ROOT_DIR%\python\python.exe" set "PY=%ROOT_DIR%\python\python.exe"
if not defined PY if exist "%ROOT_DIR%\.venv\Scripts\python.exe" set "PY=%ROOT_DIR%\.venv\Scripts\python.exe"
if not defined PY if exist "%ROOT_DIR%\src-tauri\src-python\.venv\Scripts\python.exe" set "PY=%ROOT_DIR%\src-tauri\src-python\.venv\Scripts\python.exe"
if not defined PY goto :no_python
"%PY%" -I "%CLI_PY%" %*
exit /b %ERRORLEVEL%

:no_cli
echo lens-cmd: CLI module not found at "%CLI_PY%" 1>&2
exit /b 2

:no_python
echo lens-cmd: bundled Python runtime not found 1>&2
exit /b 2
