import { NextResponse } from "next/server";
import { premiumHistory } from "@/lib/coingecko";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  const symbol = new URL(req.url).searchParams.get("symbol") || "";
  try {
    return NextResponse.json({ symbol, series: await premiumHistory(symbol) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}
