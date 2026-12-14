"use client";
import { useEffect, useRef } from "react";
import { createChart, ColorType, type UTCTimestamp } from "lightweight-charts";

export default function PriceChart({ data }: { data: [number, number, number, number, number, number][] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const chart = createChart(ref.current, {
      height: 260,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "#8b98a9", fontFamily: "var(--font-mono)" },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.08)" },
      timeScale: { borderColor: "rgba(255,255,255,0.08)", timeVisible: true },
      crosshair: { mode: 1 },
      autoSize: true,
    });
    const s = chart.addCandlestickSeries({ upColor: "#34d399", downColor: "#f43f5e", borderVisible: false, wickUpColor: "#34d399", wickDownColor: "#f43f5e" });
    const seen = new Set<number>();
    s.setData(
      data
        .filter((c) => (seen.has(c[0]) ? false : (seen.add(c[0]), true)))
        .map((c) => ({ time: c[0] as UTCTimestamp, open: c[1], high: c[2], low: c[3], close: c[4] })),
    );
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [data]);
  return <div ref={ref} className="h-[260px] w-full" />;
}
