@echo off
setlocal
chcp 65001 >nul
title Outliners Charts
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [Outliners Charts] No se encontro Node.js.
  echo  Instala Node.js ^(version LTS^) desde https://nodejs.org y vuelve a abrir este archivo.
  echo.
  pause
  exit /b 1
)

rem Vite 8 necesita Node.js 20.19 o superior dentro de la serie 20, o 22.12 o superior.
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)||(a===20&&b>=19)?0:1)"
if errorlevel 1 (
  echo.
  echo  [Outliners Charts] Tu version de Node.js es demasiado vieja para esta aplicacion.
  echo  Instala la version LTS desde https://nodejs.org y vuelve a abrir este archivo.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\@luxalgo\vela\" (
  echo  [Outliners Charts] Instalando dependencias por primera vez ^(npm ci^)...
  call npm ci
  if errorlevel 1 (
    echo  [Outliners Charts] Fallo "npm ci". Revisa tu conexion a internet y vuelve a intentar.
    pause
    exit /b 1
  )
)

rem Si la aplicacion ya esta corriendo, solo abre el navegador.
curl -s -o nul http://127.0.0.1:5173/ >nul 2>nul
if not errorlevel 1 (
  echo  [Outliners Charts] Ya esta en marcha. Abriendo http://localhost:5173 ...
  start "" http://localhost:5173
  exit /b 0
)

echo.
echo  [Outliners Charts] Iniciando en http://localhost:5173
echo  Deja esta ventana abierta mientras uses la aplicacion. Para cerrarla: Ctrl+C o cierra la ventana.
echo.
start "" /b cmd /c "ping -n 5 127.0.0.1 >nul & start "" http://localhost:5173"
call npm run dev
if errorlevel 1 (
  echo.
  echo  [Outliners Charts] El servidor no pudo iniciar. Si el puerto 5173 ya esta en uso, puede que
  echo  la aplicacion ya este abierta: entra a http://localhost:5173 en tu navegador.
  echo.
  pause
)
endlocal
