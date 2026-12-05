// render.js — all DOM rendering for PoolScout (cards, detail drawer, daily
// brief, agent log, sparklines, status badge). External data (token names,
// addresses) is always HTML-escaped before insertion.

import { TIERS } from "./scoring.js";
import * as api from "./api.js";

const UP_COLOR = "#3ddc84";
const DOWN_COLOR = "#ff5c5c";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function svgSparkline(points, w = 120, h = 34) {
  if (!points || points.length < 2) return "";
  const min = Math.min(...points.map((p) => p.c));
  const max = Math.max(...points.map((p) => p.c));
  const range = max - min || 1;
  const step = w / (points.length - 1);
  const coords = points
    .map((p, i) => `${(i * step).toFixed(1)},${(h - 3 - ((p.c - min) / range) * (h - 6)).toFixed(1)}`)
    .join(" ");
  const up = points[points.length - 1].c >= points[0].c;
  const stroke = up ? UP_COLOR : DOWN_COLOR;
  return (
    `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">` +
    `<polyline points="${coords}" fill="none" stroke="${stroke}" stroke-width="1.6" ` +
    `stroke-linejoin="round" stroke-linecap="round"/>` +
    `</svg>`
  );
}

function badge(score, tier) {
  const t = TIERS[tier] || TIERS.Watch;
  return (
    `<span class="score-badge" style="--c:${t.color}">` +
    `<b>${score}</b><em>${t.label}</em></span>`
  );
}

function tierCountsHtml(counts) {
  return Object.entries(TIERS)
    .map(([name, t]) => {
      const n = counts[name] ?? 0;
      return `<div class="tier-chip" style="--c:${t.color}"><b>${n}</b><span>${name}</span></div>`;
    })
    .join("");
}

function briefListHtml(pools, title, subtitle) {
  const items = pools
    .map((p) => {
      const reason = p.reasons?.[0] ? esc(p.reasons[0]) : "—";
      return (
        `<li class="brief-item" data-address="${esc(p.address)}">` +
        `<span class="brief-pair">${esc(p.baseSymbol)}<i>/</i>${esc(p.quoteSymbol)}</span>` +
        `${badge(p.score, p.tier)}` +
        `<span class="brief-reason">${reason}</span>` +
        `</li>`
      );
    })
    .join("");
  return (
    `<div class="brief-col">` +
    `<h3>${esc(title)}</h3>` +
    `<p class="brief-sub">${esc(subtitle)}</p>` +
    `<ol class="brief-list">${items || '<li class="muted">None</li>'}</ol>` +
    `</div>`
  );
}

export class UI {
  constructor() {
    this.els = {
      statusBadge: document.getElementById("status-badge"),
      lastScan: document.getElementById("last-scan"),
      runBtn: document.getElementById("run-btn"),
      poolsGrid: document.getElementById("pools-grid"),
      dailyBrief: document.getElementById("daily-brief"),
      agentLog: document.getElementById("agent-log"),
      searchInput: document.getElementById("search-input"),
      searchBtn: document.getElementById("search-btn"),
      drawer: document.getElementById("drawer"),
      drawerContent: document.getElementById("drawer-content"),
      drawerClose: document.getElementById("drawer-close"),
      drawerOverlay: document.getElementById("drawer-overlay"),
    };
    this.pools = [];
    this.handlers = { onRun: () => {}, onSearch: () => {} };
    this._bind();
  }

  setHandlers(h) {
    this.handlers = { ...this.handlers, ...h };
  }

  _bind() {
    this.els.runBtn.addEventListener("click", () => this.handlers.onRun());
    this.els.searchBtn.addEventListener("click", () => this.handlers.onSearch(this.els.searchInput.value));
    this.els.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.handlers.onSearch(this.els.searchInput.value);
    });
    this.els.drawerClose.addEventListener("click", () => this.closeDrawer());
    this.els.drawerOverlay.addEventListener("click", () => this.closeDrawer());
    this.els.poolsGrid.addEventListener("click", (e) => {
      const card = e.target.closest("[data-address]");
      if (card) this.openDrawerByAddress(card.dataset.address);
    });
    this.els.dailyBrief.addEventListener("click", (e) => {
      const item = e.target.closest("[data-address]");
      if (item) this.openDrawerByAddress(item.dataset.address);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.closeDrawer();
    });
  }

  setStatus(mode, snapshotTime) {
    const badge = this.els.statusBadge;
    if (mode === "live") {
      badge.className = "badge badge--live";
      badge.textContent = "● Live";
      badge.title = "Live GeckoTerminal data";
    } else if (mode === "snapshot") {
      badge.className = "badge badge--snapshot";
      badge.textContent = "● Snapshot";
      badge.title = `Snapshot data captured ${snapshotTime ?? ""}`;
    } else if (mode === "loading") {
      badge.className = "badge badge--loading";
      badge.textContent = "… Working";
    } else {
      badge.className = "badge badge--idle";
      badge.textContent = "○ Idle";
    }
    if (mode === "snapshot" && snapshotTime) {
      this.els.lastScan.textContent = `Snapshot data captured ${new Date(snapshotTime).toLocaleString()}`;
    }
  }

  setLastScan(iso) {
    if (iso) this.els.lastScan.textContent = `Last scan: ${new Date(iso).toLocaleString()}`;
  }

  setBusy(busy) {
    this.els.runBtn.disabled = busy;
    this.els.runBtn.textContent = busy ? "Scanning…" : "Run scan";
  }

  log({ ts, level, text }) {
    const line = document.createElement("div");
    line.className = `log-line log--${level || "info"}`;
    const time = document.createElement("time");
    time.textContent = new Date(ts).toLocaleTimeString();
    const body = document.createElement("span");
    body.textContent = text;
    line.append(time, body);
    this.els.agentLog.appendChild(line);
    // Keep the newest entries in view.
    this.els.agentLog.scrollTop = this.els.agentLog.scrollHeight;
  }

  renderEmpty(msg) {
    this.els.poolsGrid.innerHTML =
      `<div class="empty">${esc(msg)}</div>`;
  }

  renderDailyBrief(brief) {
    if (!brief) {
      this.els.dailyBrief.innerHTML = "";
      return;
    }
    const when = new Date(brief.capturedAt).toLocaleString();
    this.els.dailyBrief.innerHTML =
      `<div class="brief-head">` +
      `<h2>Daily Brief</h2>` +
      `<span class="muted">${brief.uniqueCount} unique pools · ${brief.newCount} new · ${brief.trendingCount} trending · ${when}</span>` +
      `</div>` +
      `<div class="tier-counts">${tierCountsHtml(brief.counts)}</div>` +
      `<div class="brief-cols">` +
      briefListHtml(brief.lowestNew, "Lowest-risk new pools", "Newest pools with the lowest risk scores") +
      briefListHtml(brief.riskiest, "Riskiest pools", "Highest risk scores in this scan") +
      `</div>`;
  }

  renderPools(pools) {
    this.pools = pools || [];
    if (!this.pools.length) {
      this.renderEmpty("No pools yet — click “Run scan”.");
      return;
    }
    this.els.poolsGrid.innerHTML = this.pools.map((p) => this.cardHtml(p)).join("");
  }

  cardHtml(p) {
    const chg = p.priceChange?.h24;
    const chgHtml =
      chg === null || chg === undefined
        ? ""
        : `<span class="chg ${chg >= 0 ? "up" : "down"}">${chg >= 0 ? "▲" : "▼"} ${Math.abs(chg).toFixed(1)}%</span>`;
    const flags = (p.flags || []).slice(0, 2).map((f) => `<span class="flag">${esc(f)}</span>`).join("");
    const spark = svgSparkline(p.sparkline);
    const lists = (p.lists || []).includes("search") ? `<span class="list-tag">search</span>` : "";
    return (
      `<article class="card" data-address="${esc(p.address)}" tabindex="0" role="button" ` +
      `aria-label="Open due-diligence memo for ${esc(p.name)}">` +
      `<div class="card-head">` +
      `<div class="pair" title="${esc(p.name)}"><b>${esc(p.baseSymbol)}</b><i>/</i><span>${esc(p.quoteSymbol)}</span>${lists}</div>` +
      badge(p.score, p.tier) +
      `</div>` +
      `<div class="card-price">${api.fmtPrice(p.priceUsd)} ${chgHtml}</div>` +
      `<div class="card-metrics">` +
      `<div><label>Liquidity</label><b>${api.fmtUsd(p.liquidityUsd)}</b></div>` +
      `<div><label>24h vol</label><b>${api.fmtUsd(p.volume24h)}</b></div>` +
      `<div><label>Age</label><b>${api.fmtAge(p.ageSeconds)}</b></div>` +
      `</div>` +
      `<div class="card-spark">${spark}</div>` +
      (flags ? `<div class="card-flags">${flags}</div>` : "") +
      `</article>`
    );
  }

  poolByAddress(addr) {
    return this.pools.find((p) => p.address === addr);
  }

  openDrawerByAddress(addr) {
    const pool = this.poolByAddress(addr);
    if (pool) this.openDrawer(pool);
  }

  openDrawer(pool) {
    const rules = pool.rules || [];
    const rulesHtml = rules
      .map(
        (r) =>
          `<tr>` +
          `<td>${esc(r.label)}</td>` +
          `<td class="pts">+${r.points}<span class="max">/${r.max}</span></td>` +
          `<td class="detail">${esc(r.detail)}</td>` +
          `</tr>`
      )
      .join("");
    const figuresHtml = (pool.memo?.figures || [])
      .map(
        (f) =>
          `<div class="figure">` +
          `<label>${esc(f.label)}</label>` +
          `<b>${esc(f.value)}</b>` +
          `<a href="${esc(f.href)}" target="_blank" rel="noopener">${esc(f.source)} ↗</a>` +
          `</div>`
      )
      .join("");
    const flagsHtml = (pool.flags || []).length
      ? `<ul class="flag-list">${pool.flags.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`
      : `<p class="muted">No risk flags.</p>`;

    const sourceLabel =
      pool.dataSource === "live" ? "live" : pool.dataSource === "snapshot" ? "snapshot" : "mixed";

    this.els.drawerContent.innerHTML =
      `<div class="drawer-head">` +
      `<h2>${esc(pool.name)} ${badge(pool.score, pool.tier)}</h2>` +
      `<div class="drawer-links">` +
      `<a href="${esc(api.poolUrl(pool.address))}" target="_blank" rel="noopener">Pool ↗</a>` +
      (pool.baseTokenAddress ? `<a href="${esc(api.tokenUrl(pool.baseTokenAddress))}" target="_blank" rel="noopener">Token ↗</a>` : "") +
      `</div>` +
      `</div>` +
      `<p class="memo-summary">${esc(pool.memo?.summary ?? "")}</p>` +
      `<div class="figures">${figuresHtml}</div>` +
      `<h3>Risk flags</h3>${flagsHtml}` +
      `<h3>Score breakdown <span class="muted">(${pool.score}/100 ${pool.tier})</span></h3>` +
      `<table class="score-table"><thead><tr><th>Rule</th><th>Points</th><th>Detail</th></tr></thead>` +
      `<tbody>${rulesHtml}</tbody></table>` +
      `<p class="verdict"><b>Verdict:</b> ${esc(pool.memo?.verdict ?? "")}</p>` +
      `<p class="src-note">Data source: ${esc(sourceLabel)} · figures link to GeckoTerminal pages</p>`;

    this.els.drawer.classList.remove("hidden");
    this.els.drawer.setAttribute("aria-hidden", "false");
  }

  closeDrawer() {
    this.els.drawer.classList.add("hidden");
    this.els.drawer.setAttribute("aria-hidden", "true");
  }
}
