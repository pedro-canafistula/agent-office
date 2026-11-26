@echo off
rem Sobe o escritório em segundo plano (use num atalho da pasta Inicializar do Windows).
rem O Node precisa estar no PATH; se ele estiver numa pasta portátil, defina NODE_DIR antes.
rem Sem NODE_DIR e sem npm no PATH, usa o Node portátil mais novo em %LOCALAPPDATA%\Programs\node-v*-win-x64.
cd /d "%~dp0"
if not defined NODE_DIR (
  where npm.cmd >nul 2>&1 || for /d %%D in ("%LOCALAPPDATA%\Programs\node-v*-win-x64") do set "NODE_DIR=%%~fD"
)
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"
if not exist data mkdir data
echo ===== %date% %time% ===== >> "data\server.log"
call npm.cmd start >> "data\server.log" 2>&1
