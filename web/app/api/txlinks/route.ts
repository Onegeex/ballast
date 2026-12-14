import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { RPC, basketPda, proposalPda, PROGRAM_ID } from "@/lib/chain";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Maps each proposal of a basket to its propose / execute transaction.
// Two RPC calls per basket per 30 s, shared by every viewer, instead of one call per row per browser.
type Links = Record<string, { propose?: string; execute?: string; dismiss?: string }>;
const cache = new Map<string, { at: number; links: Links }>();
const known = new Map<string, { kind: "propose" | "execute" | "dismiss"; proposal: string }>(); // finalized: never changes

export async function GET(req: Request) {
  let owner: PublicKey;
  try { owner = new PublicKey(new URL(req.url).searchParams.get("owner") || ""); }
  catch { return NextResponse.json({ error: "owner required" }, { status: 400 }); }
  const key = owner.toBase58();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return NextResponse.json({ links: hit.links, cached: true });

  try {
    const conn = new Connection(RPC, "confirmed");
    const basket = basketPda(owner);
    const sigs = (await conn.getSignaturesForAddress(basket, { limit: 60 })).filter((s) => !s.err);
    const unknown = sigs.map((s) => s.signature).filter((s) => !known.has(s));
    if (unknown.length) {
      const txs = await conn.getParsedTransactions(unknown, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      // Key by the transaction's own signature: the public RPC can return batch results out of order.
      txs.forEach((tx) => {
        if (!tx) return;
        const sig = tx.transaction.signatures[0];
        const logs = tx.meta?.logMessages ?? [];
        const kind = logs.some((l) => l.includes("Instruction: ProposeRebalance")) ? "propose"
          : logs.some((l) => l.includes("Instruction: ExecuteRebalance")) ? "execute"
          : logs.some((l) => l.includes("Instruction: DismissProposal")) ? "dismiss" : null;
        if (!kind) return;
        const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
        const prop = keys.find((k) => k !== basket.toBase58() && isProposalOf(k, basket));
        if (prop) known.set(sig, { kind, proposal: prop });
      });
    }
    const links: Links = {};
    for (const s of sigs) {
      const k = known.get(s.signature);
      if (k) (links[k.proposal] ??= {})[k.kind] = s.signature;
    }
    cache.set(key, { at: Date.now(), links });
    return NextResponse.json({ links });
  } catch (e) {
    if (hit) return NextResponse.json({ links: hit.links, stale: true });
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}

const pdaCache = new Map<string, Set<string>>();
function isProposalOf(addr: string, basket: PublicKey): boolean {
  const b = basket.toBase58();
  let set = pdaCache.get(b);
  if (!set) { set = new Set(); pdaCache.set(b, set); }
  if (set.size < 600) for (let i = set.size; i < 600; i++) set.add(proposalPda(basket, i).toBase58());
  return set.has(addr);
}
void PROGRAM_ID;
