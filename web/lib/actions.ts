"use client";
// Owner-signed transactions, built in the browser and signed in Phantom/Solflare.
import { AnchorProvider, BN, type Wallet } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { ComputeBudgetProgram, Connection, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import {
  ata, basketPda, executeRemaining, faucetPda, mintAuthPda, program, vaultPda, USDC_MINT, mockMint, TOKEN_PROGRAM_ID,
  type ProposalView, type BasketView,
} from "./chain";
import { ASSETS, DEFAULT_LIMITS, DEFAULT_WEIGHTS_BPS } from "./assets";

export type AnchorWalletLike = AnchorWallet;

// Demo funds are deliberately lopsided (heavy in NVDAx) so the basket starts out of balance.
export const DEMO_UNITS: Record<string, number> = { NVDAx: 30, TSLAx: 2, SPYx: 2, QQQx: 2, GOOGLx: 3, CRCLx: 10, USDC: 1000 };

const U = (n: number) => new BN(Math.round(n * 1_000_000).toString());

function prov(conn: Connection, wallet: AnchorWalletLike) {
  return new AnchorProvider(conn, wallet as unknown as Wallet, { commitment: "confirmed" });
}

async function sendAll(conn: Connection, wallet: AnchorWalletLike, groups: TransactionInstruction[][], onStep?: (s: string) => void) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const txs = groups.map((ixs) => {
    const t = new Transaction({ feePayer: wallet.publicKey, blockhash, lastValidBlockHeight });
    t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs);
    return t;
  });
  const signed = await wallet.signAllTransactions(txs);
  const sigs: string[] = [];
  for (let i = 0; i < signed.length; i++) {
    onStep?.(`Sending transaction ${i + 1} of ${signed.length}…`);
    const sig = await conn.sendRawTransaction(signed[i].serialize(), { skipPreflight: false });
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    sigs.push(sig);
  }
  return sigs;
}

/** One wallet popup: claim demo funds, create the basket and its vaults, deposit everything. */
export async function createDemoBasket(conn: Connection, wallet: AnchorWalletLike, agent: PublicKey, onStep?: (s: string) => void) {
  const p = program(prov(conn, wallet));
  const owner = wallet.publicKey;
  const basket = basketPda(owner);
  const assets = ASSETS.map((a) => ({ symbol: a.symbol, mint: mockMint(a.symbol) }));
  const all = [...assets, { symbol: "USDC", mint: USDC_MINT }];

  // tx 1: token accounts + faucet
  const tx1: TransactionInstruction[] = all.map((a) =>
    createAssociatedTokenAccountIdempotentInstruction(owner, ata(owner, a.mint), owner, a.mint),
  );
  tx1.push(
    await p.methods
      .faucet(all.map((a) => U(DEMO_UNITS[a.symbol])))
      .accountsPartial({ user: owner, claim: faucetPda(owner), mintAuth: mintAuthPda() })
      .remainingAccounts(all.flatMap((a) => [
        { pubkey: a.mint, isSigner: false, isWritable: true },
        { pubkey: ata(owner, a.mint), isSigner: false, isWritable: true },
      ]))
      .instruction(),
  );

  // tx 2: basket + vaults
  const targets = assets.map((a, i) => ({ mint: a.mint, weightBps: DEFAULT_WEIGHTS_BPS[i] }));
  const tx2: TransactionInstruction[] = [
    await p.methods.initBasket(targets, DEFAULT_LIMITS, agent)
      .accountsPartial({ owner, basket, usdcMint: USDC_MINT }).instruction(),
  ];
  for (const a of all) {
    tx2.push(await p.methods.initVault()
      .accountsPartial({ owner, basket, mint: a.mint, vault: vaultPda(basket, a.mint), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction());
  }

  // tx 3: deposits
  const tx3: TransactionInstruction[] = [];
  for (const a of all) {
    tx3.push(await p.methods.deposit(U(DEMO_UNITS[a.symbol]))
      .accountsPartial({ owner, basket, ownerAta: ata(owner, a.mint), vault: vaultPda(basket, a.mint), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction());
  }
  return sendAll(conn, wallet, [tx1, tx2, tx3], onStep);
}

export async function executeProposal(conn: Connection, wallet: AnchorWalletLike, proposal: ProposalView) {
  const p = program(prov(conn, wallet));
  const owner = wallet.publicKey;
  const basket = basketPda(owner);
  const legMints = proposal.legs.map((l) => new PublicKey(l.mint));
  const ix = await p.methods.executeRebalance()
    .accountsPartial({
      owner, basket, proposal: new PublicKey(proposal.address), usdcMint: USDC_MINT,
      usdcVault: vaultPda(basket, USDC_MINT), mintAuth: mintAuthPda(), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .remainingAccounts(executeRemaining(basket, legMints))
    .instruction();
  return (await sendAll(conn, wallet, [[ix]]))[0];
}

export async function dismissProposal(conn: Connection, wallet: AnchorWalletLike, proposal: ProposalView) {
  const p = program(prov(conn, wallet));
  const owner = wallet.publicKey;
  const ix = await p.methods.dismissProposal()
    .accountsPartial({ owner, basket: basketPda(owner), proposal: new PublicKey(proposal.address) }).instruction();
  return (await sendAll(conn, wallet, [[ix]]))[0];
}

export async function setPaused(conn: Connection, wallet: AnchorWalletLike, paused: boolean) {
  const p = program(prov(conn, wallet));
  const owner = wallet.publicKey;
  const ix = await p.methods.setPaused(paused).accountsPartial({ owner, basket: basketPda(owner) }).instruction();
  return (await sendAll(conn, wallet, [[ix]]))[0];
}

export async function updateLimits(conn: Connection, wallet: AnchorWalletLike, limits: BasketView["limits"]) {
  const p = program(prov(conn, wallet));
  const owner = wallet.publicKey;
  const ix = await p.methods.updateLimits(limits).accountsPartial({ owner, basket: basketPda(owner) }).instruction();
  return (await sendAll(conn, wallet, [[ix]]))[0];
}
