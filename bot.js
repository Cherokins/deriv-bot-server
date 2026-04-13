/**
 * Deriv Serious Bot — Node.js server version
 * Runs 24/7 on Railway (or any cloud server)
 * Strategy: RSI + MACD + EMA confluence on real forex/crypto pairs
 */

const WebSocket = require('ws');
const https     = require('https');

// ─── CONFIG (set via environment variables on Railway) ────────────
const CONFIG = {
  APP_ID:       process.env.DERIV_APP_ID    || '1089',
  TOKEN:        process.env.DERIV_TOKEN,               // required
  SYMBOL:       process.env.SYMBOL          || 'frxEURUSD',
  STAKE:        parseFloat(process.env.STAKE)          || 1.00,
  DURATION:     parseInt(process.env.DURATION)         || 15,    // minutes
  DURATION_UNIT: process.env.DURATION_UNIT  || 'm',
  STOP_LOSS:    parseFloat(process.env.STOP_LOSS)      || 5.00,
  TAKE_PROFIT:  parseFloat(process.env.TAKE_PROFIT)    || 10.00,
  MAX_TRADES:   parseInt(process.env.MAX_TRADES)       || 10,
  TG_TOKEN:     process.env.TELEGRAM_TOKEN  || '',     // optional
  TG_CHAT_ID:   process.env.TELEGRAM_CHAT_ID || '',    // optional
  MARKET_FILTER: process.env.MARKET_FILTER !== 'false', // default ON
};

// ─── Validate ─────────────────────────────────────────────────────
if (!CONFIG.TOKEN) {
  console.error('[FATAL] DERIV_TOKEN environment variable not set. Exiting.');
  process.exit(1);
}

// ─── State ────────────────────────────────────────────────────────
let ws            = null;
let prices        = [];
let tickCount     = 0;
let tradeLocked   = false;
let sessionKilled = false;
let openContractId = null;
let openSide      = null;
let openStake     = 0;
let wins          = 0;
let losses        = 0;
let sessionPnl    = 0;
let tradesCount   = 0;
let lastSignal    = 'WAIT';
let subId         = null;
let reconnectTimer = null;
let pingTimer     = null;

// ─── Logging ──────────────────────────────────────────────────────
function log(msg, level = 'INFO') {
  const t = new Date().toISOString().replace('T',' ').substring(0,19);
  console.log(`[${t}] [${level.padEnd(5)}] ${msg}`);
}

// ─── Telegram alerts ──────────────────────────────────────────────
function telegram(msg) {
  if (!CONFIG.TG_TOKEN || !CONFIG.TG_CHAT_ID) return;
  const text = encodeURIComponent(msg);
  const url  = `https://api.telegram.org/bot${CONFIG.TG_TOKEN}/sendMessage?chat_id=${CONFIG.TG_CHAT_ID}&text=${text}&parse_mode=HTML`;
  https.get(url, (res) => {
    if (res.statusCode !== 200) log(`Telegram error: ${res.statusCode}`, 'WARN');
  }).on('error', (e) => log(`Telegram send failed: ${e.message}`, 'WARN'));
}

// ─── Market hours (UTC) ───────────────────────────────────────────
function getMarketLevel() {
  const now  = new Date();
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const london  = mins >= 480 && mins < 1020;
  const ny      = mins >= 780 && mins < 1320;
  const overlap = mins >= 780 && mins < 1020;
  if (overlap) return 'high';
  if (london || ny) return 'medium';
  return 'low';
}

// ─── Indicators ───────────────────────────────────────────────────
function ema(arr, period) {
  if (arr.length < period) return null;
  const k = 2 / (period + 1);
  let e = arr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < arr.length; i++) e = arr[i] * k + e * (1 - k);
  return e;
}

function calcRSI(arr, period = 14) {
  if (arr.length < period + 1) return null;
  let g = 0, l = 0;
  for (let i = arr.length - period; i < arr.length; i++) {
    const d = arr[i] - arr[i - 1];
    if (d > 0) g += d; else l += Math.abs(d);
  }
  const ag = g / period, al = l / period || 1e-9;
  return 100 - 100 / (1 + ag / al);
}

function calcMACD(arr) {
  if (arr.length < 35) return null;
  const fast = ema(arr, 12);
  const slow = ema(arr, 26);
  if (!fast || !slow) return null;
  const line = fast - slow;
  const macdLine = [];
  for (let i = Math.max(0, arr.length - 30); i < arr.length; i++) {
    const f = ema(arr.slice(0, i + 1), 12);
    const s = ema(arr.slice(0, i + 1), 26);
    if (f && s) macdLine.push(f - s);
  }
  const signal    = macdLine.length >= 9 ? ema(macdLine, 9) : null;
  const histogram = signal !== null ? line - signal : null;
  return { line, signal, histogram };
}

function calcEMATrend(arr) {
  const e20 = ema(arr, 20);
  const e50 = ema(arr, 50);
  if (!e20 || !e50) return null;
  return { bullish: e20 > e50 };
}

// ─── Confluence engine ────────────────────────────────────────────
function getConfluence() {
  const rsi   = calcRSI(prices, 14);
  const macd  = calcMACD(prices);
  const trend = calcEMATrend(prices);

  if (!rsi || !macd || !trend || macd.histogram === null)
    return { signal: 'WAIT', reason: 'Warming up...' };

  let bullVotes = 0, bearVotes = 0;
  const notes = [];

  if (rsi < 35)       { bullVotes++; notes.push(`RSI oversold (${rsi.toFixed(1)})`); }
  else if (rsi > 65)  { bearVotes++; notes.push(`RSI overbought (${rsi.toFixed(1)})`); }

  if (macd.histogram > 0 && macd.line > 0) { bullVotes++; notes.push('MACD bullish'); }
  else if (macd.histogram < 0 && macd.line < 0) { bearVotes++; notes.push('MACD bearish'); }

  if (trend.bullish) { bullVotes++; notes.push('EMA uptrend'); }
  else               { bearVotes++; notes.push('EMA downtrend'); }

  const reason = notes.join(' + ');

  if (bullVotes === 3) return { signal: 'CALL', reason: `Strong CALL — ${reason}` };
  if (bearVotes === 3) return { signal: 'PUT',  reason: `Strong PUT — ${reason}` };
  if (bullVotes === 2 && bearVotes === 0) return { signal: 'CALL', reason: `CALL 2/3 — ${reason}` };
  if (bearVotes === 2 && bullVotes === 0) return { signal: 'PUT',  reason: `PUT 2/3 — ${reason}` };

  return { signal: 'WAIT', reason: `Mixed (Bull:${bullVotes} Bear:${bearVotes})` };
}

// ─── Risk management ──────────────────────────────────────────────
function checkLimits() {
  if (sessionPnl <= -CONFIG.STOP_LOSS) {
    killSession(`Stop-loss hit — P&L: $${sessionPnl.toFixed(2)}`);
    return false;
  }
  if (sessionPnl >= CONFIG.TAKE_PROFIT) {
    killSession(`Take-profit hit — P&L: +$${sessionPnl.toFixed(2)}`);
    return false;
  }
  if (tradesCount >= CONFIG.MAX_TRADES) {
    killSession(`Max trades (${CONFIG.MAX_TRADES}) reached`);
    return false;
  }
  return true;
}

function killSession(reason) {
  sessionKilled = true;
  log(`SESSION ENDED — ${reason}`, 'SYS');
  telegram(`🛑 <b>Session ended</b>\n${reason}\n\nWins: ${wins} | Losses: ${losses}\nP&L: $${sessionPnl.toFixed(2)}`);

  // Restart a fresh session after 1 hour
  log('Bot will restart a new session in 60 minutes...', 'SYS');
  setTimeout(() => {
    log('Starting new session...', 'SYS');
    wins = 0; losses = 0; sessionPnl = 0;
    tradesCount = 0; sessionKilled = false; lastSignal = 'WAIT';
    telegram('🔄 New trading session started');
  }, 60 * 60 * 1000);
}

// ─── Trade execution ──────────────────────────────────────────────
function placeTrade(side) {
  if (tradeLocked)   { log('Trade locked — waiting for open contract to settle', 'WARN'); return; }
  if (sessionKilled) { log('Session ended — skipping trade', 'WARN'); return; }
  if (!checkLimits()) return;

  if (CONFIG.MARKET_FILTER) {
    const level = getMarketLevel();
    if (level === 'low') {
      log(`Market hours filter — low volume, skipping ${side}`, 'SYS');
      return;
    }
  }

  tradeLocked = true;
  openSide    = side;
  openStake   = CONFIG.STAKE;
  tradesCount++;

  log(`Placing ${side} | $${CONFIG.STAKE} | ${CONFIG.DURATION}${CONFIG.DURATION_UNIT} | ${CONFIG.SYMBOL}`, 'TRADE');
  telegram(`📊 <b>${side}</b> placed\nPair: ${CONFIG.SYMBOL}\nStake: $${CONFIG.STAKE}\nDuration: ${CONFIG.DURATION}${CONFIG.DURATION_UNIT}`);

  ws.send(JSON.stringify({
    buy: 1,
    price: CONFIG.STAKE,
    parameters: {
      amount:        CONFIG.STAKE,
      basis:         'stake',
      contract_type: side === 'CALL' ? 'CALL' : 'PUT',
      currency:      'USD',
      duration:      CONFIG.DURATION,
      duration_unit: CONFIG.DURATION_UNIT,
      symbol:        CONFIG.SYMBOL
    }
  }));
}

function handleBuy(data) {
  if (data.error) {
    log(`Buy error: ${data.error.message}`, 'ERR');
    tradeLocked = false;
    return;
  }
  openContractId = data.buy.contract_id;
  log(`Contract open — ID ${openContractId}`, 'OK');
  ws.send(JSON.stringify({ proposal_open_contract: 1, contract_id: openContractId, subscribe: 1 }));
}

function handleContractUpdate(data) {
  const c = data.proposal_open_contract;
  if (!c || c.contract_id !== openContractId) return;
  if (!c.is_sold && c.is_open) return;

  const profit = parseFloat(c.profit || 0);
  const won    = profit > 0;

  if (won) { wins++; sessionPnl += profit; }
  else     { losses++; sessionPnl += profit; }

  const total   = wins + losses;
  const winRate = total ? ((wins / total) * 100).toFixed(0) : 0;

  log(
    won
      ? `WIN  +$${profit.toFixed(2)} | ${openSide} | P&L: $${sessionPnl.toFixed(2)} | WR: ${winRate}%`
      : `LOSS  $${profit.toFixed(2)} | ${openSide} | P&L: $${sessionPnl.toFixed(2)} | WR: ${winRate}%`,
    won ? 'WIN' : 'LOSS'
  );

  telegram(
    won
      ? `✅ <b>WIN +$${profit.toFixed(2)}</b>\nSession P&L: $${sessionPnl.toFixed(2)}\nWin rate: ${winRate}% (${wins}W/${losses}L)`
      : `❌ <b>LOSS $${profit.toFixed(2)}</b>\nSession P&L: $${sessionPnl.toFixed(2)}\nWin rate: ${winRate}% (${wins}W/${losses}L)`
  );

  tradeLocked    = false;
  openContractId = null;
  checkLimits();
}

// ─── Tick processor ───────────────────────────────────────────────
function onTick(quote) {
  prices.push(+quote);
  if (prices.length > 500) prices.shift();
  tickCount++;

  if (tickCount % 100 === 0) {
    log(`${tickCount} ticks | Price: ${(+quote).toFixed(5)} | Trades: ${tradesCount} | P&L: $${sessionPnl.toFixed(2)}`);
  }

  if (prices.length < 50) return; // not enough data yet

  const { signal, reason } = getConfluence();

  if (signal !== 'WAIT' && signal !== lastSignal) {
    log(`Signal: ${signal} — ${reason}`, 'SIG');

    if (!tradeLocked && !sessionKilled) {
      placeTrade(signal);
    }
  }

  lastSignal = signal;
}

// ─── WebSocket connection ─────────────────────────────────────────
function connect() {
  const url = `wss://ws.binaryws.com/websockets/v3?app_id=${CONFIG.APP_ID}`;
  log(`Connecting to ${url}`);

  ws = new WebSocket(url);

  ws.on('open', () => {
    log('Socket open — authorizing...', 'OK');
    ws.send(JSON.stringify({ authorize: CONFIG.TOKEN }));
  });

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch (e) { return; }

    if (data.msg_type === 'authorize') {
      if (data.error) {
        log(`Auth failed: ${data.error.message}`, 'ERR');
        process.exit(1);
      }
      const acc = data.authorize;
      log(`Authorized — ${acc.loginid} | ${acc.currency} ${parseFloat(acc.balance).toFixed(2)}`, 'OK');
      telegram(`🤖 <b>Deriv Bot started</b>\nAccount: ${acc.loginid}\nBalance: ${acc.currency} ${parseFloat(acc.balance).toFixed(2)}\nPair: ${CONFIG.SYMBOL}\nStake: $${CONFIG.STAKE} | SL: $${CONFIG.STOP_LOSS} | TP: $${CONFIG.TAKE_PROFIT}`);

      ws.send(JSON.stringify({ ticks: CONFIG.SYMBOL, subscribe: 1 }));
      log(`Subscribed to ${CONFIG.SYMBOL} — warming up (need 50 ticks)...`, 'OK');

      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 }));
      }, 25000);
    }

    if (data.msg_type === 'tick' && data.tick) {
      subId = data.tick.id;
      onTick(data.tick.quote);
    }

    if (data.msg_type === 'buy')                    handleBuy(data);
    if (data.msg_type === 'proposal_open_contract') handleContractUpdate(data);

    if (data.error && !['authorize','buy'].includes(data.msg_type)) {
      log(`WS Error [${data.msg_type}]: ${data.error.message}`, 'ERR');
    }
  });

  ws.on('error', (e) => {
    log(`WebSocket error: ${e.message}`, 'ERR');
  });

  ws.on('close', (code) => {
    clearInterval(pingTimer);
    log(`Connection closed (${code}) — reconnecting in 10s...`, 'WARN');
    reconnectTimer = setTimeout(connect, 10000);
  });
}

// ─── Start ────────────────────────────────────────────────────────
log('='.repeat(55));
log('  Deriv Serious Bot — Server Edition');
log('='.repeat(55));
log(`Symbol:       ${CONFIG.SYMBOL}`);
log(`Stake:        $${CONFIG.STAKE}`);
log(`Duration:     ${CONFIG.DURATION}${CONFIG.DURATION_UNIT}`);
log(`Stop-loss:    $${CONFIG.STOP_LOSS}`);
log(`Take-profit:  $${CONFIG.TAKE_PROFIT}`);
log(`Max trades:   ${CONFIG.MAX_TRADES}`);
log(`Market filter: ${CONFIG.MARKET_FILTER ? 'ON' : 'OFF'}`);
log(`Telegram:     ${CONFIG.TG_TOKEN ? 'configured' : 'not configured'}`);
log('='.repeat(55));

connect();

// Graceful shutdown
process.on('SIGINT',  () => { log('Shutting down...'); ws && ws.close(); process.exit(0); });
process.on('SIGTERM', () => { log('Shutting down...'); ws && ws.close(); process.exit(0); });
