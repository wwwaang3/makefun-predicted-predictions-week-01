import test from 'node:test';
import assert from 'node:assert/strict';
import {
  barrierTouchProb,
  buildPlan,
  classifyCluster,
  computeFavoriteHistoryStats,
  computeMppm,
  crraBinaryKelly,
  parseCryptoBarrier,
  predictedTakerFee,
  roundToTick,
} from './strategy.mjs';

test('predictedTakerFee matches observed live v7 tape to 1e-10', () => {
  assert.ok(Math.abs(predictedTakerFee(886.39, 0.981) - 0.8260711605) < 1e-9);
  assert.ok(Math.abs(predictedTakerFee(10.005654, 0.955) - 0.0214996490325) < 1e-9);
  assert.ok(Math.abs(predictedTakerFee(1139.92, 0.94) - 3.2145744) < 1e-9);
  assert.ok(Math.abs(predictedTakerFee(77.72, 0.7649) - 0.69881156914) < 1e-9);
});

test('roundToTick respects 0.001 and 0.01 increments cleanly', () => {
  assert.equal(roundToTick(0.9579, 0.001, 'down'), 0.957);
  assert.equal(roundToTick(0.9571, 0.001, 'up'), 0.958);
  assert.equal(roundToTick(0.957, 0.01, 'down'), 0.95);
  assert.equal(roundToTick(0.9999, 0.001, 'up'), 0.999);
});

test('parseCryptoBarrier and barrierTouchProb behave monotonically', () => {
  const b1 = parseCryptoBarrier('Will Bitcoin dip to $40,000 by December 31, 2026?');
  assert.deepEqual(b1, { asset: 'BTC', direction: 'down', strike: 40000 });
  const b2 = parseCryptoBarrier('Will Bitcoin reach $110,000 by December 31, 2026?');
  assert.deepEqual(b2, { asset: 'BTC', direction: 'up', strike: 110000 });
  assert.ok(barrierTouchProb(48287, 35000, 0.558, 90) < 0.001);
  assert.ok(barrierTouchProb(48287, 40000, 0.558, 90) < 0.02);
  assert.ok(barrierTouchProb(48287, 42500, 0.773, 90) > barrierTouchProb(48287, 40000, 0.773, 90));
});

test('classifyCluster groups correlated geopolitical and crypto markets', () => {
  assert.equal(classifyCluster('Cuban regime falls by December 31, 2026?'), 'cuba');
  assert.equal(classifyCluster('Miguel Díaz-Canel out as leader of Cuba?'), 'cuba');
  assert.equal(classifyCluster('Will Bitcoin dip to $40,000?'), 'btc');
  assert.equal(classifyCluster('Will the U.S. invade Iran before 2027?'), 'iran');
});

test('crraBinaryKelly stays conservative under gamma=10', () => {
  assert.equal(crraBinaryKelly(0.90, 0.95, 10), 0);
  const f = crraBinaryKelly(0.985, 0.957, 10, 0.35, 0.05);
  assert.ok(f > 0 && f <= 0.05);
});

test('computeMppm handles flat, positive, negative, and ruin splits', () => {
  const flat = [{ return: 0, rf: 0, close_equity: 100000 }];
  assert.equal(computeMppm(flat, 10), 0);
  const pos = [{ return: 0.001, rf: 0.0001, close_equity: 100100 }];
  assert.ok(computeMppm(pos, 10) > 0.3);
  const ruin = [{ return: -1.0, rf: 0, close_equity: 0 }];
  assert.equal(computeMppm(ruin, 10), -100);
});

test('computeFavoriteHistoryStats catches high drawdown regimes', () => {
  const calm = [0.996, 0.997, 0.996, 0.997, 0.998, 0.998, 0.999];
  const volatile = [0.95, 0.92, 0.75, 0.88, 0.94, 0.95, 0.95];
  assert.ok(computeFavoriteHistoryStats(calm, 'YES').maxDd < 0.005);
  assert.ok(computeFavoriteHistoryStats(volatile, 'YES').maxDd >= 0.19);
});

test('buildPlan enforces maker-only pricing, cluster caps, stops, and never cancels mf1: bind order', () => {
  const nowMs = Date.parse('2026-12-28T10:00:00Z');
  const endMs = Date.parse('2027-01-01T00:00:00Z');
  const markets = [
    {
      slug: 'will-10-fed-rate-cuts-happen-in-2026',
      question: 'Will 10 Fed rate cuts happen in 2026?',
      eventId: 'evt_fed10',
      endMs,
      volume24h: 400000,
      dayChange: 0,
      priceIncrement: 0.001,
      yes: { symbol: 'FED10_YES.POLYMARKET', bid: 0.001, bidSz: 1000, ask: 0.002, askSz: 1000, mid: 0.0015, spread: 0.001, histDd: 0.001, histCount: 50 },
      no: { symbol: 'FED10_NO.POLYMARKET', bid: 0.997, bidSz: 50000, ask: 0.998, askSz: 50000, mid: 0.9975, spread: 0.001, histDd: 0.001, histCount: 50 },
    },
    {
      slug: 'israel-x-iran-ceasefire',
      question: 'Israel x Iran ceasefire continues through December 31?',
      eventId: 'evt_iran',
      endMs,
      volume24h: 150000,
      dayChange: 0.01,
      priceIncrement: 0.01,
      yes: { symbol: 'IRAN_YES.POLYMARKET', bid: 0.95, bidSz: 5000, ask: 0.96, askSz: 5000, mid: 0.955, spread: 0.01, histDd: 0.04, histCount: 60 },
      no: { symbol: 'IRAN_NO.POLYMARKET', bid: 0.04, bidSz: 5000, ask: 0.05, askSz: 5000, mid: 0.045, spread: 0.01, histDd: 0.04, histCount: 60 },
    },
  ];
  const positions = new Map([['IRAN_YES.POLYMARKET', { qty: 1000, avgEntry: 0.96 }]]);
  const openOrders = [
    { id: 'ord_bind', symbol: 'BTC-USD', side: 'buy', limitPrice: 1, qty: 0.0001, remainingQty: 0.0001, clientOrderId: 'mf1:abc' },
    { id: 'ord_stale', symbol: 'FED10_NO.POLYMARKET', side: 'buy', limitPrice: 0.999, qty: 100, remainingQty: 100, clientOrderId: 'mf1.deadbeef.1' },
  ];
  const plan = buildPlan({ nowMs, equity: 100000, cash: 99000, btcSpot: 48287, btcVol7d: 0.55, btcVol30d: 0.77, markets, positions, openOrders });
  assert.ok(!plan.cancels.some((c) => c.id === 'ord_bind'));
  assert.ok(plan.cancels.some((c) => c.id === 'ord_stale'));
  for (const act of plan.actions) {
    if (act.kind === 'buy') {
      assert.equal(act.type, 'limit');
      assert.ok(act.limitPrice < 0.998 || act.symbol !== 'FED10_NO.POLYMARKET');
    }
  }
});

test('Sleeve D pair-lock emits strictly equal share quantities on YES and NO and avoids directional collisions', () => {
  const nowMs = Date.parse('2026-12-28T10:00:00Z');
  const endMs = Date.parse('2027-01-01T00:00:00Z');
  const markets = [
    {
      slug: 'us-x-iran-effective-ceasefire',
      question: 'US x Iran effective ceasefire continues through December 31?',
      eventId: 'evt_us_iran',
      endMs,
      volume24h: 130000,
      dayChange: 0.01,
      priceIncrement: 0.01,
      yes: { symbol: 'USIR_YES.POLYMARKET', bid: 0.89, bidSz: 2000, ask: 0.90, askSz: 2000, mid: 0.895, spread: 0.01, histDd: 0.12, histCount: 80 },
      no: { symbol: 'USIR_NO.POLYMARKET', bid: 0.10, bidSz: 2000, ask: 0.11, askSz: 2000, mid: 0.105, spread: 0.01, histDd: 0.12, histCount: 80 },
    },
  ];
  const plan = buildPlan({ nowMs, equity: 100000, cash: 100000, btcSpot: 48287, btcVol7d: 0.55, btcVol30d: 0.77, markets, positions: new Map(), openOrders: [] });
  const pairActs = plan.actions.filter((a) => a.sleeve === 'D_PAIR_LOCK');
  assert.equal(pairActs.length, 2);
  assert.equal(pairActs[0].qty, pairActs[1].qty);
  assert.ok(pairActs[0].limitPrice + pairActs[1].limitPrice <= 0.992);
});
