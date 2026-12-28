// Steady Sharpe Desk — live crypto perps bot for predicted-perps-week-01.
//
// Runs on the entrant's own machine during the race window, tagging every
// order with client_order_id "mf1.<commit8>.<n>" for repo-to-tape attribution.
// Node 22+, standard library only.
//
// Scoring is annualized MPPM at gamma=10 over daily splits: variance is
// penalised steeply and one liquidation scores the -100 floor. So this bot
// trades small, diversified and boring on purpose:
//   * three liquid perps (BTC/ETH/SOL on Hyperliquid), long/short/flat;
//   * trend signal from hourly candles (EMA gap + 72h return agreement),
//     with a dead-band so chop does not churn fees and funding;
//   * volatility-targeted sizing, per-symbol and gross caps near 1x equity,
//     every single order at most 20% of equity (rule allows 25%);
//   * per-symbol adverse-move stop and a global drawdown guard that halves
//     exposure, then flattens, well before margin is ever a question.
//
// Prices come from Hyperliquid's public API (no key): hourly candleSnapshot
// for the signal, allMids for the current price. predicted.gg itself sends
// no market prices; account, positions and orders use its API.
//
// Environment:
//   CT_API_KEY          (required) API key for the bound predicted.gg agent
//   RACE_COMMIT8        (required) first 8 hex chars of the submitted commit
//   PREDICTED_API_URL   API base URL (default https://api.predicted.gg)
//   ONCE=1              run one cycle and exit (cron-friendly; default loops)
//   POLL_INTERVAL_SEC   loop cadence when not ONCE (default 900)
//   STATE_FILE          state JSON path (default ./bot-state.json by this file)
//   TRADE_SYMBOLS       comma-separated <BASE>-PERP.HYPERLIQUID list override

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info';

// --- strategy constants (fractions of equity unless noted) -----------------
const PER_SYMBOL_CAP = 0.35; // max |notional| per symbol
const GROSS_CAP = 1.1; // max sum of |notional| across symbols (~1x leverage)
const ORDER_CAP = 0.2; // max opening/adding order (rule: 25% of equity)
const DEAD_BAND = 0.003; // EMA gap below 0.3% counts as no trend
const FULL_CONVICTION_GAP = 0.02; // EMA gap of 2% earns full size
const VOL_REFERENCE = 0.02; // 2% daily vol -> base size below
const BASE_FRAC = 0.3; // per-symbol size at reference vol, full conviction
const STOP_MOVE = 0.04; // flatten a symbol 4% adverse from entry
const STOP_COOLDOWN_MS = 2 * 3600e3; // sit out 2h after a stop
const DD_HALVE = 0.92; // equity below 92% of peak -> half exposure
const DD_FLAT = 0.88; // equity below 88% of peak -> flat + cooldown
const DD_COOLDOWN_MS = 12 * 3600e3;

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// --- HTTP helpers ------------------------------------------------------------

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function hyperliquid(body) {
  const res = await fetch(HYPERLIQUID_INFO, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

const coinOf = (symbol) => symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1] ?? null;

/** Current mids for every symbol, one call. Returns Map symbol -> price. */
async function fetchMids(symbols) {
  const mids = await hyperliquid({ type: 'allMids' });
  const out = new Map();
  for (const symbol of symbols) {
    const mid = Number(mids[coinOf(symbol)]);
    if (Number.isFinite(mid) && mid > 0) out.set(symbol, mid);
  }
  return out;
}

/** Last `hours` hourly closes for one symbol, oldest first. */
async function fetchHourlyCloses(symbol, hours = 120) {
  const now = Date.now();
  const rows = await hyperliquid({
    type: 'candleSnapshot',
    req: { coin: coinOf(symbol), interval: '1h', startTime: now - hours * 3600e3, endTime: now },
  });
  if (!Array.isArray(rows)) throw new Error(`unexpected candle payload for ${symbol}`);
  return rows
    .map((r) => Number(r.c))
    .filter((c) => Number.isFinite(c) && c > 0);
}

// --- persistent state --------------------------------------------------------
// Order counter (never reuse a client_order_id), peak equity for the
// drawdown guard, per-symbol entry price for stops, and cooldown deadlines.

function loadState(path) {
  const fresh = {
    // Start at the clock so even a lost state file cannot reuse an order id.
    counter: Math.floor(Date.now() / 1000),
    peakEquity: 0,
    entries: {}, // symbol -> { price, side }
    stopCooldownUntil: {}, // symbol -> epoch ms
    flatCooldownUntil: 0,
  };
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    return {
      ...fresh,
      ...saved,
      counter: Math.max(fresh.counter, Number(saved.counter) || 0),
      entries: saved.entries ?? {},
      stopCooldownUntil: saved.stopCooldownUntil ?? {},
    };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`warning: could not save state to ${path}: ${err.message}`);
  }
}

// --- signal and sizing -------------------------------------------------------

function ema(values, period) {
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) acc = values[i] * k + acc * (1 - k);
  return acc;
}

/** Realised daily volatility from hourly log returns over the last 72 bars. */
function dailyVol(closes) {
  const tail = closes.slice(-73);
  if (tail.length < 25) return null;
  const rets = [];
  for (let i = 1; i < tail.length; i += 1) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}

/**
 * Target notional fraction of equity for one symbol (signed).
 * Trend direction from the EMA12/EMA48 gap on hourly closes, checked against
 * the 72h return; size scales with gap conviction and inverse volatility.
 */
function targetFraction(closes) {
  if (closes.length < 72) return { frac: 0, why: `only ${closes.length} hourly closes` };
  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const gap = (fast - slow) / slow;
  if (Math.abs(gap) < DEAD_BAND) return { frac: 0, why: `gap ${(gap * 100).toFixed(2)}% in dead-band` };

  const ret72 = closes[closes.length - 1] / closes[closes.length - 72] - 1;
  let conviction = Math.min(1, Math.max(0.25, Math.abs(gap) / FULL_CONVICTION_GAP));
  // A strong 72h move against the EMA gap means the trend may be exhausting:
  // keep the direction but halve the size rather than chase or fade it.
  if (Math.sign(ret72) !== Math.sign(gap) && Math.abs(ret72) > 0.02) conviction *= 0.5;

  const vol = dailyVol(closes) ?? VOL_REFERENCE;
  const volScaled = BASE_FRAC * (VOL_REFERENCE / Math.max(vol, 0.005));
  const frac = Math.sign(gap) * Math.min(PER_SYMBOL_CAP, volScaled) * conviction;
  return {
    frac,
    why: `gap ${(gap * 100).toFixed(2)}% ret72 ${(ret72 * 100).toFixed(1)}% vol ${(vol * 100).toFixed(1)}%/d`,
  };
}

/** Scale a symbol->fraction map down so gross exposure respects the cap. */
function applyGrossCap(fracs) {
  const gross = [...fracs.values()].reduce((a, f) => a + Math.abs(f), 0);
  if (gross <= GROSS_CAP || gross === 0) return fracs;
  const scale = GROSS_CAP / gross;
  return new Map([...fracs].map(([s, f]) => [s, f * scale]));
}

// --- order planning and execution --------------------------------------------

/** Quantity floored to 6 decimals, as the decimal string an order takes. */
const QTY_STEP = { 'SOL-PERP.HYPERLIQUID': 0.01 }; // venue steps: SOL 0.01, ETH 0.0001
function floorQty(qty, symbol) {
  const step = QTY_STEP[symbol] ?? 0.0001;
  const decimals = Math.round(-Math.log10(step));
  return (Math.floor(qty / step + 1e-9) * step).toFixed(decimals);
}

/**
 * Build at most one order moving `symbol` from its current signed notional
 * toward the target. Opening/adding is capped at ORDER_CAP of equity (any
 * remainder waits for the next cycle); a direction flip closes first and
 * opens the other side next cycle. Returns null when nothing is worth doing.
 */
function planOrder({ symbol, price, equity, currentQty, currentQtyText, targetFrac }) {
  const currentNotional = currentQty * price;
  const targetNotional = targetFrac * equity;
  const threshold = Math.max(equity * 0.015, 5);
  const flipping =
    currentNotional !== 0 && targetNotional !== 0 && Math.sign(currentNotional) !== Math.sign(targetNotional);
  const goalNotional = flipping ? 0 : targetNotional;
  const delta = goalNotional - currentNotional;
  if (Math.abs(delta) < threshold) return null;

  const opening = Math.abs(goalNotional) > Math.abs(currentNotional);
  const orderNotional = opening
    ? Math.sign(delta) * Math.min(Math.abs(delta), ORDER_CAP * equity)
    : delta;
  if (Math.abs(orderNotional) < 5) return null; // dust: fees would eat it

  const side = orderNotional > 0 ? 'buy' : 'sell';
  const order = { symbol, asset_class: ASSET_CLASS, side, type: 'market', time_in_force: TIME_IN_FORCE };
  const closingFully = goalNotional === 0 && Math.abs(delta) >= Math.abs(currentNotional) - 1e-9;
  if (closingFully && currentQtyText && Number(currentQtyText) !== 0) {
    // Exact held quantity (absolute), so no dust position is left behind.
    order.qty = String(Math.abs(Number(currentQtyText)));
  } else if (side === 'buy' && opening) {
    order.notional = Math.abs(orderNotional).toFixed(2);
  } else {
    order.qty = floorQty(Math.abs(orderNotional) / price, symbol);
    if (!(Number(order.qty) > 0)) return null;
  }
  return { order, orderNotional, flipping };
}

async function sendOrder(cfg, state, planned) {
  state.counter += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.counter}`;
  const body = { client_order_id: clientOrderId, ...planned.order };
  // Persist the counter before sending: a crash must never reuse the id.
  saveState(cfg.statePath, state);
  const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const status = accepted.order?.status ?? 'accepted';
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  const size = body.notional ? `$${body.notional}` : `${body.qty} units`;
  log(`order ${body.side} ${size} ${body.symbol} id=${clientOrderId} order=${orderId} status=${status}`);
  return { clientOrderId, status };
}

// --- one trading cycle ---------------------------------------------------------

async function cycle(cfg, state) {
  // 1. Market data first, so a cycle still reports prices if the account
  //    read fails, and no order is ever sized off a stale guess.
  let mids = new Map();
  try {
    mids = await fetchMids(cfg.symbols);
  } catch (err) {
    log(`allMids failed (${err.message}); falling back to last candle close`);
  }
  const market = new Map(); // symbol -> { price, frac, why }
  for (const symbol of cfg.symbols) {
    try {
      const closes = await fetchHourlyCloses(symbol);
      const price = mids.get(symbol) ?? closes[closes.length - 1];
      if (!(price > 0)) throw new Error('no usable price');
      market.set(symbol, { price, ...targetFraction(closes) });
    } catch (err) {
      log(`${symbol} market data failed, holding this cycle: ${err.message}`);
    }
  }
  if (market.size === 0) {
    log('no market data for any symbol; cycle skipped');
    return;
  }
  log(
    'market ' +
      [...market]
        .map(([s, m]) => `${s.split('-')[0]} px=${m.price} rawTgt=${(m.frac * 100).toFixed(1)}% (${m.why})`)
        .join(' | '),
  );

  // 2. Account and positions.
  const [account, posList] = await Promise.all([
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`account equity unavailable or non-positive (${account.equity})`);
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
    ]),
  );

  // 3. Drawdown guard against the persisted peak.
  state.peakEquity = Math.max(state.peakEquity, equity);
  const ddRatio = equity / state.peakEquity;
  let exposureScale = 1;
  if (ddRatio < DD_FLAT) {
    state.flatCooldownUntil = Date.now() + DD_COOLDOWN_MS;
    exposureScale = 0;
    log(`drawdown guard: equity ${equity.toFixed(2)} is ${(ddRatio * 100).toFixed(1)}% of peak; going flat`);
  } else if (Date.now() < state.flatCooldownUntil && ddRatio < 0.9) {
    exposureScale = 0;
    log('drawdown cooldown active; staying flat');
  } else if (ddRatio < DD_HALVE) {
    exposureScale = 0.5;
    log(`drawdown guard: equity ${(ddRatio * 100).toFixed(1)}% of peak; halving exposure`);
  }

  // 4. Per-symbol targets, with stops and stop-cooldowns applied.
  let fracs = new Map();
  for (const [symbol, m] of market) {
    let frac = m.frac * exposureScale;
    const pos = positions.get(symbol);
    const entry = state.entries[symbol];
    if (pos && pos.qty !== 0 && entry && entry.price > 0) {
      const adverse = entry.side > 0 ? (entry.price - m.price) / entry.price : (m.price - entry.price) / entry.price;
      if (adverse > STOP_MOVE) {
        log(`${symbol} stop: ${(adverse * 100).toFixed(1)}% adverse from entry ${entry.price}; flattening`);
        frac = 0;
        state.stopCooldownUntil[symbol] = Date.now() + STOP_COOLDOWN_MS;
        delete state.entries[symbol];
      }
    }
    if (frac !== 0 && Date.now() < (state.stopCooldownUntil[symbol] ?? 0)) frac = 0;
    fracs.set(symbol, frac);
  }
  fracs = applyGrossCap(fracs);

  // 5. Trade the difference, one capped order per symbol.
  const summary = [];
  for (const [symbol, m] of market) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const targetFrac = fracs.get(symbol) ?? 0;
    summary.push(
      `${symbol.split('-')[0]} px=${m.price} cur=${(pos.qty * m.price).toFixed(0)} tgt=${(targetFrac * equity).toFixed(0)} (${m.why})`,
    );
    try {
      const planned = planOrder({
        symbol,
        price: m.price,
        equity,
        currentQty: pos.qty,
        currentQtyText: pos.qtyText,
        targetFrac,
      });
      if (!planned) continue;
      await sendOrder(cfg, state, planned);
      // Track an approximate entry for the stop: fresh opens record the
      // price; adds blend it; a full close clears it.
      const newNotional = pos.qty * m.price + planned.orderNotional;
      if (Math.abs(newNotional) < 5) {
        delete state.entries[symbol];
      } else if (!state.entries[symbol] || Math.sign(newNotional) !== state.entries[symbol].side) {
        state.entries[symbol] = { price: m.price, side: Math.sign(newNotional) };
      } else if (Math.abs(newNotional) > Math.abs(pos.qty * m.price)) {
        const old = state.entries[symbol];
        const wOld = Math.abs(pos.qty * m.price);
        const wNew = Math.abs(planned.orderNotional);
        old.price = (old.price * wOld + m.price * wNew) / (wOld + wNew);
      }
    } catch (err) {
      log(`${symbol} order failed, continuing: ${err.message}`);
    }
  }
  log(`cycle equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} scale=${exposureScale} | ${summary.join(' | ')}`);
  saveState(cfg.statePath, state);
}

// --- entrypoint ----------------------------------------------------------------

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    symbols: (process.env.TRADE_SYMBOLS ?? 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => coinOf(s)),
    statePath: process.env.STATE_FILE?.trim() || join(here, 'bot-state.json'),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900),
    runOnce: process.env.ONCE === '1',
  };
  if (cfg.symbols.length === 0) throw new Error('TRADE_SYMBOLS holds no <BASE>-PERP.HYPERLIQUID symbol');

  const state = loadState(cfg.statePath);
  log(
    `Steady Sharpe Desk starting: symbols=${cfg.symbols.join(',')} commit8=${commit8} ` +
      `once=${cfg.runOnce} state=${cfg.statePath}`,
  );
  for (;;) {
    try {
      await cycle(cfg, state);
    } catch (err) {
      // A failed cycle (auth, network, odd account data) never trades and
      // never crash-loops: log it plainly and wait for the next tick.
      log(`cycle error, no orders sent: ${err.message}`);
    }
    if (cfg.runOnce) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
