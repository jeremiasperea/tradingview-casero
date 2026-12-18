// Pine Script / PineTS sources used by the E2E suite (all written for this project, none copied).

/** Plots the raw close plus PineTS's own SMA/EMA/RSI, to compare against the reference math. */
export const VERIF = `//@version=5
indicator("VERIF", overlay=false)
plot(close, "c")
plot(ta.sma(close, 20), "sma")
plot(ta.ema(close, 20), "ema")
plot(ta.rsi(close, 14), "rsi")`;

/** Written "from scratch" in the editor (v6). */
export const FROM_SCRATCH = `//@version=6
indicator("Mi primer indicador", overlay=true)
len = input.int(34, "Periodo", minval=1)
media = ta.hma(close, len)
plot(media, "HMA", color=media > media[1] ? color.lime : color.red, linewidth=2)`;

/**
 * A typical community-style v5 oscillator: written for this project (not a copy of any published
 * script), it implements the classic Bollinger-inside-Keltner "squeeze" idea with a momentum histogram.
 */
export const PASTED_V5 = `//@version=5
indicator("Squeeze y momentum (v5)", shorttitle="SQZM", overlay=false)
bbLen = input.int(20, "Longitud BB")
bbMult = input.float(2.0, "Multiplicador BB", step=0.1)
kcLen = input.int(20, "Longitud KC")
kcMult = input.float(1.5, "Multiplicador KC", step=0.1)
basis = ta.sma(close, bbLen)
dev = bbMult * ta.stdev(close, bbLen)
kcMid = ta.sma(close, kcLen)
kcRange = ta.sma(ta.tr(true), kcLen)
squeezeOn = (basis - dev > kcMid - kcRange * kcMult) and (basis + dev < kcMid + kcRange * kcMult)
mid = math.avg(math.avg(ta.highest(high, kcLen), ta.lowest(low, kcLen)), ta.sma(close, kcLen))
mom = ta.linreg(close - mid, kcLen, 0)
histColor = mom > 0 ? (mom > nz(mom[1]) ? color.lime : color.green) : (mom < nz(mom[1]) ? color.red : color.maroon)
plot(mom, "Momentum", color=histColor, style=plot.style_histogram, linewidth=3)
plot(0, "Squeeze", color=squeezeOn ? color.gray : color.blue, style=plot.style_cross, linewidth=2)
hline(0, "Cero", color=color.gray)
alertcondition(ta.crossover(mom, 0), "Momentum positivo", "El momentum cruzó arriba de 0")`;

/** v6 overlay with inputs, fill, plotshape, var and compound assignment. */
export const PASTED_V6 = `//@version=6
indicator("Prueba v6 · bandas y señales", overlay=true)
len = input.int(20, "Longitud", minval=2)
k = input.float(2.0, "Desviaciones", step=0.1)
src = input.source(close, "Fuente")
basis = ta.sma(src, len)
dev = k * ta.stdev(src, len)
upper = basis + dev
lower = basis - dev
p1 = plot(upper, "Superior", color=color.teal)
p2 = plot(lower, "Inferior", color=color.teal)
plot(basis, "Base", color=color.orange)
fill(p1, p2, color=color.new(color.teal, 90))
breakUp = ta.crossover(close, upper)
plotshape(breakUp, "Ruptura", shape.triangleup, location.belowbar, color.lime, size=size.small)
var int count = 0
if breakUp
    count += 1
plot(count, "Rupturas acumuladas", display=display.data_window)`;

/** overlay=false oscillator. */
export const PANE_SCRIPT = `//@version=5
indicator("Oscilador en panel", overlay=false)
r = ta.rsi(close, 14)
plot(r, "RSI propio", color=color.purple)
hline(70)
hline(30)`;

/** Every common input type. */
export const INPUTS_SCRIPT = `//@version=5
indicator("Prueba de inputs", overlay=true)
len = input.int(10, "Longitud", minval=1, maxval=500)
src = input.source(close, "Fuente")
show = input.bool(true, "Mostrar línea")
col = input.color(color.yellow, "Color")
kind = input.string("SMA", "Tipo", options=["SMA", "EMA"])
m = kind == "SMA" ? ta.sma(src, len) : ta.ema(src, len)
plot(show ? m : na, "Media", color=col)`;

/** Non-repainting previous daily close: request.security + lookahead_on + [1]. */
export const MTF_SCRIPT = `//@version=5
indicator("Cierre diario previo (MTF)", overlay=true)
prevDaily = request.security(syminfo.tickerid, "D", close[1], lookahead=barmerge.lookahead_on)
plot(prevDaily, "Cierre D-1")
plot(close, "c")`;

/** Intentional syntax error (unclosed parenthesis on line 3). */
export const SYNTAX_ERROR = `//@version=5
indicator("Con error de sintaxis")
x = ta.sma(close, 14
plot(x)`;

/** PineTS JavaScript mode. */
export const JS_OK = `($) => {
    const { close } = $.data;
    const { ta, plot, indicator } = $.pine;
    indicator('JS de prueba', { overlay: true });
    const m = ta.sma(close, 30);
    plot(m, 'SMA 30 JS', { color: '#f59e0b', linewidth: 2 });
}`;

/** PineTS JavaScript that tries to reach the network: must be blocked by the sandbox. */
export const JS_NETWORK = `($) => {
    const { close } = $.data;
    const { plot, indicator } = $.pine;
    indicator('JS con red', { overlay: true });
    fetch('https://example.com/robar');
    plot(close, 'c');
}`;

/** Drawing objects created from Pine: labels on pivots (capped at 50), one line and one box on the last bar. */
export const PINE_DRAWINGS = `//@version=5
indicator("Dibujos Pine", overlay=true, max_labels_count=50, max_lines_count=50, max_boxes_count=50)
ph = ta.pivothigh(high, 5, 5)
pl = ta.pivotlow(low, 5, 5)
if not na(ph)
    label.new(bar_index[5], ph, "PH", style=label.style_label_down, color=color.red, textcolor=color.white)
if not na(pl)
    label.new(bar_index[5], pl, "PL", style=label.style_label_up, color=color.green, textcolor=color.white)
var line l = na
if barstate.islast
    l := line.new(bar_index - 50, close[50], bar_index, close, color=color.yellow, width=2)
    box.new(bar_index - 30, ta.highest(high, 30), bar_index, ta.lowest(low, 30), border_color=color.blue, bgcolor=color.new(color.blue, 85))`;

/** Arrays, a user function and a few built-ins. "Media array" must equal SMA(close, 20) and "Dif" SMA10 − EMA10. */
export const PINE_ARRAYS = `//@version=5
indicator("Arrays y funciones", overlay=false)
var a = array.new_float(0)
array.push(a, close)
if array.size(a) > 20
    array.shift(a)
avg = array.avg(a)
f(x, n) => ta.sma(x, n) - ta.ema(x, n)
plot(avg, "Media array")
plot(f(close, 10), "Dif")
plot(ta.vwap(hlc3), "VWAP")
plot(ta.cci(close, 20), "CCI")
plot(ta.mfi(hlc3, 14), "MFI")`;

/** v6 switch expression with typed declarations. */
export const PINE_SWITCH = `//@version=6
indicator("Switch y tipos", overlay=false)
modo = input.string("rsi", "Modo", options=["rsi", "mom"])
float v = switch modo
    "rsi" => ta.rsi(close, 14)
    "mom" => ta.mom(close, 10)
    => na
plot(v, "Valor")
bool sube = v > v[1]
plot(sube ? 1 : 0, "Sube")`;

/** Series the app has no data for (a macro code other than M2, a TradingView index; a macro
 *  operation only in a comment), a Binance series it does have, and a value in the hundreds of
 *  trillions. */
export const PINE_MISSING_DATA = `//@version=6
indicator("Datos ausentes", overlay=false)
gdp = request.security("ECONOMICS:USGDP", timeframe.period, close)
dxy = request.security("TVC:DXY", timeframe.period, close)
//cn = request.security("ECONOMICS:CNM2*FX_IDC:CNYUSD", timeframe.period, close)
eth = request.security("BINANCE:ETHUSDT", timeframe.period, close)
plot(gdp, "PBI EE. UU.")
plot(dxy, "Índice dólar")
plot(eth, "ETH")
plot(close * 2.9e9, "Valor enorme")`;

/** A global-M2 script written the way they are on TradingView: 21 economies' M2 times their
 *  exchange rate (ECONOMICS:XXM2*FX_IDC:XXXUSD), summed, with a label on the last bar; plus an
 *  operation with parentheses and a number, and a code only in a comment. */
export const PINE_GLOBAL_M2 = `//@version=5
indicator("M2 global (prueba)", overlay=false)
eu = request.security("ECONOMICS:EUM2*FX:EURUSD", timeframe.period, close)
us = request.security("ECONOMICS:USM2", timeframe.period, close)
ca = request.security("ECONOMICS:CAM2*FX_IDC:CADUSD", timeframe.period, close)
ch = request.security("ECONOMICS:CHM2*FX_IDC:CHFUSD", timeframe.period, close)
gb = request.security("ECONOMICS:GBM2*FX:GBPUSD", timeframe.period, close)
fi = request.security("ECONOMICS:FIM2/FX_IDC:USDFIM", timeframe.period, close)
ru = request.security("ECONOMICS:RUM2*FX_IDC:RUBUSD", timeframe.period, close)
nz = request.security("ECONOMICS:NZM2*FX_IDC:NZDUSD", timeframe.period, close)
cn = request.security("ECONOMICS:CNM2*FX_IDC:CNYUSD", timeframe.period, close)
tw = request.security("ECONOMICS:TWM2*FX_IDC:TWDUSD", timeframe.period, close)
hk = request.security("ECONOMICS:HKM2*FX_IDC:HKDUSD", timeframe.period, close)
ind = request.security("ECONOMICS:INM2*FX_IDC:INRUSD", timeframe.period, close)
jp = request.security("ECONOMICS:JPM2*FX_IDC:JPYUSD", timeframe.period, close)
ph = request.security("ECONOMICS:PHM2*FX_IDC:PHPUSD", timeframe.period, close)
sg = request.security("ECONOMICS:SGM2*FX_IDC:SGDUSD", timeframe.period, close)
br = request.security("ECONOMICS:BRM2*FX_IDC:BRLUSD", timeframe.period, close)
co = request.security("ECONOMICS:COM2*FX_IDC:COPUSD", timeframe.period, close)
mx = request.security("ECONOMICS:MXM2*FX_IDC:MXNUSD", timeframe.period, close)
ae = request.security("ECONOMICS:AEM2*FX_IDC:AEDUSD", timeframe.period, close)
tr = request.security("ECONOMICS:TRM2*FX_IDC:TRYUSD", timeframe.period, close)
za = request.security("ECONOMICS:ZAM2*FX_IDC:ZARUSD", timeframe.period, close)
//kr = request.security("ECONOMICS:KRM2*FX_IDC:KRWUSD", timeframe.period, close)
total = eu + us + ca + ch + gb + fi + ru + nz + cn + tw + hk + ind + jp + ph + sg + br + co + mx + ae + tr + za
plot(total, "M2 global (USD)")
plot(eu, "Zona euro (USD)")
plot(request.security("ECONOMICS:(USM2 + EUM2*FX:EURUSD) / 1000000000000", timeframe.period, close), "EE. UU. + zona euro (billones)")
if barstate.islast
    txt = "M2 global: " + str.tostring(math.round(total / 1e12, 2)) + " B"
    label.new(bar_index, total, txt)`;

/** PineTS JavaScript that floods the main thread with messages from inside the sandbox. */
export const JS_FLOOD = `($) => {
    const { close } = $.data;
    const { plot, indicator } = $.pine;
    indicator('JS inundación', { overlay: true });
    for (let i = 0; i < 50000; i++) self.postMessage({ flood: i });
    plot(close, 'c');
}`;

/** Pine whose title and label text carry HTML: they must render as text, never as markup. */
export const PINE_HTML_TEXT = `//@version=6
indicator("<img src=x onerror=window.__xss=1>", overlay=true)
if barstate.islast
    label.new(bar_index, high, "<img src=x onerror=window.__xss=2>")
plot(close, "<b onmouseover=window.__xss=3>c</b>")`;
