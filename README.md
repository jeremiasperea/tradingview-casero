# Outliners Charts

Plataforma de gráficos personal y gratuita, hecha para uso propio y para un video de YouTube.
Corre 100 % en tu computadora (sin servidores propios; solo las acciones de EE. UU. vía Alpaca piden una cuenta gratuita y su clave) y usa datos
públicos de mercado en tiempo real y datos macro oficiales.

Está construida sobre proyectos de código abierto: **[Vela](https://velacharts.dev)** (motor de
gráficos de LuxAlgo), **[PineTS](https://github.com/LuxAlgo/PineTS)** (ejecución de Pine Script en
JavaScript) y **Monaco** (el editor de VS Code). No es un producto de TradingView ni está afiliada a
TradingView.

![Outliners Charts](docs/img/pantalla-principal.png)

## Inicio rápido (Windows)

1. Instala **Node.js** en su versión LTS desde <https://nodejs.org> (mínimo 20.19 o 22.12; probado
   con Node 24.13.0).
2. Haz doble clic en **`INICIAR.bat`**.
   - La primera vez instala las dependencias (`npm install`, tarda un par de minutos).
   - Luego abre el navegador en **<http://localhost:5173>**.
3. Deja abierta la ventana negra mientras uses la aplicación. Para cerrarla: `Ctrl+C` o cierra la ventana.

Desde una terminal, lo mismo es:

```bash
npm install
npm run dev
# abre http://localhost:5173
```

> Todo se guarda en el navegador, asociado a la dirección. Entra siempre por
> **http://localhost:5173** (no por `127.0.0.1:5173`, que el navegador trata como otro sitio)
> y usa **Copia de seguridad** (icono de la barra superior) para llevar tu configuración a otro equipo.

## Qué incluye

- **Gráfico**: velas, Heikin Ashi, barras, línea, área, línea base y más; escala lineal, logarítmica
  y porcentual; zoom, desplazamiento por el historial, cruz, autoescala, OHLC, volumen, cuenta
  regresiva de la vela, comparar símbolos, captura de pantalla, pantalla completa y multi-gráfico
  con sincronización.
- **Temporalidades**: 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h, 6h, 8h, 12h, 1D, 3D, 1S, 1M (la de 3 días
  se arma con velas diarias y coincide con las velas de 3 días de Binance).
- **Datos en vivo sin claves**: Binance (spot y perpetuos), Coinbase y Hyperliquid (incluye los
  mercados HIP-3 de oro, plata, petróleo, índices, EUR/USD y acciones). Indicador de conexión
  (En vivo / Retrasado / Sin conexión) y reconexión automática. Al llegar a la vela más antigua se
  carga más historial solo (hasta 20 000 velas), y el botón de rango «Todo» muestra todo el
  historial disponible.
- **Datos macro oficiales sin claves**: el M2 de 21 economías (`ECONOMICS:USM2`, `ECONOMICS:CNM2`…)
  y tipos de cambio diarios (`FX:EURUSD`, `FX_IDC:CADUSD`…), con operaciones como
  `ECONOMICS:EUM2*FX:EURUSD`. Los scripts de **M2 global** de TradingView (por ejemplo, el de
  MigueFinance) corren sin cambios. Los datos vienen de bancos centrales, el FMI y la OCDE, los
  descarga el servidor local y quedan guardados; detalle y aproximaciones en
  [docs/DATOS-MACRO.md](docs/DATOS-MACRO.md).
- **Herramientas de dibujo** de Vela: líneas, Fibonacci, patrones, mediciones, formas, texto,
  íconos, posiciones largas/cortas; imán, bloqueo, duplicar, deshacer/rehacer, ocultar, borrar todo.
- **Indicadores**: los 108 nativos de Vela con buscador por nombre, siglas (RSI, MACD, VWAP…) y
  categorías, favoritos, parámetros, colores, ocultar/eliminar y varias instancias.
- **Editor Pine** (Monaco, en español) con resaltado, autocompletado, buscar/reemplazar, consola de
  errores con línea, importar/exportar `.pine`, y la biblioteca **Mis indicadores** con ejemplos
  propios. Si un script pide datos que la app no tiene (`TVC:DXY`, `ECONOMICS:USGDP`…), lo avisa al
  ejecutar; los valores enormes se ven compactos en el eje («123,5 B»).
- **Dos modos de ejecución**: *Pine Script* (v5/v6 que PineTS soporta) y *PineTS (JavaScript)*,
  este último aislado y solo con tu permiso.
- **Adaptar con IA**: si un script no corre, copia al portapapeles un prompt completo (versión de
  PineTS, error real y código) para pegarlo en ChatGPT o Claude. La app no llama a ninguna IA.
- **Extras**: lista de seguimiento con precios en vivo, alertas de precio locales, Bar Replay,
  probador de estrategias (métricas del motor PineTS), tema oscuro/claro y copia de seguridad.
- **Identidad de Outliners** (brandbook 2025): logo blanco sobre fondos oscuros (negro en el tema
  claro), también en la marca de agua del gráfico y en las capturas; paleta verde de la marca,
  tipografía Montserrat, favicon y pantalla de carga. Los logos están en `public/brand/`.

## Acciones: Argentina (BYMA) y EE. UU. (Alpaca)

La lista de seguimiento trae dos listas nuevas, **Argentina** y **Acciones EE.UU.** Si ya usabas la
app, se agregan una sola vez al final de tus listas sin tocar las tuyas; si borras una, no vuelve.
Ambas fuentes son gratuitas.

### Argentina: `BYMA:<ticker>` vía data912

Acciones locales (`BYMA:GGAL`, `BYMA:YPFD`…) y CEDEARs (`BYMA:AAPL`, `BYMA:SPY`…), con precios
en pesos de [data912](https://data912.com). Sin cuenta ni clave: el servidor local consulta data912
y guarda las respuestas en caché.

- **No es tiempo real**: los precios son fotos del panel cada ~20 segundos.
- **Solo temporalidades diarias o mayores** (1D, 1S, 1M). Si el gráfico está en una temporalidad
  intradía (1m, 1h, 4h…), al abrir un símbolo BYMA pasa solo a 1D y muestra un aviso.
- data912 es un servicio **comunitario, sin garantía de disponibilidad (sin SLA)**. Si un ticker no
  existe, la app avisa que no está disponible.

### EE. UU.: `ALPACA:<ticker>` vía Alpaca Basic

Acciones y ETF de EE. UU. (`ALPACA:AAPL`, `ALPACA:SPY`…) con el plan gratuito **Basic** de
[Alpaca](https://alpaca.markets) (requiere una cuenta gratuita; sirve una clave *paper*).

1. Crea la cuenta en Alpaca y genera una clave de API (Key ID y Secret Key).
2. Crea un archivo **`.env`** en la raíz del proyecto (ya está en `.gitignore`, nunca lo subas al
   repositorio):

   ```bash
   ALPACA_KEY_ID=tu_key_id
   ALPACA_SECRET_KEY=tu_secret_key
   ```

3. Reinicia la app (`INICIAR.bat` o `npm run dev`).

Solo los lee el servidor local (sin prefijo `VITE_`, así que Vite no los incluye en el código del
navegador); **nunca llegan al navegador** ni aparecen en respuestas o mensajes de error. Sin clave,
los símbolos `ALPACA:` muestran «Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env (ver README)»
y el resto de la app funciona igual.

- **Velas de 1 minuto a 1 mes** con toda la historia que Alpaca tenga de cada ticker (la app no
  impone una fecha de inicio; en el feed IEX, por ejemplo, AAPL empieza en julio de 2020). Las velas intradía incluyen el
  **pre-market y el after-hours** además de la sesión regular (9:30-16:00, hora de Nueva York),
  con el horario extendido sombreado; el botón de sesión de la barra inferior (RTH) los oculta.
  En el feed IEX el horario extendido opera aproximadamente de 8:00 a 17:00 de Nueva York (no
  hay operaciones de 4:00 a 8:00) y el after-hours suele tener pocas operaciones. Las velas
  diarias, semanales y mensuales son las de Alpaca: precios de la sesión regular, abriendo a las
  00:00 de Nueva York.
- **Precios en vivo** por el WebSocket de Alpaca, que el servidor local retransmite al navegador;
  también mueven la vela intradía en pre-market y after-hours (salvo en RTH). Con el mercado
  cerrado se muestra el último precio operado.
- **Feed IEX**: es una sola bolsa, así que el **volumen es parcial** (una fracción del volumen
  total del mercado) y algún precio puede diferir levemente del consolidado.
- **Límites del plan Basic**: **30 símbolos en vivo** a la vez (los demás no reciben precio en
  vivo), **200 consultas por minuto** (el servidor local se queda en 150 y reutiliza respuestas en
  caché) y **una sola conexión en vivo por cuenta**: si otro programa usa la misma clave en vivo,
  la app avisa y reintenta.

### Historia diaria antigua de EE. UU.: Tiingo (opcional)

El feed IEX de Alpaca empieza en 2020 para la mayoría de los tickers. Para ver décadas de velas
**diarias** (AAPL desde 1980, KO desde 1962, SPY desde 1993), la app puede completar los días
anteriores a la primera vela de Alpaca con los datos de fin de día de
[Tiingo](https://www.tiingo.com) (plan gratuito *Starter*).

1. Crea una cuenta gratuita en Tiingo y copia tu token de API.
2. Agrégalo al mismo **`.env`** y reinicia la app:

   ```bash
   TIINGO_API_KEY=tu_token
   ```

- **Solo uso personal**: los términos del plan gratuito permiten uso interno/personal; no
  muestres ni compartas esos datos.
- **Solo diario**: las velas de 1 minuto siguen empezando donde empieza Alpaca. Las semanales y
  mensuales se arman con las diarias, así que también llegan hasta el inicio de Tiingo.
- **Una consulta por ticker**: la primera vez que la historia diaria de un símbolo queda completa,
  el servidor pide a Tiingo toda su historia en una sola consulta y la guarda en la historia local;
  no vuelve a pedirla salvo que un split obligue a descargar el símbolo de nuevo.
- **Ajuste por splits igual que Alpaca**: se usan los precios sin ajustar de Tiingo divididos por
  los splits posteriores (no los precios «adj» de Tiingo, que además descuentan dividendos). Antes
  de guardar, se comparan los cierres de los primeros 20 días de Alpaca con los de Tiingo: si la
  mediana de la diferencia supera el 1 %, no se guarda nada de Tiingo para ese ticker y el estado
  lo explica (`mismatch`). Se vuelve a pedir pasado un día, por si Tiingo publica un split más
  tarde que Alpaca. Medido: AAPL 0,05 %, KO 0,03 %, SPY 0,01 %, BRK.B 0,03 %.
- **Costura y volumen**: Alpaca manda desde su primera vela; Tiingo solo llena los días
  anteriores, sin días repetidos ni faltantes. El **volumen salta** en esa fecha: el de Tiingo es
  el consolidado de todo el mercado y el de IEX es solo el de esa bolsa (mucho menor).
- **Límites del plan gratuito**: 50 consultas por hora, 1000 por día y 500 símbolos distintos
  por mes. El servidor las cuenta en la base local y nunca los supera: si llega a un límite, deja
  el ticker en espera (`limited`) y lo retoma solo cuando se libera, aunque reinicies la app.
- **El token nunca llega al navegador**: lo lee solo el servidor local y viaja únicamente en un
  encabezado `Authorization` hacia Tiingo (nunca en una URL ni en mensajes de error). Sin
  `TIINGO_API_KEY`, la historia de EE. UU. empieza donde empieza la de Alpaca, como antes.

### Historia local (caché en disco)

El servidor local guarda la historia de precios de cada acción que abres (`ALPACA:` y `BYMA:`) en
una base SQLite propia, **`.cache/history.sqlite`** en la raíz del proyecto (ya está en
`.gitignore`). Usa el SQLite que trae Node 22 (`node:sqlite`), sin dependencias nuevas; al
arrancar Node muestra un aviso «SQLite is an experimental feature», que es esperable.

- **Solo lo que ves**: un símbolo se guarda la primera vez que lo abres; no se descarga el mercado
  entero.
- **EE. UU.**: se guardan las velas de **1 minuto** (con pre-market y after-hours) y las
  **diarias**, ajustadas por splits igual que el gráfico. Las demás temporalidades (3m a 12h, 1S,
  1M) se arman a partir de ellas con los mismos cortes que usa Alpaca. El gráfico aparece enseguida
  con lo necesario y, en segundo plano, el servidor completa la historia hacia atrás hasta la
  primera vela que Alpaca tenga, un símbolo por vez y sin pasarse del límite de consultas (las
  consultas del gráfico tienen prioridad). Si cierras la app a mitad de camino, continúa la próxima
  vez. Después solo se piden las velas nuevas.
- **Argentina**: se guarda la historia diaria completa de data912 y luego solo los días nuevos. Si
  data912 no responde, se muestra la copia guardada.
- **La vela en formación nunca se guarda** (el minuto o el día en curso): siempre se pide fresca.
- **Splits**: una vez por sesión (y cada 12 horas) se comparan las últimas velas guardadas con las
  de la fuente; si cambiaron (hubo un split), se descarta la historia de ese símbolo y se vuelve a
  descargar, así nunca se mezclan precios ajustados y sin ajustar.
- **Tamaño aproximado**: unos 60-80 MB por acción con velas de 1 minuto desde 2016 (AAPL en el
  feed IEX, desde julio de 2020: unas 630 000 velas, unos 40 MB) y entre 120 KB y 1 MB por acción solo diaria (más con historia larga de Tiingo, p. ej. KO desde 1962).
- **Se puede borrar cuando quieras**: con la app cerrada, borra la carpeta `.cache` y se vuelve a
  armar sola. Si el archivo se daña, la app lo recrea; si la base no se puede usar, los gráficos
  siguen funcionando directo contra la fuente.
- **Dos servidores a la vez** (`dev` y `preview` en puertos distintos) pueden compartir la base: los
  límites gratuitos de Tiingo se cuentan entre los dos y no se pide dos veces el mismo ticker. Si
  otro proceso tiene la base bloqueada al abrirla, no se borra: ese servidor consulta directo a la
  fuente y vuelve a intentar más tarde. La conexión en vivo de Alpaca sigue siendo una por cuenta.
- Para ver el estado de un símbolo: <http://localhost:5173/api/history/status?symbol=ALPACA:AAPL>
  (primera y última vela guardadas, cantidad de velas de 1 minuto y diarias, si la historia está
  completa y cuántas consultas se hicieron a la fuente). En `ALPACA:` incluye `tiingo`: si hay
  token (`configured`), la primera vela y la cantidad de velas que aportó Tiingo, la diferencia
  medida contra Alpaca (`overlap`) y el estado (`pending`, `done`, `mismatch`, `limited` o
  `unavailable`, con el motivo en `reason`).

¿Prefieres construir tu propia versión desde cero? Usa el prompt para Claude Code de
**[PROMPT-CLAUDE-CODE.md](PROMPT-CLAUDE-CODE.md)**.

Detalle completo: [docs/INFORME-FUNCIONALIDADES.md](docs/INFORME-FUNCIONALIDADES.md) ·
Compatibilidad Pine: [docs/COMPATIBILIDAD-PINE.md](docs/COMPATIBILIDAD-PINE.md) ·
Datos macro: [docs/DATOS-MACRO.md](docs/DATOS-MACRO.md) ·
Licencias: [docs/LICENCIAS.md](docs/LICENCIAS.md)

## Flujo sugerido para el video

1. Abrir con `INICIAR.bat` → arranca en **BTC/USDT 4h** con datos en vivo.
2. Cambiar de temporalidad (4h → 1h → 1D) y de activo desde la **Lista de seguimiento**.
3. **Indicadores** → buscar y agregar varios (RSI, MACD, Bollinger, EMA, VWAP…).
4. Dibujar una **línea de tendencia** (grupo *Líneas*) y un **Fibonacci**.
5. **Editor Pine** → *Abrir* → «Outliners Demo · Tendencia y señales» → *Ejecutar*.
6. Pegar un indicador público de TradingView → *Ejecutar*. Si falla, *Adaptar con IA* → pegar el
   prompt en ChatGPT o Claude → pegar la respuesta → *Ejecutar*.
7. *Guardar* en **Mis indicadores**.
8. Cerrar el navegador, volver a abrir <http://localhost:5173>: todo sigue ahí.

## Pruebas automáticas

```bash
npm run typecheck   # TypeScript estricto
npm run test:unit   # pruebas unitarias de la historia local (node --test, sin red)
npm run test:e2e    # Playwright con tu Google Chrome instalado (datos reales de mercado)
```

Son 50 pruebas de punta a punta contra datos reales: carga y tiempo real (spot y perpetuos), las 15 temporalidades,
indicadores, dibujos, editor y ejecución de Pine v5/v6, inputs, `request.security`, errores,
datos que la app no tiene y valores enormes, M2 global con datos macro oficiales, biblioteca,
persistencia, copia de seguridad, modo JavaScript aislado, «Adaptar con IA», alertas, estrategias,
Bar Replay, lista de seguimiento, multi-gráfico, proveedores, temas e historial progresivo. SMA,
EMA y RSI se comparan con una implementación independiente, y el M2 de EE. UU. con FRED.

El informe queda en `tests/.report/index.html`. Sin Chrome instalado: `npx playwright install chromium`
y luego `set PW_CHANNEL=chromium` antes de `npm run test:e2e`.

## Aviso

Herramienta personal y educativa. Las señales de los indicadores de ejemplo son ejemplos de
programación, no recomendaciones de inversión. Los precios HIP-3 de Hyperliquid son precios de esos
mercados perpetuos, no cotizaciones oficiales del activo subyacente. Pine Script® es una marca de
TradingView, Inc.; este proyecto no está afiliado a TradingView.
