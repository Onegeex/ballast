export default function Footer() {
  return (
    <footer className="mt-10 border-t border-white/5 py-6 text-center text-xs text-slate-500">
      <span>Data by <a className="text-slate-300 underline-offset-2 hover:underline" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">CoinGecko API</a></span>
      <span className="mx-2">·</span>
      <span>Devnet execution, live mainnet prices</span>
      <span className="mx-2">·</span>
      <span>Not investment advice</span>
    </footer>
  );
}
