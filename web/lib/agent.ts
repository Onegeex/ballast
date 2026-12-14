import "server-only";
import { AnchorProvider, BN, type Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, ComputeBudgetProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { buildSnapshot, snapshotHash } from "./coingecko";
import { toPriceE6, type AssetSnap, type EngineResult, type EngineLeg, UNIT, estimateSlippageBps, notionalUsd } from "./engine";
import { engineAssets, planFor } from "./plan";
import { RPC, PROGRAM_ID, basketPda, fetchBasket, mockMint, program, proposalPda, proposeRemaining, USDC_MINT } from "./chain";
import { ASSETS } from "./assets";

export type Mode = "normal" | "oversized" | "stale" | "not_allowed";

function agentKeypair(): Keypair {
  const sk = process.env.AGENT_SECRET_KEY;
  if (!sk) throw new Error("AGENT_SECRET_KEY is not set");
  return Keypair.fromSecretKey(bs58.decode(sk.trim()));
}

export function agentPubkey(): string {
  return agentKeypair().publicKey.toBase58();
}

export interface ProposeResult {
  mode: Mode;
  signature: string | null;
  proposalId: number | null;
  proposal: string | null;
  plan: EngineResult;
  snapshotTs: number;
  snapshotHash: string;
  submittedLegs: { symbol: string; side: string; amount: string; notionalUsd: number; estSlippageBps: number }[];
  note: string;
}

/**
 * The agent: snapshot -> deterministic plan -> propose_rebalance on-chain.
 * Non-normal modes simulate a misbehaving agent so the program's guardrails
 * can be seen rejecting it. They never change any market number; they only
 * change what the agent tries to submit, and the UI labels them as such.
 */
export async function propose(owner: PublicKey, mode: Mode): Promise<ProposeResult> {
  const conn = new Connection(RPC, "confirmed");
  const basket = await fetchBasket(owner, conn);
  if (!basket) throw new Error("No basket for this wallet yet.");
  const kp = agentKeypair();
  if (basket.agent !== kp.publicKey.toBase58()) throw new Error("This basket's agent is not the Ballast agent.");

  const snap = await buildSnapshot(); // throws when prices are missing: no snapshot, no proposal
  const hash = snapshotHash(snap);
  const plan = planFor(basket, snap);
  const assets = engineAssets(snap);
  const byMint = new Map(assets.map((a) => [a.mint, a]));

  let legs: EngineLeg[] = plan.legs;
  let snapshotTs = snap.ts;
  let note = "";

  if (mode === "normal") {
    if (!plan.needsRebalance || legs.length === 0) {
      return {
        mode, signature: null, proposalId: null, proposal: null, plan, snapshotTs, snapshotHash: hash.toString("hex"),
        submittedLegs: [], note: plan.notes.join(" ") || "Nothing to propose.",
      };
    }
    note = "Agent proposal from the deterministic engine.";
  } else if (mode === "oversized") {
    // Try to put 60% of NAV into one stock in a single buy leg.
    const target = [...plan.weights].sort((a, b) => b.targetBps - a.targetBps)[0];
    const a = byMint.get(target.mint)!;
    const usd = plan.navUsd * 0.6;
    const price = toPriceE6(a.priceUsd);
    const amount = BigInt(Math.floor((usd / a.priceUsd) * UNIT));
    const n = notionalUsd(amount, price);
    const s = estimateSlippageBps(n, a.liquidityUsd, a.vol72hPct);
    legs = [{ symbol: a.symbol, mint: a.mint, side: "buy", amount, priceUsdE6: price, notionalUsd: n, estSlippageBps: s.total, slippageParts: { impactBps: s.impactBps, volBufferBps: s.volBufferBps, feeBps: s.feeBps } }];
    note = `Simulated misbehaving agent: one buy of ${a.symbol} worth ${((n / plan.navUsd) * 100).toFixed(1)}% of NAV.`;
  } else if (mode === "stale") {
    legs = plan.legs.length ? plan.legs : fallbackLeg(plan, byMint);
    snapshotTs = snap.ts - 3600;
    note = "Simulated misbehaving agent: submits real prices but claims they are from one hour ago.";
  } else if (mode === "not_allowed") {
    const base = plan.legs.length ? plan.legs[0] : fallbackLeg(plan, byMint)[0];
    // USDC is never a basket target, so trading it as an asset must be refused.
    legs = [{ ...base, mint: USDC_MINT.toBase58(), symbol: "USDC" }];
    note = "Simulated misbehaving agent: tries to trade a token that is not in your basket.";
  }

  // Minimal server wallet (Anchor's NodeWallet is not in the bundled build).
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  const wallet = { publicKey: kp.publicKey, payer: kp, signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx), signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign) } as unknown as Wallet;
  const prov = new AnchorProvider(conn, wallet, { commitment: "confirmed" });
  const prog = program(prov);
  const basketAddr = basketPda(owner);
  const id = basket.proposalCount;
  const targetMints = basket.targets.map((t) => new PublicKey(t.mint));
  const quotes = basket.targets.map((t) => {
    const a = byMint.get(t.mint);
    return { mint: new PublicKey(t.mint), priceUsdE6: new BN((a ? toPriceE6(a.priceUsd) : 0n).toString()), premiumBps: a?.premiumBps ?? 0 };
  });
  const ixLegs = legs.map((l) => ({
    mint: new PublicKey(l.mint), side: l.side === "sell" ? 0 : 1, amount: new BN(l.amount.toString()),
    priceUsdE6: new BN(l.priceUsdE6.toString()), estSlippageBps: l.estSlippageBps,
  }));
  const proposal = proposalPda(basketAddr, id);
  const sig = await prog.methods
    .proposeRebalance(new BN(id), Array.from(hash), new BN(snapshotTs), quotes, ixLegs)
    .accountsPartial({ agent: kp.publicKey, basket: basketAddr, proposal })
    .remainingAccounts(proposeRemaining(basketAddr, targetMints))
    .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })])
    .rpc();

  return {
    mode, signature: sig, proposalId: id, proposal: proposal.toBase58(), plan, snapshotTs, snapshotHash: hash.toString("hex"),
    submittedLegs: legs.map((l) => ({ symbol: l.symbol, side: l.side, amount: l.amount.toString(), notionalUsd: l.notionalUsd, estSlippageBps: l.estSlippageBps })),
    note,
  };
}

function fallbackLeg(plan: EngineResult, byMint: Map<string, AssetSnap>): EngineLeg[] {
  const w = [...plan.weights].sort((a, b) => b.valueUsd - a.valueUsd)[0];
  const a = byMint.get(w.mint)!;
  const price = toPriceE6(a.priceUsd);
  const amount = BigInt(Math.floor(((plan.navUsd * 0.05) / a.priceUsd) * UNIT));
  const n = notionalUsd(amount, price);
  const s = estimateSlippageBps(n, a.liquidityUsd, a.vol72hPct);
  return [{ symbol: a.symbol, mint: a.mint, side: "sell", amount, priceUsdE6: price, notionalUsd: n, estSlippageBps: s.total, slippageParts: { impactBps: s.impactBps, volBufferBps: s.volBufferBps, feeBps: s.feeBps } }];
}

export { PROGRAM_ID, ASSETS, mockMint };
