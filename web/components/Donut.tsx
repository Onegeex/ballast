"use client";
import { useEffect, useState } from "react";
import { motion } from "framer-motion";

export const PALETTE = ["#34d399", "#60a5fa", "#f472b6", "#fbbf24", "#a78bfa", "#22d3ee", "#94a3b8"];

/** Animated allocation ring. weights in bps, same order as labels. */
export function Donut({ weights, labels, size = 320, stroke = 34, center }: { weights: number[]; labels?: string[]; size?: number; stroke?: number; center?: React.ReactNode }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const total = weights.reduce((s, w) => s + w, 0) || 1;
  let acc = 0;
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.05)" strokeWidth={stroke} />
        {weights.map((w, i) => {
          const len = (w / total) * c;
          const off = (acc / total) * c;
          acc += w;
          return (
            <motion.circle
              key={labels?.[i] ?? i}
              cx={size / 2} cy={size / 2} r={r} fill="none"
              stroke={PALETTE[i % PALETTE.length]} strokeWidth={stroke}
              initial={false}
              animate={{ strokeDasharray: `${Math.max(0, len - 3)} ${c}`, strokeDashoffset: -off }}
              transition={{ duration: 1.4, ease: [0.22, 1, 0.36, 1] }}
            />
          );
        })}
      </svg>
      {center && <div className="absolute inset-0 flex items-center justify-center text-center">{center}</div>}
    </div>
  );
}

const DRIFTED = [4500, 900, 1600, 1500, 1000, 500, 0];
const TARGET = [1500, 1500, 1500, 1500, 1500, 1500, 1000];
const LABELS = ["NVDAx", "TSLAx", "SPYx", "QQQx", "GOOGLx", "CRCLx", "USDC"];

export function HeroDonut() {
  const [balanced, setBalanced] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setBalanced((b) => !b), 2600);
    return () => clearInterval(t);
  }, []);
  const w = balanced ? TARGET : DRIFTED;
  return (
    <div className="flex flex-col items-center gap-5">
      <Donut
        weights={w}
        labels={LABELS}
        center={
          <div>
            <div className="text-[11px] uppercase tracking-[0.2em] text-slate-400">{balanced ? "Rebalanced" : "Drifted"}</div>
            <div className={`num mt-1 text-3xl font-semibold ${balanced ? "text-emerald-300" : "text-amber-300"}`}>
              {balanced ? "±0.0%" : "+30.0%"}
            </div>
            <div className="mt-1 text-xs text-slate-500">max drift</div>
          </div>
        }
      />
      <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-slate-400">
        {LABELS.map((l, i) => (
          <span key={l} className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ background: PALETTE[i] }} />
            {l}
          </span>
        ))}
      </div>
    </div>
  );
}
