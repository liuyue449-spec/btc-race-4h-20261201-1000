// scalp-core BTC bot for make.fun btc-race-4h-20261201-1000.
//
// One position, two sleeves tracked separately by the client ids of their
// fills (core ids start with 'c', scalp ids with 's'):
//   - core: a $500 trend position. It buys once the fast EMA is above the
//     medium EMA, the fast EMA is at least 20 bps above the slow EMA, and
//     the close is above the slow EMA. It rides the move with a 200 bps
//     trailing stop, waits 120 bars after a stop-out, and stops re-entering
//     once its realised-plus-open PnL is worse than -$10, so a falling
//     market cannot grind it down trade after trade.
//   - scalp: $110 momentum clips that keep the trade count up. It buys when
//     the 3-bar return is at least +8 bps while the trend is no worse than
//     -50 bps, and exits at +80 bps, at -20 bps, or after 8 bars.
//
// Why this shape: on the dev window a full round trip costs ~26 bps while
// 1-minute noise is ~8 bps, so fast signals bleed on fees and a plain EMA
// cross loses heavily. The core captures the drift (the dev window rises
// +2.9%); the scalp arm trades near the $100 minimum so its fee drag stays
// small while it clears the 20-trade guardrail. At most one order per bar.
//
// Two details the replay forces:
//   - A sell must be worth at least $100 unless it empties the whole
//     position. A $100 scalp clip is worth under $100 the moment it loses
//     a few bps, so its sells would be rejected forever; $110 clears the
//     bar with room, and a sell is only sent while its value is >= $100,
//     so a rejected sell can never turn into a retry storm.
//   - All arithmetic is BigInt; there is no clock, no randomness and no
//     environment read, so two runs on the same bars give the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC; // the replay's minimum for a partial sell
const MAX_SLIPPAGE_BPS = 100;

// --- tuned parameters (grid-searched on the published dev window, then
// checked on the time-reversed window and on every 240-bar block) ---
const SCALP_SIZE = 110n * USDC;
const CORE_SIZE = 500n * USDC;
const SCALP_ENTRY_BPS = 8n; // 3-bar return to buy a scalp
const SCALP_TREND_FLOOR_BPS = -50n; // do not scalp in a hard downtrend
const SCALP_TP_BPS = 80n;
const SCALP_SL_BPS = -20n;
const SCALP_MAX_HOLD = 8; // bars
const CORE_TREND_BPS = 20n; // EMA6 vs EMA48 to enter the core
const CORE_TRAIL_BPS = 200n;
const CORE_COOLDOWN = 120; // bars to wait after a stop-out
const CORE_LOSS_BUDGET = -10n * USDC; // stop re-entering past this core PnL

interface Sleeve {
  qty: bigint;
  entry: bigint; // fill price of the (average) entry
  entryBar: number;
  peak: bigint; // highest close since entry (core only)
  spent: bigint; // quote units paid for buys
  received: bigint; // quote units net of fees from sells
}

function emptySleeve(): Sleeve {
  return { qty: 0n, entry: 0n, entryBar: -1, peak: 0n, spent: 0n, received: 0n };
}

function emaStep(prev: bigint, price: bigint, n: bigint): bigint {
  // EMA with alpha = 2 / (n + 1), integer-truncated; deterministic.
  return prev + ((price - prev) * 2n) / (n + 1n);
}

function bpsChange(now: bigint, ref: bigint): bigint {
  return ((now - ref) * BPS) / ref;
}

let ema6 = 0n;
let ema24 = 0n;
let ema48 = 0n;
const closes: bigint[] = []; // last four closes, oldest first
const core = emptySleeve();
const scalp = emptySleeve();
let coolUntil = 0;
let orderNo = 0;

function sellOrder(sleeve: Sleeve, prefix: 'c' | 's'): OrderInput {
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty: sleeve.qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `${prefix}${++orderNo}`,
  };
}

function buyOrder(size: bigint, prefix: 'c' | 's'): OrderInput {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: size,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `${prefix}${++orderNo}`,
  };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const seq = state.seq;

    // Fold this batch's fills into the sleeves, by client id.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      const sleeve = f.client_id.startsWith('c') ? core : scalp;
      if (f.side === 'buy') {
        const prevQty = sleeve.qty;
        sleeve.qty += qty;
        sleeve.entry = prevQty === 0n ? price : (sleeve.entry * prevQty + price * qty) / sleeve.qty;
        sleeve.entryBar = seq;
        if (price > sleeve.peak) sleeve.peak = price;
        sleeve.spent += BigInt(f.notional_quote_units);
      } else {
        sleeve.qty -= qty;
        sleeve.received += BigInt(f.notional_quote_units) - BigInt(f.fee_quote_units);
        if (sleeve.qty <= 0n) {
          sleeve.qty = 0n;
          sleeve.entry = 0n;
          sleeve.entryBar = -1;
          sleeve.peak = 0n;
        }
      }
    }

    // Indicators off closes (EMAs seeded at the first close).
    if (ema6 === 0n) {
      ema6 = close;
      ema24 = close;
      ema48 = close;
    } else {
      ema6 = emaStep(ema6, close, 6n);
      ema24 = emaStep(ema24, close, 24n);
      ema48 = emaStep(ema48, close, 48n);
    }
    closes.push(close);
    if (closes.length > 4) closes.shift();
    const trendBps = bpsChange(ema6, ema48);

    // 1. Scalp exit: take profit, stop loss, or time. A partial sell must
    // be worth >= $100, so a clip that slipped under the bar waits instead
    // of being re-sent and rejected every bar.
    if (scalp.qty > 0n && state.value(SYMBOL, scalp.qty, close) >= MIN_NOTIONAL) {
      const chg = bpsChange(close, scalp.entry);
      if (chg >= SCALP_TP_BPS || chg <= SCALP_SL_BPS || seq - scalp.entryBar >= SCALP_MAX_HOLD) {
        return [sellOrder(scalp, 's')];
      }
    }

    // 2. Core trailing stop.
    if (core.qty > 0n) {
      if (close > core.peak) core.peak = close;
      if (bpsChange(core.peak, close) >= CORE_TRAIL_BPS) {
        coolUntil = seq + CORE_COOLDOWN;
        if (state.value(SYMBOL, core.qty, close) >= MIN_NOTIONAL) return [sellOrder(core, 'c')];
      }
    }

    // 3. Scalp entry: short momentum, not in a hard downtrend.
    if (scalp.qty === 0n && closes.length === 4 && state.cash >= SCALP_SIZE && trendBps >= SCALP_TREND_FLOOR_BPS) {
      if (bpsChange(close, closes[0]) >= SCALP_ENTRY_BPS) {
        return [buyOrder(SCALP_SIZE, 's')];
      }
    }

    // 4. Core entry: confirmed uptrend, loss budget intact, keep $110 cash
    // back so a scalp clip stays affordable.
    if (core.qty === 0n && seq >= coolUntil && state.cash >= CORE_SIZE + SCALP_SIZE) {
      const coreReal = core.received - core.spent + state.value(SYMBOL, core.qty, close);
      if (ema6 > ema24 && trendBps >= CORE_TREND_BPS && close > ema48 && coreReal >= CORE_LOSS_BUDGET) {
        return [buyOrder(CORE_SIZE, 'c')];
      }
    }

    return [];
  },
});
