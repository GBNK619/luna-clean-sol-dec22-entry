// luna-clean-sol-dec22-entry — "Clean Dips, Small Size" (conservative variant)
//
// Paper trading only: this bot speaks the make.fun bars-replay protocol via
// vendor/makefun-bars.ts and never touches a real account, wallet, network,
// filesystem, clock, environment, or random source. It is fully deterministic:
// the same hello/batches always produce the same orders, in sorted-symbol
// order, with exits decided before entries.
//
// Idea: buy only small, clean dips inside an established uptrend, size them
// small, and leave quickly. Per symbol it tracks closes, EMA10/EMA30, and the
// 24-bar and 72-bar mean closes (all in exact bigint arithmetic on raw prices,
// so no float rounding can flip a decision between runs).
//
// Entry (all must hold): at least 72 closes seen, EMA10 > EMA30, close at or
// below 99.2% of the 24-bar mean (a dip), close above 97% of the 72-bar mean
// (not a breakdown), symbol not held, 6-bar post-exit cooldown over, and all
// hello caps respected (open positions, orders per bar, max weight). Size is
// min(8% of equity, 20% of remaining cash, max-weight room), skipped below
// the minimum notional; remaining cash is decremented as buys queue, and a
// same-bar sell never funds a buy.
//
// Exit (first trigger wins, full quantity): value at or above 103.8% of cost,
// value at or below 95.2% of cost, EMA10 < EMA30 for 3 consecutive bars, or
// held more than 48 bars. Exiting starts a 6-bar cooldown for that symbol.
//
// Every order uses max_slippage_bps 50. No orders are placed during warm-up
// (history still updates). Malformed bars/symbols/amounts are ignored, bars
// are deduped per batch, at most one order per symbol per bar is emitted,
// and a symbol with a pending order is blocked on the next bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 50;
const EMA_SCALE = 1_000_000n; // fixed-point scale for EMA values
const TAKE_PROFIT_PERMILLE = 1038n; // exit at or above 103.8% of cost
const STOP_LOSS_PERMILLE = 952n; // exit at or below 95.2% of cost
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const SYMBOL_RE = /^[A-Z0-9]{1,20}$/;

interface SymbolState {
  closes: bigint[]; // last up to 72 valid closes, oldest first
  count: number; // total valid closes seen
  ema10: bigint; // scaled by EMA_SCALE; 0n before the first close
  ema30: bigint; // scaled by EMA_SCALE; 0n before the first close
  bearStreak: number; // consecutive bars with EMA10 < EMA30
}

interface SymbolInfo {
  priceScale: number;
  qtyScale: number;
}

const history = new Map<string, SymbolState>();
const heldSince = new Map<string, number>(); // symbol -> seq position first seen
const cooldownUntil = new Map<string, number>(); // symbol -> last blocked seq (inclusive)
const pendingBlock = new Map<string, number>(); // symbol -> seq on which it is blocked

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseU64(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'string' && U64_RE.test(value)) return BigInt(value);
  return null;
}

function symbolInfo(state: BarsState): Map<string, SymbolInfo> {
  const info = new Map<string, SymbolInfo>();
  const symbols = state.hello?.symbols;
  if (!Array.isArray(symbols)) return info;
  for (const entry of symbols) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { symbol, price_scale, qty_scale } = entry as Record<string, unknown>;
    if (typeof symbol !== 'string' || !SYMBOL_RE.test(symbol)) continue;
    if (!isNonNegativeInt(price_scale) || price_scale > 30) continue;
    if (!isNonNegativeInt(qty_scale) || qty_scale > 30) continue;
    if (!info.has(symbol)) info.set(symbol, { priceScale: price_scale, qtyScale: qty_scale });
  }
  return info;
}

/** Value of qty at close, in quote units, truncated; null if scales are unusable. */
function valueAt(state: BarsState, info: SymbolInfo, qty: bigint, close: bigint): bigint | null {
  const quoteScale = state.hello?.capital?.quote_scale;
  if (!isNonNegativeInt(quoteScale) || quoteScale > 30) return null;
  const exponent = info.qtyScale + info.priceScale - quoteScale;
  if (exponent >= 0) return (qty * close) / 10n ** BigInt(exponent);
  return qty * close * 10n ** BigInt(-exponent);
}

function updateHistory(symbol: string, close: bigint): SymbolState {
  let entry = history.get(symbol);
  if (entry === undefined) {
    entry = { closes: [], count: 0, ema10: 0n, ema30: 0n, bearStreak: 0 };
    history.set(symbol, entry);
  }
  entry.count += 1;
  entry.closes.push(close);
  if (entry.closes.length > 72) entry.closes.shift();
  const target = close * EMA_SCALE;
  if (entry.count === 1) {
    entry.ema10 = target;
    entry.ema30 = target;
  } else {
    entry.ema10 += ((target - entry.ema10) * 2n) / 11n; // alpha = 2 / (10 + 1)
    entry.ema30 += ((target - entry.ema30) * 2n) / 31n; // alpha = 2 / (30 + 1)
  }
  entry.bearStreak = entry.ema10 < entry.ema30 ? entry.bearStreak + 1 : 0;
  return entry;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  if (!isNonNegativeInt(seq) || typeof batch !== 'object' || batch === null) return [];
  const info = symbolInfo(state);
  if (info.size === 0) return [];

  // Fresh, valid, deduped bars for this batch (last valid bar per symbol wins,
  // matching state.latest), processed in sorted-symbol order.
  const fresh = new Map<string, bigint>();
  if (Array.isArray(batch.bars)) {
    for (const bar of batch.bars) {
      if (typeof bar !== 'object' || bar === null) continue;
      const { symbol, c } = bar as Record<string, unknown>;
      if (typeof symbol !== 'string' || !info.has(symbol)) continue;
      const close = parseU64(c);
      if (close === null || close <= 0n) continue;
      fresh.set(symbol, close);
    }
  }
  const freshSymbols = [...fresh.keys()].sort();
  for (const symbol of freshSymbols) updateHistory(symbol, fresh.get(symbol) as bigint);

  // Track how long each open position has been held (in bars since first seen).
  const positions = new Map<string, { qty: bigint; cost: bigint }>();
  if (state.positions instanceof Map) {
    for (const [symbol, position] of state.positions) {
      if (!info.has(symbol) || typeof position !== 'object' || position === null) continue;
      const qty = parseU64((position as Record<string, unknown>).qty);
      const cost = parseU64((position as Record<string, unknown>).cost);
      if (qty === null || qty <= 0n || cost === null) continue;
      positions.set(symbol, { qty, cost });
      if (!heldSince.has(symbol)) heldSince.set(symbol, seq);
    }
  }
  for (const symbol of [...heldSince.keys()]) {
    if (!positions.has(symbol)) heldSince.delete(symbol);
  }
  for (const [symbol, blockedSeq] of [...pendingBlock]) {
    if (blockedSeq < seq) pendingBlock.delete(symbol);
  }

  // Warm-up: history and position tracking above still update, but no orders.
  const warmupBars = isNonNegativeInt(state.warmupBars) ? state.warmupBars : 0;
  if (seq < warmupBars) return [];

  const caps = state.hello?.caps;
  const maxOrders = isNonNegativeInt(caps?.max_orders_per_bar) ? caps.max_orders_per_bar : 0;
  const maxOpen = isNonNegativeInt(caps?.max_open_positions) ? caps.max_open_positions : 0;
  const maxWeightBps =
    isNonNegativeInt(caps?.max_weight_bps) && caps.max_weight_bps <= 10_000 ? caps.max_weight_bps : 0;
  if (maxOrders === 0) return [];

  const cash = parseU64(state.cash);
  const equity = parseU64(state.equity);
  const minNotional = parseU64(state.hello?.fees?.min_notional_quote_units);

  const orders: OrderInput[] = [];
  const ordered = new Set<string>();

  // Exits first, full quantity, sorted by symbol.
  for (const symbol of freshSymbols) {
    if (orders.length >= maxOrders) break;
    const position = positions.get(symbol);
    if (position === undefined || ordered.has(symbol)) continue;
    if (pendingBlock.get(symbol) === seq) continue;
    const entry = history.get(symbol);
    const symbolMeta = info.get(symbol);
    const close = fresh.get(symbol);
    if (entry === undefined || symbolMeta === undefined || close === undefined) continue;

    let exit = false;
    if (position.cost > 0n) {
      const value = valueAt(state, symbolMeta, position.qty, close);
      if (value !== null) {
        if (value * 1000n >= position.cost * TAKE_PROFIT_PERMILLE) exit = true;
        else if (value * 1000n <= position.cost * STOP_LOSS_PERMILLE) exit = true;
      }
    }
    if (!exit && entry.bearStreak >= 3) exit = true; // EMA10 < EMA30, 3 bars running
    if (!exit && seq - (heldSince.get(symbol) ?? seq) > 48) exit = true; // held > 48 bars
    if (!exit) continue;

    orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    ordered.add(symbol);
    pendingBlock.set(symbol, seq + 1);
    cooldownUntil.set(symbol, seq + 6); // blocked for the next 6 bars
  }

  // Entries, sorted by symbol. A same-bar exit frees neither cash nor a slot.
  if (cash !== null && equity !== null && equity > 0n && minNotional !== null) {
    let remainingCash = cash;
    let queuedBuys = 0;
    for (const symbol of freshSymbols) {
      if (orders.length >= maxOrders) break;
      if (ordered.has(symbol) || positions.has(symbol)) continue;
      if (pendingBlock.get(symbol) === seq) continue;
      if (seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
      if (positions.size + queuedBuys >= maxOpen) break;
      const entry = history.get(symbol);
      const close = fresh.get(symbol);
      if (entry === undefined || close === undefined) continue;
      if (entry.count < 72 || entry.closes.length < 72) continue;
      if (entry.ema10 <= entry.ema30) continue;

      const sum72 = entry.closes.reduce((sum, value) => sum + value, 0n);
      const sum24 = entry.closes.slice(-24).reduce((sum, value) => sum + value, 0n);
      // close <= 99.2% of mean24  <=>  close * 24 * 1000 <= 992 * sum24
      if (close * 24_000n > 992n * sum24) continue;
      // close > 97% of mean72  <=>  close * 72 * 100 > 97 * sum72
      if (close * 7_200n <= 97n * sum72) continue;

      const weightRoom = (equity * BigInt(maxWeightBps)) / 10_000n;
      let size = (equity * 8n) / 100n; // 8% of equity
      const cashShare = (remainingCash * 20n) / 100n; // 20% of remaining cash
      if (cashShare < size) size = cashShare;
      if (weightRoom < size) size = weightRoom;
      if (size <= 0n || size < minNotional || size > remainingCash) continue;

      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: size,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      ordered.add(symbol);
      pendingBlock.set(symbol, seq + 1);
      remainingCash -= size;
      queuedBuys += 1;
    }
  }

  return orders;
}

await runBars({ onBatch });
