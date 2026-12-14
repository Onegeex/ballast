// Prints a Solana keypair file's secret key as base58 (for the AGENT_SECRET_KEY env var).
// Pipe it straight to the clipboard so it never shows on screen:  node scripts/keypair-to-base58.mjs keys/agent.json | pbcopy
import fs from "fs";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const bytes = Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
let s = "";
while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
process.stdout.write(s);
