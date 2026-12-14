// Shared on-chain client for the browser and the server.
import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { Connection, PublicKey, type AccountMeta } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import idlJson from "@/idl/ballast.json";
import deployment from "./deployment.json";
import { ASSETS } from "./assets";

export const RPC = process.env.NEXT_PUBLIC_SOLANA_RPC || "https://api.devnet.solana.com";
export const IDL = idlJson as Idl;
export const PROGRAM_ID = new PublicKey(deployment.programId);
export const USDC_MINT = deployment.usdcMint ? new PublicKey(deployment.usdcMint) : PublicKey.default;
export const MOCK_MINTS: Record<string, string> = deployment.mints as Record<string, string>;
export const AGENT_PUBKEY = process.env.NEXT_PUBLIC_AGENT_PUBKEY || "";
/** Owner of the public demo basket shown to visitors without a wallet. */
export const DEMO_OWNER: string = (deployment as { demoOwner?: string }).demoOwner ?? "";

/** symbol -> devnet mock mint */
export function mockMint(symbol: string): PublicKey {
  const m = MOCK_MINTS[symbol];
  if (!m) throw new Error(`no devnet mint for ${symbol}`);
  return new PublicKey(m);
}
export function symbolForMint(mint: string): string {
  if (mint === deployment.usdcMint) return "USDC";
  return Object.entries(MOCK_MINTS).find(([, v]) => v === mint)?.[0] ?? mint.slice(0, 4) + "…";
}

export const basketPda = (owner: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("basket"), owner.toBuffer()], PROGRAM_ID)[0];
export const vaultPda = (basket: PublicKey, mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("vault"), basket.toBuffer(), mint.toBuffer()], PROGRAM_ID)[0];
export const proposalPda = (basket: PublicKey, id: number | bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(id));
  return PublicKey.findProgramAddressSync([Buffer.from("proposal"), basket.toBuffer(), b], PROGRAM_ID)[0];
};
export const mintAuthPda = () => PublicKey.findProgramAddressSync([Buffer.from("mint_auth")], PROGRAM_ID)[0];
export const faucetPda = (user: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("faucet"), user.toBuffer()], PROGRAM_ID)[0];

export function program(provider: AnchorProvider) {
  return new Program(IDL, provider);
}

/** Read-only program (no wallet) for fetching accounts. */
export function readonlyProgram(connection?: Connection) {
  const conn = connection ?? new Connection(RPC, "confirmed");
  const dummy = {
    publicKey: PublicKey.default,
    signTransaction: async () => { throw new Error("read-only"); },
    signAllTransactions: async () => { throw new Error("read-only"); },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Program(IDL, new AnchorProvider(conn, dummy as any, { commitment: "confirmed" }));
}

export interface BasketView {
  address: string;
  owner: string;
  agent: string;
  paused: boolean;
  targets: { mint: string; symbol: string; weightBps: number }[];
  limits: {
    maxTradeBpsOfNav: number; maxSlippageBps: number; driftThresholdBps: number;
    maxSnapshotAgeSecs: number; dailyTurnoverCapBps: number; maxPremiumBps: number;
  };
  turnoverTodayBps: number;
  dayIndex: number;
  proposalCount: number;
  executedCount: number;
  rejectedCount: number;
  balances: Record<string, string>; // mint -> base units (string)
  usdcUnits: string;
}

export interface ProposalView {
  address: string;
  id: number;
  status: "pending" | "rejected" | "executed" | "expired";
  rejectCode: number;
  snapshotHash: string;
  snapshotTs: number;
  createdAt: number;
  executedAt: number;
  navUsd: number;
  turnoverBps: number;
  maxDriftBps: number;
  quotes: { mint: string; symbol: string; priceUsd: number; premiumBps: number }[];
  legs: { mint: string; symbol: string; side: "sell" | "buy"; amount: string; priceUsd: number; estSlippageBps: number; notionalUsd: number }[];
}

const STATUS = ["pending", "rejected", "executed", "expired"] as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const n = (x: any) => (typeof x === "number" ? x : Number(x.toString()));

export async function fetchBasket(owner: PublicKey, connection?: Connection): Promise<BasketView | null> {
  const prog = readonlyProgram(connection);
  const addr = basketPda(owner);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = await (prog.account as any).basket.fetchNullable(addr);
  if (!b) return null;
  const conn = prog.provider.connection;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mints: PublicKey[] = b.targets.map((t: any) => t.mint as PublicKey);
  const vaults = [...mints, b.usdcMint as PublicKey].map((m) => vaultPda(addr, m));
  const infos = await conn.getMultipleParsedAccounts(vaults);
  const amt = (i: number) => {
    const d = infos.value[i]?.data;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return d && "parsed" in d ? String((d.parsed as any).info.tokenAmount.amount) : "0";
  };
  const balances: Record<string, string> = {};
  mints.forEach((m, i) => (balances[m.toBase58()] = amt(i)));
  return {
    address: addr.toBase58(),
    owner: b.owner.toBase58(),
    agent: b.agent.toBase58(),
    paused: b.paused,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    targets: b.targets.map((t: any) => ({ mint: t.mint.toBase58(), symbol: symbolForMint(t.mint.toBase58()), weightBps: n(t.weightBps) })),
    limits: {
      maxTradeBpsOfNav: n(b.limits.maxTradeBpsOfNav), maxSlippageBps: n(b.limits.maxSlippageBps),
      driftThresholdBps: n(b.limits.driftThresholdBps), maxSnapshotAgeSecs: n(b.limits.maxSnapshotAgeSecs),
      dailyTurnoverCapBps: n(b.limits.dailyTurnoverCapBps), maxPremiumBps: n(b.limits.maxPremiumBps),
    },
    turnoverTodayBps: n(b.turnoverTodayBps),
    dayIndex: n(b.dayIndex),
    proposalCount: n(b.proposalCount),
    executedCount: n(b.executedCount),
    rejectedCount: n(b.rejectedCount),
    balances,
    usdcUnits: amt(mints.length),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toProposalView(address: PublicKey, p: any): ProposalView {
  return {
    address: address.toBase58(),
    id: n(p.id),
    status: STATUS[p.status] ?? "pending",
    rejectCode: p.rejectCode,
    snapshotHash: Buffer.from(p.snapshotHash).toString("hex"),
    snapshotTs: n(p.snapshotTs),
    createdAt: n(p.createdAt),
    executedAt: n(p.executedAt),
    navUsd: n(p.navUsdE6) / 1e6,
    turnoverBps: p.turnoverBps,
    maxDriftBps: p.maxDriftBps,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    quotes: p.quotes.map((q: any) => ({ mint: q.mint.toBase58(), symbol: symbolForMint(q.mint.toBase58()), priceUsd: n(q.priceUsdE6) / 1e6, premiumBps: q.premiumBps })),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    legs: p.legs.map((l: any) => {
      const amount = BigInt(l.amount.toString());
      const price = BigInt(l.priceUsdE6.toString());
      return {
        mint: l.mint.toBase58(), symbol: symbolForMint(l.mint.toBase58()), side: l.side === 0 ? "sell" : "buy",
        amount: amount.toString(), priceUsd: Number(price) / 1e6, estSlippageBps: l.estSlippageBps,
        notionalUsd: Number((amount * price) / 1_000_000n) / 1e6,
      };
    }),
  };
}

export async function fetchProposals(owner: PublicKey, limit = 25, connection?: Connection): Promise<ProposalView[]> {
  const prog = readonlyProgram(connection);
  const basket = basketPda(owner);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = await (prog.account as any).basket.fetchNullable(basket);
  if (!b) return [];
  const count = n(b.proposalCount);
  const ids = Array.from({ length: Math.min(limit, count) }, (_, i) => count - 1 - i);
  const addrs = ids.map((id) => proposalPda(basket, id));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const accs: any[] = await (prog.account as any).proposal.fetchMultiple(addrs);
  return accs.map((p, i) => (p ? toProposalView(addrs[i], p) : null)).filter(Boolean) as ProposalView[];
}

/** remaining_accounts for propose: each target vault in order, then the USDC vault. */
export function proposeRemaining(basket: PublicKey, targetMints: PublicKey[]): AccountMeta[] {
  return [...targetMints, USDC_MINT].map((m) => ({ pubkey: vaultPda(basket, m), isSigner: false, isWritable: false }));
}

/** remaining_accounts for execute: [mint, vault] per leg, writable. */
export function executeRemaining(basket: PublicKey, legMints: PublicKey[]): AccountMeta[] {
  return legMints.flatMap((m) => [
    { pubkey: m, isSigner: false, isWritable: true },
    { pubkey: vaultPda(basket, m), isSigner: false, isWritable: true },
  ]);
}

export function allMockMints(): { symbol: string; mint: PublicKey }[] {
  return ASSETS.filter((a) => MOCK_MINTS[a.symbol]).map((a) => ({ symbol: a.symbol, mint: mockMint(a.symbol) }));
}

export function ata(owner: PublicKey, mint: PublicKey) {
  return getAssociatedTokenAddressSync(mint, owner);
}

export { BN, TOKEN_PROGRAM_ID };
