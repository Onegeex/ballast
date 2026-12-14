"use client";
/* eslint-disable @next/next/no-img-element */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { motion, AnimatePresence } from "framer-motion";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { AlertTriangle, Bot, Check, ExternalLink, Loader2, Pause, Play, ShieldAlert, Sparkles, X, Zap } from "lucide-react";
import { fetchBasket, fetchProposals, type BasketView, type ProposalView, PROGRAM_ID, DEMO_OWNER } from "@/lib/chain";
import { planFor } from "@/lib/plan";
import { createDemoBasket, dismissProposal, executeProposal, setPaused, updateLimits } from "@/lib/actions";
import { proposalChecks, fmtUsd, fmtPct, explorer, fmtAge, AGE_TIP } from "@/lib/checks";
import { REJECT_CODES } from "@/lib/assets";
import { PALETTE, Donut } from "./Donut";
import Footer from "./Footer";

const WalletMultiButton = dynamic(async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton, { ssr: false });
const PriceChart = dynamic(() => import("./PriceChart"), { ssr: false, loading: () => <div className="skeleton h-[260px] w-full" /> });

export interface SnapAsset {
  symbol: string; name: string; image: string; priceUsd: number; priceUpdatedAt: string; change24hPct: number | null;
  peerSymbol: string; peerPriceUsd: number | null; premiumVsPeersBps: number; liquidityUsd: number;
  topPool: { address: string; name: string; dex: string; reserveUsd: number } | null;
  vol72hPct: number; ohlcv: [number, number, number, number, number, number][]; flags: string[]; mainnetMint: string; sources: string[];
  info: { gtScore: number | null; holders: number | null };
}
export interface Snap { ts: number; assets: SnapAsset[]; snapshotHash: string; errors: string[] }

type Toast = { kind: "ok" | "err" | "info"; text: string; href?: string } | null;

export default function Terminal() {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  const { connected } = useWallet();
  const [snap, setSnap] = useState<Snap | null>(null);
  const [snapErr, setSnapErr] = useState<string | null>(null);
  const [basket, setBasket] = useState<BasketView | null | undefined>(undefined);
  const [proposals, setProposals] = useState<ProposalView[]>([]);
  const [agent, setAgent] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [selected, setSelected] = useState("NVDAx");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [lastAgent, setLastAgent] = useState<{ note: string; mode: string } | null>(null);
  const [viewKey, setViewKey] = useState<PublicKey | null>(null);
  useEffect(() => {
    try {
      const v = new URLSearchParams(window.location.search).get("view");
      if (v) setViewKey(new PublicKey(v));
      else if (DEMO_OWNER) setViewKey(new PublicKey(DEMO_OWNER));
    } catch { /* ignore bad keys */ }
  }, []);
  const ownerKey = wallet?.publicKey ?? viewKey;
  const readOnly = !wallet && !!viewKey;
  const lock = busy ?? (readOnly ? "read-only" : null);
  const isDemo = readOnly && viewKey?.toBase58() === DEMO_OWNER;
  const [focusId, setFocusId] = useState<number | null>(null);
  const scrolled = useRef(false);

  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);
  useEffect(() => { fetch("/api/agent/info").then((r) => r.json()).then((j) => setAgent(j.agent ?? null)).catch(() => {}); }, []);

  const loadSnap = useCallback(async () => {
    try {
      const r = await fetch("/api/snapshot", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "snapshot failed");
      setSnap(j); setSnapErr(null);
    } catch (e) { setSnapErr((e as Error).message); }
  }, []);
  useEffect(() => { loadSnap(); const t = setInterval(loadSnap, 60_000); return () => clearInterval(t); }, [loadSnap]);

  const loadChain = useCallback(async () => {
    if (!ownerKey) { setBasket(undefined); setProposals([]); return; }
    try {
      const [b, ps] = await Promise.all([fetchBasket(ownerKey, connection), fetchProposals(ownerKey, 25, connection)]);
      setBasket(b); setProposals(ps);
    } catch (e) { console.error(e); }
  }, [ownerKey?.toBase58(), connection]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadChain(); const t = setInterval(loadChain, 10_000); return () => clearInterval(t); }, [loadChain]);

  useEffect(() => {
    if (scrolled.current || !basket || typeof window === "undefined" || !window.location.hash) return;
    scrolled.current = true;
    setTimeout(() => document.getElementById(window.location.hash.slice(1))?.scrollIntoView({ behavior: "smooth", block: "center" }), 400);
  }, [basket]);
  const plan = useMemo(() => (basket && snap ? planFor(basket, snap) : null), [basket, snap]);
  const latest = proposals[0];
  const pending = proposals.find((p) => p.status === "pending");
  const executed = proposals.find((p) => p.status === "executed");
  const shown = (focusId != null ? proposals.find((p) => p.id === focusId) : undefined) ?? pending ?? executed ?? latest;
  const assetOf = (sym: string) => snap?.assets.find((a) => a.symbol === sym);

  async function run<T>(label: string, f: () => Promise<T>, ok?: (r: T) => Toast) {
    setBusy(label); setToast(null);
    try { const r = await f(); setToast(ok ? ok(r) : { kind: "ok", text: `${label}: done` }); await loadChain(); }
    catch (e) { setToast({ kind: "err", text: cleanErr(e) }); }
    finally { setBusy(null); }
  }

  async function askAgent(mode: "normal" | "oversized" | "stale" | "not_allowed") {
    if (!ownerKey) return;
    await run(mode === "normal" ? "Asking agent" : "Simulating bad agent", async () => {
      const r = await fetch("/api/agent/propose", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: ownerKey.toBase58(), mode }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "agent failed");
      setLastAgent({ note: j.note, mode });
      if (j.proposalId != null) setFocusId(j.proposalId);
      return j;
    }, (j: { signature: string | null; note: string }) => j.signature
      ? { kind: "info", text: "Proposal recorded on-chain.", href: explorer(j.signature) }
      : { kind: "info", text: j.note });
  }

  const header = (
    <header className="flex flex-wrap items-center justify-between gap-3 py-5">
      <Link href="/" className="flex items-center gap-2 text-lg font-semibold tracking-tight">
        <span className="inline-block h-3 w-3 rounded-sm bg-emerald-400" /> Ballast <span className="text-slate-500 font-normal">terminal</span>
      </Link>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Chip tone="sky">devnet execution</Chip>
        <Chip tone="emerald">live mainnet prices</Chip>
        {snap && <Chip tone={now - snap.ts > 240 ? "amber" : "slate"}><span className="num">quote age {Math.max(0, now - snap.ts)}s</span></Chip>}
        {basket?.paused && <Chip tone="rose">PAUSED</Chip>}
        <WalletMultiButton />
      </div>
    </header>
  );

  return (
    <main className="mx-auto max-w-[1400px] px-4 md:px-6">
      {header}
      <AnimatePresence>
        {toast && (
          <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
            className={`mb-4 flex items-center justify-between rounded-lg border px-4 py-2.5 text-sm ${toast.kind === "err" ? "border-rose-500/30 bg-rose-500/10 text-rose-200" : toast.kind === "ok" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-sky-500/30 bg-sky-500/10 text-sky-200"}`}>
            <span>{toast.text} {toast.href && <a className="ml-2 inline-flex items-center gap-1 underline" href={toast.href} target="_blank" rel="noreferrer">explorer <ExternalLink className="h-3 w-3" /></a>}</span>
            <button onClick={() => setToast(null)}><X className="h-4 w-4" /></button>
          </motion.div>
        )}
      </AnimatePresence>
      {snapErr && <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-200"><AlertTriangle className="h-4 w-4" /> Market data unavailable ({snapErr}). The agent will not propose without a snapshot.</div>}

      {readOnly && basket && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-sm text-sky-200">
          <span>{isDemo ? <>You&apos;re viewing the <b>live demo basket</b> on devnet. <b>Try to break it</b> works right here, no wallet needed. Connect a devnet wallet to create your own basket and approve trades.</> : <>Read-only view of a live devnet basket (owner <span className="num">{short(viewKey!.toBase58())}</span>). Connect a wallet to create your own.</>}</span>
          <WalletMultiButton />
        </div>
      )}
      {!readOnly && (!connected || !wallet) ? (
        <Onboard title="Connect a devnet wallet" body="Connect Phantom or Solflare set to Devnet. You need a little devnet SOL for fees: get it free at faucet.solana.com." action={<WalletMultiButton />} snap={snap} />
      ) : basket === undefined ? (
        <div className="grid gap-4 md:grid-cols-3"><div className="skeleton h-80" /><div className="skeleton h-80" /><div className="skeleton h-80" /></div>
      ) : basket === null && readOnly ? (
        <Onboard title="No basket here" body="That wallet has no Ballast basket yet. Connect your own wallet to create one." action={<WalletMultiButton />} snap={snap} />
      ) : basket === null ? (
        <Onboard
          title="Create your demo basket"
          body="One wallet approval: we mint mock xStocks and mock USDC to your wallet (deliberately lopsided, heavy in NVDAx), create your basket on-chain with equal 15% targets and 10% cash, and deposit everything. The Ballast agent is set as your basket's proposer. It can propose, never withdraw."
          snap={snap}
          action={
            <button className="btn-primary px-5 py-3" disabled={!!busy || !agent || !wallet} onClick={() => wallet && run("Creating basket", () => createDemoBasket(connection, wallet, new PublicKey(agent!), (s) => setBusy(s)), () => ({ kind: "ok", text: "Basket created and funded. Now ask the agent for a proposal." }))}>
              {busy ? <><Loader2 className="h-4 w-4 animate-spin" /> {busy}</> : <><Sparkles className="h-4 w-4" /> Get demo funds & create basket</>}
            </button>
          }
        />
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-[340px_1fr_400px]">
            <BasketPanel basket={basket} plan={plan} snap={snap} onSelect={setSelected} selected={selected} />
            <div className="flex flex-col gap-4">
              <MarketPanel asset={assetOf(selected)} snap={snap} onSelect={setSelected} selected={selected} />
            </div>
            <div className="flex flex-col gap-4">
              <ProposalPanel
                p={shown} basket={basket} now={now} busy={lock} lastAgent={lastAgent} readOnly={readOnly}
                planPreview={plan}
                onAsk={() => askAgent("normal")}
                onExecute={(p) => wallet && run("Executing", () => executeProposal(connection, wallet, p), (sig) => ({ kind: "ok", text: "Rebalance executed on devnet.", href: explorer(sig) }))}
                onDismiss={(p) => wallet && run("Dismissing", () => dismissProposal(connection, wallet, p))}
              />
              <BreakPanel busy={busy ?? (readOnly && !isDemo ? "read-only" : null)} onBreak={askAgent} demo={isDemo} />
            </div>
          </div>
          <div className="mt-4 grid gap-4 xl:grid-cols-[1fr_400px]">
            <LogTable proposals={proposals} basket={basket} focusId={shown?.id ?? null} onFocus={setFocusId} />
            <LimitsPanel basket={basket} busy={lock}
              onSave={(l) => wallet && run("Saving limits", () => updateLimits(connection, wallet, l), (sig) => ({ kind: "ok", text: "Limits saved on-chain.", href: explorer(sig) }))}
              onPause={(v) => wallet && run(v ? "Pausing" : "Resuming", () => setPaused(connection, wallet, v), (sig) => ({ kind: "ok", text: v ? "Kill switch ON: every proposal will be rejected." : "Resumed.", href: explorer(sig) }))}
            />
          </div>
          <div className="mt-3 text-xs text-slate-500">
            Basket <a className="num underline-offset-2 hover:underline" href={explorer(basket.address, "address")} target="_blank" rel="noreferrer">{short(basket.address)}</a>
            {" · "}Program <a className="num underline-offset-2 hover:underline" href={explorer(PROGRAM_ID.toBase58(), "address")} target="_blank" rel="noreferrer">{short(PROGRAM_ID.toBase58())}</a>
            {" · "}Agent <span className="num">{short(basket.agent)}</span>
            {snap && <> · Snapshot <span className="num">{snap.snapshotHash.slice(0, 12)}…</span></>}
          </div>
        </>
      )}
      <Footer />
    </main>
  );
}

function cleanErr(e: unknown) {
  const m = (e as Error)?.message || String(e);
  if (/User rejected/i.test(m)) return "You cancelled the wallet request.";
  if (/insufficient lamports|0x1\b|debit an account/i.test(m)) return "Not enough devnet SOL for fees. Get some at faucet.solana.com.";
  const anchor = m.match(/Error Message: ([^.]+)\./);
  if (anchor) return anchor[1];
  return m.length > 220 ? m.slice(0, 220) + "…" : m;
}
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;

function Chip({ children, tone }: { children: React.ReactNode; tone: "sky" | "emerald" | "amber" | "rose" | "slate" }) {
  const c = { sky: "border-sky-400/20 bg-sky-400/5 text-sky-300", emerald: "border-emerald-400/20 bg-emerald-400/5 text-emerald-300", amber: "border-amber-400/20 bg-amber-400/5 text-amber-300", rose: "border-rose-400/30 bg-rose-500/10 text-rose-300", slate: "border-white/10 bg-white/[0.03] text-slate-300" }[tone];
  return <span className={`rounded-full border px-2.5 py-1 ${c}`}>{children}</span>;
}

function Onboard({ title, body, action, snap }: { title: string; body: string; action: React.ReactNode; snap: Snap | null }) {
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_1.2fr]">
      <div className="panel flex flex-col justify-center gap-4 p-8">
        <h2 className="text-2xl font-semibold">{title}</h2>
        <p className="text-slate-400">{body}</p>
        <div>{action}</div>
      </div>
      <div className="panel">
        <div className="panel-h"><span>Live tokenized-stock prices</span><span className="normal-case tracking-normal text-slate-500">CoinGecko API</span></div>
        <div className="divide-y divide-white/5">
          {(snap?.assets ?? []).map((a) => (
            <div key={a.symbol} className="flex items-center justify-between px-4 py-2.5 text-sm">
              <span className="flex items-center gap-2">{a.image && <img src={a.image} alt="" className="h-5 w-5 rounded-full" />}{a.symbol}<span className="text-slate-500">{a.name}</span></span>
              <span className="num">{fmtUsd(a.priceUsd)}</span>
            </div>
          ))}
          {!snap && Array.from({ length: 6 }).map((_, i) => <div key={i} className="px-4 py-3"><div className="skeleton h-4" /></div>)}
        </div>
      </div>
    </div>
  );
}

function BasketPanel({ basket, plan, snap, onSelect, selected }: { basket: BasketView; plan: ReturnType<typeof planFor> | null; snap: Snap | null; onSelect: (s: string) => void; selected: string }) {
  const rows = plan?.weights ?? [];
  const weights = [...rows.map((r) => r.weightBps), plan?.cash.weightBps ?? 0];
  return (
    <div className="panel">
      <div className="panel-h"><span>Basket</span><span className="num normal-case tracking-normal text-slate-300">{plan ? fmtUsd(plan.navUsd) : "…"}</span></div>
      <div className="flex justify-center py-4">
        <Donut weights={weights.length > 1 ? weights : [1]} size={190} stroke={22}
          center={<div><div className="text-[10px] uppercase tracking-[0.18em] text-slate-500">max drift</div><div className={`num text-xl font-semibold ${plan && plan.maxDriftBps >= basket.limits.driftThresholdBps ? "text-amber-300" : "text-emerald-300"}`}>{plan ? fmtPct(plan.maxDriftBps) : "…"}</div></div>} />
      </div>
      <div className="space-y-1 px-3 pb-3">
        {rows.map((r, i) => {
          const a = snap?.assets.find((x) => x.symbol === r.symbol);
          const hot = Math.abs(r.driftBps) >= basket.limits.driftThresholdBps;
          return (
            <button key={r.mint} onClick={() => onSelect(r.symbol)} className={`w-full rounded-lg px-2.5 py-2 text-left transition ${selected === r.symbol ? "bg-white/[0.06]" : "hover:bg-white/[0.03]"}`}>
              <div className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-2"><span className="h-2 w-2 rounded-full" style={{ background: PALETTE[i] }} />{r.symbol}</span>
                <span className="num text-slate-300">{fmtUsd(r.valueUsd)}</span>
              </div>
              <div className="relative mt-1.5 h-1.5 rounded-full bg-white/[0.05]">
                <motion.div className="absolute h-1.5 rounded-full" style={{ background: PALETTE[i] }} initial={false} animate={{ width: `${Math.min(100, r.weightBps / 50)}%` }} transition={{ duration: 0.8 }} />
                <div className="absolute -top-0.5 h-2.5 w-0.5 bg-white/70" style={{ left: `${Math.min(100, r.targetBps / 50)}%` }} title="target" />
              </div>
              <div className="num mt-1 flex justify-between text-[11px] text-slate-500">
                <span>{fmtPct(r.weightBps)} / target {fmtPct(r.targetBps, 0)}</span>
                <span className={hot ? (r.driftBps > 0 ? "text-amber-300" : "text-sky-300") : ""}>{r.driftBps > 0 ? "+" : ""}{fmtPct(r.driftBps)}</span>
              </div>
              {a && a.flags.length > 0 && <div className="mt-1 text-[11px] text-rose-300">flags: {a.flags.join(", ")}</div>}
            </button>
          );
        })}
        {plan && (
          <div className="flex items-center justify-between rounded-lg px-2.5 py-2 text-sm">
            <span className="flex items-center gap-2"><span className="h-2 w-2 rounded-full" style={{ background: PALETTE[6] }} />USDC cash</span>
            <span className="num text-slate-400">{fmtUsd(plan.cash.valueUsd)} · {fmtPct(plan.cash.weightBps)} / {fmtPct(plan.cash.targetBps, 0)}</span>
          </div>
        )}
        <div className="px-2.5 pt-1 text-[11px] text-slate-500">Bar = current weight, white tick = target. Drift over {fmtPct(basket.limits.driftThresholdBps)} is highlighted.</div>
      </div>
    </div>
  );
}

function MarketPanel({ asset, snap, onSelect, selected }: { asset?: SnapAsset; snap: Snap | null; onSelect: (s: string) => void; selected: string }) {
  return (
    <div className="panel">
      <div className="panel-h">
        <div className="flex gap-1 normal-case tracking-normal">
          {(snap?.assets ?? []).map((a) => (
            <button key={a.symbol} onClick={() => onSelect(a.symbol)} className={`rounded-md px-2 py-1 text-xs ${selected === a.symbol ? "bg-white/10 text-white" : "text-slate-400 hover:text-slate-200"}`}>{a.symbol}</button>
          ))}
        </div>
        <span className="hidden normal-case tracking-normal text-slate-500 md:inline">72h · hourly · top pool</span>
      </div>
      {!asset ? <div className="p-4"><div className="skeleton h-[260px]" /></div> : (
        <div className="p-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex items-center gap-3">
              {asset.image && <img src={asset.image} alt="" className="h-9 w-9 rounded-full" />}
              <div>
                <div className="text-sm text-slate-400">{asset.name} · {asset.symbol}</div>
                <div className="num text-2xl font-semibold">{fmtUsd(asset.priceUsd)} <span className={`text-sm ${(asset.change24hPct ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}`}>{asset.change24hPct != null ? `${asset.change24hPct >= 0 ? "+" : ""}${asset.change24hPct.toFixed(2)}% 24h` : ""}</span></div>
              </div>
            </div>
            <div className="num grid grid-cols-3 gap-4 text-right text-xs">
              <Stat label={`premium vs ${asset.peerSymbol}`} value={`${asset.premiumVsPeersBps > 0 ? "+" : ""}${asset.premiumVsPeersBps} bps`} tone={Math.abs(asset.premiumVsPeersBps) > 150 ? "text-amber-300" : "text-slate-200"} sub={asset.peerPriceUsd ? fmtUsd(asset.peerPriceUsd) : "n/a"} />
              <Stat label="pool liquidity" value={asset.liquidityUsd ? fmtUsd(asset.liquidityUsd, 0) : "n/a"} sub={asset.topPool ? asset.topPool.dex : ""} />
              <Stat label="72h vol (hourly σ)" value={`${asset.vol72hPct.toFixed(2)}%`} sub={asset.info.gtScore != null ? `GT score ${asset.info.gtScore.toFixed(0)}` : ""} />
            </div>
          </div>
          <PremiumSpark symbol={asset.symbol} peer={asset.peerSymbol} live={asset.premiumVsPeersBps} liveAt={snap?.ts ?? 0} />
          <div className="mt-3">{asset.ohlcv.length ? <PriceChart data={asset.ohlcv} /> : <div className="flex h-[260px] items-center justify-center text-sm text-slate-500">No OHLCV for this pool right now.</div>}</div>
          <div className="mt-3 text-[11px] leading-relaxed text-slate-500">
            Sources: {asset.sources.join(" · ")} · quoted {new Date(asset.priceUpdatedAt).toLocaleTimeString()} (CoinGecko last update)
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, sub, tone = "text-slate-200" }: { label: string; value: string; sub?: string; tone?: string }) {
  return <div><div className="text-[10px] uppercase tracking-wider text-slate-500">{label}</div><div className={`text-sm ${tone}`}>{value}</div>{sub && <div className="text-[10px] text-slate-500">{sub}</div>}</div>;
}

function ProposalPanel({ p, basket, now, busy, lastAgent, planPreview, onAsk, onExecute, onDismiss, readOnly }: {
  p?: ProposalView; basket: BasketView; now: number; busy: string | null; lastAgent: { note: string; mode: string } | null; readOnly: boolean;
  planPreview: ReturnType<typeof planFor> | null; onAsk: () => void; onExecute: (p: ProposalView) => void; onDismiss: (p: ProposalView) => void;
}) {
  const checks = p ? proposalChecks(p, basket) : [];
  const ageAtProposal = p ? p.createdAt - p.snapshotTs : 0;
  const expiresIn = p ? basket.limits.maxSnapshotAgeSecs - (now - p.snapshotTs) : 0;
  return (
    <div className="panel">
      <div className="panel-h"><span className="flex items-center gap-2"><Bot className="h-3.5 w-3.5" /> Agent proposal</span>
        {p && <span className="num normal-case tracking-normal">#{p.id} · <StatusBadge p={p} /></span>}
      </div>
      <div className="p-4">
        {!p ? (
          <div className="text-sm text-slate-400">
            No proposals yet. {planPreview?.needsRebalance ? <>The engine sees <span className="text-amber-300">{fmtPct(planPreview.maxDriftBps)}</span> drift.</> : "Your basket is within its drift band."}
          </div>
        ) : (
          <>
            {p.status === "rejected" && (
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <div><div className="font-medium">Rejected on-chain: {REJECT_CODES[p.rejectCode]?.code} {REJECT_CODES[p.rejectCode]?.label}</div>
                  {lastAgent && lastAgent.mode !== "normal" && <div className="mt-1 text-xs text-rose-300/80">{lastAgent.note}</div>}</div>
              </div>
            )}
            <div className="space-y-1.5">
              {p.legs.map((l, i) => (
                <div key={i} className="flex items-center justify-between rounded-lg bg-white/[0.03] px-3 py-2 text-sm">
                  <span className="flex items-center gap-2"><span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${l.side === "sell" ? "bg-rose-500/15 text-rose-300" : "bg-emerald-500/15 text-emerald-300"}`}>{l.side.toUpperCase()}</span>{l.symbol}</span>
                  <span className="num text-right text-xs text-slate-300">{(Number(l.amount) / 1e6).toFixed(4)} @ {fmtUsd(l.priceUsd)}<br /><span className="text-slate-500" title={SLIP_TIP}>{fmtUsd(l.notionalUsd)} · <span className="cursor-help underline decoration-dotted underline-offset-2">slip {l.estSlippageBps} bps</span></span></span>
                </div>
              ))}
            </div>
            <div className="num mt-3 grid grid-cols-3 gap-2 text-center text-xs">
              <div className="rounded-lg bg-white/[0.03] py-2"><div className="text-slate-500">NAV</div>{p.navUsd > 0 ? fmtUsd(p.navUsd, 0) : "not computed"}</div>
              <div className="rounded-lg bg-white/[0.03] py-2"><div className="text-slate-500">turnover</div>{fmtPct(p.turnoverBps, 2)}</div>
              <div className="rounded-lg bg-white/[0.03] py-2" title={AGE_TIP}><div className="text-slate-500">quote age at proposal</div><span className={ageAtProposal > basket.limits.maxSnapshotAgeSecs ? "text-rose-300" : ""}>{fmtAge(ageAtProposal)}</span></div>
            </div>
            <div className="mt-3 space-y-1">
              {checks.map((c) => (
                <div key={c.code} className="flex items-start gap-2 text-xs">
                  {c.pass === null ? <span className="mt-0.5 h-3.5 w-3.5 shrink-0 text-center text-slate-600">–</span> : c.pass ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" /> : <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />}
                  <span className="num w-6 text-slate-500">{c.code}</span>
                  <span className="w-24 text-slate-300">{c.name}</span>
                  <span className="text-slate-500">{c.detail}</span>
                </div>
              ))}
            </div>
            <div className="mt-2 text-[10px] text-slate-500 num">snapshot sha256 {p.snapshotHash.slice(0, 20)}… · <a className="underline" href={explorer(p.address, "address")} target="_blank" rel="noreferrer">proposal account</a></div>
            {p.status === "pending" && !readOnly && (
              <div className="mt-4 flex gap-2">
                <button className="btn-primary flex-1" disabled={!!busy || expiresIn <= 0 || basket.paused} onClick={() => onExecute(p)}>
                  {busy === "Executing" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />} Approve & execute
                </button>
                <button className="btn-ghost" disabled={!!busy} onClick={() => onDismiss(p)}>Dismiss</button>
              </div>
            )}
            {p.status === "pending" && !readOnly && <div className="mt-2 text-[11px] text-slate-500">{expiresIn > 0 ? <>Quote valid for <span className="num">{expiresIn}s</span>. The program re-checks staleness at execution.</> : "Quote is now stale: the program would refuse to execute. Ask for a fresh proposal."}</div>}
          </>
        )}
        {readOnly && <div className="mt-4 text-[11px] text-slate-500">Normal proposals need the basket owner to approve them, so this button is for your own basket. Connect a wallet to try it.</div>}
        <button className="btn-ghost mt-4 w-full" disabled={!!busy} onClick={onAsk}>
          {busy === "Asking agent" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bot className="h-4 w-4" />} Ask agent for a proposal
        </button>
        {lastAgent && lastAgent.mode === "normal" && <div className="mt-2 text-[11px] text-slate-500">{lastAgent.note}</div>}
      </div>
    </div>
  );
}

function StatusBadge({ p }: { p: ProposalView }) {
  const m = { pending: "text-sky-300", rejected: "text-rose-300", executed: "text-emerald-300", expired: "text-slate-400" }[p.status];
  return <span className={m}>{p.status === "rejected" ? `REJECTED ${REJECT_CODES[p.rejectCode]?.code ?? ""}` : p.status.toUpperCase()}</span>;
}

function BreakPanel({ busy, onBreak, demo }: { busy: string | null; onBreak: (m: "oversized" | "stale" | "not_allowed") => void; demo: boolean }) {
  const items = [
    { mode: "oversized" as const, title: "Oversized trade", sub: "Agent tries to put 60% of NAV into one stock → E3" },
    { mode: "stale" as const, title: "Stale price", sub: "Agent claims its quote is 1 hour old → E1" },
    { mode: "not_allowed" as const, title: "Forbidden token", sub: "Agent tries to trade a token outside your basket → E2" },
  ];
  return (
    <div className="panel" id="break">
      <div className="panel-h"><span className="flex items-center gap-2"><ShieldAlert className="h-3.5 w-3.5 text-rose-300" /> Try to break it</span></div>
      <div className="space-y-2 p-4">
        <p className="text-xs text-slate-500">Each button makes the agent submit a bad proposal to the real program on devnet. Watch it get rejected and logged.{demo && " This runs against the demo basket: no wallet needed."}</p>
        {items.map((it) => (
          <button key={it.mode} className="btn-danger w-full justify-between text-left" disabled={!!busy} onClick={() => onBreak(it.mode)}>
            <span><span className="block">{it.title}</span><span className="block text-[11px] font-normal text-rose-300/70">{it.sub}</span></span>
            {busy === "Simulating bad agent" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
          </button>
        ))}
      </div>
    </div>
  );
}

function LogTable({ proposals, basket, focusId, onFocus }: { proposals: ProposalView[]; basket: BasketView; focusId: number | null; onFocus: (id: number) => void }) {
  const sigs = useTxSignatures(basket.owner, proposals);
  return (
    <div className="panel overflow-hidden">
      <div className="panel-h"><span>On-chain log</span><span className="num normal-case tracking-normal text-slate-400">{basket.proposalCount} proposals · {basket.executedCount} executed · {basket.rejectedCount} rejected</span></div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-[11px] uppercase tracking-wider text-slate-500">
            <tr><th className="px-4 py-2">#</th><th className="px-4 py-2">Time</th><th className="px-4 py-2">Status</th><th className="px-4 py-2">Legs</th><th className="px-4 py-2 text-right">NAV</th><th className="px-4 py-2 text-right">Drift</th><th className="px-4 py-2">Transaction</th></tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {proposals.map((p) => (
              <motion.tr key={p.address} onClick={() => onFocus(p.id)} className={`cursor-pointer hover:bg-white/[0.03] ${focusId === p.id ? "bg-white/[0.05]" : ""}`} initial={{ opacity: 0, backgroundColor: "rgba(52,211,153,0.12)" }} animate={{ opacity: 1, backgroundColor: "rgba(0,0,0,0)" }} transition={{ duration: 1.2 }}>
                <td className="num px-4 py-2 text-slate-400">{p.id}</td>
                <td className="num whitespace-nowrap px-4 py-2 text-slate-400">{new Date(p.createdAt * 1000).toLocaleTimeString()}</td>
                <td className="whitespace-nowrap px-4 py-2"><span className="inline-flex items-baseline gap-2 whitespace-nowrap"><StatusBadge p={p} />{p.status === "rejected" && <span className="text-xs text-slate-500">{REJECT_CODES[p.rejectCode]?.label.split(":")[0]}</span>}</span></td>
                <td className="min-w-[160px] px-4 py-2 text-xs text-slate-300">{p.legs.map((l) => `${l.side === "sell" ? "−" : "+"}${l.symbol}`).join(" ")}</td>
                <td className="num px-4 py-2 text-right text-slate-300">{p.navUsd > 0 ? fmtUsd(p.navUsd, 0) : "–"}</td>
                <td className="num px-4 py-2 text-right text-slate-400">{p.navUsd > 0 ? fmtPct(p.maxDriftBps) : "–"}</td>
                <td className="px-4 py-2 text-xs" onClick={(e) => e.stopPropagation()}>
                  {sigs[p.address]?.propose ? <a className="inline-flex items-center gap-1 text-slate-400 hover:text-white" href={explorer(sigs[p.address].propose!)} target="_blank" rel="noreferrer">{p.status === "rejected" ? "rejection" : "proposal"} <ExternalLink className="h-3 w-3" /></a> : <span className="text-slate-600">…</span>}
                  {sigs[p.address]?.execute && <a className="ml-3 inline-flex items-center gap-1 text-emerald-300/80 hover:text-emerald-200" href={explorer(sigs[p.address].execute!)} target="_blank" rel="noreferrer">execution <ExternalLink className="h-3 w-3" /></a>}
                </td>
              </motion.tr>
            ))}
            {proposals.length === 0 && <tr><td colSpan={7} className="px-4 py-6 text-center text-sm text-slate-500">Nothing yet. Ask the agent, or try to break it.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const LIMIT_FIELDS: { key: keyof BasketView["limits"]; label: string; min: number; max: number; step: number; fmt: (v: number) => string }[] = [
  { key: "maxTradeBpsOfNav", label: "Max trade size (% of NAV)", min: 100, max: 5000, step: 100, fmt: (v) => fmtPct(v, 0) },
  { key: "maxSlippageBps", label: "Max slippage", min: 10, max: 500, step: 10, fmt: (v) => `${v} bps` },
  { key: "driftThresholdBps", label: "Drift threshold", min: 50, max: 2000, step: 50, fmt: (v) => fmtPct(v) },
  { key: "maxSnapshotAgeSecs", label: "Max quote age", min: 30, max: 1800, step: 30, fmt: (v) => `${v}s` },
  { key: "dailyTurnoverCapBps", label: "Daily turnover cap", min: 500, max: 20000, step: 500, fmt: (v) => fmtPct(v, 0) },
  { key: "maxPremiumBps", label: "Max premium vs peers", min: 0, max: 1000, step: 10, fmt: (v) => `${v} bps` },
];

function LimitsPanel({ basket, busy, onSave, onPause }: { basket: BasketView; busy: string | null; onSave: (l: BasketView["limits"]) => void; onPause: (v: boolean) => void }) {
  const [l, setL] = useState(basket.limits);
  useEffect(() => setL(basket.limits), [basket.limits]);
  const dirty = JSON.stringify(l) !== JSON.stringify(basket.limits);
  return (
    <div className="panel" id="limits">
      <div className="panel-h"><span>Guardrails (on-chain)</span><span className="num normal-case tracking-normal text-slate-400">turnover today {fmtPct(basket.turnoverTodayBps)}</span></div>
      <div className="space-y-3 p-4">
        {LIMIT_FIELDS.map((f) => (
          <label key={f.key} className="block">
            <div className="flex justify-between text-xs"><span className="text-slate-400">{f.label}</span><span className="num text-slate-200">{f.fmt(l[f.key])}</span></div>
            <input type="range" className="mt-1 w-full" min={f.min} max={f.max} step={f.step} value={l[f.key]} onChange={(e) => setL({ ...l, [f.key]: Number(e.target.value) })} />
          </label>
        ))}
        <button className="btn-primary w-full" disabled={!dirty || !!busy} onClick={() => onSave(l)}>Save limits on-chain</button>
        <button className={`btn w-full py-3 text-base font-semibold ${basket.paused ? "bg-emerald-500/15 text-emerald-300 border border-emerald-400/30" : "bg-rose-600 text-white hover:bg-rose-500"}`} disabled={!!busy} onClick={() => onPause(!basket.paused)}>
          {basket.paused ? <><Play className="h-4 w-4" /> Resume agent</> : <><Pause className="h-4 w-4" /> PAUSE (kill switch)</>}
        </button>
      </div>
    </div>
  );
}

const SLIP_TIP = "Estimated slippage = price impact (2 × trade ÷ pool liquidity) + volatility buffer (0.1 × 72h hourly σ) + 5 bps fee. Pool liquidity and candles come from the CoinGecko on-chain API.";

/** Propose / execute transaction for each proposal, from the cached server route (no per-row RPC calls). */
function useTxSignatures(owner: string, proposals: ProposalView[]) {
  const [sigs, setSigs] = useState<Record<string, { propose?: string; execute?: string }>>({});
  const count = proposals.length;
  const statuses = proposals.map((p) => p.status).join(",");
  useEffect(() => {
    let off = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let ok = false;
      try {
        const r = await fetch(`/api/txlinks?owner=${owner}`);
        const j = await r.json();
        if (!off && r.ok && j.links) { setSigs(j.links); ok = true; }
      } catch { /* retry below */ }
      if (!off) timer = setTimeout(load, ok ? 30_000 : 5_000); // retry fast after a failure, then refresh
    };
    load();
    return () => { off = true; clearTimeout(timer); };
  }, [owner, count, statuses]);
  return sigs;
}

function PremiumSpark({ symbol, peer, live, liveAt }: { symbol: string; peer: string; live: number; liveAt: number }) {
  const [series, setSeries] = useState<{ t: number; bps: number }[] | null>(null);
  useEffect(() => {
    let off = false;
    setSeries(null);
    fetch(`/api/premium?symbol=${symbol}`).then((r) => r.json()).then((j) => !off && setSeries(j.series ?? [])).catch(() => !off && setSeries([]));
    return () => { off = true; };
  }, [symbol]);
  const W = 560, H = 44;
  if (!series) return <div className="skeleton mt-4 h-[60px] w-full" />;
  if (series.length < 2) return <div className="mt-4 text-[11px] text-slate-500">Premium history unavailable right now.</div>;
  // History is hourly (cached); the last point is the live snapshot premium, the same value the on-chain E7 check uses.
  const pts = liveAt > (series[series.length - 1]?.t ?? 0) ? [...series, { t: liveAt, bps: live }] : series;
  const vals = pts.map((x) => x.bps);
  const lo = Math.min(-20, ...vals), hi = Math.max(20, ...vals);
  const y = (v: number) => H - 4 - ((v - lo) / (hi - lo)) * (H - 8);
  const x = (i: number) => (i / (pts.length - 1)) * W;
  const d = pts.map((pt, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(pt.bps).toFixed(1)}`).join(" ");
  const last = live;
  const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  return (
    <div className="mt-4 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2">
      <div className="flex justify-between text-[10px] uppercase tracking-wider text-slate-500">
        <span>Premium vs {peer}, last 72h (hourly)</span>
        <span className="num normal-case tracking-normal" title="'now' is the live snapshot premium used by the on-chain check; history is hourly">now {last > 0 ? "+" : ""}{last} bps · avg {avg > 0 ? "+" : ""}{avg} bps · range {Math.min(...vals)}…{Math.max(...vals)}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-1 h-[44px] w-full" preserveAspectRatio="none">
        <line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="rgba(255,255,255,0.12)" strokeDasharray="3 3" />
        <path d={d} fill="none" stroke="#fbbf24" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
