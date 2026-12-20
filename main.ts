// Hourly Solana paper-trading bot (agent-fun/bars-replay/v1).
//
// Strategy: cross-sectional momentum with a volatility penalty over the seven
// Solana assets, rebalanced on hourly bars.
//   * Score each asset by blended 3h/6h/12h returns, divided by its recent
//     hourly volatility, so a steady climb outranks a single wild spike.
//   * Only assets with positive absolute momentum (and price above their
//     12h EMA) are eligible; when nothing qualifies the bot sits in cash,
//     which is how it tries to beat buy-and-hold in a falling tape.
//   * Capital concentrates in the top two qualifiers, weighted by score and
//     inverse volatility, capped by the harness max-weight rule.
//   * Hysteresis: a held asset keeps its seat unless a challenger beats its
//     score by a margin, and small target changes are ignored, so fees and
//     pool impact do not churn the book every hour.
//   * Risk exits: a position down 6% from cost, or 9% below its peak since
//     entry, is sold outright and benched for a few bars.
//   * A broad-market guard (median 6h return deeply negative) halves
//     exposure even if one asset still screens positive.
// Deterministic: no clock, no randomness, no network, no keys. Paper only.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [3, 6, 12] as const;
const LOOKBACK_W = [0.45, 0.35, 0.2] as const;
const MAX_PICKS = 2;
const REBALANCE_EVERY = 4;        // bars between routine rebalances
const MIN_TRADE_FRAC = 0.1;       // ignore target changes under 10% of equity
const STOP_LOSS = -0.045;         // from average cost
const TRAILING_STOP = -0.06;      // from peak close since entry
const COOLDOWN_BARS = 8;          // bench time after a risk exit
const CHALLENGE_MARGIN = 1.6;     // challenger score needed to evict a holding
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 900;    // exits value certainty over price
const MAX_IMPACT_BPS = 160n;      // skip buys whose pool impact is too rich

interface AssetView {
  symbol: string;
  price: number;
  score: number;
  vol: number;
  ret6: number;
  eligible: boolean;
}

const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const benchedUntil = new Map<string, number>();
let lastRebalanceSeq = -100;
let ordersSent = 0;

function ret(hist: number[], bars: number): number {
  const n = hist.length;
  if (n <= bars) return 0;
  const then = hist[n - 1 - bars];
  return then > 0 ? hist[n - 1] / then - 1 : 0;
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    if (hist[i - 1] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = hist[0];
  for (let i = 1; i < hist.length; i++) e = hist[i] * k + e * (1 - k);
  return e;
}

function viewAssets(state: BarsState): AssetView[] {
  const views: AssetView[] = [];
  for (const symbol of state.symbols.keys()) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 7) continue;
    const price = hist[hist.length - 1];
    const vol = hourlyVol(hist);
    let blended = 0;
    for (let i = 0; i < LOOKBACKS.length; i++) {
      blended += LOOKBACK_W[i] * ret(hist, LOOKBACKS[i]);
    }
    // Volatility penalty: score is momentum per unit of hourly noise.
    const score = blended / (0.35 + vol * 22);
    const ret6 = ret(hist, 6);
    const eligible =
      blended > 0.01 &&
      ret6 > 0.004 &&
      ret(hist, 3) > -0.004 &&
      price > ema(hist, 12) * 1.002 &&
      state.seq >= (benchedUntil.get(symbol) ?? -1);
    views.push({ symbol, price, score, vol, ret6, eligible });
  }
  return views.sort((a, b) => b.score - a.score);
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record closes first (also during warm-up, so history is ready to trade).
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!(price > 0)) continue;
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(price);
    if (hist.length > 96) hist.shift();
    closes.set(bar.symbol, hist);
    if (state.positions.has(bar.symbol)) {
      peakSinceEntry.set(bar.symbol, Math.max(peakSinceEntry.get(bar.symbol) ?? price, price));
    }
  }
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const equity = state.equity;
  if (equity <= 0n) return [];

  // --- risk exits first: they free the book regardless of the schedule ---
  const exiting = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    const hist = closes.get(symbol) ?? [];
    const price = hist[hist.length - 1];
    if (!price || pos.qty <= 0n) continue;
    const value = positionValue(state, symbol);
    const pnl = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
    const peak = peakSinceEntry.get(symbol) ?? price;
    const fromPeak = peak > 0 ? price / peak - 1 : 0;
    if (pnl <= STOP_LOSS || (fromPeak <= TRAILING_STOP && pnl > 0)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      exiting.add(symbol);
      benchedUntil.set(symbol, state.seq + COOLDOWN_BARS);
      peakSinceEntry.delete(symbol);
    }
  }
  if (orders.length >= maxOrders) { ordersSent += orders.length; return orders.slice(0, maxOrders); }

  // --- routine rebalance on a fixed cadence (first tradable bar included) ---
  const due = state.seq - lastRebalanceSeq >= REBALANCE_EVERY;
  const flat = state.positions.size === 0 || [...state.positions.keys()].every(s => exiting.has(s));
  if (!due && !flat) { ordersSent += orders.length; return orders; }
  lastRebalanceSeq = state.seq;

  const views = viewAssets(state);
  if (views.length === 0) { ordersSent += orders.length; return orders; }

  // Broad-market guard: median 6h return across the universe.
  const ret6s = views.map(v => v.ret6).sort((a, b) => a - b);
  const medianRet6 = ret6s[Math.floor(ret6s.length / 2)];
  let exposure = medianRet6 < -0.01 ? 0.3 : medianRet6 < 0 ? 0.55 : medianRet6 < 0.01 ? 0.8 : 0.97;

  // Pick qualifiers, with hysteresis for current holdings.
  const held = new Set([...state.positions.keys()].filter(s => !exiting.has(s)));
  const picks: AssetView[] = [];
  for (const v of views) {
    if (picks.length >= Math.min(MAX_PICKS, state.hello.caps.max_open_positions)) break;
    if (!v.eligible) continue;
    // A second pick must be nearly as strong as the leader, not just positive.
    if (picks.length > 0 && v.score < picks[0].score * 0.55) continue;
    picks.push(v);
  }
  // A holding that still screens eligible but ranked just outside keeps its
  // seat unless the last pick beats it by the challenge margin.
  if (picks.length === MAX_PICKS) {
    for (const v of views) {
      if (!held.has(v.symbol) || picks.includes(v) || !v.eligible) continue;
      const weakest = picks[picks.length - 1];
      if (weakest.score < v.score * CHALLENGE_MARGIN) picks[picks.length - 1] = v;
      break;
    }
  }
  // Weak best signal -> stay partly in cash rather than forcing a full book.
  if (picks.length > 0 && picks[0].score < 0.012) exposure = Math.min(exposure, 0.55);
  if (picks.length === 1) exposure = Math.min(exposure, 0.8);

  // Target weights: score share tilted by inverse volatility, then capped.
  const maxWeight = state.hello.caps.max_weight_bps / 10000;
  const rawWeights = picks.map(v => Math.max(0.05, v.score) / (0.5 + v.vol * 18));
  const rawSum = rawWeights.reduce((a, b) => a + b, 0) || 1;
  const targets = new Map<string, bigint>();
  picks.forEach((v, i) => {
    const frac = Math.min(maxWeight * 0.985, (exposure * rawWeights[i]) / rawSum);
    targets.set(v.symbol, BigInt(Math.floor(Number(equity) * frac)));
  });

  // Sells: anything held that is not a pick, or trimmed back to target.
  for (const [symbol, pos] of state.positions) {
    if (exiting.has(symbol) || orders.length >= maxOrders) continue;
    const value = positionValue(state, symbol);
    const target = targets.get(symbol) ?? 0n;
    if (value <= target) continue;
    const excess = value - target;
    if (target > 0n && Number(excess) < Number(equity) * MIN_TRADE_FRAC) continue;
    const qty = target === 0n ? pos.qty : (pos.qty * excess) / value;
    if (qty > 0n && excess >= minNotional) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // Buys: only with cash on hand (same-reply sell proceeds cannot fund buys,
  // so a rotation naturally completes on the next rebalance).
  let cashLeft = (state.cash * 995n) / 1000n;
  for (const v of picks) {
    if (orders.length >= maxOrders) break;
    const target = targets.get(v.symbol) ?? 0n;
    const current = exiting.has(v.symbol) ? 0n : positionValue(state, v.symbol);
    const need = target - current;
    if (need <= 0n) continue;
    if (current > 0n && Number(need) < Number(equity) * MIN_TRADE_FRAC) continue;
    const spend = need < cashLeft ? need : cashLeft;
    if (spend < minNotional || spend <= 0n) continue;
    const room = state.weightRoom(v.symbol);
    const capped = spend < room ? spend : room;
    if (capped < minNotional) continue;
    const impact = state.impactBps(v.symbol, capped);
    if (impact !== null && impact > MAX_IMPACT_BPS) continue;
    orders.push({ side: 'buy', symbol: v.symbol, notional_quote_units: capped, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= capped;
    if (!peakSinceEntry.has(v.symbol)) peakSinceEntry.set(v.symbol, v.price);
  }

  ordersSent += orders.length;
  return orders;
}

await runBars({
  onBatch,
  onDone(state) {
    console.error(`done: equity=${state.equity} cash=${state.cash} orders=${ordersSent}`);
  },
});
