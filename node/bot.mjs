// Halcyon Event Desk — Live Prediction Market Bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Features:
//   - Reads open prediction instruments directly from GET /v1/instruments?asset_class=prediction&resolution_status=open
//   - Maps all symbols to Polymarket Gamma metadata & batch CLOB order books (no API key needed)
//   - Fetches causal 7-day hourly price histories from GET /v1/assets/prediction/{slug}/prices?window=7d (cached)
//   - Fetches live BTC-USD spot & realized hourly volatility from Kraken OHLC (Coinbase fallback)
//   - Executes pure maker-only limit orders (0.00 fee) strictly tagged mf1.<commit8>.<n>
//   - Persists monotonic order counter, daily high-water mark, and fill telemetry atomically in state JSON
//   - Handles 422 volume_cap cleanly via details.max_qty retry; skips market_disputed; never cancels mf1: bind order
//   - Supports --once (single live evaluation cycle + exit) and --live (persistent daemon loop)
//
// Environment variables (never commit keys):
//   PREDICTED_API_URL or CT_API_URL   Default https://api.predicted.gg
//   CT_API_KEY                        API key for bound predicted.gg agent
//   RACE_COMMIT8                      First 8 lowercase hex chars of submitted commit SHA
//   STATE_FILE                        Persistent JSON state path (default ./state.json)
//   POLL_INTERVAL_SEC                 Loop interval in seconds (default 30)
//   ONCE                              Set "1" or pass --once to run a single cycle and exit

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ASSET_CLASS,
  DEFAULT_CONFIG,
  buildPlan,
  computeFavoriteHistoryStats,
  contractSymbol,
  floorQty,
  formatPrice,
  realizedAnnVol,
} from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const INSTRUMENTS_REFRESH_MS = 10 * 60_000;
const GAMMA_REFRESH_MS = 5 * 60_000;
const HIST_REFRESH_MS = 20 * 60_000;
const BTC_VOL_REFRESH_MS = 2 * 60_000;
const MAX_GAMMA_MARKETS = 1500;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function asList(v) {
  if (Array.isArray(v)) return v;
  try {
    return JSON.parse(v || '[]');
  } catch {
    return [];
  }
}

function loadState(path) {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return {
        seq: Number.isFinite(parsed.seq) ? parsed.seq : Math.floor(Date.now() / 1000),
        utcDay: parsed.utcDay ?? '',
        dayHighEquity: Number(parsed.dayHighEquity ?? 0),
        ordersPlaced: Number(parsed.ordersPlaced ?? 0),
        ordersAccepted: Number(parsed.ordersAccepted ?? 0),
        ordersRefused: Number(parsed.ordersRefused ?? 0),
        ordersCancelled: Number(parsed.ordersCancelled ?? 0),
        cycles: Number(parsed.cycles ?? 0),
        lastCycleAt: parsed.lastCycleAt ?? null,
        avgEntries: parsed.avgEntries ?? {},
      };
    } catch {
      // Fall back to fresh state anchored to clock so client_order_id never collides.
    }
  }
  return {
    seq: Math.floor(Date.now() / 1000),
    utcDay: '',
    dayHighEquity: 0,
    ordersPlaced: 0,
    ordersAccepted: 0,
    ordersRefused: 0,
    ordersCancelled: 0,
    cycles: 0,
    lastCycleAt: null,
    avgEntries: {},
  };
}

function saveState(path, st) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

async function apiRequest(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(25_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, text, json };
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const r = await apiRequest(baseUrl, apiKey, path, init);
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status} ${path}: ${r.text.slice(0, 320)}`);
    err.status = r.status;
    err.body = r.json;
    throw err;
  }
  return r.json;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'halcyon-event-desk/1.0', ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

async function refreshInstruments(runtime) {
  if (Date.now() < runtime.nextInstrumentsAt && runtime.instruments.size > 0) return;
  const map = new Map();
  let cursor = '';
  for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
    const q = `/v1/instruments?asset_class=${ASSET_CLASS}&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await apiJson(runtime.baseUrl, runtime.apiKey, q);
    for (const item of page.items ?? []) {
      if (item.tradable && !item.close_only && item.venue === 'POLYMARKET') {
        map.set(item.symbol, item);
      }
    }
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  if (map.size > 0) {
    runtime.instruments = map;
    runtime.nextInstrumentsAt = Date.now() + INSTRUMENTS_REFRESH_MS;
  }
}

async function refreshGammaMeta(runtime) {
  if (Date.now() < runtime.nextGammaAt && runtime.metaBySymbol.size > 0) return;
  const wanted = runtime.instruments;
  const nextMeta = new Map();
  for (let offset = 0; offset < MAX_GAMMA_MARKETS && nextMeta.size < wanted.size; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const rows = await fetchJson(url);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const m of rows) {
      const slug = m.slug;
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const sym = contractSymbol(slug, side, tokens[i]);
        if (wanted.has(sym)) {
          const inst = wanted.get(sym);
          nextMeta.set(sym, {
            symbol: sym,
            token: String(tokens[i]),
            slug,
            side,
            question: m.question || inst.name || slug,
            eventId: inst.event_id || '',
            priceIncrement: Number(inst.price_increment) > 0 ? Number(inst.price_increment) : 0.001,
            minQty: Number(inst.min_qty) > 0 ? Number(inst.min_qty) : 5,
            endMs: m.endDate ? Date.parse(m.endDate) : 0,
            volume24h: Number(m.volume24hr) || 0,
            dayChange: Number(m.oneDayPriceChange) || 0,
          });
        }
      }
    }
    if (rows.length < 100) break;
  }
  if (nextMeta.size > 0) {
    runtime.metaBySymbol = nextMeta;
    runtime.nextGammaAt = Date.now() + GAMMA_REFRESH_MS;
  }
}

async function fetchClobBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => [Number(l.price), Number(l.size)]).filter(([p, s]) => Number.isFinite(p) && p > 0 && s > 0);
      const asks = (doc.asks ?? []).map((l) => [Number(l.price), Number(l.size)]).filter(([p, s]) => Number.isFinite(p) && p > 0 && s > 0);
      if (bids.length === 0 || asks.length === 0) continue;
      let bb = bids[0];
      for (const l of bids) if (l[0] > bb[0]) bb = l;
      let ba = asks[0];
      for (const l of asks) if (l[0] < ba[0]) ba = l;
      if (ba[0] <= bb[0]) continue;
      books.set(String(doc.asset_id), {
        bid: bb[0],
        bidSz: bb[1],
        ask: ba[0],
        askSz: ba[1],
        mid: (bb[0] + ba[0]) / 2,
        spread: ba[0] - bb[0],
      });
    }
  }
  return books;
}

async function refreshHistories(runtime, slugs) {
  if (Date.now() < runtime.nextHistAt && runtime.histBySlug.size > 0) return;
  const targets = [...new Set(slugs)];
  // Batch in small groups to stay polite on api.predicted.gg
  for (let i = 0; i < targets.length; i += 6) {
    const group = targets.slice(i, i + 6);
    await Promise.all(
      group.map(async (slug) => {
        try {
          const doc = await apiJson(runtime.baseUrl, '', `/v1/assets/prediction/${encodeURIComponent(slug)}/prices?window=7d`);
          const yesPrices = (doc.points ?? []).map((p) => Number(p.price)).filter((n) => Number.isFinite(n));
          if (yesPrices.length > 0) runtime.histBySlug.set(slug, yesPrices);
        } catch {
          // Keep previous cached history if transiently unavailable.
        }
      }),
    );
  }
  runtime.nextHistAt = Date.now() + HIST_REFRESH_MS;
}

async function refreshBtcSpotVol(runtime) {
  if (Date.now() < runtime.nextBtcAt && runtime.btc.spot > 0) return;
  try {
    const ohlc = await fetchJson('https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=60');
    const bars = ohlc?.result?.XXBTZUSD ?? ohlc?.result?.XBTUSD ?? [];
    const closes = bars.map((b) => Number(b[4])).filter((n) => Number.isFinite(n) && n > 0);
    if (closes.length >= 24) {
      runtime.btc = {
        spot: closes[closes.length - 1],
        vol7d: realizedAnnVol(closes, 168) ?? 0.55,
        vol30d: realizedAnnVol(closes, 720) ?? 0.70,
        source: 'kraken',
      };
      runtime.nextBtcAt = Date.now() + BTC_VOL_REFRESH_MS;
      return;
    }
  } catch {
    // Fall back to Coinbase spot ticker
  }
  try {
    const tk = await fetchJson('https://api.exchange.coinbase.com/products/BTC-USD/ticker');
    const spot = Number(tk?.price);
    if (Number.isFinite(spot) && spot > 0) {
      runtime.btc = { spot, vol7d: runtime.btc.vol7d || 0.60, vol30d: runtime.btc.vol30d || 0.75, source: 'coinbase' };
      runtime.nextBtcAt = Date.now() + BTC_VOL_REFRESH_MS;
    }
  } catch {
    // Keep last known BTC snapshot
  }
}

async function fetchOpenOrders(baseUrl, apiKey) {
  const out = [];
  let cursor = '';
  for (let i = 0; i < 4; i += 1) {
    const q = `/v1/orders?limit=200${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`;
    const page = await apiJson(baseUrl, apiKey, q);
    for (const o of page.items ?? []) {
      if (o.status === 'accepted' || o.status === 'partially_filled') {
        const qty = Number(o.qty ?? 0);
        const filled = Number(o.filled_qty ?? 0);
        out.push({
          id: o.id,
          symbol: o.symbol,
          assetClass: o.asset_class,
          side: o.side,
          limitPrice: Number(o.limit_price ?? 0),
          qty,
          remainingQty: Math.max(0, qty - filled),
          clientOrderId: o.client_order_id ?? '',
        });
      }
    }
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out;
}

function makeClientOrderId(commit8, persisted) {
  persisted.seq += 1;
  return `mf1.${commit8}.${persisted.seq}`;
}

async function placeOrder(runtime, action) {
  const minQty = runtime.metaBySymbol.get(action.symbol)?.minQty ?? DEFAULT_CONFIG.minQty;
  let qty = floorQty(action.qty);
  if (qty < minQty && action.kind === 'buy') return false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const clientOrderId = makeClientOrderId(runtime.commit8, runtime.persisted);
    const body = {
      client_order_id: clientOrderId,
      symbol: action.symbol,
      asset_class: ASSET_CLASS,
      side: action.kind,
      type: action.type,
      qty: qty.toFixed(2),
      time_in_force: 'gtc',
    };
    if (action.type === 'limit' && action.limitPrice !== null) {
      body.limit_price = formatPrice(action.limitPrice, action.tick);
    }

    runtime.persisted.ordersPlaced += 1;
    const res = await apiRequest(runtime.baseUrl, runtime.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (res.ok) {
      runtime.persisted.ordersAccepted += 1;
      const ordId = res.json?.receipt?.order_id ?? res.json?.order?.id ?? '';
      const ordStatus = res.json?.order?.status ?? 'accepted';
      console.log(
        `[${new Date().toISOString()}] ${action.sleeve} ${action.kind.toUpperCase()} ${action.type} qty=${body.qty}` +
          `${body.limit_price ? ` @ ${body.limit_price}` : ''} ${action.symbol} cid=${clientOrderId} id=${ordId} status=${ordStatus} | ${action.reason}`,
      );
      return true;
    }

    const code = res.json?.code ?? '';
    const reason = res.json?.details?.reason ?? '';
    // Automatic single resize retry on volume_cap using venue-supplied details.max_qty.
    if (res.status === 422 && code === 'order_refused' && reason === 'volume_cap' && attempt === 0) {
      const maxQty = floorQty(Number(res.json?.details?.max_qty ?? 0));
      if (maxQty >= minQty && maxQty < qty) {
        qty = maxQty;
        console.log(`[${new Date().toISOString()}] volume_cap resize ${action.symbol} -> qty=${qty.toFixed(2)}`);
        continue;
      }
    }
    runtime.persisted.ordersRefused += 1;
    console.warn(`[${new Date().toISOString()}] refused ${action.symbol} (${res.status} ${code}/${reason}): ${res.text.slice(0, 220)}`);
    return false;
  }
  return false;
}

async function runCycle(runtime, maxOrdersPerCycle = 20) {
  await Promise.all([refreshInstruments(runtime), refreshBtcSpotVol(runtime)]);
  await refreshGammaMeta(runtime);

  const [account, posList, openOrders] = await Promise.all([
    apiJson(runtime.baseUrl, runtime.apiKey, '/v1/account'),
    apiJson(runtime.baseUrl, runtime.apiKey, '/v1/positions'),
    fetchOpenOrders(runtime.baseUrl, runtime.apiKey),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? equity);
  if (!(equity > 0)) throw new Error(`Invalid equity: ${equity}`);

  // Update UTC daily drawdown brake.
  const utcDay = new Date().toISOString().slice(0, 10);
  if (runtime.persisted.utcDay !== utcDay) {
    runtime.persisted.utcDay = utcDay;
    runtime.persisted.dayHighEquity = equity;
  } else if (equity > runtime.persisted.dayHighEquity) {
    runtime.persisted.dayHighEquity = equity;
  }
  const dailyDrawdownFrac = runtime.persisted.dayHighEquity > 0
    ? Math.max(0, (runtime.persisted.dayHighEquity - equity) / runtime.persisted.dayHighEquity)
    : 0;

  const positions = new Map();
  for (const p of posList.items ?? []) {
    if (p.asset_class !== ASSET_CLASS && p.symbol === 'BTC-USD') continue; // ignore resting unfilled bind order
    const qty = Number(p.qty ?? 0);
    if (!(qty > 0)) continue;
    const avgEntry = Number(p.avg_entry_price ?? p.avg_price ?? runtime.persisted.avgEntries[p.symbol] ?? 0);
    if (avgEntry > 0) runtime.persisted.avgEntries[p.symbol] = avgEntry;
    positions.set(String(p.symbol), { qty, avgEntry });
  }

  // Group metadata by slug and fetch live CLOB books in one batch.
  const bySlug = new Map();
  const shortSlugs = [];
  const deadlineCutoff = DEFAULT_CONFIG.raceEndMs - DEFAULT_CONFIG.deadlineBufferMs;
  for (const meta of runtime.metaBySymbol.values()) {
    if (!bySlug.has(meta.slug)) bySlug.set(meta.slug, {});
    bySlug.get(meta.slug)[meta.side] = meta;
    if (meta.endMs > 0 && meta.endMs <= deadlineCutoff && !shortSlugs.includes(meta.slug)) {
      shortSlugs.push(meta.slug);
    }
  }
  await refreshHistories(runtime, shortSlugs);

  const tokens = [...runtime.metaBySymbol.values()].filter((m) => shortSlugs.includes(m.slug)).map((m) => m.token);
  const books = await fetchClobBooks(tokens);

  const markets = [];
  for (const slug of shortSlugs) {
    const pair = bySlug.get(slug);
    if (!pair?.YES || !pair?.NO) continue;
    const bY = books.get(pair.YES.token);
    const bN = books.get(pair.NO.token);
    if (!bY || !bN) continue;
    const yesHist = runtime.histBySlug.get(slug) ?? [];
    const ys = computeFavoriteHistoryStats(yesHist, 'YES');
    const ns = computeFavoriteHistoryStats(yesHist, 'NO');
    markets.push({
      slug,
      question: pair.YES.question,
      eventId: pair.YES.eventId,
      endMs: pair.YES.endMs,
      volume24h: pair.YES.volume24h,
      dayChange: pair.YES.dayChange,
      priceIncrement: pair.YES.priceIncrement,
      yes: {
        symbol: pair.YES.symbol,
        ...bY,
        histDd: ys.maxDd,
        histDd24h: ys.maxDd24h,
        histTrend: ys.trend,
        histCount: ys.count,
      },
      no: {
        symbol: pair.NO.symbol,
        ...bN,
        histDd: ns.maxDd,
        histDd24h: ns.maxDd24h,
        histTrend: ns.trend,
        histCount: ns.count,
      },
    });
  }

  const plan = buildPlan({
    nowMs: Date.now(),
    equity,
    cash,
    dailyDrawdownFrac,
    btcSpot: runtime.btc.spot,
    btcVol7d: runtime.btc.vol7d,
    btcVol30d: runtime.btc.vol30d,
    markets,
    positions,
    openOrders,
  });

  // 1) Execute cancellations first to free cash & prevent crossed/stale orders.
  for (const c of plan.cancels) {
    const res = await apiRequest(runtime.baseUrl, runtime.apiKey, `/v1/orders/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    if (res.ok) {
      runtime.persisted.ordersCancelled += 1;
      console.log(`[${new Date().toISOString()}] CANCEL ${c.symbol} id=${c.id} (${c.reason})`);
    }
  }

  // 2) Execute stop exits first, then maker entry orders.
  let sent = 0;
  for (const act of plan.actions) {
    if (sent >= maxOrdersPerCycle && act.sleeve !== 'STOP') break;
    await placeOrder(runtime, act);
    sent += 1;
    // Small pacing delay keeps API requests smooth.
    await new Promise((r) => setTimeout(r, 120));
  }

  runtime.persisted.cycles += 1;
  runtime.persisted.lastCycleAt = new Date().toISOString();
  saveState(runtime.statePath, runtime.persisted);

  console.log(
    `[${runtime.persisted.lastCycleAt}] cycle=${runtime.persisted.cycles} eq=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} ` +
      `pos=${positions.size} openOrd=${openOrders.length} shortMkts=${markets.length} btc=$${runtime.btc.spot.toFixed(0)} ` +
      `vol7d=${(runtime.btc.vol7d * 100).toFixed(1)}% ddDay=${(dailyDrawdownFrac * 100).toFixed(2)}% ` +
      `cancels=${plan.cancels.length} sent=${sent} acc=${runtime.persisted.ordersAccepted} ref=${runtime.persisted.ordersRefused}`,
  );
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const statePath = resolve(process.env.STATE_FILE?.trim() || './state.json');
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || '30'));
  const runOnce = args.has('--once') || process.env.ONCE === '1';

  const runtime = {
    baseUrl,
    apiKey,
    commit8,
    statePath,
    persisted: loadState(statePath),
    instruments: new Map(),
    metaBySymbol: new Map(),
    histBySlug: new Map(),
    btc: { spot: 0, vol7d: 0.55, vol30d: 0.70, source: 'none' },
    nextInstrumentsAt: 0,
    nextGammaAt: 0,
    nextHistAt: 0,
    nextBtcAt: 0,
  };

  console.log(`Starting Halcyon Event Desk (commit8=${commit8}, mode=${runOnce ? 'once' : 'live'}, poll=${pollSec}s, state=${statePath})`);
  while (true) {
    try {
      await runCycle(runtime, runOnce ? 18 : 20);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
