#!/usr/bin/env node
// Capture a REAL snapshot of the GeckoTerminal public API into data/snapshot.json.
// No API key is required. Run: node scripts/capture-snapshot.mjs
//
// The snapshot is what PoolScout falls back to when live calls fail (offline,
// CORS, rate limit). Every number in it is real API output — nothing fabricated.
//
// Detail/token/OHLCV captures are selected FROM the lists fetched in the same
// run, so the snapshot is self-consistent: every enriched pool is also present
// in the new_pools / trending_pools lists.
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const BASE = "https://api.geckoterminal.com/api/v2";

const NEW_DETAILS = 4; // top new pools by liquidity/volume
const TRENDING_DETAILS = 5; // top trending pools by liquidity

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(path) {
  const url = BASE + path;
  let attempt = 0;
  for (;;) {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (res.ok) return res.json();
    if (res.status === 429 && attempt < 5) {
      const wait = 2000 * 2 ** attempt + Math.random() * 500;
      console.warn(`  429 rate-limited, backing off ${Math.round(wait)}ms…`);
      await sleep(wait);
      attempt += 1;
      continue;
    }
    throw new Error(`GET ${url} -> HTTP ${res.status}`);
  }
}

function rank(item) {
  const a = item.attributes || {};
  const liq = Number(a.reserve_in_usd) || 0;
  const vol = Number(a.volume_usd?.h24) || 0;
  return liq > 0 ? liq : vol;
}

function mergeLists(newPools, trendingPools) {
  const byAddr = new Map();
  const absorb = (list, listName) => {
    for (const item of list?.data || []) {
      const addr = item.attributes?.address;
      if (!addr) continue;
      const ex = byAddr.get(addr);
      if (!ex) byAddr.set(addr, { item, lists: [listName] });
      else {
        ex.lists.push(listName);
        if (listName === "trending") ex.item = item; // keep richer entry
      }
    }
  };
  absorb(newPools, "new");
  absorb(trendingPools, "trending");
  return byAddr;
}

async function main() {
  const captured_at = new Date().toISOString();

  console.log("Fetching new pools…");
  const newPools = await getJSON("/networks/solana/new_pools?page=1");
  await sleep(500);

  console.log("Fetching trending pools…");
  const trendingPools = await getJSON("/networks/solana/trending_pools?page=1");
  await sleep(500);

  const byAddr = mergeLists(newPools, trendingPools);
  const all = [...byAddr.values()];
  const sort = (xs) => xs.sort((a, b) => rank(b.item) - rank(a.item));

  const newCandidates = sort(all.filter((x) => x.lists.includes("new"))).slice(0, NEW_DETAILS);
  const trendingCandidates = sort(all.filter((x) => x.lists.includes("trending"))).slice(0, TRENDING_DETAILS);
  const detailItems = [...newCandidates, ...trendingCandidates];
  const detailAddrs = detailItems.map((x) => x.item.attributes.address);

  const poolDetails = {};
  const tokenDetails = {};
  const ohlcv = {};
  const tokenAddrs = new Set();

  for (const { item } of detailItems) {
    const baseId = item.relationships?.base_token?.data?.id;
    if (baseId) tokenAddrs.add(baseId);
  }

  for (const address of detailAddrs) {
    console.log(`Fetching pool detail ${address}…`);
    const pd = await getJSON(`/networks/solana/pools/${address}`);
    poolDetails[address] = pd;
    const baseId = pd.data?.relationships?.base_token?.data?.id;
    if (baseId) tokenAddrs.add(baseId);
    await sleep(500);
  }

  for (const tokenId of tokenAddrs) {
    const address = tokenId.startsWith("solana_") ? tokenId.slice("solana_".length) : tokenId;
    console.log(`Fetching token detail ${address}…`);
    const td = await getJSON(`/networks/solana/tokens/${address}`);
    tokenDetails[address] = td;
    await sleep(500);
  }

  // Hourly OHLCV gives us real sparklines in offline mode. New pools may return
  // only a handful of candles; the app omits sparklines when there aren't enough.
  for (const address of detailAddrs) {
    console.log(`Fetching OHLCV ${address}…`);
    const oh = await getJSON(`/networks/solana/pools/${address}/ohlcv/hour?aggregate=1&limit=24`);
    ohlcv[address] = oh;
    await sleep(500);
  }

  const snapshot = {
    captured_at,
    source: "GeckoTerminal public API (https://api.geckoterminal.com/api/v2), no key",
    new_pools: newPools,
    trending_pools: trendingPools,
    pool_details: poolDetails,
    token_details: tokenDetails,
    ohlcv: ohlcv,
  };

  mkdirSync(join(ROOT, "data"), { recursive: true });
  const json = JSON.stringify(snapshot, null, 2) + "\n";
  writeFileSync(join(ROOT, "data", "snapshot.json"), json);
  // A JS wrapper of the exact same data. Browsers block fetch() of local files
  // when index.html is opened via file://, but <script src> always loads, so this
  // lets the offline fallback work in both http-served and file:// modes.
  writeFileSync(
    join(ROOT, "data", "snapshot.js"),
    "// Generated by scripts/capture-snapshot.mjs — real GeckoTerminal API output.\n" +
      `window.POOLSCOUT_SNAPSHOT = ${JSON.stringify(snapshot)};\n`
  );
  console.log(
    `Wrote data/snapshot.json + data/snapshot.js — ${newPools.data?.length} new, ` +
      `${trendingPools.data?.length} trending, ${Object.keys(poolDetails).length} pool details, ` +
      `${Object.keys(tokenDetails).length} token details, ${Object.keys(ohlcv).length} OHLCV series.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
