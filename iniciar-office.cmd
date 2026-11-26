@echo off
rem Sobe o escritório em segundo plano (use num atalho da pasta Inicializar do Windows).
rem O Node precisa estar no PATH; se ele estiver numa pasta portátil, defina NODE_DIR antes.
cd /d "%~dp0"
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"
if not exist data mkdir data
echo ===== %date% %time% ===== >> "data\server.log"
call npm.cmd start >> "data\server.log" 2>&1
