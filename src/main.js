// main.js — bootstrap PoolScout: wire the agent to the UI, render the offline
// snapshot immediately on load, and drive "Run scan" and token search.

import { Agent } from "./agent.js";
import { UI } from "./render.js";

const ui = new UI();
const agent = new Agent({ log: (entry) => ui.log(entry) });

async function runScan({ snapshotOnly = false } = {}) {
  ui.setBusy(true);
  ui.setStatus("loading");
  try {
    const result = await agent.runScan({ snapshotOnly });
    if (result.mode === "empty") {
      ui.setStatus("idle");
      ui.renderEmpty("No data available — snapshot missing and live API unreachable.");
      return;
    }
    ui.setStatus(result.mode, agent.snapshot?.captured_at);
    if (result.mode === "live") ui.setLastScan(result.scannedAt);
    ui.renderDailyBrief(result.dailyBrief);
    ui.renderPools(result.pools);
  } catch (err) {
    ui.log({ ts: Date.now(), level: "error", text: `Scan error: ${err.message}` });
    ui.setStatus("idle");
    ui.renderEmpty("Scan failed — see the agent log for details.");
  } finally {
    ui.setBusy(false);
  }
}

async function search(token) {
  const value = String(token ?? "").trim();
  if (!value) {
    ui.log({ ts: Date.now(), level: "warn", text: "Paste a Solana token address to investigate." });
    return;
  }
  ui.setBusy(true);
  try {
    const result = await agent.searchToken(value);
    ui.renderDailyBrief(null);
    if (result.pools.length) {
      ui.setStatus(result.live ? "live" : "snapshot", agent.snapshot?.captured_at);
      ui.setLastScan(new Date().toISOString());
      ui.renderPools(result.pools);
      ui.openDrawerByAddress(result.pools[0].address);
    } else {
      ui.renderEmpty(`No pools found for ${value}`);
    }
  } catch (err) {
    ui.log({ ts: Date.now(), level: "error", text: `Search error: ${err.message}` });
    ui.renderEmpty("Search failed — see the agent log.");
  } finally {
    ui.setBusy(false);
  }
}

async function boot() {
  ui.setHandlers({ onRun: () => runScan(), onSearch: search });
  ui.setStatus("loading");

  const snapshot = await agent.init();
  if (snapshot) {
    // Instant, offline-capable first paint from the real captured snapshot.
    await runScan({ snapshotOnly: true });
    ui.log({ ts: Date.now(), level: "info", text: "Ready — click “Run scan” to fetch live data." });
  } else {
    ui.setStatus("idle");
    ui.renderEmpty("No offline snapshot found. Click “Run scan” to fetch live data.");
    ui.log({ ts: Date.now(), level: "warn", text: "No offline snapshot available — live scan still works." });
  }
}

boot();
