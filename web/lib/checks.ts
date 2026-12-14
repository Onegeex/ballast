import type { BasketView, ProposalView } from "./chain";

export interface Check { code: string; name: string; pass: boolean; detail: string }

/** Re-derives each guardrail for display. The program's recorded status is the authority. */
export function proposalChecks(p: ProposalView, b: BasketView): Check[] {
  const l = b.limits;
  const age = p.createdAt - p.snapshotTs;
  const targetMints = new Set(b.targets.map((t) => t.mint));
  const nav = p.navUsd || 1;
  const legBps = p.legs.map((x) => Math.floor((x.notionalUsd * 10_000) / nav));
  const maxLeg = Math.max(0, ...legBps);
  const maxSlip = Math.max(0, ...p.legs.map((x) => x.estSlippageBps));
  const buyPrem = Math.max(0, ...p.legs.filter((x) => x.side === "buy").map((x) => Math.abs(p.quotes.find((q) => q.mint === x.mint)?.premiumBps ?? 0)));
  const notAllowed = p.legs.filter((x) => !targetMints.has(x.mint)).map((x) => x.symbol);
  return [
    { code: "E8", name: "Not paused", pass: !(p.status === "rejected" && p.rejectCode === 8), detail: p.rejectCode === 8 ? "kill switch was on" : "kill switch off" },
    { code: "E1", name: "Fresh quote", pass: age <= l.maxSnapshotAgeSecs && age >= -60, detail: `${age}s old at proposal (max ${l.maxSnapshotAgeSecs}s)` },
    { code: "E2", name: "Allowed tokens", pass: notAllowed.length === 0, detail: notAllowed.length ? `${notAllowed.join(", ")} not in basket` : "all legs in your basket" },
    { code: "E3", name: "Trade size", pass: maxLeg <= l.maxTradeBpsOfNav, detail: `largest leg ${(maxLeg / 100).toFixed(2)}% of NAV (max ${(l.maxTradeBpsOfNav / 100).toFixed(2)}%)` },
    { code: "E4", name: "Slippage", pass: maxSlip <= l.maxSlippageBps, detail: `worst ${maxSlip} bps (max ${l.maxSlippageBps})` },
    { code: "E5", name: "Daily turnover", pass: !(p.status === "rejected" && p.rejectCode === 5), detail: `${(p.turnoverBps / 100).toFixed(2)}% this proposal (cap ${(l.dailyTurnoverCapBps / 100).toFixed(0)}%/day)` },
    { code: "E6", name: "Real drift", pass: p.maxDriftBps >= l.driftThresholdBps, detail: `max drift ${(p.maxDriftBps / 100).toFixed(2)}% (min ${(l.driftThresholdBps / 100).toFixed(2)}%)` },
    { code: "E7", name: "Premium", pass: buyPrem <= l.maxPremiumBps, detail: `buys at most ${buyPrem} bps over peers (max ${l.maxPremiumBps})` },
  ];
}

export const fmtUsd = (n: number, d = 2) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: d, maximumFractionDigits: d });
export const fmtPct = (bps: number, d = 1) => `${(bps / 100).toFixed(d)}%`;
export const explorer = (sigOrAddr: string, kind: "tx" | "address" = "tx") => `https://explorer.solana.com/${kind}/${sigOrAddr}?cluster=devnet`;
