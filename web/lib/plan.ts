// Shared (browser + server): map a CoinGecko snapshot onto the basket's devnet mints and plan.
import { planRebalance, type AssetSnap, type EngineResult } from "./engine";
import { MOCK_MINTS, type BasketView } from "./chain";

export interface SnapshotLike {
  ts: number;
  assets: { symbol: string; priceUsd: number; liquidityUsd: number; vol72hPct: number; premiumVsPeersBps: number; flags: string[] }[];
}

export function engineAssets(s: SnapshotLike): AssetSnap[] {
  return s.assets
    .filter((a) => MOCK_MINTS[a.symbol])
    .map((a) => ({
      symbol: a.symbol, mint: MOCK_MINTS[a.symbol], priceUsd: a.priceUsd, liquidityUsd: a.liquidityUsd,
      vol72hPct: a.vol72hPct, premiumBps: a.premiumVsPeersBps, flags: a.flags,
    }));
}

export function planFor(basket: BasketView, s: SnapshotLike): EngineResult {
  const units: Record<string, bigint> = {};
  for (const [m, v] of Object.entries(basket.balances)) units[m] = BigInt(v);
  return planRebalance({
    targets: basket.targets.map((t) => ({ mint: t.mint, weightBps: t.weightBps })),
    limits: basket.limits,
    assets: engineAssets(s),
    holdings: { units, usdcUnits: BigInt(basket.usdcUnits) },
    turnoverTodayBps: basket.turnoverTodayBps,
  });
}
