// The basket universe: real Solana tokenized stocks (xStocks), each paired
// with another issuer's token for the same stock (Ondo) to measure the premium.
// Devnet execution uses mock mints that mirror these; see lib/deployment.ts.

export interface AssetDef {
  symbol: string;
  name: string;
  cgId: string; // CoinGecko coin id of the xStock
  peerCgId: string; // CoinGecko coin id of another issuer's token for the same stock
  peerSymbol: string;
  mainnetMint: string; // real Solana mint (from CoinGecko /coins/{id} platforms.solana)
}

export const ASSETS: AssetDef[] = [
  { symbol: "NVDAx", name: "NVIDIA", cgId: "nvidia-xstock", peerCgId: "nvidia-ondo-tokenized-stock", peerSymbol: "NVDAon", mainnetMint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh" },
  { symbol: "TSLAx", name: "Tesla", cgId: "tesla-xstock", peerCgId: "tesla-ondo-tokenized-stock", peerSymbol: "TSLAon", mainnetMint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB" },
  { symbol: "SPYx", name: "S&P 500 ETF", cgId: "sp500-xstock", peerCgId: "spdr-s-p-500-etf-ondo-tokenized-etf", peerSymbol: "SPYon", mainnetMint: "" },
  { symbol: "QQQx", name: "Nasdaq 100 ETF", cgId: "nasdaq-xstock", peerCgId: "invesco-qqq-etf-ondo-tokenized-etf", peerSymbol: "QQQon", mainnetMint: "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ" },
  { symbol: "GOOGLx", name: "Alphabet", cgId: "alphabet-xstock", peerCgId: "alphabet-class-a-ondo-tokenized-stock", peerSymbol: "GOOGLon", mainnetMint: "XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN" },
  { symbol: "CRCLx", name: "Circle", cgId: "circle-xstock", peerCgId: "circle-internet-group-ondo-tokenized-stock", peerSymbol: "CRCLon", mainnetMint: "XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1" },
];

export const DEFAULT_LIMITS = {
  maxTradeBpsOfNav: 2000, // 20% of NAV per leg
  maxSlippageBps: 150,
  driftThresholdBps: 300,
  maxSnapshotAgeSecs: 300,
  dailyTurnoverCapBps: 8000,
  maxPremiumBps: 150,
};

// Equal weights over the 6 stocks with 10% cash.
export const DEFAULT_WEIGHTS_BPS = [1500, 1500, 1500, 1500, 1500, 1500];

export const REJECT_CODES: Record<number, { code: string; label: string }> = {
  1: { code: "E1", label: "STALE: price snapshot too old" },
  2: { code: "E2", label: "NOT_ALLOWED: token not in basket" },
  3: { code: "E3", label: "TRADE_TOO_BIG: leg over max % of NAV" },
  4: { code: "E4", label: "SLIPPAGE: est. slippage over limit" },
  5: { code: "E5", label: "TURNOVER_CAP: daily turnover cap hit" },
  6: { code: "E6", label: "NO_DRIFT: nothing to fix" },
  7: { code: "E7", label: "PREMIUM: buying above peer price" },
  8: { code: "E8", label: "PAUSED: kill switch on" },
  9: { code: "E9", label: "INVALID: malformed proposal (fail closed)" },
};
