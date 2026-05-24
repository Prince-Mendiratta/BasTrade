// BasTrade dashboard — vanilla JS, no framework, no build step. Talks to the gated JSON API
// (src/server/dashboard.ts) over fetch. The HttpOnly session cookie is sent automatically on
// same-origin requests, so we never touch the cookie or password in JS beyond the login POST.

"use strict";

const $ = (id) => document.getElementById(id);

/** fetch JSON helper; throws on a non-2xx with the server's error string when present. */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: opts.body ? { "content-type": "application/json" } : undefined,
    ...opts,
  });
  if (res.status === 401) {
    // Session expired / not logged in → drop back to the login screen.
    showLogin();
    throw new Error("unauthorized");
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* no body */
  }
  if (!res.ok) {
    throw new Error((body && body.error) || `request failed (${res.status})`);
  }
  return body;
}

const get = (p) => api(p);
const post = (p, body) => api(p, { method: "POST", body: JSON.stringify(body || {}) });
const put = (p, body) => api(p, { method: "PUT", body: JSON.stringify(body || {}) });
const del = (p) => api(p, { method: "DELETE" });

// ── view switching ───────────────────────────────────────────────────────────

function showLogin() {
  $("login-section").classList.remove("hidden");
  $("dashboard").classList.add("hidden");
}

function showDashboard() {
  $("login-section").classList.add("hidden");
  $("dashboard").classList.remove("hidden");
  refreshAll();
}

function selectTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== name));
}

// ── auth ───────────────────────────────────────────────────────────────────────

async function doLogin(e) {
  e.preventDefault();
  $("login-error").textContent = "";
  try {
    await post("/api/login", { password: $("password").value });
    $("password").value = "";
    showDashboard();
  } catch (err) {
    $("login-error").textContent = "Invalid password.";
  }
}

async function doLogout() {
  try {
    await post("/api/logout");
  } catch {
    /* ignore */
  }
  showLogin();
}

// ── home / status ───────────────────────────────────────────────────────────────

function badge(el, ok, okText, badText) {
  el.textContent = ok ? okText : badText;
  el.className = "badge " + (ok ? "good" : "bad");
}

async function refreshStatus() {
  $("status-error").textContent = "";
  try {
    const s = await get("/api/status");
    badge($("status-session"), s.sessionValid, "valid", "not set");
    badge($("status-capital"), s.capitalConfirmed, "yes", "no");
    badge($("kill-switch-state"), s.killSwitch, "ARMED", "DISARMED");
    badge($("status-market"), s.marketOpen, "open", "closed");
    $("status-open").textContent = s.openPositions;
    $("status-trades").textContent = s.tradesCount;
    $("status-pnl").textContent = `₹${s.realizedPnl}`;
    $("status-maxloss").textContent = s.maxDailyLoss ? `₹${s.maxDailyLoss}` : "off";
    const halted = $("status-halted");
    halted.textContent = s.halted ? "HALTED" : "no";
    halted.className = "badge " + (s.halted ? "bad" : "good");
    $("status-clock").textContent = s.nowIst;
    // K.2 — render both lanes' current capital so the operator can confirm against either.
    if ($("capital-paper-current")) {
      $("capital-paper-current").textContent = `₹${s.paperTotalCapital ?? 0}`;
    }
    if ($("capital-live-current")) {
      $("capital-live-current").textContent = `₹${s.totalCapital ?? 0}`;
    }
  } catch (err) {
    if (err.message !== "unauthorized") $("status-error").textContent = err.message;
  }
}

// J.4 — Global paper/live banner. Pulled out of refreshStatus so it stays accurate on
// settings changes (the settings save triggers a banner refresh).
async function refreshGlobalPaperBanner() {
  try {
    const { settings } = await get("/api/settings");
    const banner = $("global-paper-banner");
    if (settings.globalPaperMode) {
      banner.textContent = "PAPER mode global — no real orders placed.";
      banner.className = "global-paper-banner paper";
    } else {
      banner.textContent = "LIVE mode armed — any symbol not flagged paper will trade real money.";
      banner.className = "global-paper-banner live";
    }
    banner.classList.remove("hidden");
  } catch {
    // unauthenticated etc — keep the banner hidden.
  }
}

async function generateSession() {
  $("session-result").textContent = "Generating…";
  try {
    const r = await post("/api/session");
    $("session-result").textContent = r.ok ? `Session generated ${r.generatedAt || ""}` : "Failed.";
  } catch (err) {
    $("session-result").textContent = err.message;
  }
  refreshStatus();
}

async function confirmCapital() {
  const amount = Number($("capital-amount").value);
  // K.2 — paper/live selector. Defaults to "paper" via the on-load default-mode wiring
  // below; the operator can pick the other lane explicitly. The server defaults to live
  // when mode is absent, so always sending it prevents accidental live writes on the
  // out-of-box paper-by-default deploy.
  const modeEl = $("capital-mode");
  const mode = modeEl ? modeEl.value : "live";
  $("capital-result").textContent = "";
  if (!Number.isFinite(amount) || amount <= 0) {
    $("capital-result").textContent = "Enter a positive amount.";
    return;
  }
  try {
    await post("/api/capital", { amount, mode });
    $("capital-result").textContent = `Confirmed ₹${amount} (${mode}).`;
  } catch (err) {
    $("capital-result").textContent = err.message;
  }
  refreshStatus();
}

/**
 * K.2 — pick the default capital-mode selector value from settings.globalPaperMode. Called
 * once during refreshAll so a fresh login lands on the lane the operator is currently in.
 * Operator-flip after-the-fact is preserved (we only set the default on first paint, then
 * never overwrite their choice).
 */
async function initCapitalModeDefault() {
  const sel = $("capital-mode");
  if (!sel || sel.dataset.userPicked === "1") return;
  try {
    const { settings } = await get("/api/settings");
    sel.value = settings.globalPaperMode ? "paper" : "live";
  } catch {
    // unauth or transient — leave the default ("paper" per index.html) in place.
  }
}

async function toggleKillSwitch() {
  try {
    const s = await get("/api/status");
    await post("/api/kill-switch", { armed: !s.killSwitch });
  } catch (err) {
    if (err.message !== "unauthorized") $("status-error").textContent = err.message;
  }
  refreshStatus();
}

// ── symbols ───────────────────────────────────────────────────────────────────

function cell(text) {
  const td = document.createElement("td");
  td.textContent = text;
  return td;
}

async function refreshSymbols() {
  $("symbols-error").textContent = "";
  try {
    const { symbols } = await get("/api/symbols");
    const body = $("symbols-body");
    body.innerHTML = "";
    for (const sym of symbols) {
      const tr = document.createElement("tr");
      // J.4 — render the mode as a coloured pill (paper/live) immediately after the
      // enabled column, so the operator can scan which symbols would route real money.
      const isPaper = sym.paperMode === true;
      const pillTd = document.createElement("td");
      const pill = document.createElement("span");
      pill.className = "mode-pill " + (isPaper ? "paper" : "live");
      pill.textContent = isPaper ? "PAPER" : "LIVE";
      pillTd.append(pill);
      tr.append(
        cell(sym.symbol),
        cell(sym.enabled ? "on" : "off"),
        pillTd,
        cell(sym.product),
        cell(sym.qty),
        cell(sym.slPct),
        cell(sym.targetPct),
        cell(sym.bandLowerPct),
        cell(sym.bandUpperPct),
      );
      const actions = document.createElement("td");
      const toggle = document.createElement("button");
      toggle.className = "btn ghost small";
      toggle.textContent = sym.enabled ? "Disable" : "Enable";
      toggle.onclick = async () => {
        await post(`/api/symbols/${encodeURIComponent(sym.symbol)}/enabled`, { enabled: !sym.enabled });
        refreshSymbols();
      };
      // Promote-to-live / Switch-to-paper button (J.4). Switching paper→live is the loud
      // path: opens a confirm modal because the NEXT entry signal will route real money.
      // Switching live→paper is a less-loud path but still confirmed for symmetry.
      const modeBtn = document.createElement("button");
      modeBtn.className = "btn small";
      modeBtn.textContent = isPaper ? "Promote to Live" : "Switch to Paper";
      modeBtn.onclick = () => openModeConfirm(sym.symbol, isPaper ? "live" : "paper");
      const remove = document.createElement("button");
      remove.className = "btn danger small";
      remove.textContent = "Remove";
      remove.onclick = async () => {
        if (!confirm(`Remove ${sym.symbol}?`)) return;
        await del(`/api/symbols/${encodeURIComponent(sym.symbol)}`);
        refreshSymbols();
      };
      actions.append(toggle, modeBtn, remove);
      tr.append(actions);
      body.append(tr);
    }
  } catch (err) {
    if (err.message !== "unauthorized") $("symbols-error").textContent = err.message;
  }
}

// ── J.4 — Mode-change confirm modal ─────────────────────────────────────────────

let pendingModeChange = null;

function openModeConfirm(symbol, targetMode) {
  pendingModeChange = { symbol, mode: targetMode };
  const isLive = targetMode === "live";
  $("mode-confirm-title").textContent = isLive ? "Promote to LIVE" : "Switch to PAPER";
  // K.5 — surface the cross-lane lockout behaviour. Any stop-loss lockout the symbol
  // accrued earlier today (in either lane) continues to apply across both modes for the
  // rest of today. Fail-safe by design — see orderManager.ts:lockoutRepo.add comment.
  const lockoutNote =
    " Any stop-loss lockouts for this symbol from earlier today continue to apply across both modes for the rest of today.";
  $("mode-confirm-message").textContent = isLive
    ? `Switching ${symbol} to LIVE will route the next entry signal to your REAL broker account. Proceed?${lockoutNote}`
    : `Switching ${symbol} back to PAPER. The next entry signal will be simulated only.${lockoutNote}`;
  $("mode-confirm-error").textContent = "";
  $("mode-confirm-modal").classList.remove("hidden");
}

function closeModeConfirm() {
  pendingModeChange = null;
  $("mode-confirm-modal").classList.add("hidden");
}

async function submitModeChange() {
  if (!pendingModeChange) return;
  const { symbol, mode } = pendingModeChange;
  try {
    const res = await fetch(`/api/symbols/${encodeURIComponent(symbol)}/mode`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    const body = await res.json();
    if (res.status === 409) {
      // Blocked by the open-position guard — surface the reason in the modal, keep it open.
      $("mode-confirm-error").textContent =
        body.reason === "open_position"
          ? "Open position exists — close it first."
          : "Mode change blocked: " + (body.reason || "unknown");
      return;
    }
    if (!res.ok) {
      $("mode-confirm-error").textContent = body.error || `request failed (${res.status})`;
      return;
    }
    closeModeConfirm();
    refreshSymbols();
  } catch (err) {
    $("mode-confirm-error").textContent = err.message;
  }
}

async function addSymbol(e) {
  e.preventDefault();
  const f = e.target;
  const cfg = {
    symbol: f.symbol.value.trim().toUpperCase(),
    enabled: true,
    product: f.product.value,
    qty: Number(f.qty.value),
    slPct: Number(f.slPct.value),
    targetPct: Number(f.targetPct.value),
    bandLowerPct: Number(f.bandLowerPct.value),
    bandUpperPct: Number(f.bandUpperPct.value),
  };
  try {
    await post("/api/symbols", cfg);
    f.symbol.value = "";
    refreshSymbols();
  } catch (err) {
    $("symbols-error").textContent = err.message;
  }
}

// ── positions & log ─────────────────────────────────────────────────────────────

async function refreshPositions() {
  try {
    const { active, closed } = await get("/api/positions");
    const ab = $("active-body");
    ab.innerHTML = "";
    for (const p of active) {
      const tr = document.createElement("tr");
      tr.append(cell(p.symbol), cell(p.qty), cell(p.entryPrice), cell(p.slPrice), cell(p.targetPrice), cell(p.product));
      ab.append(tr);
    }
    const cb = $("closed-body");
    cb.innerHTML = "";
    for (const p of closed) {
      const tr = document.createElement("tr");
      tr.append(cell(p.symbol), cell(p.qty), cell(p.entryPrice), cell(p.exitReason), cell(p.pnl), cell(p.closedAt));
      cb.append(tr);
    }
  } catch (err) {
    if (err.message === "unauthorized") return;
  }
}

async function refreshLog() {
  try {
    const { entries } = await get("/api/log?limit=100");
    const lb = $("log-body");
    lb.innerHTML = "";
    for (const e of entries) {
      const tr = document.createElement("tr");
      tr.append(cell(e.ts), cell(e.type), cell(e.decision || ""), cell(e.reason || ""));
      lb.append(tr);
    }
  } catch (err) {
    if (err.message === "unauthorized") return;
  }
}

// ── settings ─────────────────────────────────────────────────────────────────

async function refreshSettings() {
  $("settings-error").textContent = "";
  try {
    const { settings } = await get("/api/settings");
    const f = $("settings-form");
    f.maxOpenPositions.value = settings.maxOpenPositions;
    f.maxDailyLoss.value = settings.maxDailyLoss;
    f.tradingStart.value = settings.tradingStart;
    f.tradingEnd.value = settings.tradingEnd;
    // I2: the webhook secret is NOT returned by GET /api/settings. Leave the field empty
    // (hidden, type=password); the operator reveals it on demand. An empty field on Save
    // means "unchanged" — we only PUT the secret if they typed a new one.
    f.webhookSecret.value = "";
    f.webhookSecret.placeholder = settings.webhookSecretSet ? "(set — hidden)" : "(not set)";
    // J.4 — the global paper toggle. checked = on (paper everywhere).
    if ($("settings-global-paper")) {
      $("settings-global-paper").checked = settings.globalPaperMode === true;
    }
    refreshSetupHelper(null);
  } catch (err) {
    if (err.message !== "unauthorized") $("settings-error").textContent = err.message;
  }
}

async function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  $("settings-result").textContent = "";
  const body = {
    maxOpenPositions: Number(f.maxOpenPositions.value),
    maxDailyLoss: Number(f.maxDailyLoss.value),
    tradingStart: f.tradingStart.value,
    tradingEnd: f.tradingEnd.value,
  };
  // Only send the secret if the operator actually typed one (empty = leave unchanged), so a
  // normal save doesn't blank an existing secret and the redacted GET stays consistent.
  if (f.webhookSecret.value.length > 0) body.webhookSecret = f.webhookSecret.value;
  // J.4 — global paper mode toggle. Sent as a boolean.
  if ($("settings-global-paper")) {
    body.globalPaperMode = $("settings-global-paper").checked;
  }
  try {
    await put("/api/settings", body);
    $("settings-result").textContent = "Saved.";
    f.webhookSecret.value = "";
    refreshGlobalPaperBanner();
  } catch (err) {
    $("settings-error").textContent = err.message;
  }
}

/** Fetch the actual webhook secret on demand (I2: reveal-on-demand, never in the DOM by default). */
async function fetchWebhookSecret() {
  const r = await get("/api/settings/webhook-secret");
  return r.webhookSecret || "";
}

async function revealSettingsSecret() {
  try {
    const secret = await fetchWebhookSecret();
    const f = $("settings-form");
    f.webhookSecret.type = "text";
    f.webhookSecret.value = secret;
  } catch (err) {
    if (err.message !== "unauthorized") $("settings-error").textContent = err.message;
  }
}

async function revealAlertSecret() {
  try {
    const secret = await fetchWebhookSecret();
    refreshSetupHelper(secret);
  } catch (err) {
    /* ignore */
  }
}

// ── setup helper ───────────────────────────────────────────────────────────────

// `webhookSecret` is null when not yet revealed (placeholder shown); the operator clicks
// "Reveal secret" to fetch it on demand. barTime uses {{time}} (the SIGNAL BAR time — the
// idempotency-key component); {{timenow}} would change every fire and defeat dedup.
function refreshSetupHelper(webhookSecret) {
  const url = `${location.origin}/webhook`;
  $("webhook-url").textContent = url;
  const alert = {
    secret: webhookSecret || "<click Reveal secret>",
    symbol: "{{ticker}}",
    price: "{{close}}",
    barTime: "{{time}}",
    action: "BUY",
  };
  $("alert-json").textContent = JSON.stringify(alert, null, 2);
}

function copyTarget(id) {
  const text = $(id).textContent;
  navigator.clipboard && navigator.clipboard.writeText(text);
}

// ── J.4 — Reports tab ────────────────────────────────────────────────────────

let currentReportView = "system";

function reportsQueryString() {
  const params = new URLSearchParams();
  const from = $("reports-from").value;
  const to = $("reports-to").value;
  const mode = $("reports-mode").value;
  const symbol = $("reports-symbol").value;
  const strategyId = $("reports-strategy-id").value;
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (mode && mode !== "all") params.set("mode", mode);
  if (symbol) params.set("symbol", symbol);
  if (strategyId) params.set("strategyId", strategyId);
  return params.toString();
}

async function refreshSystemReport() {
  $("reports-error").textContent = "";
  try {
    const qs = reportsQueryString();
    const report = await get(`/api/reports/system${qs ? `?${qs}` : ""}`);
    const body = $("reports-system-body");
    body.innerHTML = "";
    const rows = [
      ["Range", `${report.range.from} → ${report.range.to}`],
      ["Webhooks total", report.webhooks.total],
      ["Orders placed (paper)", report.orders.placed.paper],
      ["Orders placed (live)", report.orders.placed.live],
      ["Order errors", report.orders.errors],
      ["Latency p50 ms", report.latency.p50 ?? "—"],
      ["Latency p95 ms", report.latency.p95 ?? "—"],
      ["Open positions (paper)", report.openPositionsSnapshot.paper],
      ["Open positions (live)", report.openPositionsSnapshot.live],
    ];
    for (const [reason, n] of Object.entries(report.webhooks.byReason || {})) {
      rows.push([`Skip: ${reason}`, n]);
    }
    for (const [k, v] of rows) {
      const tr = document.createElement("tr");
      tr.append(cell(k), cell(v));
      body.append(tr);
    }
    // K.4 — render any cross-lane caveats the server attached (webhooks + latency +
    // skip-reason histogram are aggregated over audit_log which does not yet carry mode).
    const noteEl = $("reports-system-note");
    if (noteEl) {
      const notes = (report.notes || []).join(" ");
      noteEl.textContent = notes;
      noteEl.classList.toggle("hidden", notes.length === 0);
    }
  } catch (err) {
    if (err.message !== "unauthorized") $("reports-error").textContent = err.message;
  }
}

async function refreshStrategyReport() {
  $("reports-error").textContent = "";
  try {
    const qs = reportsQueryString();
    const { rows } = await get(`/api/reports/strategy${qs ? `?${qs}` : ""}`);
    const body = $("reports-strategy-body");
    body.innerHTML = "";
    for (const r of rows) {
      const tr = document.createElement("tr");
      tr.append(
        cell(r.symbol),
        cell(r.strategyId || "default"),
        cell(r.mode),
        cell(r.trades),
        cell(`${(r.winRate * 100).toFixed(1)}%`),
        cell(`₹${r.grossPnl}`),
        cell(`₹${r.netPnl}`),
        cell(`₹${r.avgWin.toFixed(2)}`),
        cell(`₹${r.avgLoss.toFixed(2)}`),
        cell(`₹${r.maxDrawdown.toFixed(2)}`),
      );
      body.append(tr);
    }
  } catch (err) {
    if (err.message !== "unauthorized") $("reports-error").textContent = err.message;
  }
}

function selectReportView(view) {
  currentReportView = view;
  document.querySelectorAll(".reports-subtab").forEach((t) =>
    t.classList.toggle("active", t.dataset.reportView === view),
  );
  $("reports-view-system").classList.toggle("hidden", view !== "system");
  $("reports-view-strategy").classList.toggle("hidden", view !== "strategy");
  if (view === "system") refreshSystemReport();
  else refreshStrategyReport();
}

function applyReports() {
  if (currentReportView === "system") refreshSystemReport();
  else refreshStrategyReport();
}

function downloadCsv(path) {
  // Browser downloads via a temporary <a> element. Same-origin → cookie is sent.
  const qs = reportsQueryString();
  const url = `${path}${qs ? `?${qs}&` : "?"}format=csv`;
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
}

// ── refresh orchestration ─────────────────────────────────────────────────────

function refreshAll() {
  refreshStatus();
  refreshSymbols();
  refreshPositions();
  refreshLog();
  refreshSettings();
  refreshGlobalPaperBanner();
  initCapitalModeDefault();
}

// ── wiring ───────────────────────────────────────────────────────────────────

function init() {
  $("login-form").addEventListener("submit", doLogin);
  $("logout").addEventListener("click", doLogout);
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => selectTab(t.dataset.tab)));
  $("generate-session").addEventListener("click", generateSession);
  $("confirm-capital").addEventListener("click", confirmCapital);
  // K.2 — mark the capital-mode selector "userPicked" once they interact, so
  // initCapitalModeDefault never clobbers a deliberate choice on a later refresh.
  if ($("capital-mode")) {
    $("capital-mode").addEventListener("change", () => {
      $("capital-mode").dataset.userPicked = "1";
    });
  }
  $("kill-switch-toggle").addEventListener("click", toggleKillSwitch);
  $("add-symbol").addEventListener("submit", addSymbol);
  $("settings-form").addEventListener("submit", saveSettings);
  $("reveal-secret").addEventListener("click", revealSettingsSecret);
  $("reveal-alert-secret").addEventListener("click", revealAlertSecret);
  document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => copyTarget(b.dataset.copy)));

  // J.4 — Reports tab wiring.
  document.querySelectorAll(".reports-subtab").forEach((b) =>
    b.addEventListener("click", () => selectReportView(b.dataset.reportView)),
  );
  if ($("reports-apply")) $("reports-apply").addEventListener("click", applyReports);
  if ($("reports-csv-system")) $("reports-csv-system").addEventListener("click", () => downloadCsv("/api/reports/system"));
  if ($("reports-csv-strategy")) $("reports-csv-strategy").addEventListener("click", () => downloadCsv("/api/reports/strategy"));

  // J.4 — Mode-change modal wiring.
  if ($("mode-confirm-cancel")) $("mode-confirm-cancel").addEventListener("click", closeModeConfirm);
  if ($("mode-confirm-ok")) $("mode-confirm-ok").addEventListener("click", submitModeChange);

  // Probe the session: if /api/status is reachable we're already authed, else show login.
  get("/api/status").then(showDashboard).catch(() => showLogin());
}

document.addEventListener("DOMContentLoaded", init);
