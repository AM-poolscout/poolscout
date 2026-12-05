# PoolScout

An autonomous **Solana new-pool due-diligence agent** built for the
**CoinGecko "Long Tail" hackathon — AI Agents track**.

PoolScout scans newly created Solana liquidity pools, enriches them with market
data, scores their risk with a **transparent rule-based model**, and writes a
due-diligence memo where **every number is traceable to its source**
(GeckoTerminal pool/token pages). It is a research & monitoring agent — it
**does not trade**.

- **Zero-build static app** — `index.html` + `styles.css` + plain ES-module JS.
  No bundler, no npm dependencies, no framework.
- **Works with no API key** — all core data comes from the public, keyless
  GeckoTerminal API. A CoinGecko key only adds an optional enrichment layer.
- **Offline snapshot fallback** — ships a real captured snapshot of the
  GeckoTerminal API (`data/snapshot.json`), so it still works when offline,
  CORS-blocked, or rate-limited. Numbers are never fabricated: live mode is live
  API output, snapshot mode is recorded API output.


**▶ Live demo:** https://am-poolscout.github.io/poolscout/
**🎬 Demo video (2:18):** https://am-poolscout.github.io/poolscout/demo.html

## Screenshots

| Dashboard | Pool memo |
| --- | --- |
| ![PoolScout dashboard](screenshots/01-dashboard.png) | ![Due-diligence memo](screenshots/02-memo.png) |

*(Daily brief and agent activity log are visible in the dashboard screenshot above.)*

## The agent pipeline

1. **Scan** — fetch new + trending Solana pools.
2. **Enrich** — for the top candidates, fetch pool detail, token info (price,
   liquidity/reserve, 24h volume, transactions, pool age, FDV, market cap) and
   hourly price history for sparklines.
3. **Score** — a 0–100 risk score from six transparent rules, each with its own
   contribution: liquidity depth, pool age, volume/liquidity ratio, buy/sell
   balance, FDV/liquidity ratio, and trader count. Tiers: **Low / Watch / High /
   Extreme**.
4. **Brief** — a written memo per pool (what it is, key figures with source
   links, risk flags, one-line verdict) plus a **Daily Brief** (tier counts, top
   3 lowest-risk new pools, top 3 riskiest, each with reasons).

The whole pipeline is narrated live in the **Agent activity** panel with
timestamps.

## How the CoinGecko API is used

PoolScout uses only CoinGecko-family data sources.

**GeckoTerminal public API** (`https://api.geckoterminal.com/api/v2`, no key):

| Endpoint | Drives |
| --- | --- |
| `/networks/solana/new_pools` | Scan step — the newly created pools list |
| `/networks/solana/trending_pools` | Scan step — trending pools list |
| `/networks/solana/pools/{pool_address}` | Enrich — pool detail, liquidity/reserve, FDV, locked liquidity, dex |
| `/networks/solana/tokens/{token_address}` | Enrich — token symbol, supply, price, FDV, market cap, CoinGecko id |
| `/networks/solana/pools/{pool_address}/ohlcv/hour` | Enrich — hourly price history → sparklines |
| `/networks/solana/tokens/{token_address}/pools` | Search — find pools for a pasted token address |

**CoinGecko REST** (`https://api.coingecko.com/api/v3`, optional, keyed):

| Endpoint | Drives |
| --- | --- |
| `/coins/{id}` | Optional enrichment — token price, market cap, categories (only when a key is set *and* the token has a known CoinGecko id) |

## How Solana is used

PoolScout analyses **Solana onchain liquidity pools and tokens via CoinGecko's
onchain API** (`network=solana`). All pool/token data — reserve/liquidity, price,
volume, transactions, FDV, market cap, creation time — is Solana onchain data
served by GeckoTerminal. PoolScout never submits transactions: it is read-only
due diligence.

## Setup

```bash
git clone <this-repo>
cd poolscout

# (optional) enable CoinGecko REST enrichment
cp config.example.js config.js
# then edit config.js and set window.POOLSCOUT_CG_KEY = "your_key"

# Option A — serve statically (recommended)
python3 -m http.server 8000
# open http://localhost:8000

# Option B — just open index.html in a browser
```

No `npm install` is needed. The app works keyless out of the box.

> **Note on the snapshot:** `data/snapshot.json` is the canonical JSON. A
> generated `data/snapshot.js` (same data, as a `window.POOLSCOUT_SNAPSHOT`
> assignment) is also shipped so the offline fallback works when `index.html`
> is opened directly via `file://`, where browsers block `fetch()` of local
> files. Regenerate both with `node scripts/capture-snapshot.mjs`.

## Built during the CoinGecko Long Tail hackathon (December 2026)

## Judging notes

1. **Open the app** (`python3 -m http.server` or open `index.html`). It renders
   the bundled snapshot immediately with a **"Snapshot data captured …"** badge.
2. Click **Run scan** to pull **live** data — the badge flips to **Live** and
   the agent log narrates scan → enrich → score → brief.
3. **Click any pool card** to open the due-diligence memo: key figures with
   GeckoTerminal source links, risk flags, and the rule-by-rule score breakdown.
4. **Paste a Solana token address** in the search box to get due-diligence memos
   for that token's pools.
5. To see the offline fallback, disconnect from the network (or stop the server
   and open `index.html` directly) — the app keeps working from the snapshot and
   clearly labels it.

## Project layout

```
index.html            static shell
styles.css            dark dashboard theme
src/api.js            GeckoTerminal/CoinGecko access: rate-limited queue,
                      caching, backoff, snapshot fallback, normalisation
src/agent.js          pipeline: Scan → Enrich → Score → Brief, memo + daily brief
src/scoring.js        transparent 0–100 rule-based risk scoring
src/render.js         DOM rendering (cards, drawer, log, brief, sparklines)
src/main.js           bootstrap + wiring
data/snapshot.json    real captured GeckoTerminal responses (fallback)
data/snapshot.js      same data as window.POOLSCOUT_SNAPSHOT (file:// fallback)
scripts/              capture-snapshot.mjs, exercise-scoring.mjs
config.example.js     template for optional CoinGecko key (→ config.js)
.env.example          documents the optional key (static app; no process.env)
```

## License

MIT — see [LICENSE](LICENSE).
