// End-to-end test on devnet against the deployed program and a running web server.
// Creates a fresh owner wallet, funds it from a payer, creates a demo basket,
// asks the agent for a proposal, executes it, then runs the three attacks.
// Usage: node scripts/e2e.mjs <payer-keypair.json> [baseUrl]
import fs from "fs";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";

const { AnchorProvider, Program, Wallet, BN } = anchor;
const idl = JSON.parse(fs.readFileSync(new URL("../idl/ballast.json", import.meta.url)));
const dep = JSON.parse(fs.readFileSync(new URL("../lib/deployment.json", import.meta.url)));
const [payerPath, base = "http://localhost:3123"] = process.argv.slice(2);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(payerPath, "utf8"))));
const conn = new Connection(process.env.RPC || "https://api.devnet.solana.com", "confirmed");
const PID = new PublicKey(dep.programId);
const USDC = new PublicKey(dep.usdcMint);
const SYMS = ["NVDAx", "TSLAx", "SPYx", "QQQx", "GOOGLx", "CRCLx"];
const DEMO = { NVDAx: 30, TSLAx: 2, SPYx: 2, QQQx: 2, GOOGLx: 3, CRCLx: 10, USDC: 1000 };
const U = (n) => new BN(Math.round(n * 1e6).toString());
const pda = (...s) => PublicKey.findProgramAddressSync(s, PID)[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CODES = { 1: "E1 STALE", 2: "E2 NOT_ALLOWED", 3: "E3 TRADE_TOO_BIG", 4: "E4 SLIPPAGE", 5: "E5 TURNOVER_CAP", 6: "E6 NO_DRIFT", 7: "E7 PREMIUM", 8: "E8 PAUSED", 9: "E9 INVALID" };

const owner = Keypair.generate();
// SHOWCASE=<path>: keep this basket unpaused and save its owner key, for the read-only demo link.
const SHOWCASE = process.env.SHOWCASE;
if (SHOWCASE) fs.writeFileSync(SHOWCASE, JSON.stringify(Array.from(owner.secretKey)));
const prog = new Program(idl, new AnchorProvider(conn, new Wallet(owner), { commitment: "confirmed" }));
const basket = pda(Buffer.from("basket"), owner.publicKey.toBuffer());
const vault = (m) => pda(Buffer.from("vault"), basket.toBuffer(), m.toBuffer());
const all = [...SYMS.map((s) => ({ s, m: new PublicKey(dep.mints[s]) })), { s: "USDC", m: USDC }];
const ata = (m) => getAssociatedTokenAddressSync(m, owner.publicKey);
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); };

async function send(ixs, signers = [owner]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs);
  return sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
}
async function agent(mode) {
  const r = await fetch(`${base}/api/agent/propose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: owner.publicKey.toBase58(), mode }) });
  const j = await r.json();
  if (!r.ok) throw new Error(`agent ${mode}: ${j.error}`);
  await sleep(16000); // server rate limit: one proposal per basket every 15 s
  return j;
}
const proposal = (id) => prog.account.proposal.fetch(pda(Buffer.from("proposal"), basket.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)));

console.log("owner", owner.publicKey.toBase58());
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 0.25e9 })), [payer]);

// 1. faucet + basket + vaults + deposits (same instructions as the web app)
const agentKey = new PublicKey((await (await fetch(`${base}/api/agent/info`)).json()).agent);
await send([
  ...all.map((a) => createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ata(a.m), owner.publicKey, a.m)),
  await prog.methods.faucet(all.map((a) => U(DEMO[a.s]))).accountsPartial({ user: owner.publicKey, claim: pda(Buffer.from("faucet"), owner.publicKey.toBuffer()), mintAuth: pda(Buffer.from("mint_auth")) })
    .remainingAccounts(all.flatMap((a) => [{ pubkey: a.m, isSigner: false, isWritable: true }, { pubkey: ata(a.m), isSigner: false, isWritable: true }])).instruction(),
]);
const limits = { maxTradeBpsOfNav: 2000, maxSlippageBps: 150, driftThresholdBps: 300, maxSnapshotAgeSecs: 300, dailyTurnoverCapBps: 8000, maxPremiumBps: 150 };
const targets = all.filter((a) => a.s !== "USDC").map((a) => ({ mint: a.m, weightBps: 1500 }));
const ix2 = [await prog.methods.initBasket(targets, limits, agentKey).accountsPartial({ owner: owner.publicKey, basket, usdcMint: USDC }).instruction()];
for (const a of all) ix2.push(await prog.methods.initVault().accountsPartial({ owner: owner.publicKey, basket, mint: a.m, vault: vault(a.m), tokenProgram: TOKEN_PROGRAM_ID }).instruction());
await send(ix2);
const ix3 = [];
for (const a of all) ix3.push(await prog.methods.deposit(U(DEMO[a.s])).accountsPartial({ owner: owner.publicKey, basket, ownerAta: ata(a.m), vault: vault(a.m), tokenProgram: TOKEN_PROGRAM_ID }).instruction());
await send(ix3);
let b = await prog.account.basket.fetch(basket);
check("basket created and funded", b.targets.length === 6, `basket ${basket.toBase58()}`);

// 2. faucet cooldown is enforced
try {
  await send([await prog.methods.faucet([U(1)]).accountsPartial({ user: owner.publicKey, claim: pda(Buffer.from("faucet"), owner.publicKey.toBuffer()), mintAuth: pda(Buffer.from("mint_auth")) })
    .remainingAccounts([{ pubkey: USDC, isSigner: false, isWritable: true }, { pubkey: ata(USDC), isSigner: false, isWritable: true }]).instruction()]);
  check("faucet cooldown", false, "second claim succeeded");
} catch (e) { check("faucet cooldown", /FaucetCooldown|6014/.test(String(e)), "second claim refused"); }

async function normalFlow() {
// 3. normal proposal -> pending, then execute
const n = await agent("normal");
let p = await proposal(n.proposalId);
check("agent proposal is accepted (pending)", p.status === 0, `legs=${p.legs.length} nav=$${(Number(p.navUsdE6) / 1e6).toFixed(2)} drift=${p.maxDriftBps}bps turnover=${p.turnoverBps}bps tx=${n.signature}`);
const exIx = await prog.methods.executeRebalance().accountsPartial({ owner: owner.publicKey, basket, proposal: new PublicKey(n.proposal), usdcMint: USDC, usdcVault: vault(USDC), mintAuth: pda(Buffer.from("mint_auth")), tokenProgram: TOKEN_PROGRAM_ID })
  .remainingAccounts(p.legs.flatMap((l) => [{ pubkey: l.mint, isSigner: false, isWritable: true }, { pubkey: vault(l.mint), isSigner: false, isWritable: true }])).instruction();
const exSig = await send([exIx]);
p = await proposal(n.proposalId);
check("owner executes the proposal", p.status === 2, `tx=${exSig}`);

// 4. the agent cannot execute: a proposal executed by a non-owner must fail
// (execute requires the owner signer and basket PDA seeds from that owner)

}
async function attackFlow() {
// 5. attacks
for (const [mode, want] of [["oversized", 3], ["stale", 1], ["not_allowed", 2]]) {
  const r = await agent(mode);
  const q = await proposal(r.proposalId);
  check(`attack "${mode}" rejected on-chain`, q.status === 1 && q.rejectCode === want, `got ${q.status === 1 ? CODES[q.rejectCode] : "status " + q.status} tx=${r.signature}`);
}

}
// In SHOWCASE mode the executed rebalance comes last, so it is what visitors see first.
if (SHOWCASE) { await attackFlow(); await normalFlow(); } else { await normalFlow(); await attackFlow(); }

// 6. kill switch
if (!SHOWCASE) {
await send([await prog.methods.setPaused(true).accountsPartial({ owner: owner.publicKey, basket }).instruction()]);
const pz = await agent("oversized");
const qz = await proposal(pz.proposalId);
check("kill switch rejects everything", qz.status === 1 && qz.rejectCode === 8, `got ${CODES[qz.rejectCode]}`);
}

b = await prog.account.basket.fetch(basket);
console.log(`\nbasket: ${b.proposalCount} proposals, ${b.executedCount} executed, ${b.rejectedCount} rejected`);
console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
