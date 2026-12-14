import { NextResponse } from "next/server";
import { buildSnapshot, snapshotHash } from "@/lib/coingecko";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    const s = await buildSnapshot();
    return NextResponse.json({ ...s, snapshotHash: snapshotHash(s).toString("hex") }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    // Fail closed: no snapshot means no proposal.
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}
