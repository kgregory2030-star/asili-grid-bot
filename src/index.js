// Asili Grid Bot — a self-built "buy low, sell high in small steps" trading
// engine for Deriv's synthetic Volatility Indices.
//
// IMPORTANT ARCHITECTURE NOTE (found 29 Dec 2026):
// Cloudflare Workers are not allowed to open an outbound connection to
// Deriv's server, because Deriv's server also sits behind Cloudflare's own
// network, and Cloudflare blocks a Worker from reaching another
// Cloudflare-protected address this way (confirmed: even a plain HTTPS
// request from this Worker to ws.derivws.com gets Cloudflare error 1016,
// "Origin DNS error" — this is a Cloudflare platform rule, not a bug in
// our code). So this Worker no longer talks to Deriv directly.
//
// The actual "talk to Deriv and run the grid logic" part now runs as a
// small Node.js script (see /bot-runner) on a free GitHub Actions
// schedule, since GitHub's own machines are not Cloudflare Workers and
// are not affected by that rule. This Worker's job now is just:
//   - serve the PIN-protected dashboard (status, charts, settings)
//   - store the grid's state/config/history in the GRID_STATE KV namespace
//   - expose a small, separately-keyed API (/api/bot/...) that the
//     GitHub-side script reads from and writes to each time it runs
//
// How the grid works, in plain terms:
//   - We pick a center price and lay out a ladder of price "levels" below it,
//     spaced a fixed percentage apart (spacingPct).
//   - Whenever the live price drops down to (or through) a level that does
//     not already have an open position, we open a small Multiplier "buy"
//     (MULTUP) at that level — betting the price bounces back up.
//   - Each open position has its own take-profit price one grid step above
//     where it was opened. Once the live price reaches that, we close
//     (sell) that one position and bank the small profit.
//   - A hard ceiling (maxOpenPositions) stops the bot from opening more
//     positions once too many are open at once, so a long one-directional
//     slide can't quietly grow into a bigger loss than intended.

const CONFIG_KEY = "config";
const LAST_RESULT_KEY = "last_result";
const HISTORY_KEY = "history";
const MAX_HISTORY_POINTS = 2000; // ~33 hours at one point per 5 minutes is way more than a day; plenty of headroom

// ---- Config: defaults from env vars, overridden by anything saved
//      through the dashboard (stored in KV so changes don't need a
//      redeploy). The Deriv API token and dashboard PIN are never
//      editable from the dashboard itself — those stay as Cloudflare
//      Secrets only, for safety. ----

function defaultConfig(env) {
  return {
    symbol: env.DERIV_SYMBOL || "R_75",
    spacingPct: Number(env.GRID_SPACING_PCT || "0.005"),
    levelsBelow: Number(env.GRID_LEVELS || "5"),
    stake: Number(env.GRID_STAKE || "1"),
    multiplier: Number(env.GRID_MULTIPLIER || "20"),
    maxOpenPositions: Number(env.GRID_MAX_OPEN || "5"),
    appId: env.DERIV_APP_ID || "1089",
  };
}

async function getConfig(env) {
  const defaults = defaultConfig(env);
  const saved = await env.GRID_STATE.get(CONFIG_KEY);
  if (!saved) return defaults;
  try {
    return { ...defaults, ...JSON.parse(saved) };
  } catch (e) {
    return defaults;
  }
}

const CONFIG_FIELDS = ["symbol", "spacingPct", "levelsBelow", "stake", "multiplier", "maxOpenPositions"];

function sanitizeConfigInput(input) {
  const clean = {};
  if (typeof input.symbol === "string" && input.symbol.trim()) clean.symbol = input.symbol.trim();
  for (const key of ["spacingPct", "levelsBelow", "stake", "multiplier", "maxOpenPositions"]) {
    if (input[key] !== undefined && input[key] !== "" && !Number.isNaN(Number(input[key]))) {
      clean[key] = Number(input[key]);
    }
  }
  return clean;
}

// ---- Bot API: used only by the GitHub-side script (bot-runner/run.js),
//      never by the browser dashboard. Protected by its own secret
//      (BOT_API_KEY), separate from the dashboard's DASHBOARD_PIN, so the
//      GitHub Actions job never needs to know your PIN. ----

function checkBotKey(env, suppliedKey) {
  const realKey = env.BOT_API_KEY;
  return Boolean(realKey) && String(suppliedKey) === String(realKey);
}

async function recordHistoryPoint(env, result) {
  // Only recorded when we actually got a price — a failed run (e.g. bad
  // token) shouldn't inject a gap into the chart.
  if (result.price === null || result.price === undefined) return;
  try {
    const rawHistory = await env.GRID_STATE.get(HISTORY_KEY);
    const history = rawHistory ? JSON.parse(rawHistory) : [];
    history.push({
      t: Date.now(),
      price: result.price,
      profit: result.realizedProfitTotal ?? 0,
      openPositions: result.openPositions ?? 0,
    });
    while (history.length > MAX_HISTORY_POINTS) history.shift();
    await env.GRID_STATE.put(HISTORY_KEY, JSON.stringify(history));
  } catch (e) {
    // Non-fatal — the dashboard just shows less history if this fails.
  }
}

// ---- Tiny PIN-protected dashboard (single user) ----

function checkPin(env, suppliedPin) {
  const realPin = env.DASHBOARD_PIN;
  return Boolean(realPin) && String(suppliedPin) === String(realPin);
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Asili Grid Bot</title>
<style>
  :root{
    --surface-1:#191919; --page:#0b0b0b; --text-primary:#efefef; --text-secondary:#9c9c9c;
    --series-1:#338ced; --grid-line:#303030; --baseline:#474747;
    --good:#0aac23; --critical:#dc3c3d; --success-text:#53c556;
  }
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--page);color:var(--text-primary);margin:0;padding:20px;}
  h1{font-size:1.3rem;margin:0 0 16px;}
  h2{font-size:.95rem;margin:0 0 10px;color:var(--text-primary);}
  .card{background:var(--surface-1);border-radius:10px;padding:16px;margin-bottom:16px;}
  label{display:block;font-size:.85rem;color:var(--text-secondary);margin:10px 0 4px;}
  input{width:100%;box-sizing:border-box;padding:8px;border-radius:6px;border:1px solid #333;background:var(--page);color:var(--text-primary);}
  button{margin-top:14px;padding:10px 16px;border:0;border-radius:6px;background:var(--series-1);color:#fff;font-weight:600;cursor:pointer;}
  button.secondary{background:#333;color:var(--text-primary);}
  .row{display:flex;gap:10px;flex-wrap:wrap;}
  .stat{flex:1 1 120px;background:var(--page);border-radius:8px;padding:10px;}
  .stat span{color:var(--text-secondary);font-size:.78rem;}
  .stat b{display:block;font-size:1.15rem;font-variant-numeric:tabular-nums;}
  .stat b.good{color:var(--success-text);}
  .stat b.critical{color:#eb6263;}
  .err{color:#eb6263;font-size:.85rem;white-space:pre-wrap;margin-top:10px;}
  #lockScreen{max-width:320px;margin:60px auto;}
  .chart-wrap{position:relative;}
  .chart-tooltip{position:absolute;pointer-events:none;background:#000;color:#efefef;font-size:.75rem;padding:4px 7px;border-radius:5px;border:1px solid #333;white-space:nowrap;display:none;transform:translate(-50%,-110%);}
  .level-row{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:.85rem;border-top:1px solid #262626;}
  .level-row:first-child{border-top:none;}
  .dot{width:10px;height:10px;border-radius:50%;flex-shrink:0;}
  .dot.waiting{background:var(--text-secondary);}
  .dot.open{background:var(--series-1);}
  .level-sub{color:var(--text-secondary);font-size:.78rem;}
</style>
</head>
<body>

<div id="lockScreen">
  <h1>Asili Grid Bot</h1>
  <div class="card">
    <label>Enter PIN</label>
    <input type="password" id="pinInput" inputmode="numeric">
    <button onclick="unlock()">Unlock</button>
  </div>
</div>

<div id="app" style="display:none;max-width:560px;margin:0 auto;">
  <h1>Asili Grid Bot <span style="font-size:.7rem;color:var(--text-secondary);font-weight:400;">— autopilot view</span></h1>

  <div class="card">
    <div class="row">
      <div class="stat"><span>Price</span><b id="price">-</b></div>
      <div class="stat"><span>Open positions</span><b id="openPositions">-</b></div>
      <div class="stat"><span>Realized profit</span><b id="profit">-</b></div>
      <div class="stat"><span>Last run</span><b id="lastRun">-</b></div>
    </div>
    <div class="err" id="errors"></div>
    <p class="level-sub" style="margin:10px 0 0;">Checks run automatically every few minutes via GitHub. You can also trigger one early from GitHub's "Actions" tab ("Run workflow").</p>
    <button class="secondary" onclick="refresh()">Refresh</button>
  </div>

  <div class="card">
    <h2>Price — recent history</h2>
    <div class="chart-wrap" id="priceChartWrap"></div>
  </div>

  <div class="card">
    <h2>Profit taken so far — running total</h2>
    <div class="chart-wrap" id="profitChartWrap"></div>
  </div>

  <div class="card">
    <h2>Grid levels right now</h2>
    <div id="levelsList"><span class="level-sub">No data yet — run a check.</span></div>
  </div>

  <div class="card">
    <h2>Settings</h2>
    <label>Symbol (e.g. R_75)</label>
    <input id="cfg_symbol">
    <label>Grid spacing (e.g. 0.005 = 0.5%)</label>
    <input id="cfg_spacingPct">
    <label>Number of levels below start price</label>
    <input id="cfg_levelsBelow">
    <label>Stake per position</label>
    <input id="cfg_stake">
    <label>Multiplier</label>
    <input id="cfg_multiplier">
    <label>Max open positions (safety ceiling)</label>
    <input id="cfg_maxOpenPositions">
    <button onclick="saveSettings()">Save settings</button>
  </div>
</div>

<script>
let pin = '';
function unlock(){
  pin = document.getElementById('pinInput').value;
  document.getElementById('lockScreen').style.display='none';
  document.getElementById('app').style.display='block';
  try { sessionStorage.setItem('asili_pin', pin); } catch(e){}
  refresh();
}
try {
  const saved = sessionStorage.getItem('asili_pin');
  if (saved) { pin = saved; document.getElementById('lockScreen').style.display='none'; document.getElementById('app').style.display='block'; refresh(); }
} catch(e){}

async function refresh(){
  const resp = await fetch('/api/status', { headers: { 'X-Pin': pin } });
  if (resp.status === 401) { alert('Wrong PIN'); sessionStorage.removeItem('asili_pin'); location.reload(); return; }
  const data = await resp.json();
  renderStatus(data.lastResult);
  renderConfig(data.config);
  renderCharts(data.history || []);
  renderLevels((data.lastResult && data.lastResult.levels) || []);
}

function renderStatus(r){
  if (!r) return;
  document.getElementById('price').textContent = r.price ?? '-';
  document.getElementById('openPositions').textContent = r.openPositions ?? '-';
  const profitEl = document.getElementById('profit');
  const p = r.realizedProfitTotal ?? 0;
  profitEl.textContent = p.toFixed ? p.toFixed(4) : p;
  profitEl.className = p > 0 ? 'good' : (p < 0 ? 'critical' : '');
  document.getElementById('lastRun').textContent = r.ranAt ? new Date(r.ranAt).toLocaleString() : '-';
  document.getElementById('errors').textContent = (r.errors && r.errors.length) ? r.errors.join('\\n') : '';
}

function renderConfig(c){
  if (!c) return;
  document.getElementById('cfg_symbol').value = c.symbol ?? '';
  document.getElementById('cfg_spacingPct').value = c.spacingPct ?? '';
  document.getElementById('cfg_levelsBelow').value = c.levelsBelow ?? '';
  document.getElementById('cfg_stake').value = c.stake ?? '';
  document.getElementById('cfg_multiplier').value = c.multiplier ?? '';
  document.getElementById('cfg_maxOpenPositions').value = c.maxOpenPositions ?? '';
}

function renderLevels(levels){
  const el = document.getElementById('levelsList');
  if (!levels.length){ el.innerHTML = '<span class="level-sub">No data yet — run a check.</span>'; return; }
  el.innerHTML = levels.map(function(l){
    const isOpen = !!l.contractId;
    const dot = '<span class="dot ' + (isOpen ? 'open' : 'waiting') + '"></span>';
    const label = isOpen
      ? 'Level ' + l.index + ' — open, bought near ' + fmt(l.openedAtPrice) + ', selling at ' + fmt(l.targetPrice)
      : 'Level ' + l.index + ' — waiting for price to reach ' + fmt(l.levelPrice);
    return '<div class="level-row">' + dot + '<span>' + label + '</span></div>';
  }).join('');
}

function fmt(n){ return (typeof n === 'number') ? n.toFixed(4) : '-'; }

async function saveSettings(){
  const body = {
    symbol: document.getElementById('cfg_symbol').value,
    spacingPct: document.getElementById('cfg_spacingPct').value,
    levelsBelow: document.getElementById('cfg_levelsBelow').value,
    stake: document.getElementById('cfg_stake').value,
    multiplier: document.getElementById('cfg_multiplier').value,
    maxOpenPositions: document.getElementById('cfg_maxOpenPositions').value,
  };
  const resp = await fetch('/api/settings', { method:'POST', headers: { 'X-Pin': pin, 'content-type':'application/json' }, body: JSON.stringify(body) });
  if (resp.status === 401) { alert('Wrong PIN'); return; }
  alert('Saved.');
  refresh();
}

// ---- Minimal dependency-free line chart with hover crosshair ----
function renderCharts(history){
  drawLineChart('priceChartWrap', history.map(function(h){ return { t:h.t, v:h.price }; }), { zeroLine:false, formatValue:function(v){ return v.toFixed(4); } });
  drawLineChart('profitChartWrap', history.map(function(h){ return { t:h.t, v:h.profit }; }), { zeroLine:true, formatValue:function(v){ return v.toFixed(4); } });
}

function drawLineChart(containerId, points, opts){
  const container = document.getElementById(containerId);
  container.innerHTML = '';
  if (!points.length){ container.innerHTML = '<span class="level-sub">No history yet.</span>'; return; }

  const W = container.clientWidth || 500, H = 160, PAD = 28;
  const values = points.map(function(p){ return p.v; });
  let min = Math.min.apply(null, values), max = Math.max.apply(null, values);
  if (opts.zeroLine){ min = Math.min(min, 0); max = Math.max(max, 0); }
  if (min === max){ min -= 1; max += 1; }
  const pad = (max - min) * 0.1;
  min -= pad; max += pad;

  const xAt = function(i){ return PAD + (i/(points.length - 1 || 1)) * (W - PAD*2); };
  const yOf = function(v){ return (H-PAD) - ((v-min)/(max-min))*(H-PAD*2); };

  let path = '';
  points.forEach(function(p, i){
    path += (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ',' + yOf(p.v).toFixed(1) + ' ';
  });

  const gridLines = [min + (max-min)*0.25, min + (max-min)*0.5, min + (max-min)*0.75].map(function(v){
    return '<line x1="' + PAD + '" x2="' + (W-PAD) + '" y1="' + yOf(v).toFixed(1) + '" y2="' + yOf(v).toFixed(1) + '" stroke="var(--grid-line)" stroke-width="1"/>';
  }).join('');

  const zeroLineSvg = opts.zeroLine
    ? '<line x1="' + PAD + '" x2="' + (W-PAD) + '" y1="' + yOf(0).toFixed(1) + '" y2="' + yOf(0).toFixed(1) + '" stroke="var(--baseline)" stroke-width="1" stroke-dasharray="3,3"/>'
    : '';

  const last = points[points.length - 1];
  const lastX = xAt(points.length - 1), lastY = yOf(last.v);
  const labelColor = opts.zeroLine ? (last.v >= 0 ? 'var(--success-text)' : '#eb6263') : 'var(--series-1)';

  const svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" style="display:block;">' +
    gridLines + zeroLineSvg +
    '<path d="' + path + '" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="' + lastX.toFixed(1) + '" cy="' + lastY.toFixed(1) + '" r="4" fill="' + labelColor + '"/>' +
    '<text x="' + (lastX - 6).toFixed(1) + '" y="' + (lastY - 10).toFixed(1) + '" text-anchor="end" font-size="11" fill="' + labelColor + '">' + opts.formatValue(last.v) + '</text>' +
    '<rect id="hoverRect-' + containerId + '" x="0" y="0" width="' + W + '" height="' + H + '" fill="transparent"/>' +
    '</svg>' +
    '<div class="chart-tooltip" id="tooltip-' + containerId + '"></div>';

  container.innerHTML = svg;

  const svgEl = container.querySelector('svg');
  const tooltip = document.getElementById('tooltip-' + containerId);
  let crosshair = null;

  svgEl.addEventListener('mousemove', function(evt){
    const rect = svgEl.getBoundingClientRect();
    const scaleX = W / rect.width;
    const mx = (evt.clientX - rect.left) * scaleX;
    let idx = Math.round(((mx - PAD) / (W - PAD*2)) * (points.length - 1));
    idx = Math.max(0, Math.min(points.length - 1, idx));
    const p = points[idx];
    const px = xAt(idx), py = yOf(p.v);

    if (!crosshair){
      crosshair = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      crosshair.setAttribute('stroke', 'var(--text-secondary)');
      crosshair.setAttribute('stroke-width', '1');
      crosshair.setAttribute('stroke-dasharray', '2,2');
      svgEl.appendChild(crosshair);
    }
    crosshair.setAttribute('x1', px); crosshair.setAttribute('x2', px);
    crosshair.setAttribute('y1', 0); crosshair.setAttribute('y2', H);

    const pctX = (px / W) * rect.width;
    const pctY = (py / H) * rect.height;
    tooltip.style.display = 'block';
    tooltip.style.left = pctX + 'px';
    tooltip.style.top = pctY + 'px';
    tooltip.textContent = opts.formatValue(p.v) + ' · ' + new Date(p.t).toLocaleTimeString();
  });
  svgEl.addEventListener('mouseleave', function(){
    tooltip.style.display = 'none';
    if (crosshair) { crosshair.remove(); crosshair = null; }
  });
}
window.addEventListener('resize', function(){ if (window.__lastHistory) renderCharts(window.__lastHistory); });
</script>
</body>
</html>`;

export default {
  // No more scheduled() — Cloudflare can't reach Deriv from here (see the
  // note at the top of this file). The GitHub Actions workflow is what
  // runs the actual checks now, on its own schedule.

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(DASHBOARD_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/api/status" && request.method === "GET") {
      const pin = request.headers.get("X-Pin");
      if (!checkPin(env, pin)) return jsonResponse({ error: "unauthorized" }, 401);
      const rawLast = await env.GRID_STATE.get(LAST_RESULT_KEY);
      const lastResult = rawLast ? JSON.parse(rawLast) : null;
      const config = await getConfig(env);
      const rawHistory = await env.GRID_STATE.get(HISTORY_KEY);
      const history = rawHistory ? JSON.parse(rawHistory) : [];
      return jsonResponse({ lastResult, config, history });
    }

    if (url.pathname === "/api/settings" && request.method === "POST") {
      const pin = request.headers.get("X-Pin");
      if (!checkPin(env, pin)) return jsonResponse({ error: "unauthorized" }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) { /* ignore */ }
      const clean = sanitizeConfigInput(body);
      const existingRaw = await env.GRID_STATE.get(CONFIG_KEY);
      const existing = existingRaw ? JSON.parse(existingRaw) : {};
      const merged = { ...existing, ...clean };
      await env.GRID_STATE.put(CONFIG_KEY, JSON.stringify(merged));
      return jsonResponse({ ok: true, config: { ...defaultConfig(env), ...merged } });
    }

    // ---- Bot API: called only by the GitHub Actions script, not the browser ----

    if (url.pathname === "/api/bot/context" && request.method === "GET") {
      const key = request.headers.get("X-Bot-Key");
      if (!checkBotKey(env, key)) return jsonResponse({ error: "unauthorized" }, 401);
      const config = await getConfig(env);
      const rawState = await env.GRID_STATE.get(`grid:${config.symbol}`);
      const state = rawState ? JSON.parse(rawState) : null;
      return jsonResponse({ config, state });
    }

    if (url.pathname === "/api/bot/report" && request.method === "POST") {
      const key = request.headers.get("X-Bot-Key");
      if (!checkBotKey(env, key)) return jsonResponse({ error: "unauthorized" }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) { /* ignore */ }
      const { state, result } = body;
      if (state && result && result.symbol) {
        await env.GRID_STATE.put(`grid:${result.symbol}`, JSON.stringify(state));
      }
      if (result) {
        await env.GRID_STATE.put(LAST_RESULT_KEY, JSON.stringify(result));
        await recordHistoryPoint(env, result);
      }
      return jsonResponse({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },
};
