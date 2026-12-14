import type { BasketView, ProposalView } from "./chain";

export interface Check { code: string; name: string; pass: boolean | null; detail: string }

// Order in which the program evaluates the checks. It stops at the first failure,
// so anything after a rejection was never evaluated (and NAV may not have been computed).
const ORDER = ["E8", "E1", "E2", "E3", "E4", "E5", "E6", "E7"];
const CODE_OF: Record<number, string> = { 1: "E1", 2: "E2", 3: "E3", 4: "E4", 5: "E5", 6: "E6", 7: "E7", 8: "E8", 9: "E9" };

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
  const all: Check[] = [
    { code: "E8", name: "Not paused", pass: true, detail: "kill switch off" },
    { code: "E1", name: "Fresh quote", pass: age <= l.maxSnapshotAgeSecs && age >= -60, detail: `${fmtAge(age)} old at proposal (max ${l.maxSnapshotAgeSecs}s)` },
    { code: "E2", name: "Allowed tokens", pass: notAllowed.length === 0, detail: notAllowed.length ? `${notAllowed.join(", ")} not in basket` : "all legs in your basket" },
    { code: "E3", name: "Trade size", pass: maxLeg <= l.maxTradeBpsOfNav, detail: `largest leg ${(maxLeg / 100).toFixed(2)}% of NAV (max ${(l.maxTradeBpsOfNav / 100).toFixed(2)}%)` },
    { code: "E4", name: "Slippage", pass: maxSlip <= l.maxSlippageBps, detail: `worst ${maxSlip} bps (max ${l.maxSlippageBps})` },
    { code: "E5", name: "Daily turnover", pass: true, detail: `${(p.turnoverBps / 100).toFixed(2)}% this proposal (cap ${(l.dailyTurnoverCapBps / 100).toFixed(0)}%/day)` },
    { code: "E6", name: "Real drift", pass: p.maxDriftBps >= l.driftThresholdBps, detail: `max drift ${(p.maxDriftBps / 100).toFixed(2)}% (min ${(l.driftThresholdBps / 100).toFixed(2)}%)` },
    { code: "E7", name: "Premium", pass: buyPrem <= l.maxPremiumBps, detail: `buys at most ${buyPrem} bps over peers (max ${l.maxPremiumBps})` },
  ];
  if (p.status !== "rejected") return all;
  const failed = CODE_OF[p.rejectCode];
  if (failed === "E9") {
    return [...all.slice(0, 2), { code: "E9", name: "Well formed", pass: false, detail: "missing quote, price mismatch or overflow: rejected" }];
  }
  const stop = ORDER.indexOf(failed);
  return all.map((c, i) => (i < stop ? c : i === stop ? { ...c, pass: false, detail: c.code === "E8" ? "kill switch was ON" : c.detail } : { ...c, pass: null, detail: `not evaluated (program stopped at ${failed})` }));
}

export const fmtUsd = (n: number, d = 2) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: d, maximumFractionDigits: d });
export const fmtPct = (bps: number, d = 1) => `${(bps / 100).toFixed(d)}%`;
export const explorer = (sigOrAddr: string, kind: "tx" | "address" = "tx") => `https://explorer.solana.com/${kind}/${sigOrAddr}?cluster=devnet`;

/** Quote age at proposal. The on-chain clock can trail wall-clock time by a few seconds, so very fresh quotes can read 0 or slightly negative. */
export const fmtAge = (secs: number) => (secs <= 0 ? "<1s" : `${secs}s`);
export const AGE_TIP = "Age of the CoinGecko quote when the agent made this proposal, measured with Solana's on-chain clock. That clock can trail real time by a few seconds, so a quote fetched just before the transaction shows as <1s.";
