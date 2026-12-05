// scoring.js — transparent, rule-based risk scoring (0 = safest, 100 = riskiest).
//
// Pure functions with no DOM/browser access so the module can be exercised in
// Node against a sample pool from the snapshot. Every rule returns its own
// contribution and a human-readable detail string, which the UI surfaces as a
// per-rule breakdown. Nothing here is a black box.

export const TIERS = {
  Low: { max: 25, color: "#3ddc84", label: "Low" },
  Watch: { max: 50, color: "#f5c451", label: "Watch" },
  High: { max: 75, color: "#ff9f43", label: "High" },
  Extreme: { max: 100, color: "#ff5c5c", label: "Extreme" },
};

function money(v) {
  if (v === null || v === undefined) return "unknown";
  const n = Number(v);
  if (!Number.isFinite(n)) return "unknown";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function ageLabel(s) {
  if (s === null || s === undefined) return "unknown";
  const sec = Math.max(0, Math.floor(s));
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

// Each rule returns { id, label, points, max, detail, flag? }.
const RULES = [
  {
    id: "liquidity",
    label: "Liquidity depth",
    max: 30,
    run(p) {
      const liq = p.liquidityUsd;
      if (liq === null) {
        return { points: 18, detail: "liquidity unknown", flag: "Liquidity unreported" };
      }
      if (liq < 1_000) return { points: 30, detail: `liquidity ${money(liq)} → +30`, flag: "Extremely thin liquidity" };
      if (liq < 10_000) return { points: 24, detail: `liquidity ${money(liq)} → +24`, flag: "Thin liquidity" };
      if (liq < 50_000) return { points: 16, detail: `liquidity ${money(liq)} → +16` };
      if (liq < 250_000) return { points: 8, detail: `liquidity ${money(liq)} → +8` };
      return { points: 0, detail: `liquidity ${money(liq)} → +0` };
    },
  },
  {
    id: "age",
    label: "Pool age",
    max: 20,
    run(p) {
      const s = p.ageSeconds;
      if (s === null) return { points: 10, detail: "age unknown", flag: "Creation time unknown" };
      const lbl = ageLabel(s);
      if (s < 3600) return { points: 20, detail: `age ${lbl} → +20`, flag: "Pool created < 1 hour ago" };
      if (s < 21600) return { points: 16, detail: `age ${lbl} → +16`, flag: "Pool created < 6 hours ago" };
      if (s < 86400) return { points: 12, detail: `age ${lbl} → +12`, flag: "Pool created < 24 hours ago" };
      if (s < 604800) return { points: 6, detail: `age ${lbl} → +6` };
      return { points: 0, detail: `age ${lbl} → +0` };
    },
  },
  {
    id: "volume_liquidity",
    label: "Volume / liquidity",
    max: 15,
    run(p) {
      const v = p.volume24h;
      const liq = p.liquidityUsd;
      if (v === null && (liq === null || liq === 0)) {
        return { points: 8, detail: "no volume data" };
      }
      if (v !== null && (liq === null || liq === 0)) {
        return { points: 15, detail: `volume ${money(v)} with no reported liquidity → +15`, flag: "Volume with no liquidity reported" };
      }
      const ratio = v !== null && liq > 0 ? v / liq : null;
      if (ratio === null) return { points: 8, detail: "volume/liquidity unknown" };
      if (ratio >= 5) return { points: 15, detail: `24h volume ${Math.round(ratio)}× liquidity → +15`, flag: `Churn ratio ${Math.round(ratio)}× (wash-trade risk)` };
      if (ratio >= 2) return { points: 10, detail: `24h volume ${Math.round(ratio)}× liquidity → +10`, flag: `High volume/liquidity churn (${Math.round(ratio)}×)` };
      if (ratio >= 1) return { points: 6, detail: `24h volume ${Math.round(ratio)}× liquidity → +6` };
      if (ratio >= 0.2) return { points: 3, detail: `24h volume ${Math.round(ratio * 10) / 10}× liquidity → +3` };
      return { points: 0, detail: `24h volume ${Math.round(ratio * 10) / 10}× liquidity → +0` };
    },
  },
  {
    id: "buysell",
    label: "Buy / sell balance",
    max: 15,
    run(p) {
      const buys = p.txns?.buys24h ?? null;
      const sells = p.txns?.sells24h ?? null;
      const traders = p.txns?.uniqueTraders24h ?? null;
      const total = buys !== null && sells !== null ? buys + sells : null;
      if (total === null || total === 0) {
        const pts = traders === null || traders === 0 ? 10 : 8;
        return { points: pts, detail: `no buy/sell activity → +${pts}`, flag: traders === null || traders === 0 ? "No transactions yet" : "No measurable buy/sell activity" };
      }
      const sellRatio = sells / total;
      const pct = Math.round(sellRatio * 100);
      if (sellRatio >= 0.4) return { points: 0, detail: `${buys} buys / ${sells} sells (${pct}% sells) → +0` };
      if (sellRatio >= 0.25) return { points: 4, detail: `${buys} buys / ${sells} sells (${pct}% sells) → +4` };
      if (sellRatio >= 0.1) return { points: 8, detail: `${buys} buys / ${sells} sells (${pct}% sells) → +8` };
      return { points: 15, detail: `${buys} buys / ${sells} sells (${pct}% sells) → +15`, flag: `One-sided buying (${pct}% sells)` };
    },
  },
  {
    id: "fdv_liquidity",
    label: "FDV / liquidity",
    max: 10,
    run(p) {
      const fdv = p.fdvUsd;
      const liq = p.liquidityUsd;
      if (fdv === null || fdv === 0) return { points: 3, detail: "FDV unknown → +3" };
      if (liq === null || liq === 0) {
        return { points: 10, detail: `FDV ${money(fdv)} with no liquidity → +10`, flag: "FDV not backed by reported liquidity" };
      }
      const ratio = fdv / liq;
      if (ratio >= 100) return { points: 10, detail: `FDV ${Math.round(ratio)}× liquidity → +10`, flag: `FDV ${Math.round(ratio)}× liquidity` };
      if (ratio >= 20) return { points: 7, detail: `FDV ${Math.round(ratio)}× liquidity → +7` };
      if (ratio >= 5) return { points: 4, detail: `FDV ${Math.round(ratio)}× liquidity → +4` };
      if (ratio >= 1) return { points: 2, detail: `FDV ${Math.round(ratio)}× liquidity → +2` };
      return { points: 0, detail: `FDV ${Math.round(ratio * 10) / 10}× liquidity → +0` };
    },
  },
  {
    id: "txn_count",
    label: "Trader count",
    max: 10,
    run(p) {
      const t = p.txns?.uniqueTraders24h ?? null;
      if (t === null) return { points: 6, detail: "trader count unknown → +6" };
      if (t === 0) return { points: 10, detail: "0 unique traders → +10", flag: "Zero unique traders" };
      if (t < 10) return { points: 8, detail: `${t} unique traders → +8` };
      if (t < 100) return { points: 5, detail: `${t} unique traders → +5` };
      if (t < 500) return { points: 2, detail: `${t} unique traders → +2` };
      return { points: 0, detail: `${t} unique traders → +0` };
    },
  },
];

export function tierFor(score) {
  if (score <= TIERS.Low.max) return "Low";
  if (score <= TIERS.Watch.max) return "Watch";
  if (score <= TIERS.High.max) return "High";
  return "Extreme";
}

// Score a normalised pool. Returns { score, tier, rules[], flags[], reasons[] }.
export function scorePool(pool) {
  const rules = RULES.map((rule) => {
    const r = rule.run(pool);
    return {
      id: rule.id,
      label: rule.label,
      points: Math.min(r.points, rule.max),
      max: rule.max,
      detail: r.detail,
      flag: r.flag ?? null,
    };
  });

  const raw = rules.reduce((sum, r) => sum + r.points, 0);
  const score = Math.max(0, Math.min(100, Math.round(raw)));
  const tier = tierFor(score);

  const flags = rules.filter((r) => r.flag).map((r) => r.flag);
  // Top three contributing rules drive the short "reasons" list.
  const reasons = [...rules]
    .sort((a, b) => b.points - a.points)
    .filter((r) => r.points > 0)
    .slice(0, 3)
    .map((r) => `${r.label}: ${r.detail}`);

  return { score, tier, rules, flags, reasons };
}

// One-line verdict used in memos and the daily brief.
export function verdictFor(score, tier) {
  switch (tier) {
    case "Low":
      return "Lower risk — established liquidity and healthy two-way activity.";
    case "Watch":
      return "Watch — tradable but keep an eye on depth and churn.";
    case "High":
      return "High risk — thin or very young liquidity, treat as speculative.";
    case "Extreme":
    default:
      return "Extreme risk — likely to be a rug / honeypot pattern; avoid or size tiny.";
  }
}
