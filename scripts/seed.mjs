// Creates the devnet mock mints that mirror the real xStocks, plus a mock USDC.
// Mint authority is the program's `mint_auth` PDA, so only the Ballast program
// (faucet and mock venue) can mint. Writes the addresses to web/lib/deployment.json.
// Usage: node scripts/seed.mjs <deployer-keypair.json> <program-id>
import fs from "fs";
import path from "path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createMint } from "@solana/spl-token";

const [kpPath, programIdStr] = process.argv.slice(2);
if (!kpPath || !programIdStr) throw new Error("usage: node seed.mjs <deployer.json> <programId>");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(kpPath, "utf8"))));
const programId = new PublicKey(programIdStr);
const conn = new Connection(process.env.RPC || "https://api.devnet.solana.com", "confirmed");
const [mintAuth] = PublicKey.findProgramAddressSync([Buffer.from("mint_auth")], programId);

const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../web/lib/deployment.json");
const dep = JSON.parse(fs.readFileSync(out, "utf8"));
dep.programId = programId.toBase58();
dep.mints = dep.mints || {};
const symbols = ["NVDAx", "TSLAx", "SPYx", "QQQx", "GOOGLx", "CRCLx"];

async function mk(label) {
  const m = await createMint(conn, payer, mintAuth, null, 6);
  console.log(`${label}: ${m.toBase58()}`);
  return m.toBase58();
}
if (!dep.usdcMint) dep.usdcMint = await mk("USDC (mock)");
for (const s of symbols) if (!dep.mints[s]) dep.mints[s] = await mk(`${s} (mock)`);
fs.writeFileSync(out, JSON.stringify(dep, null, 2) + "\n");
console.log("mint authority PDA:", mintAuth.toBase58());
console.log("wrote", out);
