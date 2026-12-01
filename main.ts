// ScalpGrid: a mean-reversion tranche-grid bot for CBBTC on 1-minute bars.
//
// Strategy, measured on the competition's 24h dev window (1,440 bars) with the
// kit harness's own fill math before this file was written:
//   - A 60-bar simple moving average of closes is the reference level.
//   - BUY one $125 tranche (at most 8 outstanding) when the close sits at
//     least 20 bps below the MA (a dip), or when the close is above the MA
//     but has pulled back at least 30 bps from the trailing 30-bar high
//     while the trailing 60-bar return is positive (a pullback in an uptrend).
//   - SELL the oldest tranche when the close is at least 38 bps above the
//     MA (the swing completed), or when that tranche is at least 90 bps
//     underwater while the trailing 30-bar return is below -50 bps (a
//     stop that recycles cash in a downtrend instead of sitting stuck).
//   - CRASH GUARD: a trailing 30-bar return below -150 bps sells the whole
//     position at once.
//   - Every order carries max_slippage_bps 300; at most two orders per
//     reply (one sell, then one buy). A sell's proceeds never fund a buy in
//     the same reply: buys are sized against the cash the batch reports.
//
// Why this shape: the dev window is choppy with one strong up-move, and a
// round trip costs ~26 bps, so a slow trend bot makes money but only a few
// trades, while a fast trend bot bleeds on noise. The grid harvests the
// 135-224 bps swing inside each 4-hour block and the stop plus the dip-buy
// keep it trading in downtrends and uptrends alike, so it clears the race's
// 20-trade bar in every 4-hour block of the dev window.
//
// All money math is exact BigInt arithmetic (micro-USDC); no floats, no
// wall clock, no unseeded randomness, so two runs on the same data are
// byte-identical. Tranche costs are the fill bar's open, the price the
// replay fills against; fills arrive in each batch and are folded in before
// any decision, so the tranche book always matches the account.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const SYMBOL = 'CBBTC';

// Strategy parameters (tuned on the dev window, see the header).
const MA_BARS = 60;
const BUY_BELOW_MA_BPS = 20n;
const SELL_ABOVE_MA_BPS = 38n;
const DIP_FROM_HIGH_BPS = 30n;
const HIGH_BARS = 30;
const STOP_BPS = 90n;
const STOP_TREND_BPS = -50;
const CRASH_BPS = -150;
const TRANCHE_USDC = 125_000_000n; // $125 in micro-USDC, above the $100 minimum
const MAX_TRANCHES = 8;
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC

interface Tranche {
  qty: bigint;
  cost: bigint; // the fill bar's open, in price units
}

// Trailing return in bps of the closes array, or null when too short.
function trailingReturn(closes: readonly bigint[], lookback: number): number | null {
  const i = closes.length - 1;
  if (i < lookback) return null;
  const now = closes[i]!;
  const then = closes[i - lookback]!;
  return Number(((now - then) * BPS) / then);
}

const closes: bigint[] = [];
let maSum = 0n; // sum of the last MA_BARS closes (or fewer, early on)
const tranches: Tranche[] = [];

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars[0];
    if (bar === undefined || bar.symbol !== SYMBOL) return [];
    const close = BigInt(bar.c);
    const open = BigInt(bar.o);

    // Fold in the fills of the orders decided on the previous batch: buys
    // open a tranche at this bar's open, sells retire the oldest tranches.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        tranches.push({ qty, cost: open });
      } else {
        let left = qty;
        while (left > 0n && tranches.length > 0) {
          const first = tranches[0]!;
          if (first.qty <= left) {
            left -= first.qty;
            tranches.shift();
          } else {
            first.qty -= left;
            left = 0n;
          }
        }
      }
    }

    // Defensive: the tranche book must match the account's position. If it
    // ever diverges (a rejected order, a missed fill), rebuild it as one
    // tranche at the account's aggregate cost instead of trading blind.
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : BigInt(held.qty);
    const bookQty = tranches.reduce((sum, t) => sum + t.qty, 0n);
    if (bookQty !== heldQty) {
      console.error(
        `batch ${batch.seq}: tranche book ${bookQty} diverged from position ${heldQty}; rebuilding`,
      );
      tranches.length = 0;
      if (heldQty > 0n) {
        // Fall back to the current close as the cost reference (the
        // account's cost_quote_units is cash spent, not a price).
        tranches.push({ qty: heldQty, cost: close });
      }
    }

    // Update the close history and the moving average.
    closes.push(close);
    maSum += close;
    if (closes.length > MA_BARS) maSum -= closes[closes.length - 1 - MA_BARS]!;
    const maCount = BigInt(Math.min(closes.length, MA_BARS));
    const ma = maSum / maCount;

    if (state.warmingUp) return [];

    const r30 = trailingReturn(closes, 30);
    const r60 = trailingReturn(closes, 60);
    let high = 0n;
    for (let i = Math.max(0, closes.length - HIGH_BARS); i < closes.length; i++) {
      if (closes[i]! > high) high = closes[i]!;
    }

    const orders: OrderInput[] = [];
    const cash = state.cash; // cash before this reply's orders; a sell's proceeds never fund a buy

    // Crash guard: sell the whole position at once.
    if (heldQty > 0n && r30 !== null && r30 < CRASH_BPS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      return orders;
    }

    // Sell the oldest qualifying tranche (at most one sell per batch).
    let soldOne = false;
    for (let i = 0; i < tranches.length; i++) {
      const t = tranches[i]!;
      const gainBps = Number(((close - t.cost) * BPS) / t.cost);
      const aboveMa = ((close - ma) * BPS) / ma >= SELL_ABOVE_MA_BPS;
      const stop = gainBps <= -Number(STOP_BPS) && r30 !== null && r30 < STOP_TREND_BPS;
      if (!aboveMa && !stop) continue;
      // A partial sell must be worth at least $100 at the latest close.
      const value = (t.qty * close * 1_000_000n) / 10n ** 13n;
      if (t.qty < heldQty && value < MIN_NOTIONAL) continue;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      soldOne = true;
      break;
    }

    // Buy one tranche: a dip below the MA, or a pullback in an uptrend.
    const slots = tranches.length - (soldOne ? 1 : 0);
    const belowMa = ((ma - close) * BPS) / ma;
    const dipBps = high === 0n ? 0n : ((high - close) * BPS) / high;
    const buyDip = belowMa >= BUY_BELOW_MA_BPS;
    const buyPullback =
      close >= ma && dipBps >= DIP_FROM_HIGH_BPS && r60 !== null && r60 > 0;
    if (
      slots < MAX_TRANCHES &&
      (buyDip || buyPullback) &&
      cash >= TRANCHE_USDC
    ) {
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: TRANCHE_USDC,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    return orders;
  },
});
