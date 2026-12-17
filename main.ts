// Pump.fun 6H Paper Sprint (Dec 17) — probe, prove, press.
//
// Design, from the Dec 13 post-mortem of this same template: paid places
// went to pyramid/ladder bots (+28 SOL at 46% DD won; a careful 0.5 SOL
// single-ticket bot made -0.179 at 2.7% DD and ranked mid-board). Sizing
// is the ranking variable; only the top 10 of thousands pay, so the bot
// is built for the right tail, not for a smooth equity curve:
//
//   1. PROBE a proven runner (big run off create, healthy pullback from
//      a peak no more than 40 slots old, buy-heavy last-12-trade flow,
//      creator not sold) with a moderate ticket capped by the
//      1%-of-real-reserve order cap. Fresh-inflow momentum entries and
//      stale peaks both measured toxic on dev and are not traded.
//   2. PRESS it only on high proof: ladder adds at +60/+140/+260% mark
//      vs blended cost, each add near the coin's peak (strength, not
//      dips), sized off current equity so wins compound. Earlier rungs
//      (+12/+25/+40%) all measured worse — adds into merely-warm coins
//      are how the pyramid dies; no half-out at +10% either (measured
//      worse), winners are pressed or trailed out whole.
//   3. EXIT on a trailing stop off the peak mark, a hard -7% stop before
//      the position ever proves itself, a stall timer, a creator dump,
//      or a long hold cap. An equity guard stops new probes/adds well
//      before the 50% drawdown guardrail can trip.
//   4. PACER: tiny 0.012 SOL round trips on liquid coins, paced across
//      the window, only until the >=20-coin guardrail is safely covered
//      by real trades. No scout tier: it bled fees and slots last time.
//
// Deterministic: no clock, no environment, no randomness. One reply per
// batch on stdout; amounts are decimal strings.

const SOL = 1_000_000_000;
const FEE_MARK = 0.9875; // spot mark net of ~1.25% curve fees on exit

// --- tunables (measured variants edit these) ---
const PROBE_PULLBACK_SOL = 0.55;
const ADD_SOL = 0.80; // order cap binds above this on dev
const ADD_RUNGS = [1.6, 2.4, 3.6]; // high-proof only: 1.12/1.25/1.4 first rungs all measured worse
const HARD_STOP = 0.87; // exit if mark/cost below this before proving (0.85-0.89 all beat 0.93 on dev; pullback entries dip past -7% before running)
const TRAIL = 0.82; // exit if mark falls to this share of peak mark (0.78-0.84 plateau once the stop widened)
const TRAIL_PROVEN_AT = 1.15; // trailing only arms above this peak ratio
const STALL_SLOTS = 120;
const HOLD_CAP_SLOTS = 2000; // non-binding on dev at 700; trail governs proven runners
const POS_COST_CAP_FRAC = 0.35; // one coin may hold at most this of equity
const NO_PROBE_EQUITY = 8.0;
const NO_ADD_EQUITY = 6.5;
const PACER_TARGET = 27;
const PACER_SOL = 0.012;

type Order = {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  seenCreate: boolean;
  createdSlot: number;
  createPrice: number;
  price: number;
  peakPrice: number;
  peakSlot: number;
  realSol: number;
  vQuote: number;
  vToken: number;
  creator: string;
  creatorSoldSlot: number; // -1 = never seen selling
  ticks: TradeTick[];
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  lastExitRatio: number;
  peakAtExit: number;
}

interface PosMeta {
  kind: 'probe' | 'pacer';
  firstSlot: number;
  rungsDone: number;
  lastAddSlot: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const posMeta = new Map<string, PosMeta>();
const pending = new Map<string, { mint: string; side: string; kind: string; sol: number }>();
const committedCoins = new Set<string>(); // filled buys >= 0.01 SOL
let cashLamports = 10 * SOL;
let positions = new Map<string, { tokens: number; cost: number }>();
let firstSlot = -1;
let orderSeq = 0;
let pacerMint: string | null = null;

function priceOf(vQuote: number, vToken: number): number {
  return vToken > 0 ? vQuote / vToken : 0;
}

function equitySol(): number {
  let eq = cashLamports / SOL;
  for (const [mint, p] of positions) {
    const c = coins.get(mint);
    if (c && c.price > 0) eq += (p.tokens * c.price * FEE_MARK) / SOL;
    else eq += p.cost / SOL;
  }
  return eq;
}

function markRatio(mint: string): number {
  const p = positions.get(mint);
  const c = coins.get(mint);
  if (!p || !c || p.cost <= 0 || c.price <= 0) return 1;
  return (p.tokens * c.price * FEE_MARK) / p.cost;
}

function flow(c: Coin, slot: number): { buys: number; net: number; maxSell: number; n: number } {
  // Last 12 trades only, and they must be recent: a wide slot window let
  // stale buy flow qualify dead coins (grade1: 60 churn trips, -1.21 SOL).
  let buys = 0;
  let net = 0;
  let maxSell = 0;
  let n = 0;
  for (const t of c.ticks.slice(-12)) {
    if (slot - t.slot > 140) continue;
    n++;
    if (t.buy) {
      buys++;
      net += t.sol;
    } else {
      net -= t.sol;
      if (t.sol > maxSell) maxSell = t.sol;
    }
  }
  return { buys, net, maxSell, n };
}

function maxBuySol(c: Coin): number {
  return c.realSol * 0.01; // 100 bps of real reserve, per batch
}

function freeCashSol(): number {
  let free = cashLamports / SOL;
  for (const p of pending.values()) {
    free -= 0.000105;
    if (p.side === 'buy') free -= p.sol;
  }
  return free;
}

function committedCount(): number {
  const s = new Set(committedCoins);
  for (const p of pending.values()) if (p.side === 'buy' && p.sol >= 0.01) s.add(p.mint);
  return s.size;
}

function buyOrder(mint: string, sol: number, kind: string, orders: Order[]): boolean {
  const lamports = Math.floor(sol * SOL);
  if (lamports < 10_000_000) return false;
  const id = `o${++orderSeq}`;
  orders.push({
    side: 'buy',
    client_id: id,
    mint,
    quote_lamports: String(lamports),
    max_slippage_bps: 700,
  });
  pending.set(id, { mint, side: 'buy', kind, sol: lamports / SOL });
  return true;
}

function sellAll(mint: string, orders: Order[]): boolean {
  const p = positions.get(mint);
  if (!p || p.tokens <= 0) return false;
  for (const q of pending.values()) if (q.mint === mint && q.side === 'sell') return false;
  const id = `o${++orderSeq}`;
  orders.push({
    side: 'sell',
    client_id: id,
    mint,
    token_amount: String(Math.floor(p.tokens)),
    max_slippage_bps: 1500,
  });
  pending.set(id, { mint, side: 'sell', kind: 'exit', sol: 0 });
  return true;
}

function onEvent(e: any, touched: Set<string>): void {
  const slot = e.slot as number;
  if (e.event === 'CreateEvent') {
    const vQ = Number(e.virtual_quote_reserves);
    const vT = Number(e.virtual_token_reserves);
    coins.set(e.mint, {
      mint: e.mint,
      seenCreate: true,
      createdSlot: slot,
      createPrice: priceOf(vQ, vT),
      price: priceOf(vQ, vT),
      peakPrice: priceOf(vQ, vT),
      peakSlot: slot,
      realSol: 0,
      vQuote: vQ,
      vToken: vT,
      creator: e.creator,
      creatorSoldSlot: -1,
      ticks: [],
      lastTradeSlot: slot,
      entries: 0,
      lastExitSlot: -1,
      lastExitRatio: 0,
      peakAtExit: 0,
    });
    return;
  }
  let c = coins.get(e.mint);
  if (!c) {
    // First seen mid-life (window opened before its create): anchor the
    // "create price" at first sight; run multiples then understate, which
    // only makes entries stricter.
    c = {
      mint: e.mint,
      seenCreate: false,
      createdSlot: slot,
      createPrice: 0,
      price: 0,
      peakPrice: 0,
      peakSlot: slot,
      realSol: 0,
      vQuote: 0,
      vToken: 0,
      creator: '',
      creatorSoldSlot: -1,
      ticks: [],
      lastTradeSlot: slot,
      entries: 0,
      lastExitSlot: -1,
      lastExitRatio: 0,
      peakAtExit: 0,
    };
    coins.set(e.mint, c);
  }
  if (e.event === 'CompleteEvent') {
    c.realSol = 0;
    return;
  }
  if (e.event !== 'TradeEvent') return;
  c.vQuote = Number(e.virtual_quote_reserves);
  c.vToken = Number(e.virtual_token_reserves);
  c.realSol = Number(e.real_quote_reserves) / SOL;
  c.price = priceOf(c.vQuote, c.vToken);
  if (c.createPrice <= 0) c.createPrice = c.price;
  if (c.price > c.peakPrice) {
    c.peakPrice = c.price;
    c.peakSlot = slot;
  }
  c.lastTradeSlot = slot;
  if (e.creator) c.creator = e.creator;
  const sol = Number(e.quote_amount) / SOL;
  if (!e.is_buy && c.creator && e.user === c.creator && c.creatorSoldSlot < 0) {
    c.creatorSoldSlot = slot;
  }
  c.ticks.push({ slot, buy: !!e.is_buy, sol });
  if (c.ticks.length > 28) c.ticks.splice(0, c.ticks.length - 28);
  touched.add(e.mint);
}

function onFill(f: any, slot: number): void {
  const p = pending.get(f.client_id);
  pending.delete(f.client_id);
  if (!p) return;
  const c = coins.get(f.mint);
  if (f.status !== 'filled') return;
  if (f.side === 'buy') {
    const spent = Number(f.quote_lamports) / SOL;
    if (spent >= 0.01) committedCoins.add(f.mint);
    if (!posMeta.has(f.mint)) {
      posMeta.set(f.mint, {
        kind: p.kind === 'pacer' ? 'pacer' : 'probe',
        firstSlot: slot,
        rungsDone: 0,
        lastAddSlot: slot,
        peakRatio: 1,
      });
      if (c) c.entries++;
    }
    if (p.kind === 'pacer') pacerMint = f.mint;
  }
}

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const eq = equitySol();
  const scale = Math.min(2.2, Math.max(0.6, eq / 10));

  // --- exits + adds on held positions ---
  for (const mint of [...positions.keys()]) {
    const c = coins.get(mint);
    const meta = posMeta.get(mint);
    if (!c || !meta) continue;
    const ratio = markRatio(mint);
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const age = slot - meta.firstSlot;

    if (meta.kind === 'pacer') {
      if (ratio >= 1.04 || ratio <= 0.96 || age >= 40) {
        if (sellAll(mint, orders)) {
          c.lastExitSlot = slot;
          c.lastExitRatio = ratio;
          c.peakAtExit = c.peakPrice;
          if (pacerMint === mint) pacerMint = null;
        }
      }
      continue;
    }

    const creatorDumped = c.creatorSoldSlot >= meta.firstSlot && c.creatorSoldSlot >= 0;
    let exit = false;
    if (creatorDumped && ratio < 1.6) exit = true;
    else if (meta.peakRatio > TRAIL_PROVEN_AT && ratio <= meta.peakRatio * TRAIL) exit = true;
    else if (meta.peakRatio <= TRAIL_PROVEN_AT && ratio <= HARD_STOP) exit = true;
    else if (age >= STALL_SLOTS && ratio < 1.03 && meta.peakRatio < 1.08) exit = true;
    else if (age >= HOLD_CAP_SLOTS) exit = true;
    if (exit) {
      if (sellAll(mint, orders)) {
        c.lastExitSlot = slot;
        c.lastExitRatio = ratio;
        c.peakAtExit = c.peakPrice;
      }
      continue;
    }

    // Ladder add: next rung crossed, price near peak, flow not collapsing,
    // equity guard clear, position cost cap respected.
    const rung = ADD_RUNGS[meta.rungsDone];
    if (
      rung !== undefined &&
      ratio >= rung &&
      slot - meta.lastAddSlot >= 8 &&
      eq >= NO_ADD_EQUITY &&
      c.creatorSoldSlot < 0 &&
      c.price >= c.peakPrice * 0.88 &&
      orders.length < 14
    ) {
      const f = flow(c, slot);
      const posCost = (positions.get(mint)?.cost ?? 0) / SOL;
      const room = POS_COST_CAP_FRAC * eq - posCost;
      const size = Math.min(ADD_SOL * scale, maxBuySol(c) * 0.97, room, freeCashSol() * 0.6);
      if (f.net > -0.6 && f.maxSell < 3 && size >= 0.05) {
        if (buyOrder(mint, size, 'add', orders)) {
          meta.rungsDone++;
          meta.lastAddSlot = slot;
        }
      }
    }
  }

  // --- probes on touched coins ---
  const heldOrPending = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') heldOrPending.add(p.mint);
  let newProbes = 0;
  if (eq >= NO_PROBE_EQUITY) { // a 900-slot probe cooldown measured worse (grade15)
    const candidates: { c: Coin; score: number; size: number }[] = [];
    for (const mint of touched) {
      if (heldOrPending.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || !c.seenCreate || c.createPrice <= 0 || c.price <= 0) continue;
      if (c.creatorSoldSlot >= 0) continue;
      const age = slot - c.createdSlot;
      if (age < 25 || age > 1800) continue;
      if (c.realSol < 18 || c.realSol > 120) continue;
      if (c.entries >= 2) continue;
      if (c.entries === 1) {
        // Re-entry only into a coin that paid us and made a new peak since.
        if (c.lastExitRatio < 1.05) continue;
        if (slot - c.lastExitSlot < 200) continue;
        if (c.peakPrice <= c.peakAtExit * 1.05) continue;
      }
      const run = c.peakPrice / c.createPrice;
      const now = c.price / c.createPrice;
      const pullback = 1 - c.price / c.peakPrice;
      const f = flow(c, slot);
      if (f.buys < 7 || f.net < 0.25 || f.maxSell >= 1.5) continue;

      let size = 0;
      let score = 0;
      const peakFresh = slot - c.peakSlot <= 40; // 320->40 monotonically better; 15 misses the runner
      // Pullback probe only: fresh-inflow momentum entries cost -1.26 SOL
      // on dev (grade3->grade4), an 18-40% pullback band also measured worse.
      if (!(run >= 2.5 && now >= 1.7 && pullback >= 0.12 && pullback <= 0.35 && peakFresh && age >= 40)) {
        continue;
      }
      size = PROBE_PULLBACK_SOL * scale;
      score = run + f.net;
      size = Math.min(size, maxBuySol(c) * 0.97, freeCashSol() * 0.35);
      if (size < 0.08) continue;
      candidates.push({ c, score, size });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (newProbes >= 2 || orders.length >= 14) break;
      if (heldOrPending.size >= 5) break;
      if (buyOrder(cand.c.mint, cand.size, 'probe', orders)) {
        heldOrPending.add(cand.c.mint);
        newProbes++;
      }
    }
  }

  // --- pacer: guardrail insurance only ---
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const desired = Math.min(PACER_TARGET, 3 + Math.floor(Math.max(0, elapsed - 3000) / 1700)); // delayed pacer measured worse
  const pacerBusy =
    pacerMint !== null && (positions.has(pacerMint) || [...pending.values()].some((p) => p.mint === pacerMint));
  if (!pacerBusy && committedCount() < desired && heldOrPending.size < 4 && orders.length < 15) {
    let best: Coin | null = null;
    for (const mint of touched) {
      if (heldOrPending.has(mint) || committedCoins.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.createPrice <= 0 || c.price <= 0) continue;
      if (c.creatorSoldSlot >= 0) continue;
      const age = slot - c.createdSlot;
      if (age < 80 || c.realSol < 6) continue;
      if (c.price / c.createPrice < 1.25) continue;
      const f = flow(c, slot);
      if (f.buys < 6 || f.net < 0.15 || f.maxSell >= 1.0) continue;
      if (maxBuySol(c) < PACER_SOL) continue;
      if (!best || c.realSol > best.realSol) best = c;
    }
    if (best) buyOrder(best.mint, PACER_SOL, 'pacer', orders);
  }

  return orders.slice(0, 16);
}

function prune(slot: number): void {
  if (coins.size < 4000) return;
  for (const [mint, c] of coins) {
    if (positions.has(mint)) continue;
    if (slot - c.lastTradeSlot > 8000) coins.delete(mint);
  }
}

async function main(): Promise<void> {
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cashLamports = Number(msg.capital?.lamports ?? 10 * SOL);
      } else if (msg.type === 'batch') {
        const slot = msg.slot as number;
        if (firstSlot < 0) firstSlot = slot;
        for (const f of msg.fills ?? []) onFill(f, slot);
        cashLamports = Number(msg.account?.cash_lamports ?? cashLamports);
        positions = new Map();
        for (const p of msg.account?.positions ?? []) {
          const tokens = Number(p.token_amount);
          if (tokens > 0) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
        }
        for (const mint of [...posMeta.keys()]) {
          if (!positions.has(mint) && ![...pending.values()].some((p) => p.mint === mint)) {
            posMeta.delete(mint);
          }
        }
        const touched = new Set<string>();
        for (const e of msg.events ?? []) onEvent(e, touched);
        for (const m of msg.marks ?? []) {
          const c = coins.get(m.mint);
          if (c) {
            c.vQuote = Number(m.virtual_quote_reserves);
            c.vToken = Number(m.virtual_token_reserves);
            c.realSol = Number(m.real_quote_reserves) / SOL;
            const p = priceOf(c.vQuote, c.vToken);
            if (p > 0) {
              c.price = p;
              if (p > c.peakPrice) {
                c.peakPrice = p;
                c.peakSlot = slot;
              }
            }
          }
        }
        const orders = decide(slot, touched);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
        prune(slot);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
