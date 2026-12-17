// FlowGate: a deterministic pump.fun paper-trading bot for a 6-hour replay window.
//
// Most fresh bonding curves die quietly, and the ones that pay do so in a short burst of broad,
// one-sided buying. Chasing any coin that merely crosses a size threshold buys the median coin,
// which is down double digits within minutes; the fees (about 1.25% per side) finish the job.
// So this bot is picky. It never snipes a create and never buys a quiet coin. A coin must
// already hold real SOL, and over a trailing 90-second window it must show substantial gross
// buy volume from many distinct buyers, a lopsided buy/sell split, no single dominant seller,
// and a price that has risen through the window without going fully parabolic. Only then does
// it spend, in tranches capped by the harness's per-batch size limit, adding only while the
// tape stays one-sided and the position is not underwater.
//
// Exits are mechanical and fast, because in this market winners reverse as violently as they
// rise: scale out a fraction into the first strong gain, trail the peak tightly, cut losers at
// a fixed loss, leave when the tape flips to distribution or goes silent, and never hold long.
// Exit orders accept any slippage -- getting out matters more than quibbling over the fill --
// while entry orders are slippage-capped, since a rejected chase costs nothing.
//
// Guardrails on the unseen final window: a round trip of at least 0.01 SOL on at least 20
// distinct coins, max drawdown at most 50%, net PnL above 0 after fees. Turnover at this
// selectivity clears the coin bar with room to spare in 6 hours, and a pacing rule relaxes the
// entry bar only if the distinct-coin count falls behind schedule. Per-coin and total exposure
// caps keep several consecutive losers from threatening the drawdown gate.
//
// Determinism: no clock, no randomness, no network. Every decision is a pure function of the
// event stream, so the two grader executions produce identical action logs.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
const P = {
  // Entry selectivity (trailing flow window).
  windowSec: 90,
  minRealSol: 3.5,
  maxRealSol: 80,
  minAgeSec: 45,
  maxAgeSec: 5400,
  minWindowBuySol: 2.0,
  minBuyShare: 0.8,
  minWindowBuyers: 10,
  minWindowTrades: 12,
  minMomentum: 0.1,
  maxMomentum: 0.9,
  maxPriceMultiple: 9,
  maxSingleSellShare: 0.45,
  // Sizing.
  firstTrancheSol: 0.18, // small probe first: most entries are losers, keep them cheap
  addTrancheSol: 0.25, // then pyramid the ones that prove themselves
  maxMintSol: 1.0,
  maxExposureSol: 3.2,
  minTicketSol: 0.03,
  addCooldownSec: 25,
  addMinReturn: 0.0, // only pyramid a position that is at least breaking even
  buySlippageBps: 900,
  sellSlippageBps: 10000,
  // Exits.
  scaleOutAt: 0.35, // sell a fraction once estimated return reaches +35%
  scaleOutFraction: 0.5,
  trailArmAt: 0.2,
  trailGiveBack: 0.15,
  stopLoss: -0.14,
  softHoldSec: 900,
  softHoldMinReturn: 0.05,
  hardHoldSec: 1800,
  staleSec: 200,
  flipSellSol: 0.45,
  flipRatio: 2.0,
  flipMaxReturn: 0.12, // distribution flip only exits a position not already winning big
  // Pacing toward the 20-coin bar on a 6-hour (21600s) window.
  windowTotalSec: 21600,
  targetCoins: 30,
  paceRelax: 0.55,
};

const SOL = Number(LAMPORTS_PER_SOL);

// ------------------------------------------------------------------ tape state
interface TapeEvent {
  ts: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  createdTs: number | null;
  firstTs: number;
  lastTradeTs: number;
  firstPrice: number;
  peakPrice: number;
  tape: TapeEvent[];
  traded: boolean;
}

interface OpenTrade {
  mint: string;
  firstBuyTs: number;
  lastAddTs: number;
  scaledOut: boolean;
  peakValueSol: number;
  peakReturn: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const open = new Map<string, OpenTrade>();
let startTs: number | null = null;
let nowTs = 0;
let distinctTraded = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function coinFor(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdTs: null,
      firstTs: ts,
      lastTradeTs: ts,
      firstPrice: 0,
      peakPrice: 0,
      tape: [],
      traded: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  trades: number;
  biggestSell: number;
  startPrice: number;
}

function windowStats(c: Coin, seconds: number): WindowStats {
  const from = nowTs - seconds;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestSell = 0;
  let startPrice = 0;
  const buyers = new Set<string>();
  for (const e of c.tape) {
    if (e.ts < from) {
      startPrice = e.price;
      continue;
    }
    if (startPrice === 0) startPrice = e.price;
    trades += 1;
    if (e.isBuy) {
      buySol += e.sol;
      buyers.add(e.user);
    } else {
      sellSol += e.sol;
      if (e.sol > biggestSell) biggestSell = e.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size, trades, biggestSell, startPrice };
}

/** Behind the pace the 20-coin bar needs? Then the entry bar drops. */
function behindPace(): boolean {
  if (startTs === null) return false;
  const elapsed = nowTs - startTs;
  if (elapsed < 1200) return false;
  const expected = (elapsed / P.windowTotalSec) * P.targetCoins;
  return distinctTraded < expected * 0.8;
}

/** Does this coin's tape show broad one-sided buying right now? */
function entrySignal(c: Coin, realSol: number, price: number): boolean {
  const relax = behindPace() ? P.paceRelax : 1;
  const age = nowTs - (c.createdTs ?? c.firstTs);
  if (age < P.minAgeSec || age > P.maxAgeSec) return false;
  if (realSol < P.minRealSol * relax || realSol > P.maxRealSol) return false;
  if (c.firstPrice > 0 && price / c.firstPrice > P.maxPriceMultiple) return false;
  const w = windowStats(c, P.windowSec);
  if (w.trades < Math.ceil(P.minWindowTrades * relax)) return false;
  if (w.buySol < P.minWindowBuySol * relax) return false;
  if (w.buyers < Math.ceil(P.minWindowBuyers * relax)) return false;
  const share = w.buySol / Math.max(w.buySol + w.sellSol, 1e-9);
  if (share < (relax < 1 ? 0.65 : P.minBuyShare)) return false;
  if (w.biggestSell > P.maxSingleSellShare * w.buySol) return false;
  if (w.startPrice <= 0) return false;
  const momentum = price / w.startPrice - 1;
  if (momentum < P.minMomentum * relax || momentum > P.maxMomentum) return false;
  return true;
}

/** Estimated sell proceeds of a holding, in SOL, net of roughly 1.25% curve fees. */
function estValueSol(
  held: { token_amount: bigint },
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint },
): number {
  const tokens = Number(held.token_amount);
  const gross =
    (Number(curve.virtual_quote_reserves) * tokens) /
    (Number(curve.virtual_token_reserves) + tokens) /
    SOL;
  return gross * 0.9875;
}

// ------------------------------------------------------------------ the bot
await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // 1. Fold this batch's events into the tape.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (startTs === null && ts > 0) startTs = ts;
      if (ts > nowTs) nowTs = ts;
      const c = coinFor(e.mint, ts);
      if (e.event === 'CreateEvent') {
        c.createdTs = ts;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice === 0) c.firstPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice === 0) c.firstPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        c.lastTradeTs = ts;
        c.tape.push({
          ts,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: p,
        });
        while (c.tape.length > 0 && c.tape[0].ts < nowTs - 360) c.tape.shift();
        touched.add(e.mint);
      }
    }
    if (batch.events.length === 0) return orders;

    // 2. Reconcile open-trade bookkeeping with what the account actually holds.
    for (const [mint, trade] of open) {
      const held = state.positions.get(mint);
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (held === undefined && !pendingBuy) open.delete(mint);
      else if (held !== undefined) {
        trade.sellPending = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
      }
    }

    const exposureSol = (): number => {
      let total = 0;
      for (const held of state.positions.values()) total += Number(held.cost_lamports) / SOL;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') total += Number(BigInt(p.order.quote_lamports)) / SOL;
      }
      return total;
    };

    // 3. Exits first: freeing a slot matters more than opening a new trade.
    for (const [mint, held] of state.positions) {
      const trade = open.get(mint);
      if (trade === undefined || trade.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(held.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueSol = estValueSol(held, curve);
      const ret = valueSol / costSol - 1;
      if (valueSol > trade.peakValueSol) trade.peakValueSol = valueSol;
      if (ret > trade.peakReturn) trade.peakReturn = ret;

      const c = coins.get(mint);
      const heldSec = nowTs - trade.firstBuyTs;
      const w = c === undefined ? null : windowStats(c, 60);
      const flipped =
        w !== null &&
        w.sellSol >= P.flipSellSol &&
        w.sellSol >= P.flipRatio * Math.max(w.buySol, 0.01);
      const stale = c !== undefined && nowTs - c.lastTradeTs > P.staleSec;

      let sellFraction = 0;
      if (ret <= P.stopLoss) sellFraction = 1;
      else if (
        trade.peakReturn >= P.trailArmAt &&
        valueSol <= trade.peakValueSol * (1 - P.trailGiveBack)
      )
        sellFraction = 1;
      else if (flipped && ret < P.flipMaxReturn) sellFraction = 1;
      else if (stale) sellFraction = 1;
      else if (heldSec > P.hardHoldSec) sellFraction = 1;
      else if (heldSec > P.softHoldSec && ret < P.softHoldMinReturn) sellFraction = 1;
      else if (!trade.scaledOut && ret >= P.scaleOutAt) sellFraction = P.scaleOutFraction;

      if (sellFraction > 0 && orders.length < caps.max_orders_per_batch) {
        const amount =
          sellFraction >= 1
            ? held.token_amount
            : (held.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: amount,
            max_slippage_bps: P.sellSlippageBps,
          });
          trade.sellPending = true;
          if (sellFraction < 1) trade.scaledOut = true;
        }
      }
    }

    // 4. Pyramid adds on positions whose tape is still one-sided and not underwater.
    for (const [mint, held] of state.positions) {
      const trade = open.get(mint);
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (trade === undefined || c === undefined || curve === undefined || curve.complete)
        continue;
      if (trade.sellPending || trade.scaledOut) continue;
      if (nowTs - trade.lastAddTs < P.addCooldownSec) continue;
      const costSol = Number(held.cost_lamports) / SOL;
      if (costSol >= P.maxMintSol || exposureSol() >= P.maxExposureSol) continue;
      const ret = estValueSol(held, curve) / Math.max(costSol, 1e-9) - 1;
      if (ret < P.addMinReturn) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!entrySignal(c, realSol, price)) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const ticketSol = Math.min(P.addTrancheSol, P.maxMintSol - costSol, capSol);
      if (ticketSol < P.minTicketSol) continue;
      const amount = BigInt(Math.floor(ticketSol * SOL));
      if (state.freeCashLamports() < amount + txFee) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
      trade.lastAddTs = nowTs;
    }

    // 5. New entries, strongest window flow first.
    let slots = caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && exposureSol() < P.maxExposureSol) {
      const candidates: { c: Coin; buySol: number }[] = [];
      for (const mint of touched) {
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.traded || state.positions.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (!entrySignal(c, realSol, price)) continue;
        candidates.push({ c, buySol: windowStats(c, P.windowSec).buySol });
      }
      candidates.sort((a, b) => b.buySol - a.buySol);
      for (const { c } of candidates) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (exposureSol() >= P.maxExposureSol) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const ticketSol = Math.min(P.firstTrancheSol, capSol);
        if (ticketSol < Math.max(P.minTicketSol, 0.015)) continue;
        const amount = BigInt(Math.floor(ticketSol * SOL));
        if (state.freeCashLamports() < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: P.buySlippageBps,
        });
        c.traded = true;
        distinctTraded += 1;
        open.set(c.mint, {
          mint: c.mint,
          firstBuyTs: nowTs,
          lastAddTs: nowTs,
          scaledOut: false,
          peakValueSol: 0,
          peakReturn: 0,
          sellPending: false,
        });
        slots -= 1;
      }
    }

    return orders;
  },
});
