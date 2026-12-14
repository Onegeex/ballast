import "server-only";
import { createHash } from "crypto";
import { ASSETS, type AssetDef } from "./assets";

// Server-side only. The key never reaches the browser.
// COINGECKO_PLAN=pro (paid plans) uses pro-api; the default "demo" uses the Demo host (30 calls/min),
// so prices are cached 60s and pool/OHLCV/info data 10-60 min.
const PLAN = (process.env.COINGECKO_PLAN || "demo").toLowerCase();
const BASE = PLAN === "demo" ? "https://api.coingecko.com/api/v3" : "https://pro-api.coingecko.com/api/v3";
const HEADER = PLAN === "demo" ? "x-cg-demo-api-key" : "x-cg-pro-api-key";
const PRICE_TTL = PLAN === "demo" ? 60_000 : 25_000;

export class CoinGeckoError extends Error {}

const cache = new Map<string, { at: number; data: unknown }>();
const inflight = new Map<string, Promise<unknown>>();

/** When the cached response for a path was fetched (ms), or now. */
export function fetchedAt(path: string): number {
  return cache.get(path)?.at ?? Date.now();
}

export async function cg<T>(path: string, ttlMs: number): Promise<T> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new CoinGeckoError("COINGECKO_API_KEY is not set");
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data as T;
  const running = inflight.get(path);
  if (running) return running as Promise<T>;
  const p = (async () => {
    const res = await fetch(BASE + path, { headers: { [HEADER]: key, accept: "application/json" }, cache: "no-store" });
    if (!res.ok) throw new CoinGeckoError(`CoinGecko ${res.status} on ${path.split("?")[0]}`);
    const data = await res.json();
    cache.set(path, { at: Date.now(), data });
    return data;
  })().finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p as Promise<T>;
}

interface Market { id: string; symbol: string; current_price: number; last_updated: string; image: string; price_change_percentage_24h: number | null }
interface PoolsResp { data: { id: string; attributes: { address: string; name: string; reserve_in_usd: string; volume_usd?: { h24?: string } }; relationships?: { dex?: { data?: { id: string } } } }[] }
interface OhlcvResp { data: { attributes: { ohlcv_list: [number, number, number, number, number, number][] } } }
interface InfoResp { data: { attributes: Record<string, unknown> } }
interface CoinResp { platforms?: Record<string, string> }

export interface SnapshotAsset {
  symbol: string;
  name: string;
  cgId: string;
  mainnetMint: string;
  image: string;
  priceUsd: number;
  priceUpdatedAt: string;
  change24hPct: number | null;
  peerSymbol: string;
  peerPriceUsd: number | null;
  premiumVsPeersBps: number;
  liquidityUsd: number;
  topPool: { address: string; name: string; dex: string; reserveUsd: number } | null;
  vol72hPct: number;
  ohlcv: [number, number, number, number, number, number][];
  flags: string[];
  info: { gtScore: number | null; holders: number | null; mintAuthority: string | null; freezeAuthority: string | null };
  sources: string[];
}

export interface Snapshot {
  ts: number; // unix seconds when the prices were fetched from CoinGecko
  source: "CoinGecko API";
  network: "solana-mainnet";
  assets: SnapshotAsset[];
  errors: string[];
}

async function resolveMint(a: AssetDef): Promise<string> {
  if (a.mainnetMint) return a.mainnetMint;
  const c = await cg<CoinResp>(`/coins/${a.cgId}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`, 24 * 3600_000);
  const m = c.platforms?.solana;
  if (!m) throw new CoinGeckoError(`no Solana mint for ${a.cgId}`);
  return m;
}

function stdevPct(closes: number[]): number {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i - 1] > 0) r.push(Math.log(closes[i] / closes[i - 1]));
  if (r.length < 2) return 0;
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const v = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * 100;
}

function flagsFrom(attrs: Record<string, unknown>): string[] {
  const f: string[] = [];
  const hp = attrs["is_honeypot"];
  if (hp === true || hp === "yes") f.push("honeypot");
  return f;
}

/** Builds the market snapshot. Throws if prices are missing: no snapshot, no proposal. */
export async function buildSnapshot(): Promise<Snapshot> {
  const ids = ASSETS.flatMap((a) => [a.cgId, a.peerCgId]).join(",");
  const marketsPath = `/coins/markets?vs_currency=usd&ids=${ids}&price_change_percentage=24h&per_page=50`;
  const markets = await cg<Market[]>(marketsPath, PRICE_TTL);
  const pricesAt = Math.floor(fetchedAt(marketsPath) / 1000);
  const byId = new Map(markets.map((m) => [m.id, m]));
  const errors: string[] = [];

  const assets = await Promise.all(
    ASSETS.map(async (a): Promise<SnapshotAsset> => {
      const m = byId.get(a.cgId);
      if (!m || !(m.current_price > 0)) throw new CoinGeckoError(`missing price for ${a.symbol}`);
      const peer = byId.get(a.peerCgId);
      const peerPrice = peer && peer.current_price > 0 ? peer.current_price : null;
      const premium = peerPrice ? Math.round(((m.current_price - peerPrice) / peerPrice) * 10_000) : 0;
      const mint = await resolveMint(a);
      const sources = [`/coins/markets (${a.cgId}, ${a.peerCgId})`];

      let liquidityUsd = 0;
      let topPool: SnapshotAsset["topPool"] = null;
      let ohlcv: SnapshotAsset["ohlcv"] = [];
      let vol = 0;
      let flags: string[] = [];
      let info: SnapshotAsset["info"] = { gtScore: null, holders: null, mintAuthority: null, freezeAuthority: null };
      try {
        const pools = await cg<PoolsResp>(`/onchain/networks/solana/tokens/${mint}/pools?page=1`, 10 * 60_000);
        sources.push(`/onchain/networks/solana/tokens/${mint.slice(0, 6)}…/pools`);
        const sorted = [...pools.data].sort((x, y) => Number(y.attributes.reserve_in_usd) - Number(x.attributes.reserve_in_usd));
        liquidityUsd = sorted.reduce((s, p) => s + (Number(p.attributes.reserve_in_usd) || 0), 0);
        const top = sorted[0];
        if (top) {
          topPool = { address: top.attributes.address, name: top.attributes.name, dex: top.relationships?.dex?.data?.id ?? "", reserveUsd: Number(top.attributes.reserve_in_usd) || 0 };
          const o = await cg<OhlcvResp>(`/onchain/networks/solana/pools/${top.attributes.address}/ohlcv/hour?aggregate=1&limit=72&currency=usd`, 10 * 60_000);
          sources.push(`/onchain/networks/solana/pools/${top.attributes.address.slice(0, 6)}…/ohlcv/hour`);
          ohlcv = [...o.data.attributes.ohlcv_list].sort((x, y) => x[0] - y[0]);
          vol = stdevPct(ohlcv.map((c) => c[4]));
        }
      } catch (e) {
        errors.push(`${a.symbol} liquidity/ohlcv: ${(e as Error).message}`);
      }
      try {
        const inf = await cg<InfoResp>(`/onchain/networks/solana/tokens/${mint}/info`, 60 * 60_000);
        sources.push(`/onchain/networks/solana/tokens/${mint.slice(0, 6)}…/info`);
        const at = inf.data.attributes;
        flags = flagsFrom(at);
        info = {
          gtScore: typeof at["gt_score"] === "number" ? (at["gt_score"] as number) : null,
          holders: typeof (at["holders"] as { count?: number } | undefined)?.count === "number" ? (at["holders"] as { count: number }).count : null,
          mintAuthority: (at["mint_authority"] as string) ?? null,
          freezeAuthority: (at["freeze_authority"] as string) ?? null,
        };
      } catch (e) {
        errors.push(`${a.symbol} info: ${(e as Error).message}`);
      }

      return {
        symbol: a.symbol, name: a.name, cgId: a.cgId, mainnetMint: mint, image: m.image,
        priceUsd: m.current_price, priceUpdatedAt: m.last_updated, change24hPct: m.price_change_percentage_24h,
        peerSymbol: a.peerSymbol, peerPriceUsd: peerPrice, premiumVsPeersBps: premium,
        liquidityUsd, topPool, vol72hPct: Number(vol.toFixed(4)), ohlcv, flags, info, sources,
      };
    }),
  );
  // ts is when the prices were fetched from CoinGecko, so the on-chain staleness check measures quote age.
  return { ts: pricesAt, source: "CoinGecko API", network: "solana-mainnet", assets, errors };
}

/** sha256 of the canonical snapshot (without bulky OHLCV), recorded on-chain with every proposal. */
export function snapshotHash(s: Snapshot): Buffer {
  const canonical = JSON.stringify({
    ts: s.ts,
    assets: s.assets.map((a) => ({
      symbol: a.symbol, mint: a.mainnetMint, priceUsd: a.priceUsd, liquidityUsd: a.liquidityUsd,
      vol72hPct: a.vol72hPct, premiumVsPeersBps: a.premiumVsPeersBps, flags: a.flags,
    })),
  });
  return createHash("sha256").update(canonical).digest();
}

interface MarketChart { prices: [number, number][] }

/** Hourly premium (bps) of an xStock over the other issuer's token for the same stock, last 3 days. */
export async function premiumHistory(symbol: string): Promise<{ t: number; bps: number }[]> {
  const a = ASSETS.find((x) => x.symbol === symbol);
  if (!a) throw new CoinGeckoError(`unknown symbol ${symbol}`);
  const [x, peer] = await Promise.all([
    cg<MarketChart>(`/coins/${a.cgId}/market_chart?vs_currency=usd&days=3`, 30 * 60_000),
    cg<MarketChart>(`/coins/${a.peerCgId}/market_chart?vs_currency=usd&days=3`, 30 * 60_000),
  ]);
  const hour = (ms: number) => Math.round(ms / 3_600_000);
  const peerByHour = new Map(peer.prices.map(([t, p]) => [hour(t), p]));
  const out: { t: number; bps: number }[] = [];
  for (const [t, p] of x.prices) {
    const q = peerByHour.get(hour(t));
    if (q && q > 0 && p > 0) out.push({ t: Math.floor(t / 1000), bps: Math.round(((p - q) / q) * 10_000) });
  }
  return out;
}
