// Harbourlight Tide — a patient, breadth-first paper bot for the pump.fun
// 6-hour replay sprint.
//
// The premise is unfashionable but honest: most fresh bonding curves are
// one wallet talking to itself, and most entries into them donate the fees.
// So this bot spends the hello and the early batches doing nothing but
// watching. It only risks paper SOL on a curve where demand is demonstrably
// *broad* — many different buyers, sustained over hundreds of slots, with
// real reserves already deep enough that a capped order is still meaningful
// — and it leaves quickly when that breadth evaporates. Every order decision
// is a pure function of the batches seen so far: no clock, no randomness,
// no network, no files. The same slot stream always produces the same orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// Slots are the only clock here (~2.5 slots/second on Solana), so every
// window below is expressed in slots rather than wall time.

const OBSERVE_SLOTS = 1_050; // how far back trade breadth is measured
const FRESH_SLOTS = 45; // a candidate must have traded this recently
const MIN_REAL_SOL = 11n * LAMPORTS_PER_SOL; // reserves deep enough to matter
const MIN_DISTINCT_BUYERS = 15; // breadth: separate wallets, not one whale
const MIN_BUY_TRADES = 22; // ...arriving as many trades, not a single print
const MAX_TOP_BUYER_SHARE = 0.34; // one wallet may not own the story
const MIN_BUY_TO_SELL = 2.6; // buy volume must dwarf sell volume
const MIN_NET_INFLOW_SOL = 1.4; // net SOL that stayed in during the window
const MOMENTUM_LOOKBACK = 650; // price then vs price now
const MIN_MOMENTUM = 0.12; // rising, but...
const MAX_MOMENTUM = 1.9; // ...not already vertical (late entries get dumped on)
const MAX_CONCURRENT = 3; // below the harness cap of 5, on purpose
const MAX_ENTRIES_TOTAL = 26; // fee discipline over a 6h window
const CASH_FRACTION_PER_ENTRY = 0.055; // small clips, sized off free cash
const MAX_CLIP_SOL = 0.45;
const MIN_CLIP_SOL = 0.04;
const BUY_SLIPPAGE_BPS = 750;
const SELL_SLIPPAGE_BPS = 1_400; // exits value certainty over price
const STOP_LOSS = -0.21; // hard floor per position
const FIRST_TAKE = 0.48; // bank half here
const SECOND_TAKE = 1.15; // bank the rest here
const TRAIL_ARM = 0.34; // trailing exit arms once this far in profit
const TRAIL_GIVEBACK = 0.17; // ...and fires on this fall from the peak mark
const STALE_SLOTS = 4_800; // ~32 min without progress: leave
const STALE_MIN_GAIN = 0.07;
const HARD_HOLD_SLOTS = 10_500; // ~70 min absolute cap on any hold
const EQUITY_FLOOR = 0.935; // stop opening new risk below this equity ratio
const COOLDOWN_SLOTS = 3_600; // after an exit, leave that mint alone a while

// ------------------------------------------------------------------- types

interface Print {
  slot: number;
  user: string;
  buy: boolean;
  sol: number; // in SOL, for ratio maths only
}

interface Watch {
  prints: Print[]; // recent trades, oldest first, pruned to OBSERVE_SLOTS
  firstSeenSlot: number;
  lastTradeSlot: number;
  priceTrail: { slot: number; price: number }[]; // sparse spot samples
}

interface HoldingNote {
  enteredSlot: number;
  peakRatio: number; // best mark/cost ratio seen
  bankedHalf: boolean;
  exitSentSlot: number; // last slot we sent a sell for this mint (-1 = never)
}

// ------------------------------------------------------------------- state

const watched = new Map<string, Watch>();
const notes = new Map<string, HoldingNote>();
const cooledUntil = new Map<string, number>();
const stoppedOut = new Set<string>(); // never re-enter a mint that stopped us
let entriesOpened = 0;
let startingCash = 0n;

// ----------------------------------------------------------------- helpers

function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** Spot price in SOL per token from the virtual reserves (ratio use only). */
function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * What selling `tokens` would roughly return right now, walking the constant
 * product curve and shaving an allowance for curve fees. This is a mark for
 * exit decisions, not a quote — slippage protection on the order is separate.
 */
function exitMarkLamports(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
): bigint {
  if (tokens === 0n || virtualToken === 0n) return 0n;
  const gross = (virtualQuote * tokens) / (virtualToken + tokens);
  return (gross * 9_850n) / 10_000n; // ~1.5% fee allowance
}

/** Fold this batch's trade events into the per-mint watch records. */
function observe(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!watched.has(event.mint)) {
        watched.set(event.mint, {
          prints: [],
          firstSeenSlot: event.slot,
          lastTradeSlot: event.slot,
          priceTrail: [],
        });
      }
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    let watch = watched.get(event.mint);
    if (watch === undefined) {
      watch = {
        prints: [],
        firstSeenSlot: event.slot,
        lastTradeSlot: event.slot,
        priceTrail: [],
      };
      watched.set(event.mint, watch);
    }
    watch.lastTradeSlot = event.slot;
    watch.prints.push({
      slot: event.slot,
      user: event.user,
      buy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / 1e9,
    });
    const price = spotPrice(
      BigInt(event.virtual_quote_reserves),
      BigInt(event.virtual_token_reserves),
    );
    const trail = watch.priceTrail;
    if (trail.length === 0 || event.slot - trail[trail.length - 1].slot >= 60) {
      trail.push({ slot: event.slot, price });
    }
  }
  // Prune anything too old to matter, and drop watches that went quiet and
  // hold nothing — the universe is large and memory should stay boring.
  const horizon = batch.slot - OBSERVE_SLOTS;
  for (const [mint, watch] of watched) {
    while (watch.prints.length > 0 && watch.prints[0].slot < horizon) {
      watch.prints.shift();
    }
    while (
      watch.priceTrail.length > 1 &&
      watch.priceTrail[0].slot < batch.slot - MOMENTUM_LOOKBACK - 300
    ) {
      watch.priceTrail.shift();
    }
    if (batch.slot - watch.lastTradeSlot > 6_000 && !notes.has(mint)) {
      watched.delete(mint);
    }
  }
}

interface Breadth {
  distinctBuyers: number;
  buyTrades: number;
  buySol: number;
  sellSol: number;
  topBuyerShare: number;
  distinctSellers: number;
}

/** Summarise who has actually been trading a mint inside the window. */
function breadthOf(watch: Watch): Breadth {
  const buyers = new Map<string, number>();
  const sellers = new Set<string>();
  let buyTrades = 0;
  let buySol = 0;
  let sellSol = 0;
  for (const print of watch.prints) {
    if (print.buy) {
      buyTrades += 1;
      buySol += print.sol;
      buyers.set(print.user, (buyers.get(print.user) ?? 0) + print.sol);
    } else {
      sellSol += print.sol;
      sellers.add(print.user);
    }
  }
  let top = 0;
  for (const amount of buyers.values()) if (amount > top) top = amount;
  return {
    distinctBuyers: buyers.size,
    buyTrades,
    buySol,
    sellSol,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    distinctSellers: sellers.size,
  };
}

/** Price change over the momentum lookback, or null without an old sample. */
function momentumOf(watch: Watch, nowSlot: number, nowPrice: number): number | null {
  let then: number | null = null;
  for (const sample of watch.priceTrail) {
    if (sample.slot <= nowSlot - MOMENTUM_LOOKBACK) then = sample.price;
    else break;
  }
  if (then === null || then <= 0 || nowPrice <= 0) return null;
  return nowPrice / then - 1;
}

// ------------------------------------------------------------------- exits

/**
 * Decide sells for everything currently held. Exits are checked before any
 * new entry is even considered: protecting paper PnL already made (or
 * cutting a loss while the curve still has depth) outranks finding the next
 * candidate. One sell per mint per batch, and never while a sell for that
 * mint is still in flight.
 */
function planExits(state: BotState, orders: OrderInput[]): void {
  const sellInFlight = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
  }

  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let note = notes.get(mint);
    if (note === undefined) {
      // A position appeared without our note (shouldn't happen, but a fill
      // racing a restart of our bookkeeping must not strand it unmanaged).
      note = {
        enteredSlot: state.slot,
        peakRatio: 1,
        bankedHalf: false,
        exitSentSlot: -1,
      };
      notes.set(mint, note);
    }
    if (sellInFlight.has(mint)) continue;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;

    const mark = exitMarkLamports(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    const ratio =
      holding.cost_lamports > 0n
        ? Number(mark) / Number(holding.cost_lamports)
        : 1;
    if (ratio > note.peakRatio) note.peakRatio = ratio;
    const gain = ratio - 1;
    const heldSlots = state.slot - note.enteredSlot;

    // Breadth collapse: the crowd that justified entry is now leaving in
    // size. Only meaningful while the position is not already deep green —
    // a profitable exit is governed by the take-profit ladder instead.
    const watch = watched.get(mint);
    let crowdLeaving = false;
    if (watch !== undefined && gain < FIRST_TAKE) {
      const recent = watch.prints.filter((p) => p.slot >= state.slot - 300);
      let recentBuy = 0;
      let recentSell = 0;
      const recentSellers = new Set<string>();
      for (const print of recent) {
        if (print.buy) recentBuy += print.sol;
        else {
          recentSell += print.sol;
          recentSellers.add(print.user);
        }
      }
      crowdLeaving =
        recentSellers.size >= 6 && recentSell > 2.2 * Math.max(recentBuy, 0.05);
    }

    let sellFraction: number | null = null;
    let reason = '';
    if (gain <= STOP_LOSS) {
      sellFraction = 1;
      reason = 'stop-loss';
      stoppedOut.add(mint);
    } else if (gain >= SECOND_TAKE) {
      sellFraction = 1;
      reason = 'second take-profit';
    } else if (gain >= FIRST_TAKE && !note.bankedHalf) {
      sellFraction = 0.5;
      reason = 'first take-profit, banking half';
      note.bankedHalf = true;
    } else if (
      note.peakRatio - 1 >= TRAIL_ARM &&
      ratio <= note.peakRatio * (1 - TRAIL_GIVEBACK)
    ) {
      sellFraction = 1;
      reason = 'trailing give-back';
    } else if (crowdLeaving) {
      sellFraction = 1;
      reason = 'buyer breadth collapsed';
    } else if (heldSlots >= HARD_HOLD_SLOTS) {
      sellFraction = 1;
      reason = 'hard time stop';
    } else if (heldSlots >= STALE_SLOTS && gain < STALE_MIN_GAIN) {
      sellFraction = 1;
      reason = 'stale hold, capital recycled';
    }

    if (sellFraction === null) continue;
    const amount =
      sellFraction >= 1
        ? holding.token_amount
        : (holding.token_amount * BigInt(Math.round(sellFraction * 1_000))) / 1_000n;
    if (amount === 0n) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    note.exitSentSlot = state.slot;
    if (sellFraction >= 1) {
      cooledUntil.set(mint, state.slot + COOLDOWN_SLOTS);
    }
    console.error(
      `slot ${state.slot} sell ${reason}: mint ${mint.slice(0, 8)} gain ${(gain * 100).toFixed(1)}%`,
    );
  }

  // Forget notes for mints we no longer hold and have nothing pending in.
  for (const mint of notes.keys()) {
    if (!state.positions.has(mint) && !sellInFlight.has(mint)) {
      const note = notes.get(mint);
      if (note !== undefined && state.slot - note.exitSentSlot > 30) {
        notes.delete(mint);
      }
    }
  }
}

// ----------------------------------------------------------------- entries

/** Equity mark: free cash plus what held positions would exit for now. */
function equityLamports(state: BotState): bigint {
  let total = state.freeCashLamports();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') {
      total += BigInt(pending.order.quote_lamports);
    }
  }
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    total += exitMarkLamports(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
  }
  return total;
}

interface Candidate {
  mint: string;
  score: number;
}

/**
 * Scan watched curves for one that clears every breadth and depth gate.
 * Candidates are ranked by a simple quality score — more distinct buyers,
 * deeper reserves, healthier buy/sell balance — and at most one new position
 * is opened per batch, so a single euphoric slot cannot fill the book.
 */
function planEntry(state: BotState, orders: OrderInput[]): void {
  if (entriesOpened >= MAX_ENTRIES_TOTAL) return;
  if (orders.length >= state.hello.caps.max_orders_per_batch) return;
  if (state.committedPositionCount() >= MAX_CONCURRENT) return;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
  if (startingCash > 0n) {
    const equityRatio = Number(equityLamports(state)) / Number(startingCash);
    if (equityRatio < EQUITY_FLOOR) return; // drawdown guard: sit on hands
  }

  const candidates: Candidate[] = [];
  for (const [mint, watch] of watched) {
    if (state.positions.has(mint) || notes.has(mint)) continue;
    if (stoppedOut.has(mint)) continue;
    const cooled = cooledUntil.get(mint);
    if (cooled !== undefined && state.slot < cooled) continue;
    if (state.slot - watch.lastTradeSlot > FRESH_SLOTS) continue;
    if (state.slot - watch.firstSeenSlot < 350) continue; // let it prove itself

    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL) continue;

    const breadth = breadthOf(watch);
    if (breadth.distinctBuyers < MIN_DISTINCT_BUYERS) continue;
    if (breadth.buyTrades < MIN_BUY_TRADES) continue;
    if (breadth.topBuyerShare > MAX_TOP_BUYER_SHARE) continue;
    if (breadth.buySol < MIN_BUY_TO_SELL * Math.max(breadth.sellSol, 0.05)) continue;
    if (breadth.buySol - breadth.sellSol < MIN_NET_INFLOW_SOL) continue;

    const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const momentum = momentumOf(watch, state.slot, price);
    if (momentum === null) continue;
    if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) continue;

    const score =
      breadth.distinctBuyers * 2 +
      Math.min(solOf(curve.real_quote_reserves), 60) * 0.6 +
      Math.min(breadth.buySol / Math.max(breadth.sellSol, 0.05), 8) * 3 +
      momentum * 10 -
      breadth.topBuyerShare * 25;
    candidates.push({ mint, score });
  }
  if (candidates.length === 0) return;
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const freeCash = state.freeCashLamports();
  for (const candidate of candidates) {
    const cap = state.maxBuyLamports(candidate.mint);
    if (cap === 0n) continue;
    // Size: the smallest of (a) most of the per-order reserve cap, (b) a
    // fixed slice of free cash, (c) an absolute clip. Small on purpose —
    // beating hold-cash needs a few good trades, not one heroic one.
    let size = (cap * 82n) / 100n;
    const cashSlice = BigInt(Math.floor(Number(freeCash) * CASH_FRACTION_PER_ENTRY));
    if (cashSlice < size) size = cashSlice;
    const clipCap = BigInt(Math.floor(MAX_CLIP_SOL * 1e9));
    if (clipCap < size) size = clipCap;
    if (size < BigInt(Math.floor(MIN_CLIP_SOL * 1e9))) continue;
    if (size + state.txFeeLamports() > freeCash) continue;

    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    notes.set(candidate.mint, {
      enteredSlot: state.slot,
      peakRatio: 1,
      bankedHalf: false,
      exitSentSlot: -1,
    });
    entriesOpened += 1;
    console.error(
      `slot ${state.slot} buy ${solOf(size).toFixed(3)} SOL mint ${candidate.mint.slice(0, 8)} score ${candidate.score.toFixed(1)}`,
    );
    return; // one new position per batch, however tempting the rest look
  }
}

// -------------------------------------------------------------------- main

await runBot({
  onHello(state) {
    startingCash = BigInt(state.hello.capital.lamports);
    console.error(
      `hello: capital ${solOf(startingCash).toFixed(3)} SOL, caps ` +
        `${state.hello.caps.max_open_positions} positions / ` +
        `${state.hello.caps.max_order_bps_of_real_reserve}bps / ` +
        `${state.hello.caps.max_orders_per_batch} orders per batch`,
    );
  },
  onBatch(state, batch) {
    observe(batch);
    const orders: OrderInput[] = [];
    planExits(state, orders);
    planEntry(state, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
  onDone(state, done) {
    console.error(
      `done (${done.reason}) at slot ${state.slot}: entries opened ${entriesOpened}, ` +
        `cash ${solOf(state.cash).toFixed(4)} SOL`,
    );
  },
});
