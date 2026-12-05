// api.js — all data access for PoolScout.
//
// Sources (and ONLY these sources, per the brief):
//   1. GeckoTerminal public API (no key): https://api.geckoterminal.com/api/v2
//   2. CoinGecko REST (OPTIONAL, only if window.POOLSCOUT_CG_KEY is set):
//      https://api.coingecko.com/api/v3
//   3. data/snapshot.json (a real captured copy of the GeckoTerminal responses,
//      used as a fallback when live calls fail).
//
// No other data source is used, and no numbers are ever fabricated.

const GT_BASE = "https://api.geckoterminal.com/api/v2";
const CG_BASE = "https://api.coingecko.com/api/v3";

// Free GeckoTerminal is ~30 calls/min. Space requests out a little.
const MIN_INTERVAL_MS = 350;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_BACKOFF_MS = 30_000;

const memCache = new Map(); // url -> { t, v }

/* ------------------------------------------------------------------ */
/* small utilities                                                     */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function cacheKey(url) {
  return "poolscout:cache:" + url;
}

function memGet(url) {
  const hit = memCache.get(url);
  if (!hit) return undefined;
  if (Date.now() - hit.t > CACHE_TTL_MS) {
    memCache.delete(url);
    return undefined;
  }
  return hit.v;
}

function memSet(url, v) {
  memCache.set(url, { t: Date.now(), v });
}

function localGet(url) {
  try {
    const raw = localStorage.getItem(cacheKey(url));
    if (!raw) return undefined;
    const hit = JSON.parse(raw);
    if (!hit || Date.now() - hit.t > CACHE_TTL_MS) {
      localStorage.removeItem(cacheKey(url));
      return undefined;
    }
    return hit.v;
  } catch {
    return undefined;
  }
}

function localSet(url, v) {
  try {
    localStorage.setItem(cacheKey(url), JSON.stringify({ t: Date.now(), v }));
  } catch {
    /* quota / private mode — cache is best-effort */
  }
}

/* ------------------------------------------------------------------ */
/* request queue with min interval + exponential backoff on 429        */
/* ------------------------------------------------------------------ */

let lastRequestAt = 0;
let queue = Promise.resolve();

// Enqueue an async request so calls are serialised and rate-limit friendly.
// `fn` returns { ok, status, retryAfterMs, json }.
function enqueue(fn) {
  const run = queue.then(async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return fn();
  });
  // Keep the chain alive even if a request rejects.
  queue = run.then(() => {}, () => {});
  return run;
}

async function fetchWithBackoff(url, headers, attempt = 0) {
  let res;
  try {
    res = await fetch(url, { headers, mode: "cors" });
  } catch (err) {
    // Network/CORS failure. Retry a couple of times, then give up.
    if (attempt < 2) {
      await sleep(800 * (attempt + 1));
      return fetchWithBackoff(url, headers, attempt + 1);
    }
    throw err;
  }

  if (res.ok) {
    return { ok: true, json: await res.json() };
  }

  if (res.status === 429) {
    const retryAfter = num(res.headers.get("retry-after")) * 1000;
    const backoff = Math.min(
      MAX_BACKOFF_MS,
      retryAfter || 1200 * 2 ** attempt + Math.random() * 400
    );
    if (attempt < 6) {
      await sleep(backoff);
      return fetchWithBackoff(url, headers, attempt + 1);
    }
  }

  return { ok: false, status: res.status };
}

async function requestJson(url, headers = {}) {
  const cached = memGet(url) ?? localGet(url);
  if (cached !== undefined) return { data: cached, fromCache: true };

  const result = await enqueue(() => fetchWithBackoff(url, headers));
  if (!result.ok) {
    const err = new Error(`HTTP ${result.status} for ${url}`);
    err.status = result.status;
    throw err;
  }
  memSet(url, result.json);
  localSet(url, result.json);
  return { data: result.json, fromCache: false };
}

/* ------------------------------------------------------------------ */
/* GeckoTerminal endpoint helpers (return raw API JSON)                */
/* ------------------------------------------------------------------ */

const gtHeaders = { accept: "application/json" };

export function fetchNewPools() {
  return requestJson(`${GT_BASE}/networks/solana/new_pools?page=1`, gtHeaders);
}
export function fetchTrendingPools() {
  return requestJson(`${GT_BASE}/networks/solana/trending_pools?page=1`, gtHeaders);
}
export function fetchPoolDetail(address) {
  return requestJson(`${GT_BASE}/networks/solana/pools/${address}`, gtHeaders);
}
export function fetchTokenDetail(address) {
  return requestJson(`${GT_BASE}/networks/solana/tokens/${address}`, gtHeaders);
}
// Hourly OHLCV for sparklines. Returns raw { data: { attributes: { ohlcv_list } } }.
export function fetchPoolOhlcv(address, timeframe = "hour", aggregate = 1, limit = 24) {
  return requestJson(
    `${GT_BASE}/networks/solana/pools/${address}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}`,
    gtHeaders
  );
}
// Multi-token lookup, used by token search to find a token's pools in one call.
export function fetchMultiTokens(addresses) {
  const joined = addresses.slice(0, 30).map(encodeURIComponent).join(",");
  return requestJson(
    `${GT_BASE}/networks/solana/tokens/multi/${joined}`,
    gtHeaders
  );
}
// Search for pools containing a token address (used by the search box).
export function fetchPoolsByToken(address) {
  return requestJson(
    `${GT_BASE}/networks/solana/tokens/${address}/pools?page=1`,
    gtHeaders
  );
}

/* ------------------------------------------------------------------ */
/* CoinGecko REST (optional enrichment — only when a key is present)   */
/* ------------------------------------------------------------------ */

export function coinGeckoKey() {
  return typeof window !== "undefined" && window.POOLSCOUT_CG_KEY
    ? window.POOLSCOUT_CG_KEY
    : null;
}

export function coinGeckoEnabled() {
  return Boolean(coinGeckoKey());
}

// Fetch a CoinGecko coin by id for price / market-cap / category enrichment.
// Returns null when no key is set, so callers can treat it as an optional layer.
export async function fetchCgCoin(coinId) {
  if (!coinId || !coinGeckoEnabled()) return null;
  const url =
    `${CG_BASE}/coins/${encodeURIComponent(coinId)}` +
    `?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`;
  try {
    const { data } = await requestJson(url, {
      accept: "application/json",
      "x-cg-demo-api-key": coinGeckoKey(),
    });
    return data;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* snapshot fallback                                                   */
/* ------------------------------------------------------------------ */

// Load the offline snapshot from whichever source is available:
//   - window.POOLSCOUT_SNAPSHOT (set by data/snapshot.js, works under file://)
//   - fetch("data/snapshot.json") (works when served over http)
export async function loadSnapshot() {
  if (typeof window !== "undefined" && window.POOLSCOUT_SNAPSHOT) {
    return window.POOLSCOUT_SNAPSHOT;
  }
  try {
    const res = await fetch("data/snapshot.json", { cache: "no-store" });
    if (res.ok) return await res.json();
  } catch {
    /* fall through */
  }
  return null;
}

export function snapshotLookup(snapshot, kind, key) {
  if (!snapshot) return undefined;
  if (kind === "pool_detail") return snapshot.pool_details?.[key];
  if (kind === "token_detail") return snapshot.token_details?.[key];
  if (kind === "ohlcv") return snapshot.ohlcv?.[key];
  return undefined;
}

/* ------------------------------------------------------------------ */
/* normalisation — raw API JSON -> canonical pool/token objects        */
/* ------------------------------------------------------------------ */

export function tokenIdToAddress(id) {
  return String(id || "").replace(/^solana_/, "");
}

function tokenSymbol(a) {
  return a?.symbol ?? null;
}

// Accepts either a list item ({ attributes, relationships }) or a single-resource
// response ({ data: { attributes, relationships } }).
export function normalizePool(item, opts = {}) {
  const root = item && item.data ? item.data : item;
  const a = root?.attributes || {};
  const rel = root?.relationships || {};

  const baseTokenId = rel.base_token?.data?.id || null;
  const quoteTokenId = rel.quote_token?.data?.id || null;
  const baseTokenAddr = tokenIdToAddress(baseTokenId);
  const quoteTokenAddr = tokenIdToAddress(quoteTokenId);

  // Prefer symbols from token detail when available, else parse the pair name.
  const nameBits = (a.name || "").split("/").map((s) => s.trim());
  const baseSymbol =
    opts.baseToken?.attributes?.symbol || nameBits[0] || baseTokenAddr?.slice(0, 6) || "?";
  const quoteSymbol =
    opts.quoteToken?.attributes?.symbol || nameBits[1] || quoteTokenAddr?.slice(0, 6) || "?";

  const tx24 = a.transactions?.h24 || {};
  const createdAt = a.pool_created_at ? new Date(a.pool_created_at) : null;

  const priceUsd = num(a.base_token_price_usd);
  const liquidityUsd = num(a.reserve_in_usd);
  const fdvUsd = num(a.fdv_usd);

  return {
    address: a.address,
    id: baseTokenId ? `solana_${a.address}` : a.address,
    name: a.name || `${baseSymbol} / ${quoteSymbol}`,
    dex: rel.dex?.data?.id || null,

    baseSymbol,
    quoteSymbol,
    baseTokenAddress: baseTokenAddr,
    quoteTokenAddress: quoteTokenAddr,

    priceUsd,
    priceNative: num(a.base_token_price_native_currency),
    quotePriceUsd: num(a.quote_token_price_usd),

    liquidityUsd,
    fdvUsd,
    marketCapUsd: num(a.market_cap_usd),

    volume24h: num(a.volume_usd?.h24),
    volume1h: num(a.volume_usd?.h1),
    volume5m: num(a.volume_usd?.m5),

    txns: {
      buys24h: num(tx24.buys),
      sells24h: num(tx24.sells),
      buyers24h: num(tx24.buyers),
      sellers24h: num(tx24.sellers),
      uniqueTraders24h: num(tx24.unique_traders),
    },

    priceChange: {
      m5: num(a.price_change_percentage?.m5),
      h1: num(a.price_change_percentage?.h1),
      h6: num(a.price_change_percentage?.h6),
      h24: num(a.price_change_percentage?.h24),
    },

    createdAt,
    ageSeconds: createdAt ? Math.max(0, (Date.now() - createdAt.getTime()) / 1000) : null,

    lockedLiquidityPct: num(a.locked_liquidity_percentage),
    poolFeePct: num(a.pool_fee_percentage),

    baseToken: opts.baseToken ? normalizeToken(opts.baseToken) : null,
    quoteToken: opts.quoteToken ? normalizeToken(opts.quoteToken) : null,
    sparkline: normalizeOhlcv(opts.ohlcv),
    coinGecko: opts.cg ?? null,
  };
}

export function normalizeToken(item) {
  const root = item && item.data ? item.data : item;
  const a = root?.attributes || {};
  return {
    address: a.address,
    name: a.name ?? null,
    symbol: a.symbol ?? null,
    decimals: num(a.decimals),
    imageUrl: a.image_url ?? null,
    coingeckoCoinId: a.coingecko_coin_id ?? null,
    totalSupply: num(a.total_supply),
    normalizedTotalSupply: num(a.normalized_total_supply),
    priceUsd: num(a.price_usd),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
  };
}

// ohlcv_list is [[ts, open, high, low, close, volume], ...] newest-first.
// We only need close prices for a sparkline; keep them oldest-first.
function normalizeOhlcv(raw) {
  const list = raw?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list) || list.length < 3) return null;
  const points = list
    .slice()
    .reverse()
    .map((row) => ({ t: num(row[0]) * 1000, c: num(row[4]) }))
    .filter((p) => p.c !== null);
  return points.length >= 3 ? points : null;
}

/* ------------------------------------------------------------------ */
/* source links (GeckoTerminal pages, used for traceability)           */
/* ------------------------------------------------------------------ */

export function poolUrl(address) {
  return `https://www.geckoterminal.com/solana/pools/${address}`;
}
export function tokenUrl(address) {
  return `https://www.geckoterminal.com/solana/tokens/${address}`;
}
export function cgCoinUrl(coinId) {
  return `https://www.coingecko.com/en/coins/${encodeURIComponent(coinId)}`;
}

/* ------------------------------------------------------------------ */
/* formatting helpers (shared by render + brief)                       */
/* ------------------------------------------------------------------ */

export function fmtUsd(v, digits = 2) {
  if (v === null || v === undefined) return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(digits)}M`;
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(digits)}K`;
  return `$${n.toFixed(digits)}`;
}

export function fmtPrice(v) {
  if (v === null || v === undefined) return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (n === 0) return "$0";
  if (n >= 1) return `$${n.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
  if (n >= 0.001) return `$${n.toFixed(6)}`;
  // Very small prices: keep significant digits, not a wall of leading zeros.
  return `$${n.toExponential(3)}`;
}

export function fmtAge(ageSeconds) {
  if (ageSeconds === null || ageSeconds === undefined) return "—";
  const s = Math.max(0, Math.floor(ageSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
