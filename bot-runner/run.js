// Asili Grid Bot — the part that actually talks to Deriv.
//
// This runs on a free GitHub Actions schedule (see
// ../.github/workflows/grid-bot.yml), NOT on Cloudflare. Cloudflare
// Workers are blocked from reaching Deriv's server directly (Cloudflare
// error 1016 — Deriv's server also sits behind Cloudflare, and Cloudflare
// won't let a Worker reach another Cloudflare-protected address this
// way). A normal GitHub Actions machine has no such restriction.
//
// Each run: ask the dashboard (Cloudflare Worker) for the current
// settings and saved grid state, connect to Deriv, do one grid check,
// then report the result back to the dashboard so it shows up there with
// its charts. Nothing is kept running between scheduled runs.
//
// Same grid strategy as before:
//   - A ladder of price levels below a starting center price, spaced a
//     fixed percentage apart (spacingPct).
//   - When price drops to an empty level, open a small Multiplier "buy"
//     (MULTUP) there.
//   - When price climbs back to that level's target (one step up), close
//     it and bank the profit.
//   - maxOpenPositions is a hard ceiling so a long slide can't quietly
//     grow into a bigger loss than intended.

import WebSocket from "ws";

const DERIV_WS_URL = "wss://ws.derivws.com/websockets/v3";

const DERIV_API_TOKEN = (process.env.DERIV_API_TOKEN || "").trim();
// Strip any trailing slash(es) so "https://x.workers.dev/" and
// "https://x.workers.dev" both work the same way.
const WORKER_URL = (process.env.WORKER_URL || "").trim().replace(/\/+$/, "");
const BOT_API_KEY = (process.env.BOT_API_KEY || "").trim();

if (!DERIV_API_TOKEN || !WORKER_URL || !BOT_API_KEY) {
  console.error(
    "Missing one of DERIV_API_TOKEN, WORKER_URL, BOT_API_KEY — add them as " +
    "repository secrets in GitHub (Settings > Secrets and variables > Actions)."
  );
  process.exit(1);
}

// ---- Short-lived Deriv WebSocket session ----
class DerivSession {
  constructor(appId) {
    this.appId = appId;
    this.ws = null;
    this.pending = new Map();
    this.reqId = 1;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = `${DERIV_WS_URL}?app_id=${encodeURIComponent(this.appId)}`;
      const ws = new WebSocket(url);
      this.ws = ws;
      const timer = setTimeout(() => {
        reject(new Error("Deriv WebSocket connection timed out before opening"));
      }, 15000);
      ws.on("open", () => { clearTimeout(timer); resolve(); });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Deriv WebSocket failed to connect: ${err.message}`));
      });
      ws.on("message", (data) => this._onMessage(data));
      ws.on("close", () => this._onClose());
    });
  }

  _onMessage(raw) {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }
    const id = data.req_id;
    if (id && this.pending.has(id)) {
      const { resolve, reject } = this.pending.get(id);
      this.pending.delete(id);
      if (data.error) {
        reject(new Error(`${data.msg_type}: ${data.error.message} (${data.error.code})`));
      } else {
        resolve(data);
      }
    }
  }

  _onClose() {
    for (const [, { reject }] of this.pending) {
      reject(new Error("Deriv connection closed before a response arrived"));
    }
    this.pending.clear();
  }

  call(request, timeoutMs = 15000) {
    const id = this.reqId++;
    const payload = { ...request, req_id: id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Deriv request timed out: ${JSON.stringify(request)}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch (e) { /* ignore */ }
  }
}

function buildFreshGrid(centerPrice, cfg) {
  const levels = [];
  for (let i = 1; i <= cfg.levelsBelow; i++) {
    const levelPrice = centerPrice * (1 - cfg.spacingPct * i);
    const targetPrice = centerPrice * (1 - cfg.spacingPct * (i - 1));
    levels.push({ index: i, levelPrice, targetPrice, contractId: null, openedAtPrice: null });
  }
  return {
    symbol: cfg.symbol,
    centerPrice,
    createdAt: new Date().toISOString(),
    levels,
    totals: { trades: 0, realizedProfit: 0, lastPrice: centerPrice, lastRunAt: null },
  };
}

async function fetchContext() {
  const url = `${WORKER_URL}/api/bot/context`;
  console.log(`Fetching: ${url}`);
  const resp = await fetch(url, {
    headers: { "X-Bot-Key": BOT_API_KEY },
  });
  if (!resp.ok) {
    let bodySnippet = "";
    try { bodySnippet = (await resp.text()).slice(0, 150); } catch (e) { /* ignore */ }
    throw new Error(
      `Could not read settings from the dashboard (status ${resp.status})` +
      (bodySnippet ? ` - body: ${bodySnippet}` : "")
    );
  }
  return resp.json();
}

async function reportResult(state, result) {
  try {
    const resp = await fetch(`${WORKER_URL}/api/bot/report`, {
      method: "POST",
      headers: { "X-Bot-Key": BOT_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ state, result }),
    });
    if (!resp.ok) {
      console.error(`Could not report the result back to the dashboard (status ${resp.status})`);
    }
  } catch (e) {
    console.error(`Could not reach the dashboard to report the result: ${e.message}`);
  }
}

async function main() {
  const { config: cfg, state: existingState } = await fetchContext();

  const result = {
    ok: true,
    ranAt: new Date().toISOString(),
    symbol: cfg.symbol,
    config: cfg,
    price: null,
    opened: 0,
    closed: 0,
    openPositions: 0,
    realizedProfitTotal: null,
    levels: [],
    errors: [],
  };

    // Diagnostic only: a plain (non-upgrade) HTTPS request to the same host,
  // so we can see the actual Cloudflare error code behind a generic
  // "Unexpected server response: 530" from the WebSocket library, which
  // doesn't show the response body on its own.
    try {
    const diagResp = await fetch(
      `https://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(cfg.appId)}`,
      { method: "GET" }
    );
    const diagHtml = await diagResp.text();
    const codeMatch =
      diagHtml.match(/Error code[:\s]*<?\/?[a-z0-9="'_\- ]*>?\s*(\d{3,5})/i) ||
      diagHtml.match(/cf-error-code[^>]*>\s*(\d{3,5})/i);
    const titleMatch = diagHtml.match(/<title>(.*?)<\/title>/i);
    const detail =
      (codeMatch ? `error code ${codeMatch[1]}` : "no error code found") +
      (titleMatch ? `, title: ${titleMatch[1]}` : "");
    result.errors.push(
      `diag: plain HTTPS fetch got status ${diagResp.status} (${detail}), cf-ray: ${diagResp.headers.get("cf-ray") || "none"}, server: ${diagResp.headers.get("server") || "none"}`
    );
  } catch (e) {
    result.errors.push(`diag: plain HTTPS fetch threw: ${e.message}`);
  }

  let state = existingState;
  const session = new DerivSession(cfg.appId);
  try {
    await session.connect();

    const auth = await session.call({ authorize: DERIV_API_TOKEN });
    if (!auth.authorize) {
      throw new Error("Authorization did not return an account");
    }

    const history = await session.call({
      ticks_history: cfg.symbol,
      end: "latest",
      count: 1,
      style: "ticks",
    });
    const prices = history?.history?.prices;
    const currentPrice = Array.isArray(prices) && prices.length ? Number(prices[prices.length - 1]) : null;
    if (!currentPrice) {
      throw new Error("Could not read the current price from ticks_history");
    }
    result.price = currentPrice;

    if (!state) state = buildFreshGrid(currentPrice, cfg);

    // 1) Check open positions for a take-profit close.
    for (const level of state.levels) {
      if (!level.contractId) continue;
      try {
        const poc = await session.call({ proposal_open_contract: 1, contract_id: level.contractId });
        const contract = poc.proposal_open_contract;
        const stillOpen = contract && !contract.is_sold;
        const hitTarget = currentPrice >= level.targetPrice;
        if (stillOpen && hitTarget) {
          const sellResp = await session.call({ sell: level.contractId, price: 0 });
          const profit = Number(sellResp?.sell?.sold_for || 0) - cfg.stake;
          state.totals.trades += 1;
          state.totals.realizedProfit += profit;
          level.contractId = null;
          level.openedAtPrice = null;
          result.closed += 1;
        } else if (contract && contract.is_sold) {
          level.contractId = null;
          level.openedAtPrice = null;
        }
      } catch (e) {
        result.errors.push(`check/close level ${level.index}: ${e.message}`);
      }
    }

    // 2) Open new positions where price has dropped to an empty level.
    const openCount = () => state.levels.filter((l) => l.contractId).length;
    for (const level of state.levels) {
      if (level.contractId) continue;
      if (currentPrice > level.levelPrice) continue;
      if (openCount() >= cfg.maxOpenPositions) break;
      try {
        const proposal = await session.call({
          proposal: 1,
          amount: cfg.stake,
          basis: "stake",
          contract_type: "MULTUP",
          currency: "USD",
          symbol: cfg.symbol,
          multiplier: cfg.multiplier,
        });
        const proposalId = proposal?.proposal?.id;
        const askPrice = proposal?.proposal?.ask_price ?? cfg.stake;
        if (!proposalId) throw new Error("No proposal id returned");
        const buyResp = await session.call({ buy: proposalId, price: askPrice });
        const contractId = buyResp?.buy?.contract_id;
        if (!contractId) throw new Error("Buy did not return a contract_id");
        level.contractId = contractId;
        level.openedAtPrice = currentPrice;
        result.opened += 1;
      } catch (e) {
        result.errors.push(`open level ${level.index}: ${e.message}`);
      }
    }

    state.totals.lastPrice = currentPrice;
    state.totals.lastRunAt = new Date().toISOString();

    result.openPositions = openCount();
    result.realizedProfitTotal = state.totals.realizedProfit;
    result.levels = state.levels;
  } catch (e) {
    result.ok = false;
    result.errors.push(e.message);
  } finally {
    session.close();
  }

  await reportResult(state, result);

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
