import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { propose, RateLimitError, type Mode } from "@/lib/agent";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const MODES: Mode[] = ["normal", "oversized", "stale", "not_allowed"];
// Per-instance limits (a first line; the chain-based limits in lib/agent.ts are authoritative).
const last = new Map<string, number>();
const ipHits = new Map<string, number[]>();
const IP_LIMIT = 12; // proposals per IP per 10 minutes per instance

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
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const now0 = Date.now();
  const hits = (ipHits.get(ip) || []).filter((t) => now0 - t < 600_000);
  if (hits.length >= IP_LIMIT) return NextResponse.json({ error: "Too many proposals from your network. Try again in a few minutes." }, { status: 429 });
  hits.push(now0); ipHits.set(ip, hits);
  const k = owner.toBase58();
  const now = Date.now();
  if (now - (last.get(k) ?? 0) < 15_000) return NextResponse.json({ error: "Slow down: one proposal every 15 seconds per basket." }, { status: 429 });
  last.set(k, now);
  try {
    const r = await propose(owner, mode);
    const body = JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch (e) {
    const status = e instanceof RateLimitError ? 429 : 500;
    return NextResponse.json({ error: (e as Error).message }, { status });
  }
}
