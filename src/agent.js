// agent.js — the PoolScout agent pipeline.
//
// Scan -> Enrich -> Score -> Brief. Live GeckoTerminal calls are preferred; when
// they fail (offline / CORS / rate limit) the real captured snapshot is used, and
// the UI is told which mode it is in. Every step emits a narrated log entry.

import * as api from "./api.js";
import { scorePool, verdictFor } from "./scoring.js";

const MAX_ENRICH = 8; // enrich (detail + token + sparkline) this many top pools
const MAX_SEARCH_ENRICH = 4;

export class Agent {
  constructor({ log = () => {}, maxEnrich = MAX_ENRICH } = {}) {
    this.log = log;
    this.maxEnrich = maxEnrich;
    this.snapshot = null;
  }

  emit(level, text) {
    this.log({ ts: Date.now(), level, text });
  }

  async init() {
    this.snapshot = await api.loadSnapshot();
    if (this.snapshot) {
      this.emit(
        "info",
        `Loaded offline snapshot captured ${new Date(this.snapshot.captured_at).toLocaleString()}`
      );
    }
    return this.snapshot;
  }

  /* ---------------------------------------------------------------- */
  /* Step 1: Scan — fetch new + trending Solana pools                  */
  /* ---------------------------------------------------------------- */

  async scanLists({ snapshotOnly = false } = {}) {
    this.emit("info", "Scanning new + trending pools on Solana…");

    let newData = null;
    let trendingData = null;
    let live = true;

    if (snapshotOnly) {
      newData = this.snapshot?.new_pools ?? null;
      trendingData = this.snapshot?.trending_pools ?? null;
      live = false;
      this.emit("info", `Rendering snapshot captured ${new Date(this.snapshot?.captured_at ?? Date.now()).toLocaleString()}`);
    } else {
      try {
        const [n, t] = await Promise.all([api.fetchNewPools(), api.fetchTrendingPools()]);
        newData = n.data;
        trendingData = t.data;
        this.emit("ok", `Live scan: ${newData.data.length} new, ${trendingData.data.length} trending pools`);
      } catch (err) {
        this.emit("warn", `Live scan failed (${err.message}). Falling back to snapshot.`);
        if (this.snapshot) {
          newData = this.snapshot.new_pools;
          trendingData = this.snapshot.trending_pools;
          live = false;
          this.emit("info", `Using snapshot captured ${new Date(this.snapshot.captured_at).toLocaleString()}`);
        }
      }
    }

    if (!newData && !trendingData) {
      this.emit("error", "No data available — snapshot missing and live API unreachable.");
      return { items: [], newCount: 0, trendingCount: 0, uniqueCount: 0, live: false };
    }

    // Merge + dedupe by pool address; remember which list(s) each pool came from.
    const byAddress = new Map();
    const absorb = (list, listName) => {
      for (const item of list?.data || []) {
        const addr = item.attributes?.address;
        if (!addr) continue;
        const existing = byAddress.get(addr);
        if (existing) {
          existing.lists.push(listName);
          // Keep the entry with more trade history (prefer trending).
          if (listName === "trending") existing.item = item;
        } else {
          byAddress.set(addr, { item, lists: [listName] });
        }
      }
    };
    absorb(newData, "new");
    absorb(trendingData, "trending");

    const items = [...byAddress.values()];
    this.emit("info", `${items.length} unique pools to score`);

    return {
      items,
      newCount: newData?.data?.length ?? 0,
      trendingCount: trendingData?.data?.length ?? 0,
      uniqueCount: items.length,
      live,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Step 2: Enrich — detail + token + sparkline for the top pools     */
  /* ---------------------------------------------------------------- */

  // Live-first, snapshot-fallback for one resource. Returns { data, source }.
  // When snapshotOnly is set, skip live entirely (used for instant offline render).
  async enrichResource(liveFn, snapKind, key, snapshotOnly = false) {
    if (snapshotOnly) {
      const snap = api.snapshotLookup(this.snapshot, snapKind, key);
      if (snap) return { data: snap, source: "snapshot" };
      throw new Error("not in snapshot");
    }
    try {
      const { data } = await liveFn();
      return { data, source: "live" };
    } catch (err) {
      const snap = api.snapshotLookup(this.snapshot, snapKind, key);
      if (snap) return { data: snap, source: "snapshot" };
      throw err;
    }
  }

  async enrichPool(item, lists, { snapshotOnly = false } = {}) {
    const addr = item.attributes?.address;
    const sources = [snapshotOnly ? "snapshot" : "live"];

    const detail = await this.enrichResource(
      () => api.fetchPoolDetail(addr),
      "pool_detail",
      addr,
      snapshotOnly
    ).catch(() => null);
    if (detail) sources.push(detail.source);

    const baseId = detail?.data?.relationships?.base_token?.data?.id
      || item.relationships?.base_token?.data?.id;
    const quoteId = detail?.data?.relationships?.quote_token?.data?.id
      || item.relationships?.quote_token?.data?.id;
    const baseAddr = api.tokenIdToAddress(baseId);
    const quoteAddr = api.tokenIdToAddress(quoteId);

    const baseToken = baseAddr
      ? await this.enrichResource(() => api.fetchTokenDetail(baseAddr), "token_detail", baseAddr, snapshotOnly)
          .catch(() => null)
      : null;
    if (baseToken) sources.push(baseToken.source);

    const quoteToken = quoteAddr
      ? await this.enrichResource(() => api.fetchTokenDetail(quoteAddr), "token_detail", quoteAddr, snapshotOnly)
          .catch(() => null)
      : null;
    if (quoteToken) sources.push(quoteToken.source);

    const ohlcv = await this.enrichResource(
      () => api.fetchPoolOhlcv(addr),
      "ohlcv",
      addr,
      snapshotOnly
    ).catch(() => null);
    if (ohlcv) sources.push(ohlcv.source);

    // Optional CoinGecko REST enrichment — only when a key is set and the token
    // has a known CoinGecko id. Adds price/market-cap/category depth.
    let cg = null;
    const coinId = baseToken?.data?.attributes?.coingecko_coin_id;
    if (coinId) {
      cg = await api.fetchCgCoin(coinId);
    }

    const pool = api.normalizePool(detail?.data ?? item, {
      baseToken: baseToken?.data,
      quoteToken: quoteToken?.data,
      ohlcv: ohlcv?.data,
      cg,
    });
    pool.lists = lists;
    pool.enriched = true;
    pool.dataSource = sources.includes("snapshot") ? (sources.includes("live") ? "mixed" : "snapshot") : "live";
    return pool;
  }

  // Normalise a raw list item with NO extra enrichment (fast path for scoring all).
  baselinePool(item, lists) {
    const pool = api.normalizePool(item);
    pool.lists = lists;
    pool.enriched = false;
    pool.dataSource = "live";
    return pool;
  }

  /* ---------------------------------------------------------------- */
  /* Step 4: Brief — memo per pool + daily brief                       */
  /* ---------------------------------------------------------------- */

  buildMemo(pool, score) {
    const figures = [
      { label: "Price (base)", value: api.fmtPrice(pool.priceUsd), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
      { label: "Liquidity", value: api.fmtUsd(pool.liquidityUsd), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
      { label: "24h volume", value: api.fmtUsd(pool.volume24h), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
      { label: "Pool age", value: api.fmtAge(pool.ageSeconds), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
      { label: "FDV", value: api.fmtUsd(pool.fdvUsd), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
      { label: "Market cap", value: api.fmtUsd(pool.marketCapUsd), href: api.poolUrl(pool.address), source: "GeckoTerminal pool" },
    ];
    if (pool.txns) {
      figures.push({
        label: "24h buys / sells / traders",
        value: `${pool.txns.buys24h ?? "—"} / ${pool.txns.sells24h ?? "—"} / ${pool.txns.uniqueTraders24h ?? "—"}`,
        href: api.poolUrl(pool.address),
        source: "GeckoTerminal pool",
      });
    }
    if (pool.baseToken?.totalSupply != null) {
      figures.push({
        label: "Total supply",
        value: pool.baseToken.totalSupply.toLocaleString(),
        href: api.tokenUrl(pool.baseTokenAddress),
        source: "GeckoTerminal token",
      });
    }
    if (pool.lockedLiquidityPct != null) {
      figures.push({
        label: "Locked liquidity",
        value: `${(pool.lockedLiquidityPct * 100).toFixed(2)}%`,
        href: api.poolUrl(pool.address),
        source: "GeckoTerminal pool",
      });
    }
    if (pool.coinGecko?.market_data?.current_price?.usd != null) {
      figures.push({
        label: "CoinGecko price",
        value: api.fmtPrice(pool.coinGecko.market_data.current_price.usd),
        href: api.cgCoinUrl(pool.baseToken?.coingeckoCoinId),
        source: "CoinGecko",
      });
    }

    const dexName = pool.dex || "a Solana DEX";
    const age = api.fmtAge(pool.ageSeconds);
    const summary =
      `${pool.baseSymbol}/${pool.quoteSymbol} on ${dexName}. ` +
      `Created ${age === "—" ? "recently" : `${age} ago`}, ` +
      `${api.fmtUsd(pool.liquidityUsd)} liquidity, ` +
      `${api.fmtUsd(pool.volume24h)} 24h volume, FDV ${api.fmtUsd(pool.fdvUsd)}.`;

    return {
      title: pool.name,
      summary,
      figures,
      riskFlags: score.flags,
      verdict: verdictFor(score.score, score.tier),
      dataSource: pool.dataSource,
    };
  }

  buildDailyBrief(scoredPools, scan) {
    const counts = { Low: 0, Watch: 0, High: 0, Extreme: 0 };
    for (const p of scoredPools) counts[p.tier] = (counts[p.tier] || 0) + 1;

    const newPools = scoredPools.filter((p) => p.lists.includes("new"));
    const lowestNew = [...newPools].sort((a, b) => a.score - b.score).slice(0, 3);
    const riskiest = [...scoredPools].sort((a, b) => b.score - a.score).slice(0, 3);

    return {
      capturedAt: new Date().toISOString(),
      uniqueCount: scan.uniqueCount,
      newCount: scan.newCount,
      trendingCount: scan.trendingCount,
      counts,
      lowestNew,
      riskiest,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Full pipeline                                                     */
  /* ---------------------------------------------------------------- */

  async runScan({ snapshotOnly = false } = {}) {
    this.emit("info", "── Run scan started ──");
    const scan = await this.scanLists({ snapshotOnly });
    if (!scan.items.length) {
      return { mode: "empty", pools: [], dailyBrief: null, scan };
    }

    // Baseline-normalise everything so we can score the whole scan cheaply.
    // Keep the raw item around so enrichment can re-fetch from the source.
    const baseline = scan.items.map(({ item, lists }) => {
      const pool = this.baselinePool(item, lists);
      const score = scorePool(pool);
      Object.assign(pool, {
        score: score.score,
        tier: score.tier,
        rules: score.rules,
        flags: score.flags,
        reasons: score.reasons,
        memo: this.buildMemo(pool, score),
      });
      return { pool, item, lists };
    });

    // Pick top candidates for enrichment (deepest liquidity, then most volume).
    const rank = (p) => p.liquidityUsd ?? (p.volume24h ?? 0);
    const top = [...baseline].sort((a, b) => rank(b.pool) - rank(a.pool)).slice(0, this.maxEnrich);
    this.emit("info", `Enriching top ${top.length} pools (detail, token info, price history)…`);

    const enrichedByAddr = new Map();
    for (const { item, lists, pool: base } of top) {
      const pool = await this.enrichPool(item, lists, { snapshotOnly });
      const score = scorePool(pool);
      Object.assign(pool, {
        score: score.score,
        tier: score.tier,
        rules: score.rules,
        flags: score.flags,
        reasons: score.reasons,
        memo: this.buildMemo(pool, score),
      });
      enrichedByAddr.set(pool.address, pool);
      this.emit(
        "info",
        `Scored ${pool.baseSymbol}/${pool.quoteSymbol}: liquidity ${api.fmtUsd(pool.liquidityUsd)} → +${score.score} (${score.tier})`
      );
    }

    // Merge enriched pools back over their baseline versions.
    const finalPools = baseline.map(({ pool }) => enrichedByAddr.get(pool.address) || pool);

    const dailyBrief = this.buildDailyBrief(finalPools, scan);
    this.emit("ok", `Daily brief ready — ${finalPools.length} pools scored, tier counts ${Object.entries(dailyBrief.counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);

    return {
      mode: scan.live ? "live" : "snapshot",
      scannedAt: new Date().toISOString(),
      pools: finalPools.sort((a, b) => b.liquidityUsd - a.liquidityUsd),
      dailyBrief,
      scan,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Token search — paste a Solana token address                       */
  /* ---------------------------------------------------------------- */

  async searchToken(address) {
    const token = String(address || "").trim();
    if (!token) {
      this.emit("warn", "Search needs a token address.");
      return { token: null, pools: [] };
    }
    this.emit("info", `Searching pools for token ${token}…`);

    let items = [];
    let live = true;
    try {
      const { data } = await api.fetchPoolsByToken(token);
      items = data.data || [];
      this.emit("ok", `Found ${items.length} pools for ${token}`);
    } catch (err) {
      this.emit("warn", `Live token search failed (${err.message}). Falling back to snapshot.`);
      live = false;
      items = this.snapshotPoolsForToken(token);
    }

    if (!items.length) {
      this.emit("warn", `No pools found for ${token}.`);
      return { token, pools: [], live };
    }

    const topItems = items.slice(0, MAX_SEARCH_ENRICH);
    const pools = [];
    for (const item of topItems) {
      const pool = await this.enrichPool(item, ["search"]).catch(() => this.baselinePool(item, ["search"]));
      const score = scorePool(pool);
      Object.assign(pool, {
        score: score.score,
        tier: score.tier,
        rules: score.rules,
        flags: score.flags,
        reasons: score.reasons,
        memo: this.buildMemo(pool, score),
      });
      pools.push(pool);
    }
    pools.sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
    return { token, pools, live };
  }

  snapshotPoolsForToken(token) {
    const out = [];
    const seen = new Set();
    for (const list of [this.snapshot?.new_pools, this.snapshot?.trending_pools]) {
      for (const item of list?.data || []) {
        const rel = item.relationships || {};
        const base = api.tokenIdToAddress(rel.base_token?.data?.id);
        const quote = api.tokenIdToAddress(rel.quote_token?.data?.id);
        if ((base === token || quote === token) && !seen.has(item.attributes?.address)) {
          seen.add(item.attributes?.address);
          out.push(item);
        }
      }
    }
    return out;
  }
}
