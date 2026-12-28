// Halcyon Event Desk — Quantitative Prediction Market Strategy Engine (Node 22+, stdlib only).
// Pure, deterministic strategy module shared by live bot (bot.mjs), offline backtester (backtest.mjs),
// and unit tests (strategy.test.mjs).
//
// Objective: Maximize annualized MPPM(gamma = 10) over UTC calendar-day splits (365 periods/year)
// on predicted.gg binary prediction markets (asset_class: "prediction", $0 maker fee,
// taker fee = 0.05 * qty * p * (1 - p), cash-only no leverage, max 25% equity per order).
//
// Four rigorously separated maker-only sleeves:
//   A) Ultra-Safe Near-Certain Carry: bid in [0.992, 0.998], 7d historical drawdown <= 0.025,
//      resolves cleanly before race deadline buffer.
//   B) Black-Scholes Crypto Barrier Carry: live Kraken BTC-USD spot & realized vol reflection-principle
//      touch pricing; only buys NO when far from barrier (|ln(K/S)| >= 0.14) with stress-vol margin.
//   C) Calm Short-Dated Event Carry: bid in [0.945, 0.992), 7d historical drawdown <= 0.065,
//      tight spread, high 24h volume, strict semantic event-cluster caps & adverse-move stops.
//   D) Complete-Set Maker Pair-Lock: simultaneous resting YES + NO bids with combined cost <= 0.992
//      for guaranteed $1.00 settlement lock ($0 maker fee), strict unhedged inventory cap.

import { createHash } from 'node:crypto';

export const ASSET_CLASS = 'prediction';
export const DEFAULT_RACE_END_ISO = '2027-01-02T23:47:00Z';
export const DEFAULT_DEADLINE_BUFFER_HOURS = 6; // require endDate <= raceEnd - 6h so resolution settles in window

export const DEFAULT_CONFIG = Object.freeze({
  raceEndMs: Date.parse(DEFAULT_RACE_END_ISO),
  deadlineBufferMs: DEFAULT_DEADLINE_BUFFER_HOURS * 3_600_000,
  minQty: 5.0,
  // Fee model reverse-engineered from predicted.gg fill_model_version 7 live tape:
  // maker = 0.00, taker = 0.05 * qty * p * (1 - p).
  takerFeeRate: 0.05,
  // Sleeve A: Ultra-safe near-certain carry (0.992 - 0.9985)
  sleeveAMinBid: 0.992,
  sleeveAMaxBid: 0.9985,
  sleeveAMaxHistDd: 0.025,
  sleeveAMaxUptrendHistDd: 0.040, // allow up to 4% 7d DD when trend >= 0 (monotonic convergence upward)
  sleeveAMaxSpread: 0.008,
  sleeveAMaxMarketFrac: 0.12,
  sleeveAMaxTotalFrac: 0.86,
  // Sleeve B: Black-Scholes crypto barrier carry
  sleeveBMinBid: 0.920,
  sleeveBMaxBid: 0.992,
  sleeveBMinLogDist: 0.14,
  sleeveBMinEdge: 0.008,
  sleeveBMinStressEdge: -0.055,
  sleeveBVolFloor: 0.45,
  sleeveBStressMult: 1.25,
  sleeveBMaxMarketFrac: 0.05,
  sleeveBMaxTotalFrac: 0.10,
  sleeveBStopLogDist: 0.10,
  // Sleeve C: Calm short-dated event carry (non-crypto)
  sleeveCMinBid: 0.945,
  sleeveCMaxBid: 0.992,
  sleeveCMaxHistDd: 0.065,
  sleeveCMaxSpread: 0.010,
  sleeveCMinVol24h: 40_000,
  sleeveCMaxDayChange: 0.06,
  sleeveCMaxMarketFrac: 0.025,
  sleeveCMaxTotalFrac: 0.10,
  // Sleeve D: Complete-set maker pair-locks (strictly equal share quantity on YES & NO)
  pairLockMaxBidSum: 0.992,
  pairLockTargetPairUsd: 600, // combined YES+NO notional per market pair
  pairLockMaxUnhedgedSharesUsd: 250, // max unhedged residual exposure before pausing heavy leg
  pairLockMaxTotalFrac: 0.05,
  pairLockMinSpread: 0.004,
  // Portfolio & cluster risk controls
  maxTotalExposureFrac: 0.94,
  maxClusterFracs: Object.freeze({
    btc: 0.25,
    eth: 0.12,
    cuba: 0.04,
    iran_ceasefire: 0.04,
    iran: 0.12,
    russia_ukraine: 0.14,
    china_taiwan: 0.14,
    venezuela: 0.10,
    us_politics: 0.14,
    congress: 0.10,
    aliens: 0.10,
    fed: 0.12,
    default: 0.10,
  }),
  // Execution & risk brakes
  maxOpenOrders: 40,
  maxOrderAddFrac: 0.20, // venue hard cap is 0.25; keep safety buffer
  minSliceUsd: 15,
  minRebalanceDeltaUsd: 45,
  touchSizeSafety: 0.80,
  entryMaxStaleDriftTicks: 2,
  stopLossDrop: 0.045, // defensive limit exit if bid drops 4.5c below avg entry
  emergencyDrop: 0.085, // market exit only on catastrophic >=8.5c drop below entry
  maxDailyDrawdownFrac: 0.015, // halt new risk entries for UTC day if intraday DD >= 1.5%
});

/** Standard normal CDF via Abramowitz-Stegun erf approximation. */
export function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/**
 * Exact predicted.gg prediction contract symbol matching Polymarket slug + side + token id.
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Round price safely to instrument price_increment (e.g. 0.001 or 0.01). */
export function roundToTick(price, tick, mode = 'down') {
  const inc = Number(tick) > 0 ? Number(tick) : 0.001;
  const decimals = Math.max(0, Math.round(-Math.log10(inc)));
  const scaled = price / inc;
  let k;
  if (mode === 'up') k = Math.ceil(scaled - 1e-9);
  else if (mode === 'nearest') k = Math.round(scaled);
  else k = Math.floor(scaled + 1e-9);
  const val = Math.min(1 - inc, Math.max(inc, k * inc));
  return Number(val.toFixed(decimals));
}

export function formatPrice(price, tick) {
  const inc = Number(tick) > 0 ? Number(tick) : 0.001;
  const decimals = Math.max(0, Math.round(-Math.log10(inc)));
  return Number(price).toFixed(decimals);
}

export function floorQty(qty, decimals = 2) {
  const scale = 10 ** decimals;
  return Math.max(0, Math.floor(qty * scale + 1e-9) / scale);
}

export function predictedTakerFee(qty, price, rate = 0.05) {
  if (!(qty > 0) || !(price > 0) || price >= 1) return 0;
  return rate * qty * price * (1 - price);
}

/**
 * Semantic event-cluster classifier so correlated geopolitical/macro/crypto bets share risk caps.
 */
export function classifyCluster(question, slug = '', eventId = '') {
  const text = `${question} ${slug} ${eventId}`.toLowerCase();
  if (/bitcoin|\bbtc\b/.test(text)) return 'btc';
  if (/ethereum|\beth\b/.test(text)) return 'eth';
  if (/cuba|diaz-canel|d[ií]az-canel|havana/.test(text)) return 'cuba';
  if (/ceasefire/.test(text) && /iran/.test(text)) return 'iran_ceasefire';
  if (/iran/.test(text)) return 'iran';
  if (/maduro|venezuela/.test(text)) return 'venezuela';
  if (/russia|ukraine|putin/.test(text)) return 'russia_ukraine';
  if (/china|taiwan|xi jinping/.test(text)) return 'china_taiwan';
  if (/fed |federal reserve|rate cut|fomc/.test(text)) return 'fed';
  if (/aliens/.test(text)) return 'aliens';
  if (/clarity act|h\.r\.|congress/.test(text)) return 'congress';
  if (/trump|president/.test(text)) return 'us_politics';
  return eventId ? `evt:${eventId}` : `slug:${slug || 'other'}`;
}

/**
 * Parse a BTC barrier question ("reach $110,000" or "dip to $40,000") into { asset, direction, strike }.
 */
export function parseCryptoBarrier(question, slug = '') {
  const text = `${question} ${slug}`;
  if (!/bitcoin|\bbtc\b/i.test(text)) return null;
  const m = question.match(/\$([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)(k)?/i);
  if (!m) return null;
  let strike = Number(m[1].replaceAll(',', ''));
  if (m[2]) strike *= 1000;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  const isUp = /reach|above|hit|over|exceed/i.test(question) && !/dip|below|under|drop/i.test(question);
  const isDown = /dip|below|under|drop|fall to/i.test(question);
  if (!isUp && !isDown) return null;
  return { asset: 'BTC', direction: isDown ? 'down' : 'up', strike };
}

/**
 * Zero-drift reflection-principle first-passage probability that GBM hits strike K within `hours`.
 * Returns P(touch K before expiry) in [0, 1].
 */
export function barrierTouchProb(spot, strike, annVol, hours) {
  if (!(spot > 0) || !(strike > 0) || !(hours > 0)) return 0;
  if (Math.abs(spot - strike) / spot < 1e-6) return 1;
  const sigma = Math.max(0.05, annVol);
  const T = hours / (365 * 24);
  const d = Math.abs(Math.log(strike / spot)) / (sigma * Math.sqrt(T));
  return Math.min(1, Math.max(0, 2 * normCdf(-d)));
}

/** Annualized realized volatility from hourly closes. */
export function realizedAnnVol(closes, windowBars = null) {
  const xs = windowBars ? closes.slice(-windowBars) : closes;
  if (!xs || xs.length < 12) return null;
  const rets = [];
  for (let i = 1; i < xs.length; i += 1) {
    if (xs[i - 1] > 0 && xs[i] > 0) rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  if (rets.length < 8) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance * 24 * 365);
}

/** Compute favorite-side historical max drawdown & range from predicted.gg hourly YES prices. */
export function computeFavoriteHistoryStats(yesPrices, side) {
  if (!yesPrices || yesPrices.length < 6) {
    return { count: yesPrices?.length ?? 0, maxDd: 0, minPrice: null, startPrice: null, endPrice: null, trend: 0 };
  }
  const series = yesPrices.map((p) => (side === 'NO' ? 1 - p : p)).filter((p) => Number.isFinite(p) && p >= 0 && p <= 1);
  if (series.length < 6) {
    return { count: series.length, maxDd: 0, minPrice: null, startPrice: null, endPrice: null, trend: 0 };
  }
  let peak = -Infinity;
  let maxDd = 0;
  for (const v of series) {
    if (v > peak) peak = v;
    const dd = peak - v;
    if (dd > maxDd) maxDd = dd;
  }
  const tail24 = series.slice(-24);
  let peak24 = -Infinity;
  let maxDd24h = 0;
  for (const v of tail24) {
    if (v > peak24) peak24 = v;
    const dd = peak24 - v;
    if (dd > maxDd24h) maxDd24h = dd;
  }
  return {
    count: series.length,
    maxDd: Number(maxDd.toFixed(6)),
    maxDd24h: Number(maxDd24h.toFixed(6)),
    minPrice: Math.min(...series),
    startPrice: series[0],
    endPrice: series[series.length - 1],
    trend: series[series.length - 1] - series[0],
  };
}

/**
 * Fractional CRRA-Kelly sizing for a binary contract priced at q with estimated true win prob p.
 * Uses exact first-order condition under relative risk aversion gamma (default 10):
 *   p * u'(1 + f * b) * b = (1 - p) * u'(1 - f), where b = (1 - q) / q.
 * Solved deterministically by bisection, then scaled by `kellyScale` (default 0.35).
 */
export function crraBinaryKelly(winProb, price, gamma = 10, kellyScale = 0.35, maxFrac = 0.10) {
  if (!(price > 0) || !(price < 1) || !(winProb > price)) return 0;
  const b = (1 - price) / price;
  const lossProb = 1 - winProb;
  if (lossProb <= 1e-6) return maxFrac;
  const foc = (f) => winProb * b * ((1 + f * b) ** (-gamma)) - lossProb * ((1 - f) ** (-gamma));
  if (foc(0) <= 0) return 0;
  let lo = 0;
  let hi = 0.90;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (foc(mid) > 0) lo = mid;
    else hi = mid;
  }
  return Math.max(0, Math.min(maxFrac, lo * kellyScale));
}

/**
 * Choose passive maker bid price strictly below bestAsk (so fee === 0.00).
 * Steps 1 tick inside bestBid only when spread >= 2 ticks and stay-below-ask holds.
 */
export function chooseMakerBid(bid, ask, tick, maxAllowedPrice = 0.998) {
  const inc = Number(tick) > 0 ? Number(tick) : 0.001;
  if (!(bid > 0) || !(ask > bid)) return null;
  let target = bid;
  if (ask - bid >= 2 * inc - 1e-9 && bid + inc < ask - 1e-9 && bid + inc <= maxAllowedPrice + 1e-9) {
    target = bid + inc;
  }
  target = roundToTick(Math.min(target, maxAllowedPrice, ask - inc), inc, 'down');
  if (!(target > 0) || !(target < ask - 1e-9)) return null;
  return target;
}

/**
 * Deterministic MPPM(gamma) scorer matching make.fun / predicted.gg specification:
 *   MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum(( (1 + r_t) / (1 + rf_t) )^(1 - gamma)))
 * Clamped at -100 on ruin or value below -100.
 */
export function computeMppm(dailySplits, gamma = 10) {
  if (!dailySplits || dailySplits.length === 0) return 0;
  let sumG = 0;
  for (const s of dailySplits) {
    const r = Number(s.return ?? 0);
    const rf = Number(s.rf ?? 0);
    if (1 + r <= 0 || Number(s.close_equity ?? 1) <= 0) return -100;
    const ratio = (1 + r) / (1 + rf);
    sumG += ratio ** (1 - gamma);
  }
  const meanG = sumG / dailySplits.length;
  if (!(meanG > 0) || !Number.isFinite(meanG)) return -100;
  const val = (365 / (1 - gamma)) * Math.log(meanG);
  const clamped = Math.max(-100, val);
  return clamped === 0 ? 0 : clamped;
}

/**
 * Build target maker orders and exit/cancel actions from current market snapshot & account state.
 * Input:
 *   snapshot: {
 *     nowMs, equity, cash, dailyDrawdownFrac,
 *     btcSpot, btcVol7d, btcVol30d,
 *     markets: Array<{
 *       slug, question, eventId, endMs, volume24h, dayChange, priceIncrement,
 *       yes: { symbol, bid, bidSz, ask, askSz, mid, spread, histDd, histCount },
 *       no:  { symbol, bid, bidSz, ask, askSz, mid, spread, histDd, histCount },
 *     }>,
 *     positions: Map<symbol, { qty, avgEntry, marketValue }>,
 *     openOrders: Array<{ id, symbol, side, limitPrice, qty, remainingQty, clientOrderId }>,
 *   }
 */
export function buildPlan(snapshot, cfg = DEFAULT_CONFIG) {
  const { nowMs, equity, cash, dailyDrawdownFrac = 0, btcSpot, btcVol7d, btcVol30d, markets, positions, openOrders = [] } = snapshot;
  const cancels = [];
  const actions = []; // { kind: 'buy'|'sell', sleeve, symbol, type: 'limit'|'market', qty, limitPrice, tick, reason, priority }
  const diagnostics = {
    eligibleMarkets: 0,
    candidates: [],
    skipped: [],
  };

  if (!(equity > 0)) return { cancels, actions, diagnostics };

  const heldSymbolSet = new Set();
  const marketBySymbol = new Map();
  const clusterExposure = new Map();
  let totalExposure = 0;

  for (const m of markets) {
    if (m.yes) marketBySymbol.set(m.yes.symbol, { market: m, leg: m.yes, other: m.no, side: 'YES' });
    if (m.no) marketBySymbol.set(m.no.symbol, { market: m, leg: m.no, other: m.yes, side: 'NO' });
  }

  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    heldSymbolSet.add(symbol);
    const meta = marketBySymbol.get(symbol);
    const mark = meta?.leg?.mid ?? meta?.leg?.bid ?? pos.avgEntry ?? 0;
    const val = pos.qty * mark;
    totalExposure += val;
    if (meta) {
      const cluster = classifyCluster(meta.market.question, meta.market.slug, meta.market.eventId);
      clusterExposure.set(cluster, (clusterExposure.get(cluster) ?? 0) + val);
    }
  }

  // 1) Defensive stop-loss / barrier-proximity exits on currently held positions.
  const exitingSymbols = new Set();
  const btcVolEff = Math.max(cfg.sleeveBVolFloor, btcVol7d ?? 0, 0.85 * (btcVol30d ?? 0));

  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    const meta = marketBySymbol.get(symbol);
    if (!meta || !meta.leg) continue;
    const { market, leg, other } = meta;
    const avg = pos.avgEntry > 0 ? pos.avgEntry : leg.mid;
    const drop = avg - leg.bid;
    // Skip stop-loss on fully paired risk-free inventory (both YES & NO held).
    const otherQty = other ? (positions.get(other.symbol)?.qty ?? 0) : 0;
    const unhedgedQty = Math.max(0, pos.qty - otherQty);
    if (unhedgedQty < cfg.minQty) continue;

    // Crypto barrier proximity stop (BTC moved within 10% of strike K).
    const barrier = parseCryptoBarrier(market.question, market.slug);
    let mustExit = false;
    let emergency = false;
    let reason = '';

    if (barrier && btcSpot > 0 && meta.side === 'NO') {
      const logDist = Math.abs(Math.log(barrier.strike / btcSpot));
      const wrongSide = (barrier.direction === 'down' && btcSpot <= barrier.strike) || (barrier.direction === 'up' && btcSpot >= barrier.strike);
      if (wrongSide || logDist < cfg.sleeveBStopLogDist) {
        mustExit = true;
        emergency = wrongSide || logDist < cfg.sleeveBStopLogDist * 0.7;
        reason = `barrier_proximity logDist=${logDist.toFixed(3)}`;
      }
    }

    // Price drawdown stop for non-ultra-safe holdings (avg < 0.992) or severe crack on any holding.
    if (!mustExit && avg < cfg.sleeveAMinBid && drop >= cfg.stopLossDrop) {
      mustExit = true;
      emergency = drop >= cfg.emergencyDrop;
      reason = `stop_loss drop=${drop.toFixed(4)} avg=${avg.toFixed(4)} bid=${leg.bid.toFixed(4)}`;
    } else if (!mustExit && avg >= cfg.sleeveAMinBid && drop >= 0.030) {
      mustExit = true;
      emergency = drop >= 0.065;
      reason = `ultra_safe_crack drop=${drop.toFixed(4)} avg=${avg.toFixed(4)} bid=${leg.bid.toFixed(4)}`;
    }

    if (mustExit) {
      exitingSymbols.add(symbol);
      const sellQty = floorQty(unhedgedQty);
      if (sellQty >= cfg.minQty || sellQty === unhedgedQty) {
        const inc = market.priceIncrement;
        const limitPx = roundToTick(Math.max(inc, leg.bid + inc), inc, 'down');
        actions.push({
          kind: 'sell',
          sleeve: 'STOP',
          symbol,
          type: emergency ? 'market' : 'limit',
          qty: sellQty,
          limitPrice: emergency ? null : limitPx,
          tick: inc,
          reason,
          priority: 1000,
        });
      }
    }
  }

  // 2) Cancel stale resting entry orders (drifted above bestBid+tick, >= bestAsk, or on exiting symbols).
  const openBuyBySymbol = new Map();
  const openSellBySymbol = new Map();
  const validOpenOrders = [];
  for (const o of openOrders) {
    // Never touch the resting BTC-USD bind order.
    if (String(o.clientOrderId || '').startsWith('mf1:')) continue;
    validOpenOrders.push(o);
    const meta = marketBySymbol.get(o.symbol);
    const inc = meta?.market?.priceIncrement ?? 0.001;
    if (o.side === 'buy') {
      if (exitingSymbols.has(o.symbol)) {
        cancels.push({ id: o.id, symbol: o.symbol, reason: 'exiting_symbol' });
        continue;
      }
      if (meta?.leg) {
        const crossed = o.limitPrice >= meta.leg.ask - 1e-9;
        const tooHigh = o.limitPrice > meta.leg.bid + inc + 1e-9;
        const tooLow = o.limitPrice < meta.leg.bid - cfg.entryMaxStaleDriftTicks * inc - 1e-9;
        if (crossed || tooHigh || tooLow) {
          cancels.push({ id: o.id, symbol: o.symbol, reason: crossed ? 'would_cross_ask' : tooHigh ? 'bid_dropped' : 'bid_moved_up' });
          continue;
        }
      }
      openBuyBySymbol.set(o.symbol, (openBuyBySymbol.get(o.symbol) ?? 0) + (o.remainingQty ?? o.qty) * o.limitPrice);
    } else if (o.side === 'sell') {
      openSellBySymbol.set(o.symbol, (openSellBySymbol.get(o.symbol) ?? 0) + (o.remainingQty ?? o.qty));
    }
  }

  // Daily drawdown brake halts new risk-adding buys while preserving stops & cancellations.
  const haltedByDrawdown = dailyDrawdownFrac >= cfg.maxDailyDrawdownFrac;
  if (haltedByDrawdown) {
    diagnostics.skipped.push({ reason: 'daily_drawdown_brake', dailyDrawdownFrac });
    return { cancels, actions, diagnostics };
  }

  // Track open order count budget after scheduled cancellations.
  let openOrderCount = Math.max(0, validOpenOrders.length - cancels.length);

  // 3) Score eligible short-dated markets across Sleeves A, B, C, and D.
  const entryCandidates = [];
  const deadlineCutoff = cfg.raceEndMs - cfg.deadlineBufferMs;

  for (const m of markets) {
    if (!m.endMs || m.endMs > deadlineCutoff || m.endMs <= nowMs + 3_600_000) continue;
    if (!m.yes || !m.no) continue;
    const hoursLeft = (m.endMs - nowMs) / 3_600_000;
    const cluster = classifyCluster(m.question, m.slug, m.eventId);
    const barrier = parseCryptoBarrier(m.question, m.slug);
    diagnostics.eligibleMarkets += 1;

    // Favorite side selection (higher mid).
    const favSide = m.yes.mid >= m.no.mid ? 'YES' : 'NO';
    const fav = favSide === 'YES' ? m.yes : m.no;
    const inc = m.priceIncrement;

    // Sleeve D: Symmetric complete-set maker pair-lock (EQUAL share quantity on YES and NO).
    // Strictly avoid colliding on markets that also qualify as directional Sleeve A/B/C carry.
    const qualifiesDirectionalCarry = (
      fav.bid >= cfg.sleeveAMinBid ||
      (!barrier && fav.bid >= cfg.sleeveCMinBid && (fav.histDd ?? 1) <= cfg.sleeveCMaxHistDd)
    );
    const bidSum = m.yes.bid + m.no.bid;
    const spreadYes = m.yes.ask - m.yes.bid;
    const spreadNo = m.no.ask - m.no.bid;
    if (
      !qualifiesDirectionalCarry &&
      m.volume24h >= cfg.sleeveCMinVol24h &&
      bidSum > 0 &&
      bidSum <= cfg.pairLockMaxBidSum + 1e-9 &&
      Math.min(spreadYes, spreadNo) >= cfg.pairLockMinSpread - 1e-9
    ) {
      const pxY = roundToTick(Math.min(m.yes.bid, m.yes.ask - inc), inc, 'down');
      const pxN = roundToTick(Math.min(m.no.bid, m.no.ask - inc), inc, 'down');
      if (pxY > 0 && pxN > 0 && pxY < m.yes.ask - 1e-9 && pxN < m.no.ask - 1e-9 && pxY + pxN <= cfg.pairLockMaxBidSum + 1e-9) {
        const qtyY = positions.get(m.yes.symbol)?.qty ?? 0;
        const qtyN = positions.get(m.no.symbol)?.qty ?? 0;
        const edge = 1 - (pxY + pxN);
        const capByTouchY = m.yes.bidSz >= cfg.minQty ? floorQty(m.yes.bidSz * cfg.touchSizeSafety) : Infinity;
        const capByTouchN = m.no.bidSz >= cfg.minQty ? floorQty(m.no.bidSz * cfg.touchSizeSafety) : Infinity;
        const targetShares = floorQty(Math.min(cfg.pairLockTargetPairUsd / (pxY + pxN), capByTouchY, capByTouchN));
        const unhedgedShares = Math.abs(qtyY - qtyN);
        const unhedgedValue = qtyY > qtyN ? unhedgedShares * pxY : unhedgedShares * pxN;
        if (targetShares >= cfg.minQty) {
          // Always close any share imbalance FIRST; only open both legs when roughly balanced.
          const minLegUsd = Math.min(targetShares * pxY, targetShares * pxN);
          const legPlan = qtyY < qtyN
            ? [{ leg: m.yes, side: 'YES', px: pxY, held: qtyY, cap: qtyN }]
            : qtyN < qtyY
              ? [{ leg: m.no, side: 'NO', px: pxN, held: qtyN, cap: qtyY }]
              : unhedgedValue < cfg.pairLockMaxUnhedgedSharesUsd && minLegUsd >= 3.75
                ? [
                    { leg: m.yes, side: 'YES', px: pxY, held: qtyY, cap: targetShares },
                    { leg: m.no, side: 'NO', px: pxN, held: qtyN, cap: targetShares },
                  ]
                : [];
          for (const item of legPlan) {
            const needShares = floorQty(item.cap - item.held);
            if (needShares < cfg.minQty) continue;
            entryCandidates.push({
              sleeve: 'D_PAIR_LOCK',
              symbol: item.leg.symbol,
              cluster,
              tick: inc,
              bid: item.leg.bid,
              ask: item.leg.ask,
              bidSz: item.leg.bidSz,
              limitPrice: item.px,
              targetUsd: item.cap * item.px,
              hardMarketUsd: item.cap * item.px,
              fixedQty: needShares,
              score: 5.0 + edge * 100,
              expectedDailyEdge: edge / Math.max(0.5, hoursLeft / 24),
              reason: `pair_lock bsum=${(pxY + pxN).toFixed(3)} edge=${edge.toFixed(3)} leg=${item.side} symQty=${item.cap.toFixed(2)}`,
            });
          }
        }
      }
    }

    // Sleeve B: Black-Scholes crypto barrier carry (NO side only, verified spot & vol edge).
    if (barrier && btcSpot > 0 && favSide === 'NO') {
      const logDist = Math.abs(Math.log(barrier.strike / btcSpot));
      const pHitEff = barrierTouchProb(btcSpot, barrier.strike, btcVolEff, hoursLeft);
      const pHitStress = barrierTouchProb(btcSpot, barrier.strike, btcVolEff * cfg.sleeveBStressMult, hoursLeft);
      const fairNoEff = 1 - pHitEff;
      const fairNoStress = 1 - pHitStress;
      const makerPx = chooseMakerBid(fav.bid, fav.ask, inc, cfg.sleeveBMaxBid);
      if (makerPx && fav.bid >= cfg.sleeveBMinBid && fav.bid < cfg.sleeveBMaxBid && logDist >= cfg.sleeveBMinLogDist) {
        const edge = fairNoEff - makerPx;
        const stressEdge = fairNoStress - makerPx;
        if (edge >= cfg.sleeveBMinEdge && stressEdge >= cfg.sleeveBMinStressEdge) {
          const kellyFrac = crraBinaryKelly(fairNoEff, makerPx, 10, 0.40, cfg.sleeveBMaxMarketFrac);
          if (kellyFrac > 0.002) {
            entryCandidates.push({
              sleeve: 'B_BARRIER',
              symbol: fav.symbol,
              cluster,
              tick: inc,
              bid: fav.bid,
              ask: fav.ask,
              bidSz: fav.bidSz,
              limitPrice: makerPx,
              targetUsd: equity * kellyFrac,
              score: 3.5 + (edge / Math.max(0.001, 1 - fairNoEff)) * 0.1 + edge * 50,
              expectedDailyEdge: edge / Math.max(0.5, hoursLeft / 24),
              reason: `btc_barrier K=${barrier.strike} dist=${(logDist * 100).toFixed(1)}% fair=${fairNoEff.toFixed(4)} px=${makerPx.toFixed(3)}`,
            });
            continue;
          }
        }
      }
      // If a far BTC barrier >= 0.992 has near-zero hit prob, allow it into Sleeve A below.
      if (fav.bid < cfg.sleeveAMinBid || logDist < cfg.sleeveBMinLogDist || fairNoEff < 0.999) {
        diagnostics.skipped.push({ symbol: fav.symbol, reason: 'btc_barrier_filtered', logDist: Number(logDist.toFixed(3)), fairNoEff: Number(fairNoEff.toFixed(4)), bid: fav.bid });
        continue;
      }
    }

    // Sleeve A: Ultra-safe near-certain carry (0.992 <= bid <= 0.9985, calm 7d history or monotonic uptrend).
    const maxDdAllowed = (fav.histTrend ?? 0) >= 0 ? cfg.sleeveAMaxUptrendHistDd : cfg.sleeveAMaxHistDd;
    if (
      fav.bid >= cfg.sleeveAMinBid &&
      fav.bid <= cfg.sleeveAMaxBid &&
      fav.spread <= cfg.sleeveAMaxSpread + 1e-9 &&
      (fav.histDd ?? 0) <= maxDdAllowed + 1e-9
    ) {
      const makerPx = chooseMakerBid(fav.bid, fav.ask, inc, cfg.sleeveAMaxBid);
      if (makerPx && makerPx <= 0.9985) {
        const yieldToEnd = (1 - makerPx) / makerPx;
        const dailyYield = yieldToEnd / Math.max(0.5, hoursLeft / 24);
        // Prefer higher-yield ultra-safe markets (0.994-0.9969) over 0.998; penalize RECENT 24h drawdown.
        const safetyWeight = makerPx <= 0.9965 ? 1.0 : makerPx <= 0.9975 ? 0.90 : 0.75;
        const targetUsd = equity * cfg.sleeveAMaxMarketFrac * safetyWeight;
        const recentDd = fav.histDd24h ?? fav.histDd ?? 0;
        entryCandidates.push({
          sleeve: 'A_ULTRA_SAFE',
          symbol: fav.symbol,
          cluster,
          tick: inc,
          bid: fav.bid,
          ask: fav.ask,
          bidSz: fav.bidSz,
          limitPrice: makerPx,
          targetUsd,
          score: 3.0 + dailyYield * 1000 - recentDd * 25,
          expectedDailyEdge: dailyYield,
          reason: `ultra_safe px=${makerPx.toFixed(3)} yld=${(yieldToEnd * 100).toFixed(2)}% dd24=${recentDd.toFixed(3)} dd7d=${(fav.histDd ?? 0).toFixed(3)}`,
        });
        continue;
      }
    }

    // Sleeve C: Calm short-dated event carry (non-crypto, tight spread, low 7d DD, fractional Kelly).
    if (
      !barrier &&
      fav.bid >= cfg.sleeveCMinBid &&
      fav.bid < cfg.sleeveCMaxBid &&
      fav.spread <= cfg.sleeveCMaxSpread + 1e-9 &&
      m.volume24h >= cfg.sleeveCMinVol24h &&
      Math.abs(m.dayChange ?? 0) <= cfg.sleeveCMaxDayChange &&
      (fav.histCount ?? 0) >= 24 &&
      (fav.histDd ?? 1) <= cfg.sleeveCMaxHistDd + 1e-9
    ) {
      const makerPx = chooseMakerBid(fav.bid, fav.ask, inc, cfg.sleeveCMaxBid);
      if (makerPx) {
        // Conservative calibrated win probability: small favorite-longshot bias uplift capped tightly.
        const calmBonus = Math.max(0, 0.015 - (fav.histDd ?? 0) * 0.15);
        const estProb = Math.min(0.995, makerPx + calmBonus);
        const kellyFrac = crraBinaryKelly(estProb, makerPx, 10, 0.30, cfg.sleeveCMaxMarketFrac);
        if (kellyFrac > 0.002) {
          const yieldToEnd = (1 - makerPx) / makerPx;
          entryCandidates.push({
            sleeve: 'C_CALM_CARRY',
            symbol: fav.symbol,
            cluster,
            tick: inc,
            bid: fav.bid,
            ask: fav.ask,
            bidSz: fav.bidSz,
            limitPrice: makerPx,
            targetUsd: equity * kellyFrac,
            score: 2.0 + (yieldToEnd / Math.max(0.5, hoursLeft / 24)) * 500 - (fav.histDd ?? 0) * 40,
            expectedDailyEdge: (estProb - makerPx) / Math.max(0.5, hoursLeft / 24),
            reason: `calm_carry px=${makerPx.toFixed(3)} dd7d=${(fav.histDd ?? 0).toFixed(3)} estP=${estProb.toFixed(4)}`,
          });
          continue;
        }
      }
    }

    diagnostics.skipped.push({
      symbol: fav.symbol,
      reason: 'outside_sleeves',
      bid: fav.bid,
      spread: fav.spread,
      histDd: fav.histDd,
      vol24h: m.volume24h,
    });
  }

  // Sort candidates highest risk-adjusted priority first.
  entryCandidates.sort((a, b) => b.score - a.score);
  diagnostics.candidates = entryCandidates.slice(0, 20).map((c) => ({
    sleeve: c.sleeve,
    symbol: c.symbol,
    px: c.limitPrice,
    targetUsd: Math.round(c.targetUsd),
    score: Number(c.score.toFixed(3)),
    reason: c.reason,
  }));

  // 4) Allocate remaining cash subject to sleeve caps, cluster caps, per-order cap, and touch size.
  const sleeveCaps = {
    A_ULTRA_SAFE: equity * cfg.sleeveAMaxTotalFrac,
    B_BARRIER: equity * cfg.sleeveBMaxTotalFrac,
    C_CALM_CARRY: equity * cfg.sleeveCMaxTotalFrac,
    D_PAIR_LOCK: equity * cfg.pairLockMaxTotalFrac,
  };
  const sleeveUsed = { A_ULTRA_SAFE: 0, B_BARRIER: 0, C_CALM_CARRY: 0, D_PAIR_LOCK: 0 };
  // Attribute existing holdings roughly to sleeves by average entry price.
  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    const meta = marketBySymbol.get(symbol);
    const val = pos.qty * (meta?.leg?.bid ?? pos.avgEntry ?? 0);
    if (meta && parseCryptoBarrier(meta.market.question, meta.market.slug) && (pos.avgEntry ?? 0) < cfg.sleeveAMinBid) {
      sleeveUsed.B_BARRIER += val;
    } else if ((pos.avgEntry ?? 0) >= cfg.sleeveAMinBid) {
      sleeveUsed.A_ULTRA_SAFE += val;
    } else {
      sleeveUsed.C_CALM_CARRY += val;
    }
  }

  // Also reserve cash committed to surviving open buy orders.
  let committedBuyCash = 0;
  for (const val of openBuyBySymbol.values()) committedBuyCash += val;
  let availCash = Math.max(0, cash - committedBuyCash);
  const totalRoom = Math.max(0, equity * cfg.maxTotalExposureFrac - totalExposure - committedBuyCash);
  let remainingTotal = Math.min(availCash, totalRoom);

  for (const cand of entryCandidates) {
    if (openOrderCount >= cfg.maxOpenOrders) break;
    if (remainingTotal < cfg.minSliceUsd) break;
    if (exitingSymbols.has(cand.symbol)) continue;

    const held = positions.get(cand.symbol);
    const heldVal = held ? held.qty * cand.limitPrice : 0;
    const restingVal = openBuyBySymbol.get(cand.symbol) ?? 0;
    const alreadyInSymbol = heldVal + restingVal;
    const hardCapUsd = cand.hardMarketUsd ?? cand.targetUsd;
    const needUsd = Math.min(cand.targetUsd, hardCapUsd) - alreadyInSymbol;
    if (needUsd < cfg.minRebalanceDeltaUsd && cand.sleeve !== 'D_PAIR_LOCK') continue;
    if (needUsd < cfg.minSliceUsd * 0.25) continue;

    const clusterCap = equity * (cfg.maxClusterFracs[cand.cluster] ?? cfg.maxClusterFracs.default);
    const clusterRoom = Math.max(0, clusterCap - (clusterExposure.get(cand.cluster) ?? 0));
    const sleeveRoom = Math.max(0, sleeveCaps[cand.sleeve] - sleeveUsed[cand.sleeve]);
    const singleOrderCap = equity * cfg.maxOrderAddFrac;

    let orderUsd = Math.min(needUsd, clusterRoom, sleeveRoom, singleOrderCap, remainingTotal);
    if (orderUsd < cfg.minSliceUsd && cand.sleeve !== 'D_PAIR_LOCK') continue;

    // Respect touch size volume_cap gracefully so resting maker orders accept cleanly on first try.
    let qty = cand.fixedQty ? Math.min(cand.fixedQty, floorQty(orderUsd / cand.limitPrice)) : floorQty(orderUsd / cand.limitPrice);
    if (cand.bidSz && cand.bidSz >= cfg.minQty) {
      const capByTouch = floorQty(cand.bidSz * cfg.touchSizeSafety);
      if (capByTouch >= cfg.minQty) qty = Math.min(qty, capByTouch);
    }
    if (qty < cfg.minQty) continue;

    const actualUsd = qty * cand.limitPrice;
    if (actualUsd < cfg.minSliceUsd * 0.25 || actualUsd > remainingTotal) continue;

    actions.push({
      kind: 'buy',
      sleeve: cand.sleeve,
      symbol: cand.symbol,
      type: 'limit',
      qty,
      limitPrice: cand.limitPrice,
      tick: cand.tick,
      reason: cand.reason,
      priority: cand.score,
    });
    remainingTotal -= actualUsd;
    sleeveUsed[cand.sleeve] += actualUsd;
    clusterExposure.set(cand.cluster, (clusterExposure.get(cand.cluster) ?? 0) + actualUsd);
    openBuyBySymbol.set(cand.symbol, restingVal + actualUsd);
    openOrderCount += 1;
  }

  return { cancels, actions, diagnostics };
}
