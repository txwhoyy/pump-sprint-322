// Fresh-coin momentum bot for the pumpfun-replay/v2 hello/batch/orders slot protocol.
//
// Idea, in one line: most fresh pump.fun coins die quietly, a few catch a burst of
// distinct buyers in their first minutes; buy only that burst, in small size, across
// five slots, and leave by symmetric exits (take-profit and stop-loss at comparable
// distance, plus a trailing stop and a time stop) so no single coin decides the run.
//
// Sizing: the per-batch cap is 100 bps of a coin's real SOL reserve, so a round trip
// of at least 0.01 SOL needs a reserve of at least 1 SOL; we wait for at least 4 SOL
// of real reserve and stake up to 0.10 SOL, and stop after 30 round trips, which
// keeps 20+ qualifying round trips reachable while fees stay contained. A
// drawdown guard halves the stake after a 12% equity dip and stops new buys at 25%,
// far inside the 50% guardrail. Everything is deterministic: decisions read only the
// batch stream (slots, reserves, fills), never the clock or a random source.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = (LAMPORTS_PER_SOL * 10n) / 100n; // 0.10 SOL target stake: fees punish size and churn
const MIN_BUY = (LAMPORTS_PER_SOL * 25n) / 1000n; // 0.025 SOL: safely over the 0.01 round-trip bar
const MAX_SLOTS = 5;
const MAX_ROUND_TRIPS = 30; // breadth bar is 20; stop churning once well past it
const TAKE_PROFIT = 1.15; // +15% estimated exit value over cost
const STOP_LOSS = 0.88; // -12% : symmetric distance to the take-profit
const TRAIL_ARM = 1.08; // trailing stop arms after +8%
const TRAIL_GIVEBACK = 0.93; // exit if value falls 7% from its peak once armed
const TIME_STOP_SLOTS = 1200; // ~8 minutes at 400ms slots
const STALE_SLOTS = 700; // no trade on the coin for this long: leave
const FRESH_SLOTS = 2500; // only enter coins created within this window
const SLIPPAGE_BPS = 1500;

interface Seen {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  peakReserve: number;
  recent: { slot: number; price: number; buySol: number; sellSol: number }[];
}

interface Held {
  entrySlot: number;
  peakValueRatio: number;
  selling: boolean;
}

const seen = new Map<string, Seen>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // one round trip per coin: breadth over doubling down
let firstSlot = -1;
let peakEquity = 0;
let roundTrips = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// Estimated SOL back from selling `tokens` into the curve, after the ~125 bps of
// protocol + creator fees. Constant-product exit against the virtual reserves.
function exitValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const gross = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return (gross * 0.9875) / 1e9;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;

    // Fold this batch's events into per-coin momentum stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!seen.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          seen.set(e.mint, {
            firstSlot: e.slot, firstPrice: p, lastPrice: p, lastTradeSlot: e.slot,
            buys: 0, sells: 0, buySol: 0, sellSol: 0, buyers: new Set(),
            peakReserve: 0, recent: [],
          });
        }
      } else if (e.event === 'TradeEvent') {
        let s = seen.get(e.mint);
        const curve = state.curves.get(e.mint);
        const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        if (!s) {
          s = {
            firstSlot: e.slot, firstPrice: p, lastPrice: p, lastTradeSlot: e.slot,
            buys: 0, sells: 0, buySol: 0, sellSol: 0, buyers: new Set(),
            peakReserve: 0, recent: [],
          };
          seen.set(e.mint, s);
        }
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) { s.buys += 1; s.buySol += sol; s.buyers.add(e.user); }
        else { s.sells += 1; s.sellSol += sol; }
        s.lastTradeSlot = e.slot;
        if (p > 0) s.lastPrice = p;
        if (curve) s.peakReserve = Math.max(s.peakReserve, Number(curve.real_quote_reserves) / 1e9);
        s.recent.push({ slot: e.slot, price: p, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol });
        while (s.recent.length > 0 && slot - s.recent[0].slot > 400) s.recent.shift();
      }
    }

    // Fills: remember entries, count finished round trips, clear selling flags.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.selling = false;
        continue;
      }
      if (f.side === 'buy') {
        held.set(f.mint, { entrySlot: f.slot, peakValueRatio: 1, selling: false });
        traded.add(f.mint);
      } else {
        if (held.delete(f.mint)) roundTrips += 1;
      }
    }

    // Equity estimate for the drawdown guard.
    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c) equity += exitValueSol(pos.token_amount, c.virtual_quote_reserves, c.virtual_token_reserves);
    }
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Exits first: symmetric take-profit / stop-loss, trailing, time and stale stops.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const c = state.curves.get(mint);
      const h = held.get(mint) ?? { entrySlot: slot, peakValueRatio: 1, selling: false };
      held.set(mint, h);
      if (h.selling || !c || c.complete) continue;
      const cost = Number(pos.cost_lamports) / 1e9;
      const value = exitValueSol(pos.token_amount, c.virtual_quote_reserves, c.virtual_token_reserves);
      const ratio = cost > 0 ? value / cost : 1;
      h.peakValueRatio = Math.max(h.peakValueRatio, ratio);
      const s = seen.get(mint);
      const age = slot - h.entrySlot;
      const stale = s !== undefined && slot - s.lastTradeSlot > STALE_SLOTS;
      const trailing = h.peakValueRatio >= TRAIL_ARM && ratio <= h.peakValueRatio * TRAIL_GIVEBACK;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailing || age > TIME_STOP_SLOTS || stale) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        h.selling = true;
      }
    }

    // Entries: fresh coins with a real burst of distinct buyers and rising price.
    // Criteria relax as the window ages if round trips are still short of twenty,
    // so the minimum bar is met without loosening early selectivity.
    const needBreadth = roundTrips + state.positions.size < 20;
    const relax = !needBreadth ? 0 : elapsed > 35000 ? 2 : elapsed > 20000 ? 1 : 0;
    let slotsFree = Math.min(MAX_SLOTS, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const stakeCap = drawdown > 0.12 ? STAKE / 2n : STAKE;

    if (drawdown <= 0.25 && slotsFree > 0 && roundTrips + state.positions.size < MAX_ROUND_TRIPS) {
      const candidates: { mint: string; score: number; amount: bigint }[] = [];
      for (const [mint, s] of seen) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const age = slot - s.firstSlot;
        if (age > FRESH_SLOTS + relax * 4000) continue;
        if (slot - s.lastTradeSlot > 250) continue; // burst must still be alive
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        const recentBuy = s.recent.reduce((a, r) => a + r.buySol, 0);
        const recentSell = s.recent.reduce((a, r) => a + r.sellSol, 0);
        const minBuyers = relax === 2 ? 3 : relax === 1 ? 5 : 12;
        const minBuys = relax === 2 ? 5 : relax === 1 ? 9 : 22;
        if (s.buyers.size < minBuyers || s.buys < minBuys) continue;
        if (recentBuy < (relax ? 0.6 : 1.8) || recentBuy < recentSell * 2.2) continue;
        const runup = s.firstPrice > 0 ? s.lastPrice / s.firstPrice : 1;
        if (runup < 1.4 || runup > 4) continue; // momentum, not a vertical blow-off
        const reserve = Number(c.real_quote_reserves) / 1e9;
        if (reserve < 4 || reserve > 45) continue;
        const amount = cap < stakeCap ? cap : stakeCap;
        if (amount < MIN_BUY) continue;
        const score = recentBuy / (1 + recentSell) + s.buyers.size / 10 + Math.min(runup, 3) / 3;
        candidates.push({ mint, score, amount });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < cand.amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.amount, max_slippage_bps: SLIPPAGE_BPS });
        traded.add(cand.mint);
        free -= cand.amount + tx;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
