@echo off
REM Inicia el servidor y el tunel de Cloudflare (link https publico)
cd /d "%~dp0"
start "Servidor Posada" cmd /k "npm start"
timeout /t 4 >nul
start "Tunel Cloudflare" cmd /k "cloudflared tunnel --url http://localhost:3000"
echo.
echo En la ventana "Tunel Cloudflare" aparece tu link: https://algo.trycloudflare.com
echo Mantén ambas ventanas abiertas mientras la gente se registra.
