#!/usr/bin/env node
// Exercise the scoring module against a REAL pool from data/snapshot.json.
// Run: npm run score  (or: node scripts/exercise-scoring.mjs)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizePool } from "../src/api.js";
import { scorePool, tierFor } from "../src/scoring.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const snapshot = JSON.parse(readFileSync(join(__dirname, "..", "data", "snapshot.json"), "utf8"));

const address = "5pmFnrMsLeU5T4oVCKYJvGGeRm1vKWSg1LBw28VYhmSE"; // QRL / SOL
const detail = snapshot.pool_details[address];
const baseToken = snapshot.token_details["5sMZS5hb99Z2k2dPQ2DgG3YdnxNytMwcfqz7YLhpgqsQ"];
const ohlcv = snapshot.ohlcv[address];

const pool = normalizePool(detail, { baseToken, ohlcv });
const result = scorePool(pool);

console.log(`Pool: ${pool.name} (${pool.address})`);
console.log(`  liquidity=$  ${pool.liquidityUsd}`);
console.log(`  volume24h=$   ${pool.volume24h}`);
console.log(`  ageSeconds=   ${Math.round(pool.ageSeconds)}`);
console.log(`  fdv=$         ${pool.fdvUsd}`);
console.log(`  txns(h24)=    buys ${pool.txns.buys24h} / sells ${pool.txns.sells24h} / traders ${pool.txns.uniqueTraders24h}`);
console.log(`  sparkline=    ${pool.sparkline ? pool.sparkline.length + " points" : "omitted"}`);
console.log(`\nScore: ${result.score}/100  Tier: ${result.tier}  (tierFor(score) -> ${tierFor(result.score)})`);
console.log("\nRule breakdown:");
for (const r of result.rules) {
  console.log(`  ${r.label.padEnd(22)} +${String(r.points).padStart(2)}/${r.max}   ${r.detail}`);
}
console.log("\nFlags:", result.flags.length ? result.flags.join(" | ") : "(none)");
console.log("Reasons:", result.reasons.length ? result.reasons.join("; ") : "(none)");

// Sanity: total should equal the sum of rule points.
const sum = result.rules.reduce((s, r) => s + r.points, 0);
if (sum !== result.score) {
  console.error(`\nMISMATCH: rule sum ${sum} != score ${result.score}`);
  process.exit(1);
}
console.log(`\nRule sum (${sum}) matches score (${result.score}) ✓`);
