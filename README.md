# Ballast: the AI rebalancer that can't break your rules

**Live:** {{LIVE_URL}} · **Video:** {{VIDEO_URL}} · **Program (devnet):** [`8EUeNnyfn9x96bmBNpyVeHxNWpTAESiXDgZu6devtHfx`](https://explorer.solana.com/address/8EUeNnyfn9x96bmBNpyVeHxNWpTAESiXDgZu6devtHfx?cluster=devnet)

Long Tail Hackathon (CoinGecko API × Superteam) · Trading & Financial Markets track

> An AI agent proposes rebalances for your tokenized-stock basket. A Solana program enforces your risk limits, so the agent physically cannot overtrade, chase bad prices or touch tokens you didn't allow. Every proposal, approved or rejected, is recorded on-chain.

## Problem
- Tokenized stocks (xStocks, Ondo) now trade 24/7 on Solana, and a basket of them drifts constantly.
- Rebalancing by hand is tedious. Handing a bot your keys is scary: one bad quote or runaway loop and it overtrades.
- "Trust the bot's code" is not a risk control. Limits that live in a UI or a server can be bypassed.

## Solution
- A deterministic engine reads **live CoinGecko data** (prices, issuer premia, pool liquidity, 72h volatility, token info) and computes the exact trades that bring the basket back to target.
- The agent can only **propose**. An Anchor program checks every proposal against **your** limits and records it as Pending or **Rejected with a reason code**, on-chain, either way.
- Only **you** can execute, with one signature. The agent can never withdraw. A **kill switch** stops everything.

## How it works
```
CoinGecko API (Demo plan)
   │  /coins/markets · /onchain/.../pools · /ohlcv/hour · /tokens/{mint}/info
   ▼
/api/snapshot  (Next.js route on Vercel, server-side key, cached)
   │  snapshot JSON + sha256(snapshot)
   ▼
Rebalance engine  (lib/engine.ts, pure functions, no LLM in the decision)
   │  legs[] + prices + est. slippage + snapshotHash
   ▼
Agent signer  (/api/agent/propose, devnet key in a server env var)
   │  propose_rebalance
   ▼
Anchor program "ballast" (devnet)
   ├─ checks E1–E9 → Proposal{Pending} or Proposal{Rejected(code)}   ← always written
   ├─ execute_rebalance: OWNER signs, staleness re-checked, mock venue settles
   └─ events: ProposalCreated / ProposalRejected / RebalanceExecuted
   ▼
Web terminal reads accounts → basket, proposal checks, on-chain log, explorer links
```

## CoinGecko endpoints used
| Endpoint | What Ballast uses it for |
|---|---|
| `GET /coins/markets?ids=…` | Live USD price for 6 xStocks **and** the Ondo token for the same stock, in one call |
| `GET /coins/{id}` (`platforms.solana`) | Resolve the real Solana mint for each xStock |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Pool liquidity (sum of `reserve_in_usd`), drives the slippage estimate; top pool for OHLCV |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=72` | 72h hourly candles: chart + volatility (σ of hourly log returns), drives the slippage buffer |
| `GET /onchain/networks/solana/tokens/{mint}/info` | GT score, holders, authorities, honeypot flag: a flagged token is never bought |
| Premium (derived) | `(xStock price − Ondo price) / Ondo price` for the same stock. Buying above `max_premium_bps` is refused (E7) |

Prices are cached 60s, pool/OHLCV data 10 min and token info 60 min to stay within the Demo plan's 30 calls/min. The snapshot `ts` is the time the prices were fetched, so the on-chain staleness check measures quote age. Every screen showing CoinGecko data carries **"Data by CoinGecko API"**.

## On-chain guardrails
| Limit (owner-set, on-chain) | Default | Rejection |
|---|---|---|
| Kill switch | off | **E8 PAUSED** |
| Max quote age | 300 s | **E1 STALE** (re-checked again at execution) |
| Allowed tokens = basket targets | 6 xStocks | **E2 NOT_ALLOWED** |
| Max trade size | 20% of NAV per leg | **E3 TRADE_TOO_BIG** |
| Max slippage | 150 bps | **E4 SLIPPAGE** |
| Daily turnover cap | 80% of NAV | **E5 TURNOVER_CAP** |
| Drift threshold | 3% | **E6 NO_DRIFT** (stops churning) |
| Max premium vs peers (buys) | 150 bps | **E7 PREMIUM** |
| Malformed: missing quote, leg price ≠ quote, overflow | — | **E9 INVALID** (fail closed) |

`propose_rebalance` never fails on a limit breach: it writes the Proposal with `Rejected{code}` so the rejection is public. NAV, weights and drift are recomputed **on-chain** from the basket's vault balances and the quoted prices; the program does not trust the agent's arithmetic. Checked math everywhere; anything unexpected rejects.

`withdraw` has `has_one = owner`; the agent has no instruction that moves funds out.

## Slippage model (shown in the UI)
```
impact    = 2 × trade / pool liquidity      (constant-product pool, quote reserve ≈ liquidity / 2)
volBuffer = 0.1 × σ(72h hourly returns)     (price can move while you approve)
fee       = 5 bps
estSlippage = impact + volBuffer + fee      (no liquidity → 9999 bps → never traded)
```

## Try it as a judge
1. Open {{LIVE_URL}} → **Launch terminal**
2. Set Phantom (or Solflare) to **Devnet** and connect
3. Get a little devnet SOL from [faucet.solana.com](https://faucet.solana.com) for fees
4. Click **Get demo funds & create basket** (one approval: mints mock xStocks + mock USDC to you, creates your basket, deposits). The basket starts lopsided on purpose.
5. Click **Ask agent for a proposal** → read the legs and the E1–E8 checks → **Approve & execute** → the basket rebalances and the log shows it with an explorer link
6. **Try to break it**: oversized trade (E3), stale price (E1), forbidden token (E2). Each is rejected by the program and logged.
7. Drag a limit slider and **Save limits on-chain**, or hit **PAUSE** and ask the agent again (E8)

## Devnet note
Tokenized stocks don't exist on devnet. Ballast uses devnet mock SPL mints that mirror the real xStocks (NVDAx, TSLAx, SPYx, QQQx, GOOGLx, CRCLx) plus a mock USDC. **Prices are live mainnet CoinGecko data.** The mock mints' authority is a program PDA; the program's mock venue settles each leg at the attested CoinGecko price, with the proposal's recorded slippage charged against the basket. No number is invented: if CoinGecko data is missing, there is no proposal.

## Run it locally
```bash
git clone {{REPO_URL}} && cd ballast
cd programs/ballast && cargo test            # 12 guardrail tests
cd ../../web && npm ci && npm test           # engine tests
cp .env.example .env.local                   # add COINGECKO_API_KEY and AGENT_SECRET_KEY
npm run dev                                  # http://localhost:3000
```
Deploy your own program: `cargo build-sbf --manifest-path programs/ballast/Cargo.toml && solana program deploy target/deploy/ballast.so`, then `node scripts/seed.mjs <payer.json> <programId>` to create the mock mints.

## Tests
{{TESTS}}

## Repo layout
```
programs/ballast/src/lib.rs   Anchor program + guardrail unit tests
web/lib/engine.ts             deterministic rebalance engine (+ engine.test.ts)
web/lib/coingecko.ts          CoinGecko client + snapshot + sha256
web/lib/agent.ts              agent: snapshot → plan → propose_rebalance
web/lib/actions.ts            owner transactions (create basket, execute, limits, pause)
web/components/Terminal.tsx   the terminal UI
scripts/seed.mjs              devnet mock mints
```

Not investment advice. Devnet only.
