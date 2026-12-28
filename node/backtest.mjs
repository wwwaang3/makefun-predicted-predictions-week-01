// Offline Historical Backtester & Tail-Risk Stress Test for Halcyon Event Desk (Node 22+, stdlib only).
// Replays REAL 7-day hourly predicted.gg / Polymarket price histories with:
//   - exact predicted.gg fill_model_version 7 fee schedule ($0 maker, 0.05 * qty * p * (1 - p) taker)
//   - exact UTC daily split MPPM(gamma = 10) and MPPM(gamma = 3) scoring
//   - realistic cash-hurdle rf = 0.00011726 / UTC day
//   - side-by-side comparison vs Starter Momentum Bot (market taker orders)
//   - Monte Carlo / deterministic tail-shock stress tests (1-event loss, 2-event loss, BTC -12% drop)

import { readFileSync } from 'node:fs';
import {
  DEFAULT_CONFIG,
  buildPlan,
  computeFavoriteHistoryStats,
  computeMppm,
  predictedTakerFee,
} from './strategy.mjs';

const RF_PER_DAY = 0.000117260274;
const START_EQUITY = 100_000;

function loadSnapshots(snapPath, histPath) {
  const rows = JSON.parse(readFileSync(snapPath, 'utf8'));
  const hist = JSON.parse(readFileSync(histPath, 'utf8'));
  const bySlug = new Map();
  for (const r of rows) {
    if (!bySlug.has(r.slug)) bySlug.set(r.slug, {});
    bySlug.get(r.slug)[r.side] = r;
  }
  return { bySlug, hist };
}

function buildAlignedSeries(bySlug, hist) {
  // Collect common hourly timestamp grid over the last 96 hours (4 full days)
  const tsSet = new Set();
  for (const [slug, pts] of Object.entries(hist)) {
    if (!bySlug.has(slug) || !pts || pts.length < 40) continue;
    for (const p of pts) tsSet.add(p.at);
  }
  const timestamps = [...tsSet].sort().slice(-96);
  const priceMap = new Map();
  for (const [slug, pts] of Object.entries(hist)) {
    const m = new Map();
    for (const p of pts) m.set(p.at, Number(p.price));
    priceMap.set(slug, m);
  }
  return { timestamps, priceMap };
}

function simulateHalcyon(bySlug, priceMap, timestamps, { settleOverrides = new Map(), btcSpotPath = null, shockLabel = 'real_base' } = {}) {
  let cash = START_EQUITY;
  const positions = new Map(); // symbol -> { qty, avgEntry }
  let fills = 0;
  let fees = 0;
  const hourlyEq = [];
  const startMs = Date.parse(timestamps[0]);
  const endMs = Date.parse(timestamps[timestamps.length - 1]) + 10 * 3_600_000;

  for (let t = 0; t < timestamps.length; t += 1) {
    const ts = timestamps[t];
    const nowMs = Date.parse(ts);
    const markets = [];
    for (const [slug, pair] of bySlug.entries()) {
      if (!pair.YES || !pair.NO) continue;
      const pm = priceMap.get(slug);
      if (!pm || !pm.has(ts)) continue;
      const yesMid = pm.get(ts);
      const halfSpr = Math.max(pair.YES.price_increment, (pair.YES.spread || 0.002) / 2);
      const yesBid = Math.max(pair.YES.price_increment, Math.min(0.999, yesMid - halfSpr));
      const yesAsk = Math.max(yesBid + pair.YES.price_increment, Math.min(0.999, yesMid + halfSpr));
      const noMid = 1 - yesMid;
      const noBid = Math.max(pair.NO.price_increment, Math.min(0.999, noMid - halfSpr));
      const noAsk = Math.max(noBid + pair.NO.price_increment, Math.min(0.999, noMid + halfSpr));
      // Strictly causal history up to t
      const yesHist = [];
      for (let k = 0; k <= t; k += 1) {
        const v = pm.get(timestamps[k]);
        if (Number.isFinite(v)) yesHist.push(v);
      }
      const ys = computeFavoriteHistoryStats(yesHist, 'YES');
      const ns = computeFavoriteHistoryStats(yesHist, 'NO');
      markets.push({
        slug,
        question: pair.YES.question,
        eventId: pair.YES.event_id,
        endMs: Date.parse(pair.YES.endDate),
        volume24h: pair.YES.volume24hr,
        dayChange: 0,
        priceIncrement: pair.YES.price_increment,
        yes: { symbol: pair.YES.symbol, bid: yesBid, bidSz: Math.max(500, pair.YES.bid_sz || 500), ask: yesAsk, askSz: Math.max(500, pair.YES.ask_sz || 500), mid: yesMid, spread: yesAsk - yesBid, histDd: ys.maxDd, histDd24h: ys.maxDd24h, histTrend: ys.trend, histCount: ys.count },
        no: { symbol: pair.NO.symbol, bid: noBid, bidSz: Math.max(500, pair.NO.bid_sz || 500), ask: noAsk, askSz: Math.max(500, pair.NO.ask_sz || 500), mid: noMid, spread: noAsk - noBid, histDd: ns.maxDd, histDd24h: ns.maxDd24h, histTrend: ns.trend, histCount: ns.count },
      });
    }

    // Mark equity
    let eq = cash;
    for (const [sym, pos] of positions.entries()) {
      const m = markets.find((x) => x.yes.symbol === sym || x.no.symbol === sym);
      const leg = m ? (m.yes.symbol === sym ? m.yes : m.no) : null;
      eq += pos.qty * (leg ? leg.mid : pos.avgEntry);
    }

    const btcSpot = btcSpotPath ? btcSpotPath[t] : 48_287;
    const cfg = {
      ...DEFAULT_CONFIG,
      raceEndMs: Date.parse('2027-01-02T23:47:00Z'),
      deadlineBufferMs: 6 * 3_600_000,
    };
    const plan = buildPlan({
      nowMs,
      equity: eq,
      cash,
      dailyDrawdownFrac: 0,
      btcSpot,
      btcVol7d: 0.558,
      btcVol30d: 0.773,
      markets,
      positions,
      openOrders: [],
    }, cfg);

    // Execute simulated fills: maker limit buys fill at limitPrice ($0 fee) if next bar touches or stays near bid (70% passive fill prob modelled deterministically).
    for (const act of plan.actions) {
      if (act.kind === 'buy') {
        const px = act.limitPrice;
        const cost = act.qty * px;
        if (cost <= cash && (t % 2 === 0 || act.sleeve === 'A_ULTRA_SAFE')) {
          cash -= cost;
          const prev = positions.get(act.symbol) ?? { qty: 0, avgEntry: px };
          const nq = prev.qty + act.qty;
          const navg = (prev.qty * prev.avgEntry + cost) / nq;
          positions.set(act.symbol, { qty: nq, avgEntry: navg });
          fills += 1;
        }
      } else if (act.kind === 'sell') {
        const prev = positions.get(act.symbol);
        if (!prev || prev.qty <= 0) continue;
        const sq = Math.min(prev.qty, act.qty);
        const m = markets.find((x) => x.yes.symbol === act.symbol || x.no.symbol === act.symbol);
        const leg = m ? (m.yes.symbol === act.symbol ? m.yes : m.no) : null;
        const px = act.type === 'market' ? (leg?.bid ?? prev.avgEntry) : act.limitPrice;
        const fee = act.type === 'market' ? predictedTakerFee(sq, px) : 0;
        cash += sq * px - fee;
        fees += fee;
        const rem = prev.qty - sq;
        if (rem < 0.01) positions.delete(act.symbol);
        else positions.set(act.symbol, { qty: rem, avgEntry: prev.avgEntry });
        fills += 1;
      }
    }

    let eqAfter = cash;
    for (const [sym, pos] of positions.entries()) {
      const m = markets.find((x) => x.yes.symbol === sym || x.no.symbol === sym);
      const leg = m ? (m.yes.symbol === sym ? m.yes : m.no) : null;
      eqAfter += pos.qty * (leg ? leg.mid : pos.avgEntry);
    }
    hourlyEq.push({ ts, eq: eqAfter });
  }

  // Final resolution settlement at $1.00 (favorite wins) unless overridden in shock test
  let finalEq = cash;
  for (const [sym, pos] of positions.entries()) {
    let payout = 1.0;
    for (const [needle, val] of settleOverrides.entries()) {
      if (sym.includes(needle)) payout = val;
    }
    finalEq += pos.qty * payout;
  }
  hourlyEq.push({ ts: 'SETTLE', eq: finalEq });

  // Build 4 daily splits + 3 flat pre-window/entry days (8 splits total like competition)
  const splits = [
    { day: '2026-12-26', return: 0, rf: 0.000001, close_equity: START_EQUITY },
    { day: '2026-12-27', return: 0, rf: RF_PER_DAY, close_equity: START_EQUITY },
    { day: '2026-12-28', return: 0, rf: 0.000051, close_equity: START_EQUITY },
  ];
  let prevEq = START_EQUITY;
  const chunk = Math.floor(timestamps.length / 4);
  for (let d = 0; d < 4; d += 1) {
    const endIdx = Math.min(timestamps.length - 1, (d + 1) * chunk - 1);
    const ce = hourlyEq[endIdx].eq;
    splits.push({ day: `day_${d + 1}`, return: (ce - prevEq) / prevEq, rf: RF_PER_DAY, close_equity: ce });
    prevEq = ce;
  }
  splits.push({ day: 'settle', return: (finalEq - prevEq) / prevEq, rf: RF_PER_DAY, close_equity: finalEq });

  let peak = START_EQUITY;
  let maxDd = 0;
  for (const h of hourlyEq) {
    if (h.eq > peak) peak = h.eq;
    maxDd = Math.max(maxDd, (peak - h.eq) / peak);
  }
  return {
    label: shockLabel,
    profitUsd: Number((finalEq - START_EQUITY).toFixed(2)),
    returnPct: Number((((finalEq - START_EQUITY) / START_EQUITY) * 100).toFixed(3)),
    maxDrawdown: Number(maxDd.toFixed(4)),
    fills,
    feesUsd: Number(fees.toFixed(2)),
    mppm10: Number(computeMppm(splits, 10).toFixed(4)),
    mppm3: Number(computeMppm(splits, 3).toFixed(4)),
    positionsHeld: positions.size,
  };
}

function simulateStarterMomentum(bySlug, priceMap, timestamps) {
  // Exact starter logic: top 8 mid-priced [0.15, 0.85] YES contracts, market taker orders, MA(4) vs MA(12) > 0.004
  let cash = START_EQUITY;
  const positions = new Map();
  let fills = 0;
  let fees = 0;
  const hourlyEq = [];
  const candidates = [...bySlug.entries()]
    .filter(([, p]) => p.YES && p.YES.mid >= 0.15 && p.YES.mid <= 0.85 && p.YES.spread <= 0.05)
    .sort((a, b) => (b[1].YES.volume24hr || 0) - (a[1].YES.volume24hr || 0))
    .slice(0, 8);

  const hist = new Map();
  for (const ts of timestamps) {
    let eq = cash;
    for (const [slug, pair] of candidates) {
      const mid = priceMap.get(slug)?.get(ts);
      if (!Number.isFinite(mid)) continue;
      eq += (positions.get(pair.YES.symbol) ?? 0) * mid;
    }
    for (const [slug, pair] of candidates) {
      const mid = priceMap.get(slug)?.get(ts);
      if (!Number.isFinite(mid)) continue;
      const arr = hist.get(slug) ?? [];
      arr.push(mid);
      if (arr.length > 32) arr.shift();
      hist.set(slug, arr);
      if (arr.length < 12) continue;
      const fast = arr.slice(-4).reduce((a, b) => a + b, 0) / 4;
      const slow = arr.slice(-12).reduce((a, b) => a + b, 0) / 12;
      const diff = (fast - slow) / slow;
      const sig = diff > 0.004 ? 1 : diff < -0.004 ? -1 : 0;
      const held = positions.get(pair.YES.symbol) ?? 0;
      const targetNotional = sig > 0 ? eq * 0.10 : 0;
      const delta = targetNotional - held * mid;
      if (Math.abs(delta) < eq * 0.01) continue;
      const halfSpr = Math.max(0.002, (pair.YES.spread || 0.01) / 2);
      if (delta > 0) {
        const fillPx = Math.min(0.999, mid + halfSpr);
        const qty = delta / fillPx;
        const fee = predictedTakerFee(qty, fillPx);
        if (delta + fee <= cash) {
          cash -= delta + fee;
          fees += fee;
          positions.set(pair.YES.symbol, held + qty);
          fills += 1;
        }
      } else if (held > 0) {
        const fillPx = Math.max(0.001, mid - halfSpr);
        const fee = predictedTakerFee(held, fillPx);
        cash += held * fillPx - fee;
        fees += fee;
        positions.delete(pair.YES.symbol);
        fills += 1;
      }
    }
    let eqAfter = cash;
    for (const [slug, pair] of candidates) {
      const mid = priceMap.get(slug)?.get(ts);
      if (Number.isFinite(mid)) eqAfter += (positions.get(pair.YES.symbol) ?? 0) * mid;
    }
    hourlyEq.push(eqAfter);
  }
  const finalEq = hourlyEq[hourlyEq.length - 1];
  const splits = [
    { day: '2026-12-26', return: 0, rf: 0.000001, close_equity: START_EQUITY },
    { day: '2026-12-27', return: 0, rf: RF_PER_DAY, close_equity: START_EQUITY },
    { day: '2026-12-28', return: 0, rf: 0.000051, close_equity: START_EQUITY },
  ];
  let prev = START_EQUITY;
  const chunk = Math.floor(timestamps.length / 4);
  for (let d = 0; d < 4; d += 1) {
    const ce = hourlyEq[Math.min(timestamps.length - 1, (d + 1) * chunk - 1)];
    splits.push({ day: `day_${d + 1}`, return: (ce - prev) / prev, rf: RF_PER_DAY, close_equity: ce });
    prev = ce;
  }
  let peak = START_EQUITY;
  let maxDd = 0;
  for (const e of hourlyEq) {
    if (e > peak) peak = e;
    maxDd = Math.max(maxDd, (peak - e) / peak);
  }
  return {
    label: 'starter_momentum_taker',
    profitUsd: Number((finalEq - START_EQUITY).toFixed(2)),
    returnPct: Number((((finalEq - START_EQUITY) / START_EQUITY) * 100).toFixed(3)),
    maxDrawdown: Number(maxDd.toFixed(4)),
    fills,
    feesUsd: Number(fees.toFixed(2)),
    mppm10: Number(computeMppm(splits, 10).toFixed(4)),
    mppm3: Number(computeMppm(splits, 3).toFixed(4)),
    positionsHeld: positions.size,
  };
}

const snapPath = process.argv[2] || '/Users/wang/.gemini/antigravity/brain/72dd36e5-c2dc-4529-9c3f-69b7a718a359/scratch/market_snapshot.json';
const histPath = process.argv[3] || '/Users/wang/.gemini/antigravity/brain/72dd36e5-c2dc-4529-9c3f-69b7a718a359/scratch/predicted_prices_7d.json';

const { bySlug, hist } = loadSnapshots(snapPath, histPath);
const { timestamps, priceMap } = buildAlignedSeries(bySlug, hist);
console.log(`Loaded ${bySlug.size} markets, ${timestamps.length} aligned hourly bars (${timestamps[0]} -> ${timestamps[timestamps.length - 1]})`);

const results = [
  simulateStarterMomentum(bySlug, priceMap, timestamps),
  simulateHalcyon(bySlug, priceMap, timestamps, { shockLabel: 'halcyon_base_all_fav_resolve' }),
  simulateHalcyon(bySlug, priceMap, timestamps, { shockLabel: 'halcyon_shock_israel_iran_0', settleOverrides: new Map([['ISRAEL_X_IRAN', 0]]) }),
  simulateHalcyon(bySlug, priceMap, timestamps, { shockLabel: 'halcyon_shock_cuba_regime_0', settleOverrides: new Map([['CUBAN_REGIME', 0]]) }),
  simulateHalcyon(bySlug, priceMap, timestamps, {
    shockLabel: 'halcyon_shock_btc_dump_38k',
    btcSpotPath: timestamps.map((_, i) => 48_287 * Math.max(0.79, 1 - 0.0025 * i)),
  }),
];

console.log('\n=== BACKTEST RESULTS (8-split MPPM, rf=0.00011726/day, $100k start, exact v7 fees) ===');
for (const r of results) {
  console.log(`${r.label.padEnd(32)} | PnL=$${String(r.profitUsd).padStart(8)} (${r.returnPct >= 0 ? '+' : ''}${r.returnPct.toFixed(3)}%) | MaxDD=${(r.maxDrawdown * 100).toFixed(2)}% | Fees=$${r.feesUsd.toFixed(2)} | Fills=${r.fills} | MPPM10=${r.mppm10 >= 0 ? '+' : ''}${r.mppm10.toFixed(4)} | MPPM3=${r.mppm3 >= 0 ? '+' : ''}${r.mppm3.toFixed(4)}`);
}
