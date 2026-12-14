// Paced uploader for a BPF upgradeable-loader buffer over plain RPC.
// For networks where the CLI's TPU path is blocked and its --use-rpc burst hits 429s.
// Usage: node write-buffer.mjs <program.so> <buffer-keypair.json> <authority-keypair.json>
import fs from "fs";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";

const [soPath, bufPath, authPath] = process.argv.slice(2);
const so = fs.readFileSync(soPath);
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const buffer = load(bufPath).publicKey;
const auth = load(authPath);
const conn = new Connection(process.env.RPC || "https://api.devnet.solana.com", "confirmed");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const CHUNK = 900, HEADER = 37, RATE_MS = 280;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(f) {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i > 30) throw e;
      await sleep(/429/.test(String(e)) ? 4000 : 1200);
    }
  }
}
async function missing() {
  const info = await rpc(() => conn.getAccountInfo(buffer));
  const data = info.data.subarray(HEADER);
  const out = [];
  for (let off = 0; off < so.length; off += CHUNK) {
    const want = so.subarray(off, off + CHUNK);
    if (!data.subarray(off, off + want.length).equals(want)) out.push(off);
  }
  return out;
}
function writeIx(off) {
  const bytes = so.subarray(off, off + CHUNK);
  const d = Buffer.alloc(4 + 4 + 8 + bytes.length);
  d.writeUInt32LE(1, 0); d.writeUInt32LE(off, 4); d.writeBigUInt64LE(BigInt(bytes.length), 8); bytes.copy(d, 16);
  return new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: auth.publicKey, isSigner: true, isWritable: false }], data: d });
}

for (let round = 1; round <= 12; round++) {
  const todo = await missing();
  console.log(`round ${round}: ${todo.length} chunks to write of ${Math.ceil(so.length / CHUNK)}`);
  if (!todo.length) { console.log("BUFFER COMPLETE"); process.exit(0); }
  let { blockhash } = await rpc(() => conn.getLatestBlockhash("confirmed"));
  let sent = 0;
  for (const off of todo) {
    if (sent % 60 === 59) blockhash = (await rpc(() => conn.getLatestBlockhash("confirmed"))).blockhash;
    const tx = new Transaction({ feePayer: auth.publicKey, recentBlockhash: blockhash })
      .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 }), writeIx(off));
    tx.sign(auth);
    await rpc(() => conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 }));
    sent++;
    await sleep(RATE_MS);
  }
  console.log(`sent ${sent}, waiting for confirmations…`);
  await sleep(15000);
}
console.log("gave up after 12 rounds"); process.exit(1);
