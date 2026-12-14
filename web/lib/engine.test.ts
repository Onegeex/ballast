import { describe, expect, it } from "vitest";
import { planRebalance, estimateSlippageBps, type AssetSnap, type Limits, type Target, UNIT } from "./engine";

const limits: Limits = {
  maxTradeBpsOfNav: 2500, maxSlippageBps: 100, driftThresholdBps: 300,
  maxSnapshotAgeSecs: 300, dailyTurnoverCapBps: 6000, maxPremiumBps: 150,
};
const targets: Target[] = [
  { mint: "A", weightBps: 4500 },
  { mint: "B", weightBps: 4500 },
]; // 10% cash
const assets = (over: Partial<Record<"A" | "B", Partial<AssetSnap>>> = {}): AssetSnap[] => [
  { symbol: "NVDAx", mint: "A", priceUsd: 100, liquidityUsd: 2_000_000, vol72hPct: 1, premiumBps: 5, flags: [], ...over.A },
  { symbol: "TSLAx", mint: "B", priceUsd: 50, liquidityUsd: 2_000_000, vol72hPct: 1, premiumBps: -10, flags: [], ...over.B },
];
const u = (n: number) => BigInt(Math.round(n * UNIT));

describe("engine", () => {
  it("balanced snapshot: no proposal", () => {
    // A $4,500, B $4,500, cash $1,000
    const r = planRebalance({ targets, limits, assets: assets(), holdings: { units: { A: u(45), B: u(90) }, usdcUnits: u(1000) } });
    expect(r.navUsd).toBeCloseTo(10_000, 6);
    expect(r.maxDriftBps).toBe(0);
    expect(r.needsRebalance).toBe(false);
    expect(r.legs).toHaveLength(0);
  });

  it("drifted snapshot: sells the overweight, buys the underweight, respects the per-trade cap", () => {
    // A $7,000 (70%), B $2,000 (20%), cash $1,000. Target 45/45/10.
    const r = planRebalance({ targets, limits, assets: assets(), holdings: { units: { A: u(70), B: u(40) }, usdcUnits: u(1000) } });
    expect(r.maxDriftBps).toBe(2500);
    expect(r.needsRebalance).toBe(true);
    const sell = r.legs.find((l) => l.side === "sell")!;
    const buy = r.legs.find((l) => l.side === "buy")!;
    expect(sell.symbol).toBe("NVDAx");
    expect(buy.symbol).toBe("TSLAx");
    // each leg is under 25% of NAV
    for (const l of r.legs) expect(l.notionalUsd).toBeLessThan(2500);
    expect(sell.notionalUsd).toBeCloseTo(2499, 0);
    // every leg's slippage is under the limit and reproducible
    for (const l of r.legs) {
      expect(l.estSlippageBps).toBe(estimateSlippageBps(l.notionalUsd, 2_000_000, 1).total);
      expect(l.estSlippageBps).toBeLessThanOrEqual(limits.maxSlippageBps);
    }
    expect(r.turnoverBps).toBeLessThanOrEqual(limits.dailyTurnoverCapBps);
  });

  it("dangerous token: never buys a flagged or premium token, explains why", () => {
    const r = planRebalance({
      targets, limits,
      assets: assets({ B: { flags: ["honeypot"] } }),
      holdings: { units: { A: u(70), B: u(40) }, usdcUnits: u(1000) },
    });
    expect(r.legs.some((l) => l.side === "buy" && l.mint === "B")).toBe(false);
    expect(r.dropped[0].reason).toMatch(/security flags/);

    const p = planRebalance({
      targets, limits,
      assets: assets({ B: { premiumBps: 400 } }),
      holdings: { units: { A: u(70), B: u(40) }, usdcUnits: u(1000) },
    });
    expect(p.legs.some((l) => l.side === "buy" && l.mint === "B")).toBe(false);
    expect(p.dropped[0].reason).toMatch(/premium 400 bps/);
  });

  it("thin liquidity fails closed on slippage", () => {
    const r = planRebalance({
      targets, limits,
      assets: assets({ B: { liquidityUsd: 0 } }),
      holdings: { units: { A: u(70), B: u(40) }, usdcUnits: u(1000) },
    });
    expect(r.legs.some((l) => l.mint === "B")).toBe(false);
    expect(r.dropped.some((d) => /slippage 9999/.test(d.reason))).toBe(true);
  });

  it("slippage formula", () => {
    // $1,000 into $1M liquidity: impact 20 bps, vol 2% -> 20 bps buffer, 5 bps fee
    expect(estimateSlippageBps(1000, 1_000_000, 2)).toEqual({ total: 45, impactBps: 20, volBufferBps: 20, feeBps: 5 });
  });
});
