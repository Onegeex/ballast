import Link from "next/link";
import { HeroDonut } from "@/components/Donut";
import Footer from "@/components/Footer";
import { ShieldCheck, Bot, Database, ScrollText } from "lucide-react";

const FEATURES = [
  { icon: Bot, title: "The agent proposes", body: "A deterministic engine reads live CoinGecko prices, pool liquidity, 72h volatility and issuer premiums, then proposes the trades that bring your basket back to target." },
  { icon: ShieldCheck, title: "Solana enforces", body: "Your limits live in an Anchor program, not in the UI: max trade size, slippage, quote age, daily turnover, premium, drift threshold and a kill switch." },
  { icon: ScrollText, title: "Everything is on the record", body: "Every proposal is written on-chain, approved or rejected, with the snapshot hash and the reason code. The agent can never withdraw." },
  { icon: Database, title: "Real numbers", body: "Live mainnet prices for xStocks, compared with Ondo's tokens for the same stocks. Devnet execution against mock mints that mirror them." },
];

export default function Home() {
  return (
    <main className="mx-auto max-w-6xl px-5">
      <nav className="flex items-center justify-between py-6">
        <div className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <span className="inline-block h-3 w-3 rounded-sm bg-emerald-400" /> Ballast
        </div>
        <div className="flex items-center gap-3 text-sm">
          <a className="text-slate-400 hover:text-slate-200" href="https://github.com/Onegeex/ballast" target="_blank" rel="noreferrer">GitHub</a>
          <Link href="/terminal" className="btn-primary">Launch terminal</Link>
        </div>
      </nav>

      <section className="grid items-center gap-12 py-10 md:grid-cols-[1.15fr_1fr] md:py-20">
        <div>
          <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-emerald-400/20 bg-emerald-400/5 px-3 py-1 text-xs text-emerald-300">
            Long Tail Hackathon · Trading & Financial Markets
          </div>
          <h1 className="text-4xl font-semibold leading-[1.08] tracking-tight md:text-6xl">
            The AI suggests.<br /><span className="text-emerald-300">Solana enforces.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg text-slate-400">
            An AI agent proposes rebalances for your tokenized-stock basket. A Solana program enforces your risk limits, so the agent
            physically cannot overtrade, chase bad prices or touch tokens you didn&apos;t allow. Every proposal, approved or rejected, is recorded on-chain.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/terminal" className="btn-primary px-5 py-3 text-base">Launch terminal</Link>
            <Link href="/terminal#break" className="btn-ghost px-5 py-3 text-base">Try to break it</Link>
            <Link href="/terminal?view=6uRCvY2VQ97tjBDjAsUiYFuqhVinSLF618gyUbKtPcky" className="btn-ghost px-5 py-3 text-base">View a live demo basket</Link>
          </div>
          <p className="mt-4 text-xs text-slate-500">Devnet execution · live mainnet prices · free demo funds in one click</p>
        </div>
        <div className="flex justify-center"><HeroDonut /></div>
      </section>

      <section className="grid gap-4 pb-10 md:grid-cols-4">
        {FEATURES.map((f) => (
          <div key={f.title} className="panel p-5">
            <f.icon className="h-5 w-5 text-emerald-300" />
            <div className="mt-3 font-medium">{f.title}</div>
            <p className="mt-2 text-sm leading-relaxed text-slate-400">{f.body}</p>
          </div>
        ))}
      </section>
      <Footer />
    </main>
  );
}
