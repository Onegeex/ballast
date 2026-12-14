// Ballast rebalance engine. Pure, deterministic functions: no LLM, no I/O.
// Every number the agent proposes comes out of here and can be reproduced
// from the snapshot JSON.

export const BPS = 10_000;
export const UNIT = 1_000_000; // all mock mints use 6 decimals

export type Side = "sell" | "buy";

export interface Limits {
  maxTradeBpsOfNav: number;
  maxSlippageBps: number;
  driftThresholdBps: number;
  maxSnapshotAgeSecs: number;
  dailyTurnoverCapBps: number;
  maxPremiumBps: number;
}

export interface Target {
  mint: string; // devnet mock mint
  weightBps: number;
}

export interface AssetSnap {
  symbol: string;
  mint: string; // devnet mock mint (the basket trades this)
  priceUsd: number;
  liquidityUsd: number; // mainnet pool liquidity for the real token
  vol72hPct: number; // stdev of hourly returns over 72h, in percent
  premiumBps: number; // vs other issuers' tokens for the same stock (signed)
  flags: string[];
}

export interface Holdings {
  units: Record<string, bigint>; // mint -> base units (6 dp)
  usdcUnits: bigint;
}

export interface EngineLeg {
  symbol: string;
  mint: string;
  side: Side;
  amount: bigint; // base units
  priceUsdE6: bigint;
  notionalUsd: number;
  estSlippageBps: number;
  slippageParts: { impactBps: number; volBufferBps: number; feeBps: number };
}

export interface DroppedLeg {
  symbol: string;
  side: Side;
  reason: string;
}

export interface Weights {
  symbol: string;
  mint: string;
  valueUsd: number;
  weightBps: number;
  targetBps: number;
  driftBps: number;
}

export interface EngineResult {
  navUsd: number;
  weights: Weights[];
  cash: { valueUsd: number; weightBps: number; targetBps: number; driftBps: number };
  maxDriftBps: number;
  needsRebalance: boolean;
  legs: EngineLeg[];
  dropped: DroppedLeg[];
  turnoverBps: number;
  notes: string[];
}

export const FEE_BPS = 5;
export const VOL_BUFFER_FACTOR = 0.1; // 10% of 72h hourly-return stdev, in bps

/**
 * Estimated slippage for a trade, in bps:
 *   impact     = 2 * tradeUsd / liquidityUsd   (constant-product pool, quote reserve ~ liquidity / 2)
 *   volBuffer  = 0.1 * vol72h                  (price can move while the owner approves)
 *   fee        = 5 bps
 * Unknown or zero liquidity gives the maximum (fail closed).
 */
export function estimateSlippageBps(tradeUsd: number, liquidityUsd: number, vol72hPct: number) {
  if (!(liquidityUsd > 0) || !(tradeUsd >= 0)) {
    return { total: 9999, impactBps: 9999, volBufferBps: 0, feeBps: FEE_BPS };
  }
  const impactBps = Math.ceil((2 * tradeUsd * BPS) / liquidityUsd);
  const volBufferBps = Math.ceil(Math.max(0, vol72hPct) * 100 * VOL_BUFFER_FACTOR);
  const total = Math.min(9999, impactBps + volBufferBps + FEE_BPS);
  return { total, impactBps, volBufferBps, feeBps: FEE_BPS };
}

export function toPriceE6(priceUsd: number): bigint {
  return BigInt(Math.round(priceUsd * UNIT));
}

/** USD value of base units at a 1e6-scaled price, computed exactly like the program does. */
export function notionalUsd(amount: bigint, priceE6: bigint): number {
  return Number((amount * priceE6) / BigInt(UNIT)) / UNIT;
}

export function computeWeights(targets: Target[], assets: AssetSnap[], h: Holdings) {
  const bySym = new Map(assets.map((a) => [a.mint, a]));
  const rows: Weights[] = [];
  let nav = Number(h.usdcUnits) / UNIT;
  for (const t of targets) {
    const a = bySym.get(t.mint);
    if (!a) throw new Error(`no snapshot data for target ${t.mint}`);
    const v = notionalUsd(h.units[t.mint] ?? 0n, toPriceE6(a.priceUsd));
    nav += v;
    rows.push({ symbol: a.symbol, mint: t.mint, valueUsd: v, weightBps: 0, targetBps: t.weightBps, driftBps: 0 });
  }
  const cashTarget = BPS - targets.reduce((s, t) => s + t.weightBps, 0);
  const cashVal = Number(h.usdcUnits) / UNIT;
  for (const r of rows) {
    r.weightBps = nav > 0 ? Math.floor((r.valueUsd * BPS) / nav) : 0;
    r.driftBps = r.weightBps - r.targetBps;
  }
  const cashW = nav > 0 ? Math.floor((cashVal * BPS) / nav) : 0;
  return {
    nav,
    rows,
    cash: { valueUsd: cashVal, weightBps: cashW, targetBps: cashTarget, driftBps: cashW - cashTarget },
  };
}

export interface EngineInput {
  targets: Target[];
  limits: Limits;
  assets: AssetSnap[];
  holdings: Holdings;
  turnoverTodayBps?: number;
}

export function planRebalance(input: EngineInput): EngineResult {
  const { targets, limits, assets, holdings } = input;
  const notes: string[] = [];
  const dropped: DroppedLeg[] = [];
  const { nav, rows, cash } = computeWeights(targets, assets, holdings);
  const maxDriftBps = rows.reduce((m, r) => Math.max(m, Math.abs(r.driftBps)), 0);
  const base: EngineResult = {
    navUsd: nav, weights: rows, cash, maxDriftBps, needsRebalance: false, legs: [], dropped, turnoverBps: 0, notes,
  };
  if (nav <= 0) {
    notes.push("Basket is empty.");
    return base;
  }
  if (maxDriftBps < limits.driftThresholdBps) {
    notes.push(`Max drift ${maxDriftBps} bps is under the ${limits.driftThresholdBps} bps threshold. No trade.`);
    return base;
  }
  base.needsRebalance = true;

  const asset = new Map(assets.map((a) => [a.mint, a]));
  const capUsd = Math.max(0, ((limits.maxTradeBpsOfNav - 1) * nav) / BPS);
  const remainingTurnoverBps = Math.max(0, limits.dailyTurnoverCapBps - (input.turnoverTodayBps ?? 0));

  type Raw = { r: Weights; a: AssetSnap; side: Side; usd: number };
  const raw: Raw[] = [];
  for (const r of rows) {
    const a = asset.get(r.mint)!;
    const diffUsd = ((r.targetBps - r.weightBps) * nav) / BPS;
    if (Math.abs(diffUsd) < 1) continue; // under $1: not worth a leg
    const side: Side = diffUsd < 0 ? "sell" : "buy";
    let usd = Math.abs(diffUsd);
    if (side === "buy") {
      if (a.flags.length > 0) {
        dropped.push({ symbol: a.symbol, side, reason: `security flags: ${a.flags.join(", ")}` });
        continue;
      }
      if (Math.abs(a.premiumBps) > limits.maxPremiumBps) {
        dropped.push({ symbol: a.symbol, side, reason: `premium ${a.premiumBps} bps vs peers exceeds ${limits.maxPremiumBps} bps` });
        continue;
      }
    }
    if (usd > capUsd) {
      notes.push(`${a.symbol} ${side} capped from $${usd.toFixed(2)} to $${capUsd.toFixed(2)} (max ${limits.maxTradeBpsOfNav} bps of NAV per trade).`);
      usd = capUsd;
    }
    raw.push({ r, a, side, usd });
  }

  // Respect the remaining daily turnover by scaling every leg down together.
  const totalBps = (raw.reduce((s, x) => s + x.usd, 0) * BPS) / nav;
  if (totalBps > remainingTurnoverBps) {
    const k = totalBps > 0 ? (remainingTurnoverBps * 0.98) / totalBps : 0;
    notes.push(`Scaled all legs by ${(k * 100).toFixed(1)}% to stay inside today's turnover cap.`);
    for (const x of raw) x.usd *= k;
  }

  // Buys are funded by cash above the cash target plus sell proceeds after slippage.
  const sells = raw.filter((x) => x.side === "sell");
  const buys = raw.filter((x) => x.side === "buy");
  const legs: EngineLeg[] = [];
  let proceeds = 0;
  for (const x of sells) {
    const leg = makeLeg(x.a, "sell", x.usd);
    if (leg.estSlippageBps > limits.maxSlippageBps) {
      dropped.push({ symbol: x.a.symbol, side: "sell", reason: `est. slippage ${leg.estSlippageBps} bps exceeds ${limits.maxSlippageBps} bps` });
      continue;
    }
    if (leg.amount > (holdings.units[x.a.mint] ?? 0n)) leg.amount = holdings.units[x.a.mint] ?? 0n;
    if (leg.amount === 0n) continue;
    leg.notionalUsd = notionalUsd(leg.amount, leg.priceUsdE6);
    proceeds += (leg.notionalUsd * (BPS - leg.estSlippageBps)) / BPS;
    legs.push(leg);
  }
  const cashFloor = (cash.targetBps * nav) / BPS;
  let budget = Math.max(0, cash.valueUsd - cashFloor) + proceeds;
  const wanted = buys.reduce((s, x) => s + x.usd, 0);
  const scale = wanted > 0 ? Math.min(1, (budget * 0.995) / (wanted * 1.02)) : 1;
  if (scale < 1 && buys.length) notes.push(`Buys scaled to ${(scale * 100).toFixed(1)}% of target to fit available cash.`);
  for (const x of buys) {
    const leg = makeLeg(x.a, "buy", x.usd * scale);
    if (leg.estSlippageBps > limits.maxSlippageBps) {
      dropped.push({ symbol: x.a.symbol, side: "buy", reason: `est. slippage ${leg.estSlippageBps} bps exceeds ${limits.maxSlippageBps} bps` });
      continue;
    }
    const cost = (leg.notionalUsd * (BPS + leg.estSlippageBps)) / BPS;
    if (leg.amount === 0n || cost > budget) continue;
    budget -= cost;
    legs.push(leg);
  }

  base.legs = legs;
  base.turnoverBps = legs.reduce((s, l) => s + Math.floor((l.notionalUsd * BPS) / nav), 0);
  if (legs.length === 0) notes.push("Drift is above threshold but every candidate leg was dropped.");
  return base;
}

function makeLeg(a: AssetSnap, side: Side, usd: number): EngineLeg {
  const priceUsdE6 = toPriceE6(a.priceUsd);
  const amount = priceUsdE6 > 0n ? BigInt(Math.floor((usd / a.priceUsd) * UNIT)) : 0n;
  const n = notionalUsd(amount, priceUsdE6);
  const s = estimateSlippageBps(n, a.liquidityUsd, a.vol72hPct);
  return {
    symbol: a.symbol,
    mint: a.mint,
    side,
    amount,
    priceUsdE6,
    notionalUsd: n,
    estSlippageBps: s.total,
    slippageParts: { impactBps: s.impactBps, volBufferBps: s.volBufferBps, feeBps: s.feeBps },
  };
}
