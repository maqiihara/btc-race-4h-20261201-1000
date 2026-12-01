// BTC race bot: long cbBTC core + front-loaded slice churn (bars-replay/v1).
//
// Plan, counted in tradable bars (batches that actually carry a CBBTC bar):
//   bar 0:  buy the $560 core plus three $110 slices, keeping a $110 cash buffer.
//   bars 3, 6, ..., 30: rotate one $110 slice — sell $110 worth at the latest
//     close, then buy a fresh slice sized to min($110, cash on hand).
//   bar 33: deploy the remaining cash buffer as a fourth slice.
//   after that: hold everything to the flatten at the end of the window.
// A $110 slice round trip costs ~14.6 bps; 25 trades on every 240-bar window.
// Deterministic: no randomness, no clock reads, no environment reads.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_USDC = 560_000_000n; // $560 in micro-USDC (quote units).
const SLICE_USDC = 110_000_000n; // $110 in micro-USDC (quote units).
const MAX_SLIPPAGE_BPS = 10_000; // Wide open: a fill one minute out must not be refused.
const ROTATION_BARS = [3, 6, 9, 12, 15, 18, 21, 24, 27, 30];
const BUFFER_BAR = 33;

function buy(notional: bigint): BuyInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(qty: bigint): SellInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// The quantity of the symbol worth `notional` quote units at `price` (its latest
// close), clamped to what we hold. Inverse of BarsState.value().
function qtyForNotional(state: BarsState, notional: bigint, price: bigint): bigint {
  const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
  if (sym === undefined || price <= 0n) return 0n;
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  const qty = (notional * scale) / (price * quote);
  return qty > held ? held : qty;
}

let barIndex = -1;

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    // Only batches that carry a fresh CBBTC bar advance the schedule.
    if (!batch.bars.some((b) => b.symbol === SYMBOL)) return [];
    barIndex += 1;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    if (barIndex === 0) {
      // Core + three slices; the $110 cash buffer stays untouched.
      orders.push(buy(CORE_USDC));
      for (let i = 0; i < 3; i++) orders.push(buy(SLICE_USDC));
      return orders;
    }

    if (ROTATION_BARS.includes(barIndex)) {
      // Rotate one slice: sell $110 worth at the latest close, then buy a
      // fresh slice sized to the cash actually on hand.
      const sellQty = qtyForNotional(state, SLICE_USDC, close);
      if (sellQty > 0n) orders.push(sell(sellQty));
      // Slice-size guard, made explicit: the cash buffer drifts down ~$0.08
      // per rotation from fees, so never assume the full $110 is on hand —
      // size the fresh slice to the cash actually held at decision time.
      const spend = state.cash < SLICE_USDC ? state.cash : SLICE_USDC;
      if (spend >= minNotional) orders.push(buy(spend));
      return orders;
    }

    if (barIndex === BUFFER_BAR) {
      // Deploy the remaining cash buffer as a fourth slice.
      const spend = state.cash < SLICE_USDC ? state.cash : SLICE_USDC;
      if (spend >= minNotional) orders.push(buy(spend));
      return orders;
    }

    return [];
  },
});
