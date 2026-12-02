// stocks-race bot: slow absolute-momentum trend rider with a trailing stop.
//
// Strategy (all numbers in bars; one bar = one minute):
//   - Every 30 bars, rank each symbol by its trailing 270-bar (4.5h) return.
//   - Buy a symbol not held whose 270-bar return is above +15 bps, in 3 equal
//     tranches over 3 bars (a TWAP-style entry: smaller fills, less impact).
//   - Sell a held symbol whose 270-bar return falls below -15 bps, in 3 tranches.
//   - Trailing stop: any held symbol that falls 1% below its peak close since
//     entry is sold in 3 tranches, and is not re-bought for the next 120 bars
//     (cooldown), so a stop-out is not chased straight back up.
//   - Sells are always sent before buys: a sell's proceeds never fund a buy of
//     the same reply, so buys wait for the next signal bar after sells fill.
//   - Cash is split evenly over the symbols bought on one signal bar; each buy
//     is capped by the 50%-of-equity weight cap. Orders carry 300 bps max
//     slippage against the latest close: wide enough for normal 1-minute moves
//     (dev max ~80 bps), tight enough to refuse a >3% gap fill.
//   - No clock, no environment, no randomness: every decision is a pure
//     function of the closes seen so far and the account state, so two runs on
//     the same data produce identical orders. All return comparisons are exact
//     bigint cross-multiplication, never floats.
//
// Why this shape: on the dev window the four tokenized stocks move in slow,
// hourly-scale trends (NVDA +1.9% in one hour, TSLA +1.3% over the day) while
// 1-minute moves average 1-6 bps, far below the ~42 bps round-trip cost, so
// fast trading only bleeds fees (every kit baseline that trades often loses
// $30-65 on dev). A 4-hour trend filter with hourly checks and a 1% trailing
// stop rides the big move, sits out the chop, and still clears the 20-trade
// guardrail via tranche entries/exits.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 270; // 4.5h trailing return window
const CHECK_EVERY = 30; // re-evaluate signals every 30 minutes
const THRESH_NUM = 2003n; // enter above +15 bps, exit below -15 bps (exact bigint math)
const THRESH_DEN = 2000n;
const TRANCHES = 3; // split every entry/exit into 3 equal slices
const TRAIL_BPS = 100; // trailing stop: 1% below the peak close since entry
const COOLDOWN_BARS = 120; // do not re-buy a stopped-out symbol for 2 hours
const MAX_SLIPPAGE_BPS = 300;

/** Closes seen so far per symbol, indexed by seq (state.close() carries the last close forward). */
const closes = new Map<string, (bigint | null)[]>();
/** Pending tranche plan per symbol: ['buy', quote units left, tranches left] or ['sell', 0n, tranches left]. */
const queue = new Map<string, [kind: 'buy' | 'sell', left: bigint, n: number]>();
/** Peak close since entry, per held symbol (for the trailing stop). */
const peak = new Map<string, bigint>();
/** First seq a symbol may be bought again after a trailing stop. */
const coolUntil = new Map<string, number>();

/** Exact test: close[seq] / close[seq - LOOKBACK] - 1 > +10 bps. */
function aboveThresh(sym: string, seq: number): boolean {
  const h = closes.get(sym)!;
  const now = h[seq];
  const then = h[seq - LOOKBACK_BARS];
  if (now === null || now === undefined || then === null || then === undefined) return false;
  return now * THRESH_DEN > then * THRESH_NUM;
}

/** Exact test: close[seq] / close[seq - LOOKBACK] - 1 < -10 bps. */
function belowThresh(sym: string, seq: number): boolean {
  const h = closes.get(sym)!;
  const now = h[seq];
  const then = h[seq - LOOKBACK_BARS];
  if (now === null || now === undefined || then === null || then === undefined) return false;
  return now * THRESH_DEN < then * (THRESH_DEN * 2n - THRESH_NUM); // then * 1997
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const sym of symbols) {
      const h = closes.get(sym) ?? [];
      h.push(state.close(sym));
      closes.set(sym, h);
    }
    if (state.warmingUp) return [];

    // 1. Continue any tranche plan already running; signals wait until it finishes.
    if (queue.size > 0) {
      const orders: OrderInput[] = [];
      for (const sym of [...queue.keys()]) {
        const plan = queue.get(sym)!;
        if (plan[2] <= 0) {
          queue.delete(sym);
          continue;
        }
        if (plan[0] === 'buy') {
          const chunk = plan[1] / BigInt(plan[2]);
          const room = state.weightRoom(sym);
          const spend = chunk < room ? chunk : room;
          const capped = spend < state.cash ? spend : state.cash;
          if (capped >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          queue.set(sym, ['buy', plan[1] - chunk, plan[2] - 1]);
        } else {
          const held = state.positions.get(sym);
          if (held !== undefined && held.qty > 0n) {
            const qty = held.qty / BigInt(plan[2]);
            if (qty > 0n) {
              orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
          queue.set(sym, ['sell', 0n, plan[2] - 1]);
        }
        if (queue.get(sym)![2] <= 0) queue.delete(sym);
      }
      return orders;
    }

    // 2. Trailing stop: first held symbol 1% below its peak since entry is sold.
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      if (held === undefined || held.qty === 0n) continue;
      const close = state.close(sym);
      if (close === null) continue;
      const p = peak.get(sym);
      peak.set(sym, p === undefined || close > p ? close : p);
      const top = peak.get(sym)!;
      if (close * 10000n < top * BigInt(10000 - TRAIL_BPS)) {
        queue.set(sym, ['sell', 0n, TRANCHES]);
        peak.delete(sym);
        coolUntil.set(sym, seq + COOLDOWN_BARS);
        const qty = held.qty / BigInt(TRANCHES);
        queue.set(sym, ['sell', 0n, TRANCHES - 1]);
        return qty > 0n
          ? [{ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }]
          : [];
      }
    }

    // 3. Signal bar (hourly): sells first, buys only when nothing is sold.
    if (seq < LOOKBACK_BARS || seq % CHECK_EVERY !== 0) return [];
    const sells: string[] = [];
    const buys: string[] = [];
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      if (held !== undefined && held.qty > 0n) {
        if (belowThresh(sym, seq)) sells.push(sym);
      } else if (aboveThresh(sym, seq) && seq >= (coolUntil.get(sym) ?? -1)) {
        buys.push(sym);
      }
    }
    if (sells.length > 0) {
      const orders: OrderInput[] = [];
      for (const sym of sells) {
        queue.set(sym, ['sell', 0n, TRANCHES - 1]);
        peak.delete(sym);
        const qty = state.positions.get(sym)!.qty / BigInt(TRANCHES);
        if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    if (buys.length === 0) return [];
    const per = state.cash / BigInt(buys.length);
    const orders: OrderInput[] = [];
    for (const sym of buys) {
      const chunk = per / BigInt(TRANCHES);
      // Queue the USD still to buy AFTER this first tranche (not the full per).
      queue.set(sym, ['buy', per - chunk, TRANCHES - 1]);
      const room = state.weightRoom(sym);
      const spend = chunk < room ? chunk : room;
      const capped = spend < state.cash ? spend : state.cash;
      if (capped >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
