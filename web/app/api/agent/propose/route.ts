import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { propose, type Mode } from "@/lib/agent";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const MODES: Mode[] = ["normal", "oversized", "stale", "not_allowed"];
const last = new Map<string, number>();

export async function POST(req: Request) {
  let owner: PublicKey;
  let mode: Mode = "normal";
  try {
    const body = await req.json();
    owner = new PublicKey(String(body.owner));
    if (body.mode && MODES.includes(body.mode)) mode = body.mode;
  } catch {
    return NextResponse.json({ error: "Body must be { owner: <base58 pubkey>, mode? }" }, { status: 400 });
  }
  const k = owner.toBase58();
  const now = Date.now();
  if (now - (last.get(k) ?? 0) < 8_000) return NextResponse.json({ error: "Slow down: one proposal every 8 seconds per basket." }, { status: 429 });
  last.set(k, now);
  try {
    const r = await propose(owner, mode);
    const body = JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
