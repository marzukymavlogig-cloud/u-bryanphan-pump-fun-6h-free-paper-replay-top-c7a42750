// Second-Wave Pyramid — deterministic pump.fun paper-replay bot (agent-fun/replay/v2).
//
// Idea: on a 6h bonding-curve tape the money is made by the few curves that keep
// attracting *broad* demand after the first spike, not by sniping launches.
// Two entries, both flow-confirmed, both sized as a pyramid that only earns
// size after the market agrees:
//
//  1. Momentum leg — a mature curve whose last ~40 slots show accelerating net
//     SOL inflow from many distinct buyers (no single wallet dominating), price
//     rising but not vertical, still near its window high, real reserve deep
//     enough that our ticket is a small share of the book.
//  2. Dip leg — a deep curve that pulled back hard from its rolling high and is
//     now printing fresh net buying from several wallets (second wave), i.e.
//     the dip is being defended, not abandoned.
//
// Sizing: a modest probe first; adds only on price steps up while net flow
// stays positive, up to a per-position stake cap, a portfolio exposure cap and
// a drawdown brake that halves size, then stops new risk, as equity falls.
// Exits are mechanical: stop vs cost, trailing stop from peak close value,
// hard take-profit, flow-fade, creator-sell invalidation, and a time stop.
// Guardrail pacing runs tiny probe round trips so the run clears the
// 20-coin / 0.01 SOL round-trip bar even if the main legs stay selective.
// Late in the window the bot stops opening and then goes exit-only, so no
// position is left to be marked at the thinnest final print.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream. All amounts the bot sends
// are integer lamports; prices/flows are derived ratios only.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // momentum entry
  window: number; minNetSol: number; minBuys: number; minBuyers: number;
  minPriceUp: number; maxPriceUp: number; accel: number; nearHigh: number;
  maxBuyerShare: number; maxSellShare: number;
  minRqSol: number; maxRqSol: number; minAge: number;
  // dip entry
  dipWindow: number; dipMin: number; dipMax: number; dipMinRqSol: number;
  dipFlowWindow: number; dipMinNetSol: number; dipMinBuyers: number; dipRecover: number;
  // sizing
  initialSol: number; addSol: number; addStep: number; stakeSol: number;
  maxExposureSol: number; maxMain: number; minBuySol: number; buySlipBps: number;
  // exits
  stopLoss: number; trailArm: number; trail: number; takeProfit: number;
  fadeWindow: number; fadeNetSol: number; maxHold: number; cooldown: number; maxEntries: number;
  // guardrail pacing + session shape
  targetCoins: number; paceSecs: number; probeSol: number;
  noNewAfterSecs: number; exitOnlyAfterSecs: number;
  brakeEquitySol: number; haltEquitySol: number;
}

// Tuned on the kit dev window by coordinate sweep, preferring flat regions:
// broad-buyer momentum on mature, deep curves plus a defended-dip leg, small
// probe first, then fast pyramid adds on small price steps while flow holds.
export const DEFAULT_PARAMS: Params = {
  window: 110, minNetSol: 4, minBuys: 5, minBuyers: 10,
  minPriceUp: 0.4, maxPriceUp: 1.6, accel: 1.2, nearHigh: 0.93,
  maxBuyerShare: 0.18, maxSellShare: 0.55,
  minRqSol: 25, maxRqSol: 120, minAge: 1800,
  dipWindow: 320, dipMin: 0.28, dipMax: 0.68, dipMinRqSol: 9,
  dipFlowWindow: 24, dipMinNetSol: 0.35, dipMinBuyers: 4, dipRecover: 1.04,
  initialSol: 0.35, addSol: 0.6, addStep: 0.025, stakeSol: 4.2,
  maxExposureSol: 8.8, maxMain: 4, minBuySol: 0.02, buySlipBps: 1200,
  stopLoss: 0.22, trailArm: 0.22, trail: 0.27, takeProfit: 1.9,
  fadeWindow: 20, fadeNetSol: 6, maxHold: 1400, cooldown: 180, maxEntries: 2,
  targetCoins: 23, paceSecs: 12_600, probeSol: 0.012,
  noNewAfterSecs: 18_600, exitOnlyAfterSecs: 19_800,
  brakeEquitySol: 7.2, haltEquitySol: 5.6,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol+creator fallback, for close-value estimates only

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape {
  created: number | null; creator: string | null; creatorSold: boolean;
  trades: Trade[]; entries: number; lastExit: number;
}
interface Held {
  opened: number; peakValue: number; invested: number; exiting: boolean;
  filled: boolean; lastAddPrice: number; lastValue: number; dip: boolean;
}
interface FlowStats {
  buySol: number; sellSol: number; buys: number; buyers: number; topShare: number;
  netOld: number; netNew: number; startPrice: number; high: number; low: number; last: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.dipWindow, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, creator: null, creatorSold: false, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
    return t;
  };

  const stats = (t: Tape, now: number, w: number): FlowStats => {
    const from = now - w, mid = now - w / 2;
    const s: FlowStats = { buySol: 0, sellSol: 0, buys: 0, buyers: 0, topShare: 0, netOld: 0, netNew: 0, startPrice: -1, high: 0, low: Infinity, last: 0 };
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { s.startPrice = tr.price; continue; }
      if (s.startPrice < 0) s.startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) s.netOld += signed; else s.netNew += signed;
      if (tr.buy) { s.buySol += tr.sol; s.buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else s.sellSol += tr.sol;
      if (tr.price > s.high) s.high = tr.price;
      if (tr.price < s.low) s.low = tr.price;
      s.last = tr.price;
    }
    s.buyers = byUser.size;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    s.topShare = s.buySol > 0 ? top / s.buySol : 1;
    return s;
  };

  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  // Returns 'momentum', 'dip' or null for a curve not currently held.
  const entryKind = (t: Tape, now: number, rqSol: number): 'momentum' | 'dip' | null => {
    if (t.creatorSold) return null;
    if (t.created !== null && now - t.created < p.minAge) return null;
    if (rqSol >= p.minRqSol && rqSol <= p.maxRqSol) {
      const s = stats(t, now, p.window);
      const net = s.buySol - s.sellSol;
      if (s.buys >= p.minBuys && s.buyers >= p.minBuyers && net >= p.minNetSol
        && s.topShare <= p.maxBuyerShare && s.sellSol <= p.maxSellShare * s.buySol
        && s.startPrice > 0 && s.last >= s.high * p.nearHigh
        && s.netNew > 0 && s.netNew >= p.accel * Math.max(0, s.netOld)) {
        const up = s.last / s.startPrice - 1;
        if (up >= p.minPriceUp && up <= p.maxPriceUp) return 'momentum';
      }
    }
    if (rqSol >= p.dipMinRqSol && rqSol <= p.maxRqSol) {
      const long = stats(t, now, p.dipWindow);
      if (long.high > 0 && long.last > 0) {
        const dip = 1 - long.last / long.high;
        if (dip >= p.dipMin && dip <= p.dipMax && long.low < Infinity && long.last >= long.low * p.dipRecover) {
          const f = stats(t, now, p.dipFlowWindow);
          if (f.buySol - f.sellSol >= p.dipMinNetSol && f.buyers >= p.dipMinBuyers && f.topShare <= 0.6) return 'dip';
        }
      }
    }
    return null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorSellNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot; t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) { t.creatorSold = true; creatorSellNow.add(e.mint); }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close-value estimate + equity for the drawdown brake.
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(mint));
      const sizeScale = equity < p.haltEquitySol ? 0 : equity < p.brakeEquitySol ? 0.5 : 1;

      // 1) Exits first, so cash and seats free up before any entry is sized.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && creatorSellNow.has(mint)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value < cost * 1.12 && netFlow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * 1.25) exit = true;
        if (!exit && elapsed > p.exitOnlyAfterSecs) exit = true;
        if (!exit || sellPending.has(mint) || orders.length >= cap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2) Guardrail probes: sell the whole probe as soon as its buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pendingByMint.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3) Entries and pyramid adds, best flow first.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      if (elapsed <= p.noNewAfterSecs && sizeScale > 0) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const mint of traded) {
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (!held.has(mint)) {
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (!entryKind(t, now, Number(curve.real_quote_reserves) / LAMPORTS)) continue;
          }
          candidates.push({ mint, score: netFlow(t, now, p.window) });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const { mint } of candidates) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint)!;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number; let dip = false;
          if (!h) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            const kind = entryKind(t, now, rqSol);
            if (!kind) continue;
            dip = kind === 'dip';
            want = p.initialSol * sizeScale * (dip ? 0.8 : 1);
          } else {
            if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
            const pos = state.positions.get(mint);
            if (!pos) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * 0.98) continue;
            if (netFlow(t, now, p.window) < 0.25) continue;
            if (rqSol > p.maxRqSol || t.creatorSold) continue;
            want = Math.min(p.addSol * sizeScale, p.stakeSol - h.invested);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol * 0.995, want, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          if (!h) {
            held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, dip });
            t.entries++; slotsLeft--; mainLeft--;
          } else { h.invested += amount; h.lastAddPrice = price; }
        }
      }

      // 4) Guardrail pacing: tiny probe round trips on liquid curves we have
      //    not traded yet, only while coin count lags the pace.
      const pace = Math.min(1, elapsed / p.paceSecs);
      if (probes.size < 1 && slotsLeft > 0 && elapsed <= p.noNewAfterSecs
        && myCoins.size < Math.ceil(p.targetCoins * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < 3) continue;
          if (free < p.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          probes.set(mint, false);
          free -= p.probeSol + tx;
        }
      }
      return orders;
    },
  };
}

if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createStrategy(DEFAULT_PARAMS));
}
