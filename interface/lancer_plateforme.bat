@echo off
title Serveur Vigie - Supervision & Tracabilite PFE
echo ======================================================================
echo   LANCEMENT DU SERVEUR DE SUPERVISION VIGIE (PFE STIC)
echo ======================================================================
echo.
if exist "%~dp0.env" (
  for /f "eol=# usebackq tokens=1,* delims==" %%A in ("%~dp0.env") do (
    if not "%%A"=="" if not "%%B"=="" set "%%A=%%B"
  )
)
echo Le serveur REST API demarre sur http://localhost:8000
echo.
start http://localhost:8000/login.html
python "%~dp0server.py"
pause
