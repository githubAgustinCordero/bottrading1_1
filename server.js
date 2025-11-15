const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs').promises;

// fetch compatible con Node < 18 y >= 18
let _fetch = globalThis.fetch;
async function getFetch() {
    if (_fetch) return _fetch;
    const mod = await import('node-fetch');
    _fetch = mod.default;
    return _fetch;
}

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());
// Servir UI estática bajo /bottrading1 (index.html e index2.html)
app.use('/bottrading1', express.static(path.join(__dirname), { index: 'index.html', extensions: ['html'] }));
app.get('/bottrading1', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/bottrading1/index2', (req, res) => {
    res.sendFile(path.join(__dirname, 'index2.html'));
});

// === ESTADO DEL SIMULADOR ===
let currentPrice = 0;
let priceHistory = [];
let priceData = [];
let rsiHistory = [];
let stochasticHistory = []; // Almacena { timestamp, k, d }
let liveStochastic = { '5m': null, '15m': null, '30m': null }; // Valores estocásticos en vivo
let currentAsset = 'BTC'; // Activo por defecto

let balance = 100000;
let position = null;
let operationsHistory = [];
let isBotRunning = false;

let botConfig = {
    indicator: 'stochastic',
    interval: '1m',
    rsiBuy: 30,
    rsiSell: 70,
    stochasticBuy: 20,
    stochasticSell: 80,
    tradeSize: 10000,
    takeProfit: 2000,
    stopLoss: 1000,
    rsiExit: false,
    stochasticExit: true,
    stochasticExitTimeframes: ['5m', '15m', '30m'],
    initialBalance: 100000,
    asset: 'BTC'
};

let simulationInterval;

// === FUNCIONES PARA PERSISTENCIA ===
async function saveState() {
    const state = { balance, position, operationsHistory, isBotRunning, botConfig, currentAsset };
    try {
        await fs.writeFile(path.join(__dirname, 'state.json'), JSON.stringify(state));
        console.log('Estado guardado en state.json');
    } catch (error) {
        console.error('Error al guardar el estado:', error);
    }
}

async function loadState() {
    try {
        const data = await fs.readFile(path.join(__dirname, 'state.json'));
        const state = JSON.parse(data);
        balance = state.balance;
        position = state.position;
        operationsHistory = state.operationsHistory;
        isBotRunning = state.isBotRunning;
        botConfig = state.botConfig;
        currentAsset = state.currentAsset || 'BTC';
        console.log('Estado cargado desde state.json');
    } catch (error) {
        console.log('No se encontró un estado previo, usando valores por defecto.');
    }
}

// === FUNCIONES DE LÓGICA DE NEGOCIO ===
async function fetchWithRetry(url, retries = 3, delay = 1000) {
    for (let i = 0; i < retries; i++) {
        try {
            const f = await getFetch();
            const response = await f(url);
            if (!response.ok) throw new Error('Error en la API');
            return await response.json();
        } catch (error) {
            if (i === retries - 1) throw error;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}

async function getKlines(symbol, interval) {
    try {
        const binanceSymbol = symbol === 'BTC' ? 'BTCUSDT' : 'ETHUSDT';
        const url = `https://api.binance.com/api/v3/klines?symbol=${binanceSymbol}&interval=${interval}&limit=100`;
        const data = await fetchWithRetry(url);
        return data.map(candle => [
            parseInt(candle[0]),
            parseFloat(candle[1]),
            parseFloat(candle[2]),
            parseFloat(candle[3]),
            parseFloat(candle[4])
        ]);
    } catch (error) {
        console.error("Error al obtener datos de klines:", error);
        return [];
    }
}

async function getCurrentPrice(symbol) {
    try {
        const binanceSymbol = symbol === 'BTC' ? 'BTCUSDT' : 'ETHUSDT';
        const url = `https://api.binance.com/api/v3/ticker/price?symbol=${binanceSymbol}`;
        const data = await fetchWithRetry(url);
        return parseFloat(data.price);
    } catch (error) {
        console.error("Error al obtener el precio actual:", error);
        return currentPrice;
    }
}

function calculateRSI(history) {
    if (history.length < 14) return null;
    const changes = history.slice(-14).map((price, i, arr) => i > 0 ? price - arr[i - 1] : 0);
    const gains = changes.map(c => Math.max(0, c));
    const losses = changes.map(c => Math.abs(Math.min(0, c)));
    const avgGain = gains.reduce((sum, gain) => sum + gain, 0) / 14;
    const avgLoss = losses.reduce((sum, loss) => sum + loss, 0) / 14;
    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    const rsi = 100 - (100 / (1 + rs));
    return parseFloat(rsi.toFixed(2));
}

function calculateStochastic(data) {
    if (data.length < 14) return null;
    const last14Candles = data.slice(-14);
    const highestHigh = Math.max(...last14Candles.map(c => c.high));
    const lowestLow = Math.min(...last14Candles.map(c => c.low));
    const currentClose = last14Candles[last14Candles.length - 1].close;
    if (highestHigh === lowestLow) return 50;
    const stochasticK = ((currentClose - lowestLow) / (highestHigh - lowestLow)) * 100;
    return parseFloat(stochasticK.toFixed(2));
}

function calculateStochasticD(kValues) {
    if (kValues.length < 3) return null;
    const last3K = kValues.slice(-3);
    const stochasticD = last3K.reduce((sum, k) => sum + k, 0) / 3;
    return parseFloat(stochasticD.toFixed(2));
}

async function calculateLiveStochastic(symbol, data, currentPrice, interval) {
    if (data.length < 14) return null;
    try {
        const klines = await getKlines(symbol, interval);
        if (klines.length < 14) return null;
        const last14Candles = klines.slice(-14, -1).map(candle => ({
            high: candle[2],
            low: candle[3],
            close: candle[4]
        })).concat([{
            high: Math.max(klines[klines.length - 1][2], currentPrice),
            low: Math.min(klines[klines.length - 1][3], currentPrice),
            close: currentPrice
        }]);
        const highestHigh = Math.max(...last14Candles.map(c => c.high));
        const lowestLow = Math.min(...last14Candles.map(c => c.low));
        const currentClose = last14Candles[last14Candles.length - 1].close;
        if (highestHigh === lowestLow) return 50;
        const stochastic = ((currentClose - lowestLow) / (highestHigh - lowestLow)) * 100;
        return parseFloat(stochastic.toFixed(2));
    } catch (error) {
        console.error(`Error al calcular estocástico para ${interval}:`, error);
        return null;
    }
}

function intervalToMs(interval) {
    const unit = interval.slice(-1);
    const value = parseInt(interval.slice(0, -1));
    if (unit === 'm') return value * 60000;
    if (unit === 'h') return value * 3600000;
    return 60000;
}

async function initializeData() {
    const { interval, asset } = botConfig;
    const klines = await getKlines(asset, interval);
    if (klines.length > 0) {
        priceData = klines.map(candle => ({
            open: parseFloat(candle[1]),
            high: parseFloat(candle[2]),
            low: parseFloat(candle[3]),
            close: parseFloat(candle[4])
        }));
        currentPrice = priceData[priceData.length - 1].close;
        stochasticHistory = [];
        const kValues = [];
        for (let i = 13; i < priceData.length; i++) {
            const stochasticK = calculateStochastic(priceData.slice(0, i + 1));
            if (stochasticK !== null) {
                kValues.push(stochasticK);
                const stochasticD = calculateStochasticD(kValues);
                if (stochasticD !== null) {
                    stochasticHistory.push({
                        timestamp: klines[i][0],
                        k: stochasticK,
                        d: stochasticD
                    });
                }
            }
        }
        priceHistory = klines.map(candle => parseFloat(candle[4]));
        for (let i = 13; i < priceHistory.length; i++) {
            const rsi = calculateRSI(priceHistory.slice(0, i + 1));
            if (rsi !== null) rsiHistory.push(rsi);
        }
        liveStochastic = {
            '5m': await calculateLiveStochastic(asset, priceData, currentPrice, '5m'),
            '15m': await calculateLiveStochastic(asset, priceData, currentPrice, '15m'),
            '30m': await calculateLiveStochastic(asset, priceData, currentPrice, '30m')
        };
    }
    await saveState();
    console.log(`Datos iniciales cargados (indicador: estocástico, intervalo: ${interval}, activo: ${asset}).`);
}

async function updateSimulation() {
    try {
        const { interval, asset } = botConfig;
        const klines = await getKlines(asset, interval);
        if (klines.length > 0) {
            const latestCandleClosePrice = parseFloat(klines[klines.length - 1][4]);

            if (latestCandleClosePrice !== currentPrice) {
                currentPrice = latestCandleClosePrice;

                const latestCandle = {
                    open: parseFloat(klines[klines.length - 1][1]),
                    high: parseFloat(klines[klines.length - 1][2]),
                    low: parseFloat(klines[klines.length - 1][3]),
                    close: parseFloat(klines[klines.length - 1][4])
                };
                priceData.push(latestCandle);
                if (priceData.length > 100) priceData.shift();

                const stochasticK = calculateStochastic(priceData);
                if (stochasticK !== null) {
                    const kValues = stochasticHistory.map(entry => entry.k);
                    kValues.push(stochasticK);
                    if (kValues.length > 100) kValues.shift();
                    const stochasticD = calculateStochasticD(kValues);
                    if (stochasticD !== null) {
                        stochasticHistory.push({
                            timestamp: klines[klines.length - 1][0],
                            k: stochasticK,
                            d: stochasticD
                        });
                        if (stochasticHistory.length > 100) stochasticHistory.shift();
                    }
                }

                priceHistory.push(currentPrice);
                if (priceHistory.length > 100) priceHistory.shift();
                const rsi = calculateRSI(priceHistory);
                if (rsi !== null) rsiHistory.push(rsi);
                if (rsiHistory.length > 100) rsiHistory.shift();

                liveStochastic = {
                    '5m': await calculateLiveStochastic(asset, priceData, currentPrice, '5m'),
                    '15m': await calculateLiveStochastic(asset, priceData, currentPrice, '15m'),
                    '30m': await calculateLiveStochastic(asset, priceData, currentPrice, '30m')
                };

                await saveState();
            }
        }

        if (position) {
            const { type, entryPrice, tradeSize, takeProfit, stopLoss } = position;
            let currentProfit = 0;
            if (type === 'long') {
                currentProfit = (currentPrice - entryPrice) * (tradeSize / entryPrice);
                if (currentProfit >= takeProfit) closePosition('TP alcanzado', currentProfit);
                else if (currentProfit <= -stopLoss) closePosition('SL alcanzado', currentProfit);
            } else {
                currentProfit = (entryPrice - currentPrice) * (tradeSize / entryPrice);
                if (currentProfit >= takeProfit) closePosition('TP alcanzado', currentProfit);
                else if (currentProfit <= -stopLoss) closePosition('SL alcanzado', currentProfit);
            }
        }
    } catch (error) {
        console.error("Error en updateSimulation:", error);
    }
}

function openPosition(type, tradeSize, takeProfit, stopLoss, source = 'manual', asset) {
    if (position) return { success: false, message: 'Ya existe una posición abierta.' };
    if (balance <= 0 || tradeSize > balance) return { success: false, message: 'Balance insuficiente.' };
    if (takeProfit < 0 || stopLoss < 0) return { success: false, message: 'Take Profit y Stop Loss deben ser no negativos.' };
    if (asset !== currentAsset) return { success: false, message: 'Activo no coincide con el seleccionado.' };
    position = { type, entryPrice: currentPrice, tradeSize, takeProfit, stopLoss, isActive: true, source, entryTime: new Date(), asset };
    console.log(`${new Date().toLocaleString()}: Posición ${type} abierta por ${source} con tamaño ${tradeSize} en ${asset}`);
    saveState();
    return { success: true, message: 'Posición abierta con éxito.' };
}

function closePosition(reason = 'Cierre manual', finalResult = 0) {
    if (!position) return { success: false, message: 'No hay posición abierta.' };
    const { type, entryPrice, tradeSize, source, entryTime, asset } = position;
    if (finalResult === 0) {
        if (type === 'long') finalResult = (currentPrice - entryPrice) * (tradeSize / entryPrice);
        else finalResult = (entryPrice - currentPrice) * (tradeSize / entryPrice);
    }
    operationsHistory.push({ type, entryPrice, exitPrice: currentPrice, tradeSize, result: finalResult, reason, source, entryTime, exitTime: new Date(), asset });
    balance += finalResult;
    position = null;
    console.log(`${new Date().toLocaleString()}: Posición cerrada por ${reason}, resultado: ${finalResult} en ${asset}`);
    saveState();
    return { success: true, message: 'Posición cerrada con éxito.', result: finalResult };
}

// === RUTAS API ===
function registerRoutes(appRef) {
appRef.get('/api/status', async (req, res) => {
    const livePrice = await getCurrentPrice(currentAsset);
    const stochasticValue = calculateStochastic(priceData);
    const rsiValue = calculateRSI(priceHistory);

    let potentialResult = 0;
    if (position) {
        const { type, entryPrice, tradeSize } = position;
        if (type === 'long') potentialResult = (livePrice - entryPrice) * (tradeSize / entryPrice);
        else potentialResult = (entryPrice - livePrice) * (tradeSize / entryPrice);
    }

    res.json({
        currentPrice: livePrice,
        rsi: rsiValue,
        rsiHistory: rsiHistory,
        stochastic: stochasticValue,
        liveStochastic: liveStochastic,
        stochasticHistory: stochasticHistory,
        priceHistory: priceHistory,
        balance: balance,
        isBotRunning: isBotRunning,
        position: position ? { ...position, potentialResult: potentialResult } : null,
        operationsHistory: operationsHistory,
        botConfig: botConfig,
        currentAsset: currentAsset
    });
});

appRef.get('/api/stochastic-data', (req, res) => {
    const { asset } = req.query;
    if (asset && asset !== currentAsset) {
        return res.status(400).json({ success: false, message: 'Activo no coincide con el seleccionado.' });
    }
    res.json({
        timestamps: stochasticHistory.map(entry => entry.timestamp),
        kValues: stochasticHistory.map(entry => entry.k),
        dValues: stochasticHistory.map(entry => entry.d)
    });
});

appRef.get('/api/price', async (req, res) => {
    const price = await getCurrentPrice(currentAsset);
    res.json({ currentPrice: price });
});

appRef.post('/api/change-asset', async (req, res) => {
    const { asset } = req.body;
    const validAssets = ['BTC', 'ETH'];
    if (!validAssets.includes(asset)) {
        return res.status(400).json({ success: false, message: 'Activo no válido.' });
    }
    if (position) {
        return res.status(400).json({ success: false, message: 'No se puede cambiar el activo con una posición abierta.' });
    }
    currentAsset = asset;
    botConfig.asset = asset;
    await initializeData();
    res.json({ success: true, message: `Activo cambiado a ${asset}.` });
});

appRef.post('/api/trade', (req, res) => {
    if (position) return res.status(400).json({ success: false, message: 'Ya hay una posición abierta.' });
    const { type, tradeSize, takeProfit, stopLoss, asset } = req.body;
    const result = openPosition(type, tradeSize, takeProfit, stopLoss, 'manual', asset);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
});

appRef.post('/api/close', (req, res) => {
    const result = closePosition('Cierre manual');
    if (!result.success) return res.status(400).json(result);
    res.json(result);
});

appRef.post('/api/start-bot', (req, res) => {
    if (isBotRunning) return res.status(400).json({ success: false, message: 'El bot ya está en funcionamiento.' });
    isBotRunning = true;
    saveState();
    res.json({ success: true, message: 'Bot iniciado.' });
});

appRef.post('/api/stop-bot', (req, res) => {
    if (!isBotRunning) return res.status(400).json({ success: false, message: 'El bot ya está detenido.' });
    isBotRunning = false;
    saveState();
    res.json({ success: true, message: 'Bot detenido.' });
});

appRef.post('/api/reset', async (req, res) => {
    const { initialBalance, asset } = req.body;
    balance = initialBalance;
    position = null;
    operationsHistory = [];
    isBotRunning = false;
    botConfig.initialBalance = initialBalance;
    botConfig.asset = asset || 'BTC';
    currentAsset = botConfig.asset;
    await initializeData();
    res.json({ success: true, message: 'Simulador reiniciado.' });
});

// Limpiar historial de operaciones
appRef.post('/api/clear-history', async (req, res) => {
    operationsHistory = [];
    await saveState();
    res.json({ success: true, message: 'Historial de operaciones limpiado.' });
});

appRef.post('/api/update-bot-params', async (req, res) => {
    const { indicator, interval, rsiBuy, rsiSell, stochasticBuy, stochasticSell, tradeSize, takeProfit, stopLoss, rsiExit, stochasticExit, stochasticExitTimeframes, initialBalance, asset } = req.body;
    
    const validIntervals = ['1m', '5m', '15m', '1h', '4h'];
    if (!validIntervals.includes(interval)) {
        return res.status(400).json({ success: false, message: 'Intervalo no válido.' });
    }

    botConfig = { indicator, interval, rsiBuy, rsiSell, stochasticBuy, stochasticSell, tradeSize, takeProfit, stopLoss, rsiExit, stochasticExit, stochasticExitTimeframes, initialBalance, asset };
    currentAsset = asset || 'BTC';

    clearInterval(simulationInterval);
    await initializeData();
    const intervalMs = intervalToMs(interval);
    simulationInterval = setInterval(updateSimulation, intervalMs);
    
    res.json({ success: true, message: 'Parámetros actualizados.' });
});
}

// === LÓGICA DE TRADING AUTOMÁTICO ===
setInterval(() => {
    if (!isBotRunning) return;
    const { stochasticBuy, stochasticSell, tradeSize, takeProfit, stopLoss, stochasticExit, stochasticExitTimeframes, asset } = botConfig;

    // Verificar los tres estocásticos para entrada
    const { '5m': stochastic5m, '15m': stochastic15m, '30m': stochastic30m } = liveStochastic;

    if (!position && stochastic5m !== null && stochastic15m !== null && stochastic30m !== null) {
        if (stochastic5m < stochasticBuy && stochastic15m < stochasticBuy && stochastic30m < stochasticBuy) {
            openPosition('long', tradeSize, takeProfit, stopLoss, 'bot', asset);
        } else if (stochastic5m > stochasticSell && stochastic15m > stochasticSell && stochastic30m > stochasticSell) {
            openPosition('short', tradeSize, takeProfit, stopLoss, 'bot', asset);
        }
    }

    // Lógica de salida automática basada en estocásticos seleccionados
    if (stochasticExit && position && stochastic5m !== null && stochastic15m !== null && stochastic30m !== null) {
        const { type } = position;
        const exitTimeframes = stochasticExitTimeframes || ['5m', '15m', '30m'];
        const shouldCloseLong = type === 'long' && exitTimeframes.some(tf => liveStochastic[tf] > stochasticSell);
        const shouldCloseShort = type === 'short' && exitTimeframes.some(tf => liveStochastic[tf] < stochasticBuy);

        if (shouldCloseLong) {
            closePosition('Cierre por estocástico (largo)');
        } else if (shouldCloseShort) {
            closePosition('Cierre por estocástico (corto)');
        }
    }
}, 2000);

// === INICIO DEL SERVIDOR ===
loadState().then(() => {
    initializeData().then(() => {
        const intervalMs = intervalToMs(botConfig.interval);
        simulationInterval = setInterval(updateSimulation, intervalMs);
        // Registrar rutas en raíz y bajo /bottrading1
        registerRoutes(app);
        const router = express.Router();
        registerRoutes(router);
        app.use('/bottrading1', router);
        app.listen(PORT, () => {
            console.log(`Servidor de trading simulado ejecutándose en el puerto ${PORT}`);
        });
    });
});