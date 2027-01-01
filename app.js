/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX: the app
   ---------------------------------------------------------------------------
   The league runs itself on the server (worker/engine.js): seasons, opening
   the draft, scoring and notifications. Live race points are worked out here
   in the app from the official timing feed. This app shows everything live
   (Firestore pushes every change instantly) and lets each person do their own
   jobs: draft, standbys, their kids' teams. Jaren also gets an Admin page —
   everywhere else he sees exactly what everyone sees.
   Rules live in league-core.js (shared with the server).
   ═══════════════════════════════════════════════════════════════════════════ */
"use strict";
const L = window.LeagueCore;
const STORAGE_KEY = "fantasySmxLeague_v2";       // keeps existing sign-ins
const CACHE_KEY = "fsmx_v3_state";
const LEAGUE_PIN = "2325";                         // admin setup / recovery
const RESULTS_PIN = LEAGUE_PIN;

const firebaseConfig = {
  apiKey: "AIzaSyB2D5foTWkfu9oDF479wNvGCWMpErEffP0",
  authDomain: "fantasy-supermotocross.firebaseapp.com",
  projectId: "fantasy-supermotocross",
  storageBucket: "fantasy-supermotocross.firebasestorage.app",
  messagingSenderId: "534646221561",
  appId: "1:534646221561:web:15524324799e11af279028"
};
firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
const LEAGUE_DOC = db.collection("league").doc("state");

// ─── League state ───────────────────────────────────────────────────────────
function normalize(s) {
  s = s || {};
  ["teams", "riders", "riderAliases", "draftPicks", "replacements", "draftOrder", "seasonHistory", "feed", "sittingOut"].forEach(k => { if (!Array.isArray(s[k])) s[k] = []; });
  ["roundResults", "settings", "meta", "accounts", "preWildcards", "autoResults"].forEach(k => { if (!s[k] || typeof s[k] !== "object") s[k] = {}; });
  delete s.__lastSavedBy; delete s.__lastSavedAt; delete s.__lastSavedReason;
  return s;
}
function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "null"); } catch (e) { return null; } }
function writeLocalCache() { try { localStorage.setItem(CACHE_KEY, JSON.stringify(state)); } catch (e) {} }
let state = normalize(loadCache());
let synced = false, offline = false;
const clone = x => JSON.parse(JSON.stringify(x));

function teamById(id) { return L.team(state, id); }
function riderById(id) { return L.rider(state, id); }
function escHtml(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const esc = escHtml;

function startSync() {
  LEAGUE_DOC.onSnapshot({ includeMetadataChanges: true }, snap => {
    offline = snap.metadata.fromCache;
    const data = snap.exists ? snap.data() : {};
    if (!snap.metadata.fromCache || !synced) {
      state = normalize(clone(data));
      if (!snap.metadata.fromCache) synced = true;
      writeLocalCache();
    }
    onAccountsSnapshot(data);
    scheduleRender();
  }, err => { console.warn("League sync error", err); offline = true; renderHeader(); });
}

// Every change goes through a transaction on the latest copy of the league, and
// only the fields that actually changed are written — so the league bot and
// several phones can all act at once without overwriting each other.
class UserError extends Error {}
function fail(msg) { throw new UserError(msg); }
const SERVER_ONLY = new Set(["accounts", "live"]);
async function commit(reason, mutate, opts) {
  opts = opts || {};
  try {
    const result = await db.runTransaction(async tx => {
      const snap = await tx.get(LEAGUE_DOC);
      const cur = normalize(snap.exists ? clone(snap.data()) : {});
      const before = clone(cur);
      const out = mutate(cur);
      const patch = {};
      let n = 0;
      new Set([...Object.keys(before), ...Object.keys(cur)]).forEach(k => {
        if (SERVER_ONLY.has(k) && !(opts.allow || []).includes(k)) return;
        if (JSON.stringify(before[k]) === JSON.stringify(cur[k])) return;
        patch[k] = cur[k] === undefined ? firebase.firestore.FieldValue.delete() : clone(cur[k]);
        n++;
      });
      if (n) {
        patch.__lastSavedBy = (myAccount() && myAccount().name) || "app";
        patch.__lastSavedAt = Date.now();
        patch.__lastSavedReason = reason;
        if (snap.exists) tx.update(LEAGUE_DOC, patch); else tx.set(LEAGUE_DOC, patch);
      }
      return out;
    });
    kickPushWorker();
    return { ok: true, result };
  } catch (e) {
    if (e instanceof UserError) { showToast(e.message, "error"); return { ok: false, error: e.message }; }
    console.error("Save failed", e);
    showToast("Couldn't save. Check your connection and try again.", "error");
    return { ok: false };
  }
}
function pushFeed(cur, icon, text, extra) {
  cur.feed = [Object.assign({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: Date.now(), icon, text }, extra || {}), ...(cur.feed || [])].slice(0, 40);
}

// ─── Small UI helpers ───────────────────────────────────────────────────────
// Feed icons we still show (older posts may carry others — those get a plain marker).
const FEED_ICONS = new Set(["🏁", "🎲", "📅", "🤕", "🏆", "✅", "⚠️", "🔒"]);
function avatar(teamId, name, cls) {
  const t = teamById(teamId);
  const nm = name || (t && t.name) || "?";
  return "";   // no initial badges — names only
}
function fmtWhen(ms, opts) {
  if (!ms) return "";
  return new Date(ms).toLocaleString([], Object.assign({ weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }, opts || {}));
}
function fmtDay(ms) { return ms ? new Date(ms).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) : ""; }
function fmtShort(ms) { return ms ? new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" }) : ""; }
function dur(ms) {
  if (ms <= 0) return "now";
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d >= 2) return `${d}d ${h % 24}h`;
  if (h >= 1) return `${h}h ${m % 60}m`;
  if (m >= 1) return `${m}m`;
  return `${Math.max(1, Math.floor(ms / 1000))}s`;
}
function timeAgo(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d}d ago` : new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
}
function cd(ms) { return `<span data-cd="${ms}">${dur(ms - Date.now())}</span>`; }
function cdBoxes(ms) {
  const u = [["d", "days"], ["h", "hrs"], ["m", "min"], ["s", "sec"]];
  return `<div class="countdown" data-cdbox="${ms}">${u.map(([k, lab]) => `<div class="cd"><b data-u="${k}">–</b><span>${lab}</span></div>`).join("")}</div>`;
}
function tickCountdowns() {
  const now = Date.now();
  document.querySelectorAll("[data-cd]").forEach(el => { el.textContent = dur(Number(el.dataset.cd) - now); });
  document.querySelectorAll("[data-cdbox]").forEach(box => {
    let s = Math.max(0, Math.floor((Number(box.dataset.cdbox) - now) / 1000));
    const v = { d: Math.floor(s / 86400), h: Math.floor(s / 3600) % 24, m: Math.floor(s / 60) % 60, s: s % 60 };
    box.querySelectorAll("[data-u]").forEach(b => { b.textContent = String(v[b.dataset.u]).padStart(b.dataset.u === "d" ? 1 : 2, "0"); });
  });
}
function ordinal(n) { const s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
function showToast(msg, type) {
  const host = document.getElementById("toastContainer");
  // A newer message replaces any "…in progress" one.
  host.querySelectorAll(".toast.progress").forEach(t => t.remove());
  const el = document.createElement("div");
  el.className = `toast ${type || ""}${/…$/.test(msg) ? " progress" : ""}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .3s"; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

// ─── Dialogs ────────────────────────────────────────────────────────────────
let dialogOk = null;
function openDialog(o) {
  const d = document.getElementById("dialog");
  document.getElementById("dialogTitle").textContent = o.title || "";
  document.getElementById("dialogMessage").textContent = o.message || "";
  document.getElementById("dialogMessage").style.display = o.message ? "" : "none";
  document.getElementById("dialogMsg").textContent = "";
  const extra = document.getElementById("dialogExtra");
  extra.innerHTML = o.input ? `<input class="input" id="dialogInput" style="margin-bottom:12px" ${o.input.type ? `type="${o.input.type}"` : ""} ${o.input.inputmode ? `inputmode="${o.input.inputmode}"` : ""} placeholder="${esc(o.input.placeholder || "")}" value="${esc(o.input.value || "")}" maxlength="${o.input.maxlength || 40}" autocomplete="off">` : (o.html || "");
  const ok = document.getElementById("dialogOk"), cancel = document.getElementById("dialogCancel");
  ok.textContent = o.okText || "OK";
  ok.className = `btn ${o.okClass == null ? "primary" : o.okClass}`;
  cancel.textContent = o.cancelText || "Cancel";
  cancel.style.display = o.noCancel ? "none" : "";
  dialogOk = async () => {
    const inp = document.getElementById("dialogInput");
    const r = o.onOk ? await o.onOk(inp ? inp.value.trim() : undefined) : undefined;
    if (r !== false) closeDialog();
  };
  d.classList.add("show");
  const inp = document.getElementById("dialogInput");
  if (inp) { setTimeout(() => inp.focus(), 60); inp.onkeydown = e => { if (e.key === "Enter") dialogOk(); }; }
}
function closeDialog() { document.getElementById("dialog").classList.remove("show"); dialogOk = null; }
function setDialogMsg(t) { document.getElementById("dialogMsg").textContent = t; }
function customConfirm(msg, cb, opts) {
  opts = opts || {};
  openDialog({ title: opts.title || "Are you sure?", message: msg, okText: opts.okText || "OK", okClass: opts.okClass === "secondary" ? "" : (opts.okClass || "primary"), noCancel: opts.noCancel, onOk: () => { if (cb) cb(); } });
}
function requirePin(msg, cb, opts) {
  opts = opts || {};
  openDialog({
    title: opts.title || "League PIN", message: msg, okText: "Continue",
    input: { type: "password", inputmode: "numeric", placeholder: "League PIN", maxlength: 8 },
    onOk: v => { if (v !== LEAGUE_PIN) { setDialogMsg("That's not the league PIN."); return false; } cb(); }
  });
}
function promptText(title, msg, placeholder, cb, value) {
  openDialog({ title, message: msg, okText: "Save", input: { placeholder, value }, onOk: v => { if (!v) { setDialogMsg("Type something first."); return false; } return cb(v); } });
}

// ─── Sheets + the phone's Back button ───────────────────────────────────────
// Every tab change and sheet adds a history entry, so Back closes the sheet
// (or steps back inside it) and then returns to the previous tab — instead of
// leaving the app. The main sheet keeps a stack: team → rider → back.
const sheetStack = [];
let histDepth = 0, skipPop = false;
function anySheetOpen() { return !!document.querySelector(".sheet.show"); }
function pushHist(entry) { try { history.pushState(entry, ""); histDepth++; } catch (e) {} }
function unwindHist() {
  if (histDepth > 0 && !anySheetOpen()) { const n = histDepth; histDepth = 0; skipPop = true; history.go(-n); }
}
function openSheet(id) {
  const el = document.getElementById(id);
  if (el.classList.contains("show")) return;
  el.classList.add("show");
  pushHist({ sheet: id, tab });
}
function closeSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("show");
  if (id === "sheet") sheetStack.length = 0;
  unwindHist();
}
// content: an HTML string, or a function returning one (re-drawn when the league changes)
function showSheet(title, content) {
  const open = document.getElementById("sheet").classList.contains("show");
  if (!open) sheetStack.length = 0;
  sheetStack.push({ title, content });
  paintSheet();
  if (!open) openSheet("sheet"); else pushHist({ sheet: "sheet", depth: sheetStack.length, tab });
}
function paintSheet(keepScroll) {
  const top = sheetStack[sheetStack.length - 1];
  if (!top) return;
  const card = document.querySelector("#sheet .sheet-card");
  const y = card.scrollTop;
  document.getElementById("sheetTitle").innerHTML = (sheetStack.length > 1 ? `<button class="sheet-back" data-act="sheetback" aria-label="Back">‹</button>` : "") + top.title;
  const html = typeof top.content === "function" ? top.content() : top.content;
  // Background refreshes: leave the card alone unless something on it changed
  // (redrawing it would reload images and reset open sections).
  if (keepScroll && top.painted === html && document.getElementById("sheetBody").childElementCount) return;
  top.painted = html;
  document.getElementById("sheetBody").innerHTML = html;
  card.scrollTop = keepScroll ? y : 0;
}
function sheetBack() {
  if (sheetStack.length > 1) history.back(); else closeSheet("sheet");
}
// Done with a step inside the sheet (e.g. a standby was chosen): go back a level.
function sheetDone() { if (sheetStack.length > 1) history.back(); else closeSheet("sheet"); }
window.addEventListener("popstate", e => {
  if (skipPop) { skipPop = false; return; }
  const open = [...document.querySelectorAll(".sheet.show")];
  if (open.length) {
    histDepth = Math.max(0, histDepth - 1);
    const top = open[open.length - 1];
    if (top.id === "sheet" && sheetStack.length > 1) { sheetStack.pop(); paintSheet(); return; }
    top.classList.remove("show");
    if (top.id === "sheet") sheetStack.length = 0;
    return;
  }
  if (document.getElementById("dialog").classList.contains("show")) closeDialog();
  goTab((e.state && e.state.tab) || "home", { fromPop: true });
});

// ─── Navigation + rendering ─────────────────────────────────────────────────
let tab = "home";
let renderQueued = false, renderDeferred = false;
const ui = { team: null, round: null, draftQuery: "", draftView: "riders", draftAll: false, poolQuery: "", openDetails: new Set(), adminRound: null };

// Text size (per device): scales the page content and sheets, not the bars.
function textZoom() { try { return localStorage.getItem("fsmx_zoom") || "1"; } catch (e) { return "1"; } }
function applyZoom() { const z = textZoom(); document.documentElement.style.setProperty("--zoom", z); document.documentElement.classList.toggle("big-text", Number(z) > 1); }
applyZoom();
function goTab(name, opts) {
  if (name === "admin" && !isAdmin()) name = "home";
  if (name === "admin" && (!engineStatus || Date.now() - (engineStatus.fetchedAt || 0) > 5 * 60000)) refreshEngineStatus();
  // A sheet is still unwinding its history entries — wait for that first.
  if (skipPop) { setTimeout(() => goTab(name, opts), 60); return; }
  if (!(opts && opts.fromPop) && name !== tab) { try { history.pushState({ tab: name }, ""); } catch (e) {} }
  // Remember where Race Day was opened from, so its Back goes there.
  if (name === "results" && tab !== "results") ui.rdFrom = tab;
  tab = name;
  document.querySelectorAll(".page").forEach(p => p.classList.toggle("active", p.id === `page-${name}`));
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  document.getElementById("adminBtn").classList.toggle("active", name === "admin");
  renderAll(true);
  window.scrollTo(0, 0);
}
function goToPage(id) { goTab({ standingsPage: "home", draftPage: "draft", swapPage: "team", resultsPage: "results", settingsPage: "admin" }[id] || id); }
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}
function isEditing() {
  const a = document.activeElement;
  return !!(a && a.closest && a.closest("main") && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
}
function renderAll(force) {
  renderHeader();
  maybeShowInOut();
  renderTabDots();
  if (typeof renderBell === "function") { renderAccountChip(); renderBell(); }
  if (!force && isEditing()) { renderDeferred = true; return; }
  const topSheet = sheetStack[sheetStack.length - 1];
  if (topSheet && typeof topSheet.content === "function" && document.getElementById("sheet").classList.contains("show")) paintSheet(true);
  const page = document.getElementById(`page-${tab}`);
  const fn = { home: renderHome, draft: renderDraft, team: renderMyTeam, results: renderResults, league: renderLeague, admin: renderAdmin }[tab];
  if (page && fn) {
    page.innerHTML = fn();
    page.querySelectorAll("details[data-key]").forEach(d => {
      if (ui.openDetails.has(d.dataset.key)) d.open = true;
      d.addEventListener("toggle", () => { d.open ? ui.openDetails.add(d.dataset.key) : ui.openDetails.delete(d.dataset.key); });
    });
    afterRender(tab, page);
  }
  // Race Day view: no tab bar.
  document.documentElement.classList.toggle("rd-mode", tab === "results" && !!(page && page.querySelector(".rd")));
  tickCountdowns();
}
document.addEventListener("focusout", () => setTimeout(() => { if (renderDeferred && !isEditing()) { renderDeferred = false; renderAll(); } }, 80));

function phaseNow() { return L.phase(state, Date.now()); }
// ─── Live points (worked out here, from the official timing feed) ──────────
// While a race is on and the app is open, poll the feed every 20 seconds.
let liveBoard = null, livePollAt = 0, livePolling = false;
function raceWindowRound() {
  const now = Date.now();
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  if (!(state.draftPicks || []).length) return null;
  return L.schedule(state).find(r => !scored.has(Number(r.round)) && now >= Number(r.startsAt) - 30 * 60000 && now <= Number(r.startsAt) + 6 * 3600000) || null;
}
async function pollLive() {
  const r = raceWindowRound();
  if (!r) { if (liveBoard) { liveBoard = null; scheduleRender(); } return; }
  if (livePolling || document.hidden || Date.now() - livePollAt < 20000) return;
  livePolling = true; livePollAt = Date.now();
  try {
    const raw = typeof window.fetchLiveFeed === "function" ? await window.fetchLiveFeed(15000) : await (await fetch(`${PUSH_API}/live?series=${encodeURIComponent(state.season.series)}`, { cache: "no-store" })).json();
    let board = L.liveBoard(state, r, L.parseLiveFeed(raw));
    if (board && board.tc) board = await tripleCrownBoard(board, r);
    const was = liveBoard ? JSON.stringify([liveBoard.session, liveBoard.positions]) : "";
    if (board) { if (was === JSON.stringify([board.session, board.positions]) && liveBoard) board.at = liveBoard.at; liveBoard = board; }
    else if (liveBoard && Date.now() - liveBoard.at > (liveBoard.tc ? 45 : 15) * 60000) liveBoard = null;
    if ((liveBoard ? JSON.stringify([liveBoard.session, liveBoard.positions]) : "") !== was) scheduleRender();
  } catch (e) { /* feed down. Try again next tick */ }
  livePolling = false;
}
// Triple Crown: the current race's running order + the finished races →
// the overall right now. Finished races come from the official line-up sheets
// (via the worker); races watched here are remembered as a backup.
const tcSeen = {};
let tcCache = { at: 0, date: "", races: {} };
async function tripleCrownBoard(board, r) {
  const n = board.tc;
  tcSeen[`${r.round}:${n}`] = board.positions;
  if (n > 1 && (Date.now() - tcCache.at > 60000 || tcCache.date !== r.date)) {
    try {
      const j = await (await fetch(`${PUSH_API}/tc?date=${encodeURIComponent(r.date || "")}`, { cache: "no-store" })).json();
      const races = {};
      Object.entries(j.races || {}).forEach(([k, byName]) => {
        const pos = {};
        Object.entries(byName).forEach(([nm, p]) => { const rd = L.resolveRider(state, nm); if (rd && !pos[rd.id]) pos[rd.id] = p; });
        races[k] = pos;
      });
      tcCache = { at: Date.now(), date: r.date, races };
    } catch (e) { /* keep what we have */ }
  }
  const races = [];
  for (let k = 1; k < n; k++) races.push((tcCache.date === r.date && tcCache.races[k]) || tcSeen[`${r.round}:${k}`] || {});
  races.push(board.positions);
  return Object.assign({}, board, { racePositions: board.positions, positions: L.tripleCrownOverall(races) });
}
function liveNow() {
  return liveBoard && liveBoard.positions ? liveBoard : null;
}
// Shrink a one-line label until it fits (never cut off); wrap if it still won't.
function fitLine(el, min) {
  if (!el) return;
  el.style.fontSize = ""; el.classList.remove("fit-wrap");
  let fs = parseFloat(getComputedStyle(el).fontSize) || 12;
  while (el.scrollWidth > el.clientWidth + 0.5 && fs > min) { fs -= 0.5; el.style.fontSize = fs + "px"; }
  if (el.scrollWidth > el.clientWidth + 0.5) el.classList.add("fit-wrap");
}
function renderHeader() {
  const ph = phaseNow();
  const lv = liveNow();
  let label = "Fantasy SMX";
  if (lv) label = `● Live · ${L.roundName(state, lv.round)}`;
  else if (ph.phase === "signup") label = `First race ${fmtShort(ph.firstRaceAt)}`;
  else if (ph.phase === "draft") label = "Draft is live";
  else if (ph.phase === "season") { const n = L.nextRound(state); label = n ? `Rd ${n.round}/${L.totalRounds(state)} · ${n.name}` : "Season"; }
  else if (ph.phase === "done") label = "Season complete";
  else if (ph.phase === "setup") label = "Off-season";
  const season = state.season || {};
  const short = { sx: "Supercross", mx: "Motocross", smx: "SMX Playoffs" }[season.series];
  document.getElementById("brandTitle").textContent = short || "Fantasy SMX";
  const sl = document.getElementById("seasonLabel");
  sl.textContent = synced || state.teams.length ? (short && season.year ? `${season.year} · ${label}` : label) : "Connecting…";
  fitLine(sl, 8.5);
  const dot = document.getElementById("connDot");
  dot.className = `conn ${synced && !offline ? "live" : offline && synced ? "offline" : ""}`;
  dot.title = synced && !offline ? "Live, updates instantly" : "Offline. Showing the last copy";
  document.getElementById("adminBtn").classList.toggle("hidden", !isAdmin());
}
function isMe(id) { const a = typeof myAccount === "function" ? myAccount() : null; return !!a && a.teamId != null && Number(a.teamId) === Number(id); }
function myTeams() { return (typeof myTeamIds === "function" ? myTeamIds() : []).filter(id => teamById(id)); }
function onClockMine() {
  const ds = L.draftStatus(state);
  return ds.open && ds.next && myTeams().includes(ds.next.teamId) ? ds.next : null;
}
function riderOutTodos() {
  const acct = typeof myAccount === "function" ? myAccount() : null;
  if (!acct) return [];
  return FSMXCore.todosForAccount(Object.assign({}, state, { accounts: accountsMap() }), acct.id).filter(t => t.kind === "rider-out");
}
// The Draft tab is only around while there's a draft to get ready for or run.
function draftTabShown() { return state.teams.length > 0 && !L.draftStatus(state).complete; }
function raceDayOn() { return typeof window.raceDayActive === "function" && (ui.rdForce || (window.raceDayActive() && !ui.rdOff)); }
function renderTabDots() {
  const rt = document.querySelector('.tab[data-tab="results"]');
  const live = typeof window.raceDayActive === "function" && window.raceDayActive();
  rt.querySelector("span").textContent = live ? "Race Day" : "Results";
  rt.classList.toggle("raceday", live);
  const dt = document.querySelector('.tab[data-tab="draft"]');
  dt.classList.toggle("hidden", !draftTabShown());
  if (!draftTabShown() && tab === "draft") setTimeout(() => goTab("home"), 0);
  dt.classList.toggle("alert", !!onClockMine());
  document.querySelector('.tab[data-tab="team"]').classList.toggle("alert", riderOutTodos().length > 0);
}

// ═══ HOME ═══════════════════════════════════════════════════════════════════
// Page wallpapers: Home = the track, My team = black & white, Results = action.
// One is picked per page each time the app opens (never the same as last visit).
// To add photos: drop img/<page>/<n>.jpg in and add a line here (with the crop
// focus "x y", where the interesting part of the picture is).
const PICS = {
  home: ["center 30%", "center 35%", "center 40%", "center 40%", "center 45%", "center 40%", "center 50%"],
  team: ["center 55%", "35% 15%", "center 50%", "center 25%", "center 40%", "center 50%", "30% 0%", "center 60%", "center 68%", "center 45%"],
  results: ["center 35%", "center 0%", "center 0%", "center 20%", "center 15%", "center 20%", "70% 8%", "center 35%", "center 0%"]
};
const PICKED = {};
function pagePic(kind) {
  if (PICKED[kind]) return PICKED[kind];
  const list = PICS[kind], key = `fsmx_pic_${kind}`;
  let last = 0; try { last = Number(localStorage.getItem(key) || 0); } catch (e) {}
  let n = 1 + Math.floor(Math.random() * list.length);
  if (n === last && list.length > 1) n = n % list.length + 1;
  try { localStorage.setItem(key, String(n)); } catch (e) {}
  return (PICKED[kind] = { url: `img/${kind}/${n}.jpg`, pos: list[n - 1] });
}
function picStyle(kind) { const p = pagePic(kind); return `--hero:url(${p.url});--pos:${p.pos}`; }
function pageBanner(kind, title) { return `<div class="page-banner" style="${picStyle(kind)}"><div class="page-title">${title}</div></div>`; }
function withPhoto(html) { return html.replace('<div class="hero', `<div style="${picStyle("home")}" class="photo hero`); }
function renderHome() {
  if (!synced && !state.teams.length) return `<div class="card empty"><div class="gate-spinner"></div>Loading the league…</div>`;
  const ph = phaseNow();
  const out = [withPhoto(heroHtml(ph))];
  if (L.schedule(state).length && typeof window.raceDayActive === "function") {
    const live = window.raceDayActive(), nr = L.nextRound(state);
    out.push(`<button class="rd-homelink${live ? " live" : ""}" data-act="rdGo"><span>${live ? `<i class="pulse-dot"></i>` : "🏁"} Race Day</span><small>${nr ? `Rd ${nr.round} · ${esc(nr.name)}` : ""}</small><b>›</b></button>`);
  }
  const outs = riderOutTodos();
  if (outs.length) out.push(subAlertCard(outs));
  const lv = liveNow();
  if (lv) out.push(liveCard(lv));
  else if (L.scoredRounds(state).length) out.push(myTilesCard());
  if (ph.phase === "draft") out.push(draftPulseCard(ph));
  if ((ph.phase === "signup" || ph.phase === "setup") && !(state.draftPicks || []).length && !L.draftStatus(state).open) out.push(`<div class="card share-card"><div class="grow"><div class="card-title" style="font-size:18px">Invite anyone!</div></div><button class="btn primary" data-act="share">Share app link</button></div>`);
  if (!lv && state.teams.length) out.push(standingsCard());
  if (L.scoredRounds(state).length) out.push(lastRaceCard());
  if ((state.feed || []).length) out.push(feedCard(5));
  if (ph.phase === "signup" || ph.phase === "setup") out.push(whosInCard(ph));
  return out.join("");
}

function heroHtml(ph) {
  const title = L.seasonTitle(state);
  const now = Date.now();
  if (ph.phase === "setup") {
    return `<div class="hero"><div class="eyebrow">Off-season</div><div class="hero-title">Next season</div>
      <div class="hero-sub">Waiting on the official schedule.</div></div>`;
  }
  if (ph.phase === "signup") {
    const first = L.schedule(state)[0];
    const gate = ph.firstRaceAt;
    const champ = lastChampion();
    return `<div class="hero"><div class="eyebrow">${gate > now ? "Gate drop in" : "Racing has started"}</div>
      <div class="hero-title">${esc(first ? first.name : title)}</div>
      <div class="hero-sub">${esc(title)} · round 1 of ${L.totalRounds(state)} · ${esc(fmtWhen(gate))}</div>
      ${gate > now ? cdBoxes(gate) : ""}
      <div class="hero-row">${first ? formatChip(first.round) + mapChip(first) : ""}${champ ? `<span class="chip gold">🏆 Last: ${esc(champ)}</span>` : ""}</div>${first ? weatherLine(first) : ""}</div>`;
  }
  if (ph.phase === "draft") {
    const ds = ph.draft, next = ds.next;
    const mine = onClockMine();
    if (mine) {
      const own = myAccount() && Number(myAccount().teamId) === next.teamId;
      return `<div class="hero"><div class="eyebrow"><span class="pulse-dot"></span> ${own ? "You're on the clock" : `${esc(L.teamName(state, next.teamId))} is on the clock`}</div>
        <div class="hero-title">${esc(L.pickLabel(next))}</div>
        <div class="hero-sub">${next.round === 3 ? "Reverse Pick. Worst finish scores most." : `${ds.made} of ${ds.total} picks made`}</div>
        <div class="hero-row"><button class="btn primary" data-act="go" data-tab="draft">Make your pick →</button></div></div>`;
    }
    const myNext = myNextPickIn(ds);
    return `<div class="hero"><div class="eyebrow"><span class="pulse-dot"></span> Draft live</div>
      <div class="hero-title">${teamLink(next.teamId)} is picking</div>
      <div class="hero-sub">${esc(L.pickLabel(next))} · ${ds.made} of ${ds.total} picks made${ph.turnSince ? ` · up for ${esc(timeAgo(ph.turnSince).replace(/ ago$/, ""))}` : ""}</div>
      <div class="hero-row">${myNext != null ? `<span class="chip accent">You're up in ${myNext} pick${myNext === 1 ? "" : "s"}</span>` : ""}<button class="btn sm" data-act="go" data-tab="draft">Draft board</button></div></div>`;
  }
  if (ph.phase === "season") {
    const lv = liveNow();
    if (lv) {
      const ls = L.liveScores(state, liveNow());
      const mine = myTeams().map(id => ls.rows.findIndex(r => r.teamId === id)).filter(i => i >= 0);
      return `<div class="hero live"><div class="eyebrow"><span class="pulse-dot"></span> Live · ${esc(L.roundName(state, lv.round))}</div>
        <div class="hero-title">${esc(lv.session || "Main event")}</div>
        <div class="hero-sub">${lv.tc ? `Triple Crown · race ${lv.tc} of 3 · points from the overall so far` : "Points if they finished right now"}${lv.lapsLeft != null && lv.lapsLeft >= 0 ? ` · ${lv.lapsLeft} lap${lv.lapsLeft === 1 ? "" : "s"} to go` : ""} · updated ${esc(timeAgo(lv.at))}</div>
        <div class="hero-row">${mine.map(i => `<span class="chip accent">${esc(ls.rows[i].name)}: ${ls.rows[i].pts} pts · ${ordinal(i + 1)}</span>`).join("")}${ls.wildcard ? `<span class="chip gold">Wildcard P${ls.wildcard}</span>` : ""}</div></div>`;
    }
    const next = L.nextRound(state);
    if (next) {
      const wc = L.announcedWildcard(state, next.round);
      const started = Number(next.startsAt) <= now;
      return `<div class="hero"><div class="eyebrow">Round ${next.round} of ${L.totalRounds(state)} · ${started ? "Racing today" : "Next race"}</div>
        <div class="hero-title">${esc(next.name)}</div>
        <div class="hero-sub">${esc([next.venue, next.city].filter((x, i, a) => x && a.indexOf(x) === i).join(" · "))}${next.venue || next.city ? " · " : ""}${esc(fmtWhen(next.startsAt))}</div>
        ${started ? "" : cdBoxes(Number(next.startsAt))}
        <div class="hero-row">${formatChip(next.round)}${wc ? `<span class="chip gold">Wildcard: P${wc} pays +${L.settings(state).wildcardBonus}</span>` : `<span class="chip">Wildcard ${esc(wildcardPending(next.round))}</span>`}<span class="chip">Holeshot +${L.settings(state).holeshotBonus}${L.isTripleCrown(state, next.round) ? " each race" : ""}</span>${mapChip(next)}</div>${weatherLine(next)}</div>`;
    }
  }
  // done (or every round scored)
  const top = L.standings(state)[0];
  return `<div class="hero gold"><div class="eyebrow">🏆 Season complete</div>
    <div class="hero-title">${top ? `${esc(top.name)} wins ${esc(title)}` : esc(title)}</div>
    ${top ? `<div class="hero-sub">${top.total} points</div>` : ""}</div>`;
}
// Only says something on Triple Crown nights (3 races).
function formatChip(round) {
  const s = (state.season || {}).series;
  return s === "sx" && L.isTripleCrown(state, round) ? `<span class="chip accent">👑 Triple Crown · 3 races</span>` : "";
}

// ─── Race-day weather (at gate drop, from the venue's forecast) ─────────────
// Open-Meteo (16 days) with the National Weather Service as backup (~6 days).
// Asked from each phone and cached, so nothing runs on our server.
const ROOF_FIXED = /alamodome|ford field|dome at america|allegiant|u\.?s\.? bank stadium|superdome|jma wireless dome|carrier dome/i;
const ROOF_RETRACT = /at&t stadium|state farm stadium|lucas oil|nrg stadium|mercedes-benz stadium|rogers centre|daikin park|minute maid/i;
const US_STATES = { AL: "Alabama", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" };
const wxPending = new Set();
function wxEmoji(code, text) {
  if (text) { const t = text.toLowerCase(); return /thunder/.test(t) ? "⛈️" : /snow|sleet|flurr/.test(t) ? "🌨️" : /rain|shower|drizzle/.test(t) ? "🌧️" : /fog/.test(t) ? "🌫️" : /partly|mostly sunny|mostly clear/.test(t) ? "🌤️" : /cloudy|overcast/.test(t) ? "☁️" : "☀️"; }
  return code >= 95 ? "⛈️" : (code >= 71 && code <= 77) || code === 85 || code === 86 ? "🌨️" : code >= 51 ? "🌧️" : code >= 45 ? "🌫️" : code === 3 ? "☁️" : code >= 1 ? "🌤️" : "☀️";
}
function weatherLine(r) {
  if (!r || !r.startsAt) return "";
  const venue = r.venue || "";
  if (ROOF_FIXED.test(venue)) return `<div class="wx">🏟️ Indoors under a roof. Weather won't matter.</div>`;
  const until = Number(r.startsAt) - Date.now();
  if (until > 7 * 86400000 || until < -6 * 3600000) return "";
  const key = `fsmx_wx_${(state.season || {}).key}_${r.round}`;
  let c = null;
  try { c = JSON.parse(localStorage.getItem(key) || "null"); } catch (e) {}
  if (!c || Date.now() - c.at > 90 * 60000) loadWeather(r, key);
  if (!c || !c.w) return "";
  const w = c.w;
  return `<div class="wx">${w.icon} <b>${w.temp}°F</b>${w.rain != null ? ` · ${w.rain}% rain` : ""}${w.wind ? ` · wind ${esc(w.wind)}` : ""}${w.text ? ` · ${esc(w.text)}` : ""} <span class="muted">at gate drop${ROOF_RETRACT.test(venue) ? " · roof can close" : ""}</span></div>`;
}
async function loadWeather(r, key) {
  if (wxPending.has(key)) return;
  wxPending.add(key);
  try {
    const geoKey = `fsmx_geo_${r.city}_${r.state || ""}`;
    let geo = null;
    try { geo = JSON.parse(localStorage.getItem(geoKey) || "null"); } catch (e) {}
    if (!geo) {
      const j = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(r.city || r.name)}&count=10&countryCode=US`)).json();
      const list = j.results || [];
      const want = US_STATES[String(r.state || "").toUpperCase()];
      const hit = (want && list.find(x => x.admin1 === want)) || list[0];
      if (!hit) throw new Error("no place");
      geo = { lat: hit.latitude, lon: hit.longitude };
      try { localStorage.setItem(geoKey, JSON.stringify(geo)); } catch (e) {}
    }
    const at = Number(r.startsAt);
    let w = null;
    try {
      const j = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&timeformat=unixtime&forecast_days=16`)).json();
      const h = j.hourly;
      if (h && h.time) {
        const i = h.time.reduce((b, t, k) => Math.abs(t * 1000 - at) < Math.abs(h.time[b] * 1000 - at) ? k : b, 0);
        if (Math.abs(h.time[i] * 1000 - at) < 2 * 3600000) w = { temp: Math.round(h.temperature_2m[i]), rain: h.precipitation_probability[i], wind: `${Math.round(h.wind_speed_10m[i])} mph`, icon: wxEmoji(h.weather_code[i]) };
      }
    } catch (e) { /* try the Weather Service */ }
    if (!w) {
      const pt = await (await fetch(`https://api.weather.gov/points/${geo.lat.toFixed(4)},${geo.lon.toFixed(4)}`)).json();
      const per = (((await (await fetch(pt.properties.forecastHourly)).json()).properties) || {}).periods || [];
      const p = per.find(x => Date.parse(x.startTime) <= at && Date.parse(x.endTime) > at);
      if (p) w = { temp: p.temperature, rain: p.probabilityOfPrecipitation ? p.probabilityOfPrecipitation.value || 0 : null, wind: p.windSpeed, text: p.shortForecast, icon: wxEmoji(0, p.shortForecast) };
    }
    if (w) { try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), w })); } catch (e) {} scheduleRender(); }
  } catch (e) { /* no weather today */ }
  setTimeout(() => wxPending.delete(key), 10 * 60000);
}
// ─── Track map (Supercross overview picture / outdoor track drawing) ────────
// The worker finds it; each phone keeps the answer a day (6h if not posted yet).
const tmPending = new Set();
function trackMapUrl(r) {
  const s = state.season || {};
  if (!r || !["sx", "mx"].includes(s.series) || !s.year) return "";
  const key = `fsmx_tm_${s.key}_${r.round}`;
  let c = null;
  try { c = JSON.parse(localStorage.getItem(key) || "null"); } catch (e) {}
  if ((!c || Date.now() - c.at > (c.url ? 24 : 6) * 3600000) && !tmPending.has(key)) {
    tmPending.add(key);
    fetch(`${PUSH_API}/trackmap?series=${s.series}&year=${s.year}&round=${r.round}`).then(x => x.json()).then(j => {
      const had = c && c.url;
      try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), url: j.url || "" })); } catch (e) {}
      if ((j.url || "") !== (had || "")) scheduleRender();
    }).catch(() => {}).finally(() => setTimeout(() => tmPending.delete(key), 600000));
  }
  return c ? c.url : "";
}
function mapChip(r) {
  return trackMapUrl(r) ? `<button class="chip" data-act="trackmap" data-round="${r.round}">🗺️ Track map</button>` : "";
}
function lastChampion() {
  const h = (state.seasonHistory || []).slice(-1)[0];
  if (!h || !h.teams || !h.teams.length) return "";
  const best = h.teams.slice().sort((a, b) => b.totalPoints - a.totalPoints)[0];
  return best ? best.name : "";
}
function myNextPickIn(ds) {
  const mine = myTeams();
  if (!mine.length || !ds.next) return null;
  const picks = state.draftPicks;
  const seq = L.draftSequence(state);
  const idx = seq.findIndex(s => mine.includes(s.teamId) && s.index >= ds.next.index && !picks.some(p => Number(p.teamId) === s.teamId && Number(p.round) === s.round));
  return idx < 0 ? null : seq[idx].index - ds.next.index;
}

function liveCard(lv) {
  const ls = L.liveScores(state, liveNow());
  if (!ls) return "";
  const mine = new Set(myTeams());
  return `<div class="card flush board"><div class="card-head"><div class="card-title">Live points</div><span class="pill red">● ${esc(L.roundName(state, lv.round))}</span></div>
    ${ls.rows.map((r, i) => `<div class="row tap ${isMe(r.teamId) ? "me" : ""}" data-act="team" data-team="${r.teamId}">
      <span class="rank ${i < 3 ? "r" + (i + 1) : ""}">${i + 1}</span>${avatar(r.teamId)}
      <div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div>
      <div class="row-sub clamp2">${liveLine(r.lines)}</div></div>
      <div class="row-end"><div class="num">${r.pts}</div></div></div>`).join("")}</div>`;
}
// Tappable names: teams open the team, riders open their card.
function teamLink(id, txt) { return `<a href="#" class="nm-link" data-act="team" data-team="${id}">${esc(txt == null ? L.teamName(state, id) : txt)}</a>`; }
function riderLink(id, txt) { return `<a href="#" class="nm-link" data-act="rider" data-rider="${id}">${esc(txt == null ? L.riderName(state, id) : txt)}</a>`; }
// Draft spot as round.pick ("1.02"); the Reverse Pick is round 3.
function draftSpot(teamId, round) {
  const inRound = (state.draftPicks || []).filter(p => Number(p.round) === Number(round)).sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
  const k = inRound.findIndex(p => Number(p.teamId) === Number(teamId));
  return k < 0 ? "" : `${Number(round)}.${String(k + 1).padStart(2, "0")}`;
}
// liveLine returns HTML (rider names are links).
function liveLine(lines) {
  if (!lines) return "";
  const parts = lines.slots.map(s => `${riderLink(s.riderId, shortName(L.riderName(state, s.riderId)))} ${s.finish ? "P" + s.finish : "—"}${s.wc ? " (WC)" : ""}`);
  if (lines.reverse) parts.push(`💣 ${riderLink(lines.reverse.riderId, shortName(L.riderName(state, lines.reverse.riderId)))} ${lines.reverse.finish ? "P" + lines.reverse.finish : "—"}`);
  return parts.join(" · ");
}
// Last name only ("Tomac"), unless two riders share it ("H. Lawrence" / "J. Lawrence").
function shortName(n) {
  const p = String(n).trim().split(/\s+/);
  if (p.length < 2) return n;
  const last = p.slice(1).join(" ");
  const clash = (state.riders || []).some(r => r.name !== n && String(r.name).trim().split(/\s+/).slice(1).join(" ").toLowerCase() === last.toLowerCase());
  return clash ? `${p[0][0]}. ${last}` : last;
}

function draftPulseCard(ph) {
  const ds = ph.draft;
  const seq = L.draftSequence(state);
  const upcoming = seq.filter(s => s.index >= ds.next.index).slice(0, 6);
  const recent = state.draftPicks.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 3);
  const mine = new Set(myTeams());
  return `<div class="card"><div class="card-head"><div class="card-title">Up next</div><button class="card-link" data-act="go" data-tab="draft">Board →</button></div>
    <div class="order-strip">${upcoming.map((s, i) => `<div class="order-chip ${i === 0 ? "now" : ""} ${isMe(s.teamId) ? "mine" : ""}">${avatar(s.teamId, null, "sm")}<b>${teamLink(s.teamId)}</b>${s.round === 3 ? "Rev " + s.pickInRound : s.round + "." + String(s.pickInRound).padStart(2, "0")}</div>`).join("")}</div>
    ${recent.length ? `<div class="divider" style="margin:10px 0"></div>${recent.map(p => `<div class="row-sub wrap" style="padding:3px 0"><b style="color:var(--soft)">${teamLink(p.teamId)}</b> took ${riderLink(p.riderId)}${p.round === 3 ? " (Reverse)" : ""} · ${esc(timeAgo(p.at || Date.now()))}</div>`).join("")}` : ""}</div>`;
}

// When a not-yet-drawn wildcard will show up.
function wildcardPending(round) {
  if (Number(round) === 1) return "drawn when the draft is done";
  return `drawn when ${L.roundName(state, Number(round) - 1)} is scored`;
}
// Last scored race at a glance: wildcard (and reshuffle), who hit it, holeshot, top team.
function lastRaceCard() {
  const rr = L.scoredRounds(state).slice(-1)[0];
  if (!rr) return "";
  const s = L.settings(state);
  const wcs = L.wildcardPositions(rr);
  const sc = L.scoreRound(state, rr);
  const hit = state.teams.filter(t => (sc.teamFlags[t.id] || {}).wc).map(t => t.name);
  const hitIds = state.teams.filter(t => (sc.teamFlags[t.id] || {}).wc).map(t => t.id);
  const top = state.teams.map(t => ({ id: t.id, name: t.name, pts: sc.teamPoints[t.id] || 0 })).sort((a, b) => b.pts - a.pts)[0];
  const hs = L.holeshotIds(rr).map(id => riderLink(id, shortName(L.riderName(state, id))));
  return `<div class="card tap" data-act="lastrace" data-round="${rr.round}"><div class="card-head"><div class="card-title">Last race</div><span class="card-link">${esc(L.roundName(state, rr.round))} →</span></div>
    <div class="last-race">
      <div class="lr-row"><span class="lr-k">Wildcard</span><div class="grow"><b>P${wcs[wcs.length - 1] || "–"}</b><span class="lr-s">${wcs.length > 1 ? `Drew P${wcs[0]}, nobody had it. Reshuffled. ` : ""}${hit.length ? `${hitIds.map(id => teamLink(id)).join(" & ")} +${s.wildcardBonus}` : "Nobody hit it"}</span></div></div>
      <div class="lr-row"><span class="lr-k">Holeshot</span><div class="grow"><b>${hs.join(" / ") || "–"}</b></div></div>
      <div class="lr-row"><span class="lr-k">🏆 Top team</span><div class="grow"><b>${top ? teamLink(top.id, top.name) : "–"}</b><span class="lr-s">${top ? top.pts + " pts" : ""}</span></div></div>
    </div></div>`;
}
function standingsCard() {
  const rows = L.standings(state);
  const last = L.scoredRounds(state).slice(-1)[0];
  const mine = new Set(myTeams());
  const acct = myAccount();
  const needSub = new Set(riderOutTodos().map(t => t.teamId));
  const riders = id => {
    const parts = L.teamSlots(state, id).map(sl => riderLink(sl.riderId, shortName(L.riderName(state, sl.riderId))));
    const rv = L.reversePick(state, id);
    if (rv) parts.push(`💣 ${riderLink(rv.riderId, shortName(L.riderName(state, rv.riderId)))}`);
    return parts.join(" · ");
  };
  return `<div class="card flush board"><div class="card-head"><div class="card-title">Standings</div><span class="muted small">${last ? `after ${esc(L.roundName(state, last.round))}` : ""}</span></div>
    ${rows.map(r => `<div class="row tap ${isMe(r.teamId) ? "me" : ""}" data-act="team" data-team="${r.teamId}">
      <span class="rank ${last && r.rank === 1 ? "r1" : ""}">${last ? r.rank : "–"}</span>
      <div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span>${teamLabel(r.teamId) ? `<span class="tlabel">${esc(teamLabel(r.teamId))}</span>` : ""}${needSub.has(r.teamId) ? `<span class="pill red">🤕 needs a sub</span>` : ""}${r.move ? `<span class="move ${r.move > 0 ? "up" : "down"}">${r.move > 0 ? "▲" : "▼"}${Math.abs(r.move)}</span>` : ""}</div>
      <div class="row-sub clamp2">${last ? `+${r.last} last round · ` : ""}${riders(r.teamId)}</div></div>
      <div class="row-end"><div class="num">${r.total}</div></div></div>`).join("")}</div>`;
}
// Home, top: a rider of yours (or your kid's) missed the race → one tap to fix.
function subAlertCard(outs) {
  return `<div class="card sub-alert">${outs.map(o => `<div class="needs-row">
      <span class="needs-icon">🤕</span>
      <div class="grow"><b>${riderLink(o.riderId)}</b> missed ${esc(L.roundName(state, o.round))}${o.kid ? ` <span class="muted">(${esc(o.teamName)})</span>` : ""}
        <div class="row-sub wrap">Pick a sub so ${o.kid ? esc(o.teamName) + " still scores" : "you still score"}.</div></div>
      <button class="btn primary" data-act="standby" data-team="${o.teamId}" data-rider="${o.riderId}">Pick a sub</button></div>`).join("")}</div>`;
}

// "In" = signed in on the app and said "I'm in" for this season (Jaren's always in).
function inTeams() { return state.teams.filter(t => L.isIn(state, t.id)); }
function whosInCard(ph) {
  const st = Object.assign({}, state, { accounts: accountsMap() });
  const ins = inTeams(), waiting = state.teams.filter(t => !L.isIn(state, t.id));
  const out = (state.sittingOut || []);
  const mine = waiting.concat(out).filter(t => myTeamIds().includes(t.id));
  const why = t => FSMXCore.managersOfTeam(st, t.id).length ? "hasn't answered" : "not signed in";
  return `<details class="admin" data-key="whosin"><summary>Who's in <span class="muted small sum-note">${ins.length} in${waiting.length ? ` · ${waiting.length} waiting` : ""}</span></summary><div class="body">
    <div class="chips">${ins.map(t => `<button class="chip in" data-act="team" data-team="${t.id}">✓ ${esc(t.name)}</button>`).join("") || `<span class="muted small">Nobody yet.</span>`}</div>
    ${waiting.length ? `<div class="sub-head">Waiting on</div><div class="wait-list">${waiting.map(t => `<div class="wait-row"><b>${esc(t.name)}</b><span class="muted small">${why(t)}</span></div>`).join("")}</div>` : ""}
    ${out.length ? `<div class="sub-head">Sitting out</div><div class="row-sub wrap">${out.map(t => esc(t.name)).join(", ")}</div>` : ""}
    <div class="hero-row">${ph.joinOpen ? mine.map(t => `<button class="btn sm primary" data-act="backin" data-team="${t.id}">${isMe(t.id) ? "I'm in" : `${esc(t.name)}'s in`}</button>`).join("") : ""}</div></div></details>`;
}

// Your numbers at a glance (once races are scored).
function myTilesCard() {
  const acct = myAccount();
  const id = acct && Number(acct.teamId);
  const last = L.scoredRounds(state).slice(-1)[0];
  if (!id || !teamById(id) || !last) return "";
  const row = L.standings(state).find(r => r.teamId === id);
  const tp = last.teamPoints || {};
  const pts = Number(tp[id] || 0);
  const raceRank = 1 + state.teams.filter(t => Number(tp[t.id] || 0) > pts).length;
  return `<div class="tiles">
    <div class="tile"><span>Last race</span><b>${pts}</b></div>
    <div class="tile"><span>Race rank</span><b>#${raceRank}</b></div>
    <div class="tile"><span>Season pts</span><b>${row ? row.total : 0}</b></div>
    <div class="tile"><span>Season rank</span><b>#${row ? row.rank : "–"}</b></div></div>`;
}

function feedCard(limit) {
  const items = (state.feed || []).slice().sort((a, b) => b.at - a.at);
  const shown = limit ? items.slice(0, limit) : items;
  return `<div class="card flush"><div class="card-head"><div class="card-title">League activity</div>${limit && items.length > limit ? `<button class="card-link" data-act="feed">See all</button>` : ""}</div>
    ${shown.length ? shown.map(feedItem).join("") : `<div class="empty small">Draft picks, results and wildcard draws show up here as they happen.</div>`}</div>`;
}
// Team and rider names inside free text → links.
function linkNames(text) {
  const names = [];
  state.teams.forEach(t => t.name && names.push({ n: t.name, h: teamLink(t.id, t.name) }));
  (state.riders || []).forEach(r => r.name && names.push({ n: r.name, h: riderLink(Number(r.id), r.name) }));
  if (!names.length) return esc(text);
  names.sort((a, b) => b.n.length - a.n.length);
  const map = new Map(names.map(x => [esc(x.n), x.h]));
  const rx = new RegExp(`(^|[^\\w])(${[...map.keys()].map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w])`, "g");
  return esc(text).replace(rx, (m, pre, nm) => pre + map.get(nm));
}
function feedItem(f) {
  return `<div class="feed-item"><div class="feed-icon">${FEED_ICONS.has(f.icon) ? esc(f.icon) : ""}</div><div><div class="feed-text">${linkNames(f.text)}</div><div class="feed-time">${esc(timeAgo(f.at))}</div></div></div>`;
}

// A team's riders: drafted slots with standby chains, plus the Reverse Pick.
function teamCard(teamId, opts) {
  opts = opts || {};
  const t = teamById(teamId);
  if (!t) return "";
  const table = L.standings(state);
  const row = table.find(r => r.teamId === teamId);
  const scored = L.scoredRounds(state);
  const last = scored[scored.length - 1];
  const mine = myTeams().includes(teamId);
  const own = myAccount() && Number(myAccount().teamId) === teamId;
  const slots = L.teamSlots(state, teamId);
  const rev = L.reversePick(state, teamId);
  const outs = riderOutTodos().filter(x => x.teamId === teamId);
  const fin = id => last ? Number((last.positions || {})[id] || 0) : 0;
  const managers = FSMXCore.managersOfTeam({ accounts: accountsMap() }, teamId).map(a => a.name);
  const draftedLine = round => { const d = draftSpot(teamId, round); return d ? `<div class="drafted">${d}</div>` : ""; };
  const slotHtml = slots.map(s => {
    const subs = s.chain.slice(1);
    const tail = s.chain[s.chain.length - 1];
    const f = fin(s.riderId);
    return `<div class="slot"><span class="slot-tag">R${s.round}</span>${riderPic(s.riderId)}
      <div class="row-main tap" data-act="rider" data-rider="${s.riderId}"><div class="row-title"><span class="t">${esc(L.riderName(state, s.riderId))}</span></div>${draftedLine(s.round)}
      ${subs.length ? `<div class="chain">${subs.map(id => `↳ <b>${riderLink(id)}</b>${!L.standbyUsed(state, teamId, id) && isAdmin() && !opts.readonly ? ` <a href="#" data-act="unsub" data-team="${teamId}" data-rider="${id}" title="Remove sub (admin)">✕</a>` : " 🔒"}`).join(" ")}</div>` : ""}</div>
      ${last ? `<span class="fin">${f ? "P" + f : `<span class="muted">—</span>`}</span>` : ""}
      ${mine && !opts.readonly ? `<button class="btn sm" data-act="standby" data-team="${teamId}" data-rider="${tail}">${subs.length ? "+ Sub" : "Sub"}</button>` : ""}</div>`;
  }).join("");
  const revHtml = rev ? `<div class="slot"><span class="slot-tag rev" title="Reverse Pick">💣</span>${riderPic(rev.riderId)}
      <div class="row-main tap" data-act="rider" data-rider="${rev.riderId}"><div class="row-title"><span class="t">${esc(L.riderName(state, rev.riderId))}</span></div><div class="chain">Reverse Pick</div>${draftedLine(3)}</div>
      ${last ? `<span class="fin">${fin(rev.riderId) ? "P" + fin(rev.riderId) : `<span class="muted">—</span>`}</span>` : ""}</div>` : "";
  return `<div class="card"><div class="card-head">
      <div class="inline" style="gap:10px">${opts.inSheet ? "" : avatar(teamId, null, "lg")}<div>${opts.inSheet ? "" : `<div class="card-title" style="font-size:22px">${esc(t.name)}</div>${t.label && !t.wall ? `<div class="team-label-sm">${esc(t.label)}</div>` : ""}`}
      <div class="row-sub${opts.inSheet ? " wrap" : ""}" ${opts.inSheet ? 'style="font-size:14px"' : ""}>${own ? "Your team" : mine ? "You run this team" : managers.length ? `Run by ${esc(managers.join(" & "))}` : "&nbsp;"}</div></div></div>
      ${row && scored.length ? `<div class="row-end"><div class="num">${row.total}</div><div class="delta">${ordinal(row.rank)} place</div></div>` : ""}</div>
    ${slotHtml || `<div class="muted small">No riders yet.</div>`}${revHtml}
    ${opts.compact ? `<div class="hero-row" style="margin-top:10px"><button class="btn sm" data-act="team" data-team="${teamId}">Round by round →</button></div>` : ""}
</div>`;
}

// ═══ DRAFT ══════════════════════════════════════════════════════════════════
function renderDraft() {
  const ph = phaseNow();
  const ds = ph.draft;
  const out = [`<div class="page-title">Draft</div>`];
  if (ph.phase === "setup" || ph.phase === "signup" || (!ds.open && !ds.started && !ds.complete)) {
    out.push(`<div class="hero"><div class="eyebrow">Draft</div>
      <div class="hero-title">Not started yet</div></div>`);
    out.push(rulesCard());
    out.push(poolCard());
    return out.join("");
  }
  if (ds.open && ds.next) {
    const mine = onClockMine();
    out.push(`<div class="card" style="border-top:3px solid var(--accent)"><div class="card-head"><div class="inline">${avatar(ds.next.teamId, null, "lg")}<div>
      <div class="eyebrow">${mine ? "Your pick" : "On the clock"}</div><div class="card-title" style="font-size:22px">${teamLink(ds.next.teamId)}</div></div></div>
      <div class="row-end"><div class="num sm">${esc(L.pickLabel(ds.next))}</div></div></div>
      ${orderStrip(ds)}</div>`);
    out.push(`<div class="seg"><button class="${ui.draftView === "riders" ? "on" : ""}" data-act="dview" data-v="riders">${mine ? "Make your pick" : "Riders"}</button><button class="${ui.draftView === "board" ? "on" : ""}" data-act="dview" data-v="board">Board · ${ds.made}/${ds.total}</button></div>`);
    out.push(ui.draftView === "board" ? boardCard(ds) : pickList(ds, mine));
    return out.join("");
  }
  if (ds.complete) out.push(`<div class="hero good"><div class="eyebrow">✅ Draft complete</div><div class="hero-title">Every pick is in</div></div>`);
  out.push(boardCard(ds));
  return out.join("");
}
function orderStrip(ds) {
  const seq = L.draftSequence(state).filter(s => s.round === ds.next.round);
  const picks = state.draftPicks;
  const mine = new Set(myTeams());
  return `<div class="order-strip" id="orderStrip">${seq.map(s => {
    const done = picks.some(p => Number(p.teamId) === s.teamId && Number(p.round) === s.round);
    return `<div class="order-chip ${s.index === ds.next.index ? "now" : ""} ${done ? "done" : ""} ${isMe(s.teamId) ? "mine" : ""}">${avatar(s.teamId, null, "sm")}<b>${teamLink(s.teamId)}</b>${s.round === 3 ? "Rev" : "Rd " + s.round} · ${s.pickInRound}</div>`;
  }).join("")}</div>`;
}
function availText(rid) {
  const a = L.riderAvailability(state, rid);
  const bits = [];
  if (a.r1Teams.length) bits.push(`R1 ${a.r1Teams.map(id => teamLink(id)).join(" & ")}`);
  if (a.r2Teams.length) bits.push(`R2 ${a.r2Teams.map(id => teamLink(id)).join(" & ")}`);
  if (a.reverseTeams.length) bits.push(`Reverse: ${a.reverseTeams.map(id => teamLink(id)).join(" & ")}`);
  return bits.join(" · ");
}
// "Jan 9 Anaheim" / "1/9 Anaheim" / "2027-01-09 Anaheim" → a season plan.
function parseHandSchedule(text, series, year) {
  const MON = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  const rounds = [];
  String(text || "").split(/\n+/).map(l => l.trim()).filter(Boolean).forEach(line => {
    let m, mo, d, y = year, rest;
    if ((m = line.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(.+)$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; rest = m[4]; }
    else if ((m = line.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(.+)$/))) { mo = +m[1]; d = +m[2]; if (m[3]) y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; rest = m[4]; }
    else if ((m = line.match(/^(?:[a-z]{3,9},?\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(.+)$/i)) && MON.includes(m[1].slice(0, 3).toLowerCase())) { mo = MON.indexOf(m[1].slice(0, 3).toLowerCase()) + 1; d = +m[2]; rest = m[3]; }
    if (!mo || !d || !rest) return;
    // Supercross season crosses New Year: a Jan–May race belongs to `year`.
    const hour = series === "mx" ? 13 : 19;
    const startsAt = L.zonedToUtc(y, mo, d, hour, 0, "America/New_York");
    rounds.push({ name: rest.replace(/\s+[-–—]\s+.*$/, "").trim(), venue: "", city: "", date: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`, startsAt, tz: "America/New_York" });
  });
  if (rounds.length < (series === "smx" ? 2 : 3)) return "Add at least a few races, one per line, like: Jan 9 Anaheim";
  rounds.sort((a, b) => a.startsAt - b.startsAt).forEach((r, i) => { r.round = i + 1; });
  return { key: `${year}-${series}`, series, year, rounds, first: rounds[0].startsAt, last: rounds[rounds.length - 1].startsAt };
}
function revGrid(s) {
  const t = s.reversePointsTable.slice(1, 23);
  return `<div class="grid-inputs">${t.map((p, i) => `<label>P${i + 1}<input value="${p}" disabled></label>`).join("")}<label>No main<input value="0" disabled></label></div>`;
}
// Before anyone's first Reverse Pick of the season: explain it, and make them tap "Got it".
function revAckKey() { return `fsmx_revack_${(state.season && state.season.key) || ""}`; }
function reverseExplainer() {
  const s = L.settings(state);
  return `<div class="card rev-explain"><div class="eyebrow">Round 3 · Reverse Pick</div>
    <div class="hero-title" style="margin:6px 0 8px">You want this rider to do badly</div>
    <div class="kv">
      <dt>💣</dt><dd>The <b>worse</b> he finishes, the <b>more</b> points you get. ${s.reversePointsTable[22]} for P22, 0 for a win.</dd>
      <dt>!</dt><dd>He still has to <b>make the main event</b>. If he doesn't race the main, you get 0.</dd>
      <dt>✓</dt><dd>Any drafted rider, even one of your own.</dd>
    </div>
    ${revGrid(s)}
    <button class="btn primary" style="width:100%;margin-top:14px" data-act="revack">Got it</button></div>`;
}
function pickList(ds, mine) {
  const next = ds.next;
  if (next.round === 3 && mine && !localStorage.getItem(revAckKey())) return reverseExplainer();
  return `<div class="card flush"><div class="card-head"><div class="card-title">${next.round === 3 ? "Reverse Pick" : "Riders"}</div>${next.round === 3 ? `<span class="muted small">worst expected first</span>` : ""}</div>
    <div style="padding:4px 16px 8px"><input class="search" id="draftSearch" placeholder="Search riders" value="${esc(ui.draftQuery)}" autocomplete="off"></div>
    <div id="draftList">${pickRows(next, mine)}</div></div>`;
}
// One list: riders you can take on top, everyone who's gone grayed out at the bottom.
// Rider headshot (found by the server). Falls back to a plain silhouette.
const PIC_FALLBACK = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="9" r="4.2"/><path d="M4 21c.8-4.2 4-6.4 8-6.4s7.2 2.2 8 6.4z"/></svg>`;
function riderPic(id, size) {
  const r = (state.riders || []).find(x => Number(x.id) === Number(id));
  const px = size || 40;
  const cls = `rpic${px >= 64 ? " lg" : ""}`;
  if (!r || !r.photo) return `<span class="${cls}" style="width:${px}px;height:${px}px">${PIC_FALLBACK}</span>`;
  const src = /rx\.iscdn\.net/.test(r.photo) ? `${r.photo}?w=${px * 2}&h=${px * 2}&fit=crop&crop=faces,top&auto=format,compress` : r.photo;
  return `<span class="${cls}" style="width:${px}px;height:${px}px"><img src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.remove()"></span>`;
}
function riderPicFor(r, size) {
  const px = size || 40;
  if (!r || !r.photo) return `<span class="rpic" style="width:${px}px;height:${px}px">${PIC_FALLBACK}</span>`;
  const src = /rx\.iscdn\.net/.test(r.photo) ? `${r.photo}?w=${px * 2}&h=${px * 2}&fit=crop&crop=faces,top&auto=format,compress` : r.photo;
  return `<span class="rpic" style="width:${px}px;height:${px}px"><img src="${esc(src)}" alt="" loading="lazy" onerror="this.remove()"></span>`;
}
// Admin: upload a rider photo. Center-cropped to a 400×400 square here, then
// stored on the server.
function pickRiderPhoto(riderId) {
  choosePhoto(f => {
    const img = new Image();
    img.onload = async () => {
      const c = document.createElement("canvas"); c.width = c.height = 400;
      const side = Math.min(img.width, img.height);
      c.getContext("2d").drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 400, 400);
      URL.revokeObjectURL(img.src);
      showToast("Uploading…");
      const r = await workerCall("/photo", { riderId, data: c.toDataURL("image/jpeg", 0.86) }).catch(() => null);
      if (!r || !r.ok) return showToast((r && r.error) || "Upload failed.", "error");
      commit("rider-photo", cur => { const x = cur.riders.find(y => y.id === riderId); if (x) { x.photo = r.url; x.photoManual = true; } });
      showToast("Photo saved.", "success");
      if (document.getElementById("sheet").classList.contains("show")) paintSheet(true);
    };
    img.onerror = () => showToast("Couldn't read that image.", "error");
    img.src = URL.createObjectURL(f);
  });
}
// Career + news for a rider (server fetches them from Racer X; cached).
const riderInfoCache = {};
const RI_FRESH = 12 * 3600000;
function savedRiderInfo(name) {
  try {
    const saved = JSON.parse(localStorage.getItem(`fsmx_ri4_${name}`) || "null");
    return saved && saved.data ? saved : null;
  } catch (e) { return null; }
}
function loadRiderInfo(name) {
  riderInfoCache[name] = Object.assign({}, riderInfoCache[name], { loading: true });
  return fetch(`${PUSH_API}/career?name=${encodeURIComponent(name)}`).then(r => r.json()).then(d => {
    riderInfoCache[name] = { data: d };
    try { localStorage.setItem(`fsmx_ri4_${name}`, JSON.stringify({ at: Date.now(), data: d })); } catch (e) {}
  }).catch(() => {
    const c = riderInfoCache[name];
    riderInfoCache[name] = { data: (c && c.data) || { seasons: [], news: [], failed: true } };
  }).finally(() => refreshRiderPanes(name));
}
// Returns what we have right away (even if a bit old) and refreshes in the background.
function riderInfo(name) {
  const c = riderInfoCache[name];
  if (c && (c.data || c.loading)) return c.data || null;
  const saved = savedRiderInfo(name);
  if (saved) {
    riderInfoCache[name] = { data: saved.data };
    if (Date.now() - saved.at > RI_FRESH) loadRiderInfo(name);
    return saved.data;
  }
  loadRiderInfo(name);
  return null;
}
// After the app opens, quietly fetch every pool rider's card so taps are instant.
let riPrefetching = false;
function prefetchRiderInfo() {
  if (riPrefetching || !navigator.onLine) return;
  const todo = (state.riders || []).map(r => r.name).filter(n => {
    if (riderInfoCache[n] && riderInfoCache[n].loading) return false;
    const s = savedRiderInfo(n);
    return !s || Date.now() - s.at > RI_FRESH;
  });
  if (!todo.length) return;
  riPrefetching = true;
  const next = () => {
    const n = todo.shift();
    if (!n) { riPrefetching = false; return; }
    loadRiderInfo(n).then(() => setTimeout(next, 150));
  };
  for (let i = 0; i < 3; i++) next();
}
// Fill in just the stats/news parts of an open rider card (no full redraw).
function refreshRiderPanes(name) {
  const host = document.querySelector(`#sheetBody [data-rinfo="${CSS.escape(name)}"]`);
  if (!host) return;
  const r = (state.riders || []).find(x => x.name === name) || { name };
  const c = document.getElementById("rcareer"), n = document.getElementById("rnews");
  if (c) c.innerHTML = careerHtml(r);
  if (n) n.innerHTML = newsHtml(r);
  const top = sheetStack[sheetStack.length - 1];
  if (top && typeof top.content === "function") top.painted = top.content();
}
// Past seasons: one series at a time, starting with the one we're in.
const SERIES_KEY = { sx: "Supercross", mx: "Motocross", smx: "SuperMotocross" };
function careerFilter() {
  if (!ui.careerSeries) ui.careerSeries = new Set([SERIES_KEY[(state.season && state.season.series) || "sx"] || "Supercross"]);
  return ui.careerSeries;
}
const SERIES_SHORT = { "Supercross": "SX", "Motocross": "MX", "SuperMotocross": "SMX" };
function careerHtml(r) {
  const info = riderInfo(r.name);
  const on = careerFilter();
  const chips = `<div class="chips career-chips">${["Supercross", "Motocross", "SuperMotocross"].map(k => `<button class="chip ${on.has(k) ? "accent" : ""}" data-act="cseries" data-v="${k}">${SERIES_SHORT[k]}</button>`).join("")}</div>`;
  const head = `<div class="cg cg-head"><span></span><span>Races</span><span>Wins</span><span>Pod</span><span>Best</span><span>Avg</span><span>Finish</span></div>`;
  if (!info) {
    const ph = cls => `<div class="cg ${cls}"><span class="cg-y"><i class="sk"></i><small><i class="sk"></i></small></span>${"<span><i class='sk'></i></span>".repeat(5)}<span class="cg-f"><i class="sk"></i><small><i class="sk"></i></small></span></div>`;
    return chips + head + ph("cg-total") + Array.from({ length: 8 }, () => `<div class="season-row sk-row">${ph("")}</div>`).join("");
  }
  const rows = (info.seasons || []).filter(s => on.has(s.series));
  if (!rows.length) return chips + `<div class="muted small" style="padding:8px 0">${info.failed ? "Couldn't load past seasons." : (info.seasons || []).length ? "None for the selected series." : "No past seasons found."}</div>`;
  const shown = ui.careerAll ? rows : rows.slice(0, 8);
  const cls = s => {
    const c = s.cls.replace(/\bSX\s+LITES\b|\bLITES\b/i, "250").replace(/(SMX|SX)(?=\s|$)/, "").replace(/\bWest\b/i, "W").replace(/\bEast\b/i, "E").replace(/\s+/g, " ").trim();
    return SERIES_SHORT[s.series] ? `${SERIES_SHORT[s.series]} ${c}` : `${s.series} ${s.cls}`;
  };
  const dash = v => v || v === 0 ? v : "–";
  const is450 = s => /450/.test(s.cls);
  const big = rows.filter(is450);
  const raced = big.filter(s => s.starts);
  const starts = raced.reduce((a, s) => a + s.starts, 0);
  const tot = {
    starts, wins: raced.reduce((a, s) => a + (s.wins || 0), 0), podiums: raced.reduce((a, s) => a + (s.podiums || 0), 0),
    best: raced.length ? Math.min(...raced.map(s => s.best)) : null,
    avg: starts ? Math.round(raced.reduce((a, s) => a + s.avg * s.starts, 0) / starts * 10) / 10 : null,
    titles: big.filter(s => s.pos === 1).length, pts: big.reduce((a, s) => a + (s.pts || 0), 0)
  };
  const total = `<div class="cg cg-total"><span class="cg-y">450 career<small>${big.length} season${big.length === 1 ? "" : "s"}</small></span><span>${dash(tot.starts)}</span><span>${tot.wins}</span><span>${tot.podiums}</span><span>${tot.best ? "P" + tot.best : "–"}</span><span>${tot.avg ? "P" + tot.avg : "–"}</span><span class="cg-f">${tot.titles ? `${tot.titles} title${tot.titles > 1 ? "s" : ""}` : "–"}<small>${tot.pts} pts</small></span></div>`;
  return chips + head + total + shown.map(s => `<details class="season-row${is450(s) ? "" : " not450"}"><summary class="cg">
      <span class="cg-y">${s.year}<small>${esc(cls(s))}</small></span>
      <span>${s.starts ? s.starts : "–"}</span><span>${s.starts ? s.wins || 0 : "–"}</span><span>${s.starts ? s.podiums || 0 : "–"}</span>
      <span>${s.starts ? "P" + s.best : "–"}</span><span>${s.starts ? "P" + s.avg : "–"}</span>
      <span class="cg-f">${s.pos ? ordinal(s.pos) : "–"}<small>${s.pts} pts</small></span></summary>
      ${(s.races || []).length ? `<div class="sr-races">${s.races.map(x => `<div><span class="sr-p">${x.p ? "P" + x.p : "–"}</span>${esc(x.name)}<span class="muted"> · ${esc(x.date.replace(/,? \d{4}$/, ""))}</span></div>`).join("")}</div>` : ""}</details>`).join("")
    + (rows.length > 8 ? `<button class="btn sm more-btn" style="margin:8px 0;width:100%" data-act="careerall">${ui.careerAll ? "Show fewer" : `Show all ${rows.length}`}</button>` : "");
}
// A story's passage about the rider, inside the app (Racer X's own page jumps
// back to the top, so a link can't land on the right spot).
const storyCache = {};
function showStorySheet(n, name, quote) {
  ui.storyIdx = 0; ui.storyCount = 1;
  // Start on the passage for the quote that was showing on the card.
  const startAt = d => {
    const q = String(quote || "").replace(/…$/, "").slice(0, 40);
    const i = q ? (d.sections || []).findIndex(sc => sc[1].includes(q)) : -1;
    ui.storyIdx = i > 0 ? i : 0;
  };
  const key = n.url + "|" + name;
  if (!storyCache[key]) {
    storyCache[key] = { loading: true };
    fetch(`${PUSH_API}/story?url=${encodeURIComponent(n.url)}&name=${encodeURIComponent(name)}`).then(r => r.json())
      .then(d => { storyCache[key] = d; startAt(d); }).catch(() => { storyCache[key] = { sections: [], failed: true }; })
      .finally(() => { const top = sheetStack[sheetStack.length - 1]; if (top && top.storyKey === key) paintSheet(); });
  }
  const last = name.trim().split(/\s+/).slice(1).join(" ") || name;
  const mark = t => esc(t).replace(new RegExp(`(${[name, last].map(x => esc(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi"), "<mark>$1</mark>");
  showSheet(esc(name), () => {
    const d = storyCache[key];
    const secs = (d && d.sections) || [];
    ui.storyCount = Math.max(1, secs.length);
    const sec = secs[ui.storyIdx % ui.storyCount];
    const body = !d || d.loading
      ? `<div class="story-sec"><p class="ctx"><i class="sk" style="width:90%"></i></p><p><i class="sk" style="width:100%"></i><br><i class="sk" style="width:80%"></i></p><p class="ctx"><i class="sk" style="width:70%"></i></p></div>`
      : sec ? `<div class="story-sec">${sec[0] ? `<p class="ctx">${esc(sec[0])}</p>` : ""}<p class="hit">${mark(sec[1])}</p>${sec[2] ? `<p class="ctx">${esc(sec[2])}</p>` : ""}</div>`
      : `<div class="muted small" style="padding:10px 0">${d.failed ? "Couldn't load the story." : "Couldn't find the part about him."}</div>`;
    return `<div class="story-head">${n.img ? `<img src="${esc(n.img)}?w=700&h=360&fit=crop&auto=format,compress" alt="" onerror="this.remove()">` : ""}<div class="news-title" style="font-size:18px">${esc(n.title)}</div><div class="row-sub">${esc(fmtNewsDate(n.date))} · Racer X</div></div>
      ${body}
      ${secs.length > 1 ? `<div class="story-nav"><button class="btn sm" data-act="storynext" data-d="-1">‹ Prev</button><span class="muted small">Mention ${ui.storyIdx % ui.storyCount + 1} of ${secs.length}</span><button class="btn sm" data-act="storynext" data-d="1">Next ›</button></div>` : ""}
      <a class="btn primary" style="width:100%;margin-top:12px" href="${esc(n.url)}" target="_blank" rel="noopener">Read the full story on Racer X ↗</a>`;
  });
  const top = sheetStack[sheetStack.length - 1]; if (top) top.storyKey = key;
  if (storyCache[key] && storyCache[key].sections) { startAt(storyCache[key]); paintSheet(); }
}
function followsRider(id) { const a = myAccount(); return !!(a && (a.followRiders || []).map(Number).includes(Number(id))); }
// Opens the article at the line that mentions him (Safari/Chrome text fragments).
function storyLink(n, text) {
  if (!text) return n.url;
  const words = text.replace(/…$/, "").split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  const enc = encodeURIComponent(words).replace(/-/g, "%2D");
  return `${n.url}#:~:text=${enc}`;
}
// Drop headlines that only name him as part of another pool rider's name
// ("Jett Lawrence" on Hunter's card, "Cooper Webb" on Justin Cooper's).
function newsForRider(items, name) {
  const fold = x => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ø/gi, "o").toLowerCase();
  const last = fold(name.trim().split(/\s+/).slice(1).join(" ") || name);
  const others = (state.riders || []).map(x => fold(x.name)).filter(n => n !== fold(name) && n.includes(last));
  const re = new RegExp(`(^|[^a-z])${last.replace(/[^a-z0-9 ]/g, "").replace(/ /g, "\\s+")}(s|'s|’s)?([^a-z]|$)`);
  const first = fold(name.trim().split(/\s+/)[0]).replace(/[^a-z]/g, "");
  const reFirst = first.length > 2 ? new RegExp(`(^|[^a-z])${first}('s|’s)?([^a-z]|$)`) : null;
  return items.filter(n => {
    let t = fold(n.title + " · " + (n.mentions || [n.mention || ""]).join(" · "));
    others.forEach(o => { t = t.split(o).join(" "); });
    return re.test(t) || (others.length && reFirst && reFirst.test(t));
  }).slice(0, 6);
}
function newsHtml(r) {
  const info = riderInfo(r.name);
  if (!info) return `<div class="muted small" style="padding:8px 0">Loading news…</div>`;
  const items = newsForRider(info.news || [], r.name);
  if (!items.length) return `<div class="muted small" style="padding:8px 0">No recent news.</div>`;
  ui.newsIdx = ui.newsIdx || {};
  return items.map((n, k) => {
    const ms = n.mentions || (n.mention ? [n.mention] : []);
    const i = (ui.newsIdx[n.url] || 0) % (ms.length || 1);
    return `<div class="news-item" data-nk="${k}"><a class="news-row" href="${esc(n.url)}" target="_blank" rel="noopener"${ms.length ? ` data-act="story" data-url="${esc(n.url)}"` : ""}>${n.img ? `<img src="${esc(n.img)}?w=200&h=130&fit=crop&auto=format,compress" alt="" loading="lazy" onerror="this.remove()">` : ""}<div><div class="news-title">${esc(n.title)}</div>${ms.length ? `<div class="news-quote">“${esc(ms[i])}”</div>` : ""}<div class="row-sub">${esc(fmtNewsDate(n.date))} · Racer X</div></div></a>${ms.length > 1 ? `<button class="btn sm news-next" data-act="nnext" data-url="${esc(n.url)}">Next mention › <span class="muted">${i + 1}/${ms.length}</span></button>` : ""}</div>`;
  }).join("");
}
function fmtNewsDate(d) { const t = Date.parse(d + "T12:00:00"); return isNaN(t) ? d : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }); }
// Has the round-1 entry list been checked against the pool this season?
function entryListConfirmed() { return !!(state.season && state.meta && state.meta.entryListSeason === state.season.key); }
function pickRows(next, mine) {
  const q = L.normName(ui.draftQuery);
  const list = L.rankedRiders(state).filter(r => !q || L.normName(r.name).includes(q));
  const rows = list.map(r => ({ r, err: L.validatePick(state, next.teamId, next.round, r.id) }));
  const open = rows.filter(x => !x.err), gone = rows.filter(x => x.err);
  if (next.round === 3) open.reverse();
  if (!rows.length) return `<div class="empty small">No riders match.</div>`;
  const cap = ui.draftAll || q ? 999 : 12;
  const shown = open.slice(0, cap);
  const goneWhy = (r, err) => {
    const a = L.riderAvailability(state, r.id);
    if (/already have/i.test(err)) return "Already on your team";
    if (/reverse pick/i.test(err) && a.reverseTeams.length) return `${a.reverseTeams.map(id => L.teamName(state, id)).join(" & ")}'s Reverse Pick`;
    if (/come from riders already drafted/i.test(err)) return "Not drafted. Reverse Picks come from drafted riders";
    const owners = [...a.r1Teams, ...a.r2Teams].map(id => L.teamName(state, id));
    return owners.length ? `Taken by ${owners.join(" & ")}` : err.replace(/\.$/, "");
  };
  return (open.length ? shown.map(({ r }) => `<div class="row tap" data-act="rider" data-rider="${r.id}">
      <span class="rank">${r.rank || "–"}</span>${riderPic(r.id)}
      <div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div><div class="row-sub">${availText(r.id) || "Available"}</div></div>
      ${mine ? `<button class="btn sm primary" data-act="pick" data-rider="${r.id}">Pick</button>` : ""}</div>`).join("") : `<div class="empty small">Nobody${q ? " matching" : ""} is available for this pick.</div>`)
    + (open.length > cap ? `<button class="btn sm more-btn" data-act="dall">Show all ${open.length} available</button>` : "")
    + (gone.length ? `<div class="gone-head">Not available · ${gone.length}</div>` + gone.map(({ r, err }) => `<div class="row tap gone" data-act="rider" data-rider="${r.id}">
      <span class="rank">${r.rank || "–"}</span>${riderPic(r.id)}
      <div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div><div class="row-sub">${esc(goneWhy(r, err))}</div></div>
      <span class="pill">${/come from riders/i.test(err) ? "Not drafted" : /already have/i.test(err) ? "Yours" : "Taken"}</span></div>`).join("") : "");
}
function boardCard(ds) {
  const order = (state.draftOrder || []).filter(id => teamById(id));
  if (!order.length) return "";
  const pick = (tid, rd) => state.draftPicks.find(p => Number(p.teamId) === tid && Number(p.round) === rd);
  const mine = new Set(myTeams());
  const cell = (tid, rd) => {
    const p = pick(tid, rd);
    if (p) return `<a href="#" class="cell-link" data-act="rider" data-rider="${p.riderId}">${esc(shortName(L.riderName(state, p.riderId)))}</a>${p.auto ? ` <span class="auto">auto</span>` : ""}`;
    if (ds.next && ds.next.teamId === tid && ds.next.round === rd) return `<span class="next">on the clock</span>`;
    return `<span class="muted">·</span>`;
  };
  return `<div class="card flush"><div class="card-head"><div class="card-title">Board</div><span class="muted small">${ds.made}/${ds.total} picks</span></div>
    <div class="board-wrap"><table class="board"><thead><tr><th>#</th><th>Team</th><th>Round 1</th><th>Round 2</th><th>Reverse</th></tr></thead><tbody>
    ${order.map((tid, i) => `<tr class="${isMe(tid) ? "me" : ""}"><td class="muted">${i + 1}</td><td class="tm"><a href="#" class="cell-link" data-act="team" data-team="${tid}">${esc(L.teamName(state, tid))}</a></td><td>${cell(tid, 1)}</td><td>${cell(tid, 2)}</td><td>${cell(tid, 3)}</td></tr>`).join("")}
    </tbody></table></div></div>`;
}
function rulesCard() {
  const s = L.settings(state), k = L.shareFactor(state);
  return `<div class="card"><div class="card-head"><div class="card-title">How the draft works</div></div>
    <div class="rules">
      <div class="rule"><b>Round 1</b><span>Snake order. ${k > 1 ? `Each rider can go to ${k} teams.` : "Each rider goes to one team only."}</span></div>
      <div class="rule"><b>Round 2</b><span>Order reverses. Up to ${2 * k} teams per rider, Round 1 riders excluded.</span></div>
      <div class="rule"><b>Reverse Pick</b><span>Any drafted rider. Worse finish, more points.</span></div>
    </div>
    <div class="rule"><b>Timer</b><span>None.</span></div></div>`;
}
function poolCard() {
  const q = L.normName(ui.poolQuery);
  const list = L.rankedRiders(state).filter(r => !q || L.normName(r.name).includes(q));
  return `<div class="card flush"><div class="card-head"><div class="card-title">Rider pool</div><span class="muted small">${state.riders.length} riders · ranked by last year</span></div>
    <div style="padding:4px 16px 8px"><input class="search" id="poolSearch" placeholder="Search riders" value="${esc(ui.poolQuery)}" autocomplete="off"></div>
    <div id="poolList">${list.length ? list.slice(0, q || ui.draftAll ? 60 : 12).map(r => `<div class="row tap" data-act="rider" data-rider="${r.id}"><span class="rank">${r.rank || "–"}</span>${riderPic(r.id)}<div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div></div></div>`).join("") : `<div class="empty small">${state.riders.length ? "No riders match." : "The rider pool is built automatically from last season's results."}</div>`}</div>${!q && !ui.draftAll && list.length > 12 ? `<button class="btn sm more-btn" data-act="dall">Show all ${list.length} riders</button>` : ""}</div>`;
}

// ═══ TEAMS ══════════════════════════════════════════════════════════════════
// ═══ MY TEAM ════════════════════════════════════════════════════════════════
// Roster management for the teams you run (yours + any kids'). Everyone
// else's teams are a tap away in the standings.
function renderMyTeam() {
  const mine = myTeams();
  const all = ui.teamView === "all" || !mine.length;
  const out = [pageBanner("team", all ? "Teams" : mine.length > 1 ? "My teams" : "My team")];
  if (!state.teams.length) return out.concat(`<div class="card empty">No teams yet.</div>`).join("");
  const others = L.standings(state).map(r => r.teamId).filter(id => !mine.includes(id));
  if (all && mine.length && !others.includes(ui.team)) ui.teamView = "mine";
  const viewingOther = ui.teamView === "all" && others.includes(ui.team);
  if (others.length && mine.length) out.push(`<div class="seg team-seg" style="margin:0 0 10px"><button class="${viewingOther ? "" : "on"}" data-act="teamview" data-v="mine">${mine.length > 1 ? "My teams" : "My team"}</button><label class="seg-select ${viewingOther ? "on" : ""}"><span>${viewingOther ? esc(L.teamName(state, ui.team)) : "All teams"} ▾</span><select id="otherTeam" aria-label="All teams"><option value="" disabled ${viewingOther ? "" : "selected"}>All teams</option>${others.map(id => `<option value="${id}" ${viewingOther && id === ui.team ? "selected" : ""}>${esc(L.teamName(state, id))}${teamLabel(id) ? ` · ${esc(teamLabel(id))}` : ""}</option>`).join("")}</select></label></div>`);
  const list = !mine.length ? L.standings(state).map(r => r.teamId) : viewingOther ? [ui.team] : mine;
  if (!list.includes(ui.team)) ui.team = list[0];
  if (list.length > 1) out.push(`<div class="team-tabs">${list.map(id => `<button class="chip ${id === ui.team ? "accent" : ""}" data-act="myteam" data-team="${id}">${avatar(id, null, "sm")} ${esc(L.teamName(state, id))}${mine.includes(id) && riderOutTodos().some(t => t.teamId === id) ? " 🤕" : ""}</button>`).join("")}</div>`);
  const outs = mine.includes(ui.team) ? riderOutTodos().filter(t => t.teamId === ui.team) : [];
  if (outs.length) out.push(subAlertCard(outs));
  out.push(teamWall(ui.team));
  out.push(teamCard(ui.team));
  out.push(teamRoundsCard(ui.team));
  if (mine.includes(ui.team)) out.push(teamCustomize(ui.team));
  return out.join("");
}
// ─── Team name + team photo (set by the team, seen by everyone) ─────────────
function teamLabel(id) { const t = teamById(id); return t && t.label ? t.label : ""; }
function teamWall(id, inSheet) {
  const t = teamById(id);
  if (!t) return "";
  // No photo yet: whoever runs the team gets a spot to add one.
  if (!t.wall) return myTeams().includes(id) ? `<button class="team-wall add${inSheet ? " in-sheet" : ""}" data-act="teamwall" data-team="${id}"><span>📷</span><b>Add a team photo</b>${t.label ? `<div class="team-wall-label">${esc(t.label)}</div>` : ""}</button>` : "";
  return `<div class="team-wall${inSheet ? " in-sheet" : ""}" style="background-image:url('${esc(t.wall)}');background-position:${esc(t.wallPos || "50% 50%")}">${t.label ? `<div class="team-wall-label">${esc(t.label)}</div>` : ""}</div>`;
}
function teamCustomize(id) {
  const t = teamById(id);
  return `<div class="card"><div class="card-title" style="font-size:16px">Customize ${myAccount() && Number(myAccount().teamId) === id ? "your team" : esc(t.name) + "'s team"}</div>
    <div class="row-sub wrap" style="margin:2px 0 10px">Everyone sees these.</div>
    <div class="inline" style="flex-wrap:wrap;gap:8px">
      <button class="btn sm" data-act="teamlabel" data-team="${id}">✎ ${t.label ? "Change team name" : "Team name"}</button>
      <button class="btn sm" data-act="teamwall" data-team="${id}">📷 ${t.wall ? "Change photo" : "Team photo"}</button>
      ${t.wall ? `<button class="btn sm" data-act="wallpos" data-team="${id}">Reposition</button><button class="btn sm" data-act="walldel" data-team="${id}">Remove photo</button>` : ""}
    </div>
    <div class="tiny muted" style="margin-top:8px">Photo: wide (landscape) works best, 1200 × 675 px or bigger. Any size is fine. You choose what stays in frame.</div></div>`;
}
// Any photo, any size: shrink to ≤1200 px on the long side and keep it under
// the server's 400 KB limit. Nothing is cropped; the frame position is saved.
function shrinkImage(file, maxSide) {
  const draw = (src, w, h) => {
    const k = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    let q = 0.85, data = c.toDataURL("image/jpeg", q);
    while (data.length * 0.75 > 380000 && q > 0.4) { q -= 0.1; data = c.toDataURL("image/jpeg", q); }
    if (data.length < 1000) throw new Error("blank");
    return { data, w: c.width, h: c.height };
  };
  const viaImg = () => new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    const t = setTimeout(() => reject(new Error("timeout")), 20000);
    img.onload = () => { clearTimeout(t); try { resolve(draw(img, img.naturalWidth, img.naturalHeight)); } catch (e) { reject(e); } URL.revokeObjectURL(url); };
    img.onerror = () => { clearTimeout(t); URL.revokeObjectURL(url); reject(new Error("read")); };
    img.src = url;
  });
  if (typeof createImageBitmap !== "function") return viaImg();
  return createImageBitmap(file).then(bmp => { try { return draw(bmp, bmp.width, bmp.height); } finally { bmp.close && bmp.close(); } }).catch(viaImg);
}
// iPhone Safari can throw away a file picker that isn't on the page while
// the photo library is open, so the choice never arrives. Keep it attached.
function choosePhoto(cb) {
  const old = document.getElementById("photoPick"); if (old) old.remove();
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = "image/*"; inp.id = "photoPick";
  inp.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(inp);
  inp.addEventListener("change", () => { const f = inp.files && inp.files[0]; setTimeout(() => inp.remove(), 1000); if (f) cb(f); });
  inp.click();
}
function pickTeamWall(teamId) {
  choosePhoto(async f => {
    showToast("Preparing photo…");
    let img;
    try { img = await shrinkImage(f, 1200); } catch (e) { return showToast("Couldn't read that photo. Try a screenshot of it, or another photo.", "error"); }
    showToast("Uploading…");
    const r = await workerCall("/photo", { riderId: `team-${teamId}`, data: img.data }).catch(() => null);
    if (!r || !r.ok) return showToast((r && r.error) || "Upload failed.", "error");
    const res = await commit("team-wall", cur => { const t = cur.teams.find(x => x.id === teamId); if (t) { t.wall = r.url; t.wallPos = "50% 40%"; } });
    if (res && res.ok) openWallPos(teamId, r.url);
  });
}
// Tap the whole photo where the important part is; the banner keeps it in frame.
function openWallPos(teamId, justUploaded) {
  const t0 = teamById(teamId);
  if (!t0 || !(t0.wall || justUploaded)) return;
  const t = Object.assign({}, t0, justUploaded ? { wall: justUploaded, wallPos: "50% 40%" } : {});
  ui.wallPos = t.wallPos || "50% 40%";
  showSheet("Choose what stays in frame", () => `
    <div class="row-sub wrap" style="margin-bottom:8px">Tap the part of the photo that matters most.</div>
    <div class="wall-full" data-act="wallpick"><img src="${esc(t.wall)}" alt=""><i class="wall-dot" style="left:${ui.wallPos.split(" ")[0]};top:${ui.wallPos.split(" ")[1]}"></i></div>
    <div class="sheet-label">How it looks</div>
    <div class="team-wall in-sheet" id="wallPreview" style="background-image:url('${esc(t.wall)}');background-position:${ui.wallPos}">${t.label ? `<div class="team-wall-label">${esc(t.label)}</div>` : ""}</div>
    <button class="btn primary" style="width:100%;margin-top:12px" data-act="wallsave" data-team="${teamId}">Save</button>`);
}
function teamRoundsCard(teamId) {
  const scored = L.scoredRounds(state);
  if (!scored.length) return "";
  return `<div class="card flush"><div class="card-head"><div class="card-title">Round by round</div></div>
    ${scored.slice().reverse().map(rr => {
      const pts = Number((rr.teamPoints || {})[teamId] || 0);
      const f = (rr.teamFlags || {})[teamId] || {};
      return `<div class="row tap" data-act="breakdown" data-round="${rr.round}" data-team="${teamId}"><div class="row-main"><div class="row-title"><span class="t">${esc(L.roundName(state, rr.round))}</span></div>
        <div class="row-sub">${[f.wc ? "wildcard" : "", f.hs ? "holeshot" : "", f.rev ? `💣 +${f.rev} reverse` : "", f.missing ? "⚠️ a rider didn't score" : ""].filter(Boolean).join(" · ") || "&nbsp;"}</div></div>
        <div class="row-end"><div class="num sm">${pts}</div></div></div>`;
    }).join("")}</div>`;
}

// ═══ RESULTS ════════════════════════════════════════════════════════════════
function renderResults() {
  if (raceDayOn()) {
    const rd = window.raceDaySnapshot();
    if (rd) return window.renderRaceDay(rd);
  }
  const sched = L.schedule(state);
  if (!sched.length) return `${pageBanner("results", "Results")}<div class="card empty"><div class="big">🏁</div>The schedule shows up here once the season is set up.</div>`;
  const scored = L.scoredRounds(state);
  const lv = liveNow();
  if (!ui.round || !L.roundInfo(state, ui.round)) ui.round = lv ? Number(lv.round) : scored.length ? Number(scored[scored.length - 1].round) : sched[0].round;
  const scoredSet = new Set(scored.map(r => Number(r.round)));
  const out = [pageBanner("results", "Results")];
  if (typeof window.raceDayActive === "function" && (state.draftPicks || []).length) out.push(`<button class="btn ${window.raceDayActive() ? "primary" : "ghost"} rd-back" data-act="rdOn">${window.raceDayActive() ? "🔴 Back to Race Day" : "🏁 View Race Day"}</button>`);
  out.push(`<div class="round-strip" id="roundStrip">${sched.map(r => `<button class="rchip ${r.round === ui.round ? "on" : ""} ${scoredSet.has(r.round) || (lv && Number(lv.round) === r.round) ? "" : "future"}" data-act="round" data-round="${r.round}"><small>Rd ${r.round} · ${esc(fmtShort(r.startsAt))}</small>${lv && Number(lv.round) === r.round ? "🔴 " : ""}${esc(r.name)}</button>`).join("")}</div>`);
  const info = L.roundInfo(state, ui.round);
  const rr = state.roundResults[ui.round];
  const idx = sched.findIndex(r => r.round === ui.round);
  const prev = sched[idx - 1], next = sched[idx + 1];
  out.push(`<div class="round-nav">${prev ? `<button class="btn sm" data-act="round" data-round="${prev.round}">‹ ${esc(prev.name)}</button>` : "<span></span>"}${next ? `<button class="btn sm" data-act="round" data-round="${next.round}">${esc(next.name)} ›</button>` : "<span></span>"}</div>`);
  if (rr && rr.positions && Object.keys(rr.positions).length) out.push(...roundDetail(info, rr));
  else if (lv && Number(lv.round) === ui.round) out.push(liveCard(lv), finishingOrder(lv.positions, lv.tc ? `Overall so far · race ${lv.tc} of 3` : "Running order"));
  else {
    const wc = L.announcedWildcard(state, ui.round);
    const future = Number(info.startsAt) > Date.now();
    out.push(`<div class="hero"><div class="eyebrow">Round ${info.round}</div><div class="hero-title">${esc(info.name)}</div>
      <div class="hero-sub">${esc([info.venue, info.city].filter((x, i, a) => x && a.indexOf(x) === i).join(" · "))}${info.venue || info.city ? " · " : ""}${esc(fmtWhen(info.startsAt))}</div>
      ${future ? cdBoxes(Number(info.startsAt)) : `<div class="hero-sub" style="margin-top:10px">${(((state.autoResults || {}).ingested || {})[ui.round] || {}).preDraft ? "Didn't count (before the draft finished)." : "Waiting on official results."}</div>`}
      <div class="hero-row">${formatChip(ui.round)}${wc ? `<span class="chip gold">Wildcard P${wc}</span>` : `<span class="chip">Wildcard ${esc(wildcardPending(ui.round))}</span>`}${mapChip(info)}</div>${future ? weatherLine(info) : ""}</div>`);
  }
  return out.join("");
}
function roundDetail(info, rr) {
  const s = L.settings(state);
  const sc = L.scoreRound(state, rr);
  const rows = state.teams.map(t => ({ id: t.id, name: t.name, pts: sc.teamPoints[t.id] || 0, f: sc.teamFlags[t.id] || {} })).sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name));
  const wcs = L.wildcardPositions(rr);
  const hs = L.holeshotIds(rr).map(id => riderLink(id, shortName(L.riderName(state, id))));
  const mine = new Set(myTeams());
  return [`<div class="card"><div class="eyebrow">Round ${info.round} · ${esc(fmtDay(info.startsAt))}</div>
      <div class="hero-title" style="font-size:28px">${esc(info.name)}</div>
      <div class="row-sub">${esc([info.venue, info.city].filter((x, i, a) => x && a.indexOf(x) === i).join(" · "))}${rr.source ? ` · ${esc(rr.source)}` : ""}</div>
      <div class="stat-row">
        <div class="stat"><span>Wildcard</span><b>P${wcs[wcs.length - 1] || "–"}</b>${wcs.length > 1 ? `<div class="tiny muted">drew P${wcs[0]}, reshuffled</div>` : ""}</div>
        <div class="stat"><span>Holeshot</span><b>${hs.join(" / ") || "–"}</b></div>
        <div class="stat"><span>Top team</span><b>${rows[0] ? teamLink(rows[0].id, rows[0].name) : "–"}</b></div>
      </div></div>`,
    `<div class="card flush board"><div class="card-head"><div class="card-title">Points</div></div>
      ${rows.map((r, i) => `<div class="row tap ${isMe(r.id) ? "me" : ""}" data-act="breakdown" data-round="${info.round}" data-team="${r.id}"><span class="rank ${i === 0 ? "r1" : ""}">${i + 1}</span>
        <div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div><div class="row-sub clamp2">${liveLine(sc.lines[r.id])}</div></div>
        <div class="row-end"><div class="num">${r.pts}</div><div class="tiny">${r.f.wc ? '<span class="tag">WC</span>' : ""}${r.f.hs ? '<span class="tag">HS</span>' : ""}</div></div></div>`).join("")}</div>`,
    finishingOrder(rr.positions, "Finishing order", rr)];
}
function finishingOrder(positions, title, rr) {
  const list = Object.entries(positions || {}).map(([id, p]) => ({ id: Number(id), p: Number(p) })).sort((a, b) => a.p - b.p);
  const wcs = rr ? L.wildcardPositions(rr) : [];
  const owners = id => {
    const a = L.riderAvailability(state, id);
    return [...a.r1Teams, ...a.r2Teams].map(t => L.teamName(state, t));
  };
  return `<details class="admin" data-key="fin-${title}"><summary>${esc(title)} <span class="muted small" style="font-family:inherit;font-weight:500;text-transform:none;letter-spacing:0">${list.length} riders</span></summary><div class="body">
    ${list.map(x => `<div class="row tap" data-act="rider" data-rider="${x.id}" style="padding:8px 0;min-height:0"><span class="rank">${x.p}</span>${riderPic(x.id, 32)}<div class="row-main"><div class="row-title"><span class="t">${esc(L.riderName(state, x.id))}</span>${wcs.includes(x.p) ? `<span class="tag">WC</span>` : ""}${rr && L.holeshotIds(rr).includes(x.id) ? `<span class="tag">HS${L.holeshotIds(rr).filter(h => h === x.id).length > 1 ? "×" + L.holeshotIds(rr).filter(h => h === x.id).length : ""}</span>` : ""}</div><div class="row-sub">${esc(owners(x.id).join(", "))}</div></div><span class="muted small">${L.pointsForFinish(state, x.p)} pts</span></div>`).join("")}</div></details>`;
}

// ═══ LEAGUE ═════════════════════════════════════════════════════════════════
function renderLeague() {
  const s = L.settings(state);
  const pts = s.pointsTable.slice(1);
  const out = [`<div class="page-title">League</div>`];
  out.push(`<div class="card"><div class="card-head"><div class="card-title">Scoring</div></div>
    <div class="grid-inputs">${pts.map((p, i) => `<label>P${i + 1}<input value="${p}" disabled></label>`).join("")}<label>P${pts.length + 1}+<input value="${s.pointsLowerTier}" disabled></label></div>
    <div class="kv" style="margin-top:14px">
      <dt>Wildcard</dt><dd>+${s.wildcardBonus} for a random spot, P${s.wildcardMin}–P${s.wildcardMax}. Redrawn if nobody hits it.</dd>
      <dt>Holeshot</dt><dd>+${s.holeshotBonus}${state.season.series !== "sx" ? " per moto" : " (each race at a Triple Crown)"}</dd>
      ${state.season.series === "sx" ? `<dt>Triple Crown</dt><dd>Scored on the night's overall finish.</dd>` : ""}
      <dt>🤕 Sub</dt><dd>${s.standbyPercent}% of the points when they fill in. Picking one is final.</dd>
    </div></div>`);
  out.push(`<div class="card"><div class="card-head"><div class="card-title">Reverse Pick scoring</div></div>
    <div class="row-sub wrap" style="font-size:14px;margin-bottom:12px">Didn't make the main = 0.</div>
    ${revGrid(s)}</div>`);
  out.push(rulesCard());
  const sched = L.schedule(state);
  if (sched.length) {
    const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
    out.push(`<details class="admin" data-key="schedule"><summary>${esc(L.seasonTitle(state))} schedule</summary><div class="body">
      <a class="btn sm" style="margin:2px 0 8px" href="${PUSH_API.replace(/^https:/, "webcal:")}/calendar.ics">Add races to my calendar</a>
      ${sched.map(r => `<div class="row" style="padding:8px 0;min-height:0"><span class="rank">${r.round}</span><div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span>${scored.has(r.round) ? `<span class="pill green">✓</span>` : ""}</div><div class="row-sub">${esc(fmtWhen(r.startsAt))}</div></div></div>`).join("")}</div></details>`);
  }
  const hist = (state.seasonHistory || []).slice().reverse();
  out.push(`<div class="card flush"><div class="card-head"><div class="card-title">History</div></div>
    ${hist.length ? hist.map((h, i) => {
      const top = (h.teams || []).slice().sort((a, b) => b.totalPoints - a.totalPoints);
      return `<div class="row tap" data-act="history" data-i="${hist.length - 1 - i}"><span style="font-size:22px">🏆</span><div class="row-main"><div class="row-title"><span class="t">${esc(h.year)} ${h.type === "motocross" ? "Pro Motocross" : h.type === "smx" ? "SMX Playoffs" : "Supercross"}</span></div><div class="row-sub">${top[0] ? `${esc(top[0].name)} · ${top[0].totalPoints} pts` : ""}</div></div><span class="muted">›</span></div>`;
    }).join("") : `<div class="empty small">Past champions show up here.</div>`}</div>`);
  out.push(`<div class="card flush"><div class="card-head"><div class="card-title">Members</div><span class="muted small">${state.teams.length} teams</span></div>
    ${state.teams.map(t => {
      const m = FSMXCore.managersOfTeam({ accounts: accountsMap() }, t.id).map(a => a.name);
      return `<div class="row">${avatar(t.id)}<div class="row-main"><div class="row-title"><span class="t">${teamLink(t.id, t.name)}</span>${t.id === FSMXCore.ADMIN_TEAM_ID ? `<span class="pill gold">admin</span>` : ""}</div><div class="row-sub">${m.length ? "Run by " + esc(m.join(" & ")) : "Not signed in yet"}</div></div></div>`;
    }).join("")}</div>`);
  return out.join("");
}

// ═══ ADMIN (Jaren only) ═════════════════════════════════════════════════════
let engineStatus = null, backups = null;
function renderAdmin() {
  if (!isAdmin()) return "";
  if (!state.season) return `<div class="page-title">Admin</div><div class="card empty"><div class="gate-spinner"></div>Loading the league…</div>`;
  const ph = phaseNow();
  const ds = ph.draft;
  const s = L.settings(state);
  const sched = L.schedule(state);
  if (!ui.adminRound) ui.adminRound = (L.scoredRounds(state).slice(-1)[0] || {}).round || (sched[0] && sched[0].round) || 1;
  const rr = state.roundResults[ui.adminRound];
  const riderOpts = (sel) => `<option value="">—</option>` + L.rankedRiders(state).map(r => `<option value="${r.id}" ${Number(sel) === r.id ? "selected" : ""}>${esc(r.name)}</option>`).join("");
  const es = engineStatus;
  const out = [`<div class="page-title">Admin</div>`,
    needsYouCard(ph, ds, es)];

  out.push(`<details class="admin" data-key="auto"><summary>Automation</summary><div class="body">
    <dl class="kv"><dt>Last check</dt><dd>${es && es.status ? `${esc(timeAgo(es.status.at))}${es.status.engine && es.status.engine.error ? ` · ⚠️ ${esc(es.status.engine.error)}` : " · OK"}` : "Checking…"}</dd>
    <dt>Season</dt><dd>${esc(L.seasonTitle(state) || "not set up")} (${esc(ph.phase)})</dd>
    <dt>First race</dt><dd>${esc(fmtWhen(ph.firstRaceAt) || "—")}</dd>
    <dt>Next results check</dt><dd>${esc(nextResultsText())}</dd></dl>
    <div class="hero-row"><button class="btn sm primary" data-act="runbot">Check for results now</button></div>
    <details class="admin" data-key="handseason" style="margin-top:12px"><summary>Set up a season by hand</summary><div class="body">
      <div class="row-sub wrap" style="margin-bottom:10px">Only needed if the app can't find a schedule on supermotocross.com (you'll get a notification if so). One race per line. Date then name, like <b>Jan 9 Anaheim</b>. If the official schedule shows up later, its exact times are used.</div>
      <div class="inline"><select class="input" id="hsSeries"><option value="sx">Supercross</option><option value="mx">Pro Motocross</option><option value="smx">SMX Playoffs</option></select><input class="input" id="hsYear" type="number" style="width:100px" value="${new Date().getFullYear() + (new Date().getMonth() > 8 ? 1 : 0)}"></div>
      <textarea class="input" id="hsLines" style="margin-top:8px" placeholder="Jan 9 Anaheim&#10;Jan 16 San Diego&#10;Jan 23 Anaheim 2&#10;…"></textarea>
      <div class="hero-row"><button class="btn sm" data-act="handseason">Set up this season</button></div></div></details>
    </div></details>`);

  out.push(`<details class="admin" data-key="draft"><summary>🎲 Draft</summary><div class="body">
    <div class="hero-row">
      ${!ds.open && !ds.started && !ds.complete ? `<div class="row-sub wrap" style="margin-bottom:8px">${entryListConfirmed() ? `✅ Rider pool confirmed with the ${esc((L.schedule(state)[0] || {}).name || "round 1")} entry list.` : `⚠️ ${esc((L.schedule(state)[0] || {}).name || "Round 1")} entry list not posted yet. Checked every 6 hours.`}</div><button class="btn green" data-act="opennow">🎲 Start the draft</button>` : ""}
      ${ds.open && !ds.started ? `<button class="btn sm" data-act="reshuffle">Redraw order</button>` : ""}
      ${ds.started ? `<button class="btn sm" data-act="undopick">Undo last pick</button>` : ""}
      <button class="btn sm red" data-act="resetdraft">Reset draft…</button></div>
    ${ds.open && ds.next ? `<div class="divider"></div><div class="field"><label>Pick for ${esc(L.teamName(state, ds.next.teamId))} (${esc(L.pickLabel(ds.next))})</label><div class="inline"><select class="input grow" id="adPickRider">${L.rankedRiders(state).filter(r => !L.validatePick(state, ds.next.teamId, ds.next.round, r.id)).map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join("")}</select><button class="btn sm primary" data-act="adminpick">Pick</button></div></div>` : ""}
    </div></details>`);

  out.push(`<details class="admin" data-key="results"><summary>🏁 Results</summary><div class="body">
    <div class="field"><label>Round</label><select class="input" id="adRound">${sched.map(r => `<option value="${r.round}" ${r.round === Number(ui.adminRound) ? "selected" : ""}>${r.round}. ${esc(r.name)}${state.roundResults[r.round] && state.roundResults[r.round].positions ? " ✓" : ""}</option>`).join("")}</select></div>
    ${rr && rr.positions ? `<div class="row-sub wrap" style="margin-bottom:10px">Scored ${esc(timeAgo(rr.submittedAt || Date.now()))} from ${esc(rr.source || "manual entry")}.</div>
      <div class="field"><label>Holeshot${rr.tripleCrown ? " (race 1 / 2 / 3)" : (state.season || {}).series === "mx" ? " (moto 1 / moto 2)" : ""}</label><div class="inline" style="flex-wrap:wrap"><select class="input grow" id="adHs1">${riderOpts(rr.holeshotRiderId)}</select>${state.season.series === "mx" || rr.tripleCrown ? `<select class="input grow" id="adHs2">${riderOpts(rr.holeshotRiderId2)}</select>` : ""}${rr.tripleCrown ? `<select class="input grow" id="adHs3">${riderOpts(rr.holeshotRiderId3)}</select>` : ""}<button class="btn sm" data-act="seths">Save</button></div></div>` : ""}
    ${(state.season || {}).series === "sx" ? `<label class="acct-row acct-toggle" style="margin-bottom:10px"><span>👑 Triple Crown round${((state.season || {}).tripleCrowns || []).length ? "" : ` <span class="muted small">(not announced yet)</span>`}</span><input type="checkbox" id="adTc" ${L.isTripleCrown(state, ui.adminRound) ? "checked" : ""}></label>` : ""}
    <div class="field"><label>Wildcard position</label><div class="inline"><input class="input" style="width:90px" type="number" min="1" max="22" id="adWc" value="${rr && rr.positions ? (rr.wildcardReshuffle || rr.wildcardPosition || "") : L.announcedWildcard(state, ui.adminRound) || ""}"><button class="btn sm" data-act="setwc">Save</button></div></div>
    <div class="field"><label>Enter results by hand</label>
      <a class="btn sm" style="margin:2px 0 8px" target="_blank" rel="noopener" href="${PUSH_API}/results-link?series=${encodeURIComponent(state.season.series)}&date=${encodeURIComponent((L.roundInfo(state, ui.adminRound) || {}).date || "")}">Official 450 results for ${esc(L.roundName(state, ui.adminRound))} ↗</a>
      <div class="tiny muted" style="margin-bottom:8px">Copy the rows (or just the names, in order) and paste them here.</div><textarea class="input" id="adPaste" placeholder="One rider per line, in finishing order:&#10;1 Eli Tomac&#10;2 Ken Roczen&#10;…  (pasting from the results site works too)"></textarea></div>
    <div class="hero-row"><button class="btn sm primary" data-act="manualresults">Score this round</button>${rr && rr.positions ? `<button class="btn sm red" data-act="delresults">Delete results</button>` : ""}<button class="btn sm" data-act="runbot">Fetch official now</button></div></div></details>`);

  out.push(`<details class="admin" data-key="teams"><summary>Teams</summary><div class="body">
    ${state.teams.map(t => `<div class="row" style="padding:8px 0">${avatar(t.id)}<div class="row-main"><div class="row-title"><span class="t">${esc(t.name)}</span></div><div class="row-sub">${FSMXCore.managersOfTeam({ accounts: accountsMap() }, t.id).map(a => a.name).join(" & ") || "no account yet"}</div></div>
      <button class="btn sm" data-act="renameteam" data-team="${t.id}">Rename</button>${t.id !== FSMXCore.ADMIN_TEAM_ID ? `<button class="btn sm red" data-act="removeteam" data-team="${t.id}">✕</button>` : ""}</div>`).join("")}
    <div class="hero-row"><button class="btn sm green" data-act="addteam">+ Add a team</button></div>
    <div class="divider"></div>
    <div class="field"><label>Sub for any team</label><div class="inline"><select class="input grow" id="adSbTeam">${state.teams.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("")}</select><button class="btn sm" data-act="adminstandby">Choose…</button></div></div></div></details>`);

  out.push(`<details class="admin" data-key="riders"><summary>Riders</summary><div class="body">
    <div class="row-sub wrap" style="margin-bottom:10px">Photos: crop to a <b>square, 400 × 400 px</b> (bigger is fine), face in the middle. JPG or PNG.</div>
    <div class="hero-row" style="margin-top:0"><button class="btn sm green" data-act="addrider">+ Add rider</button><button class="btn sm" data-act="addalias">+ Name alias</button>${!state.draftPicks.length ? `<button class="btn sm" data-act="rebuildpool">↻ Rebuild from last year</button>` : ""}</div>
    ${(state.riderAliases || []).length ? `<div class="row-sub wrap" style="margin:10px 0">Aliases: ${state.riderAliases.map(a => `${esc(a.alias)} → ${esc(L.riderName(state, a.riderId))}`).join(", ")}</div>` : ""}
    ${(state.poolOut || []).length ? `<div class="sub-head">Kept out of the pool</div>${state.poolOut.map(o => `<div class="row" style="padding:6px 0;min-height:0">${riderPicFor(o, 32)}<div class="row-main"><div class="row-title"><span class="t">${esc(o.name)}</span></div><div class="row-sub">${esc(o.why || "")}</div></div><button class="btn sm" data-act="putback" data-name="${esc(o.name)}">Put back</button></div>`).join("")}<div class="sub-head">In the pool</div>` : ""}
    ${L.rankedRiders(state).map(r => `<div class="row" style="padding:6px 0;min-height:0"><span class="rank">${r.rank || "–"}</span>${riderPic(r.id, 32)}<div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div></div><button class="btn sm" data-act="riderphoto" data-rider="${r.id}">Photo</button><button class="btn sm" data-act="renamerider" data-rider="${r.id}">Rename</button><button class="btn sm red" data-act="removerider" data-rider="${r.id}" title="Keep out of the pool">✕</button></div>`).join("") || `<div class="muted small">Built automatically when the season is set up.</div>`}</div></details>`);

  out.push(`<details class="admin" data-key="scoring"><summary>Scoring & draft</summary><div class="body">
    <div class="field"><label>Points by finish</label><div class="grid-inputs" id="adPts">${s.pointsTable.slice(1).map((p, i) => `<label>P${i + 1}<input type="number" value="${p}"></label>`).join("")}<label>Rest<input type="number" id="adLower" value="${s.pointsLowerTier}"></label></div></div>
    <div class="field"><label>Reverse Pick points by finish</label><div class="grid-inputs" id="adRev">${s.reversePointsTable.slice(1).map((p, i) => `<label>P${i + 1}<input type="number" value="${p}"></label>`).join("")}</div></div>
    <div class="grid-inputs" style="grid-template-columns:repeat(auto-fill,minmax(100px,1fr))">
      <label>Wildcard +<input type="number" id="adWcB" value="${s.wildcardBonus}"></label><label>Wildcard from P<input type="number" id="adWcMin" value="${s.wildcardMin}"></label><label>to P<input type="number" id="adWcMax" value="${s.wildcardMax}"></label>
      <label>Holeshot +<input type="number" id="adHsB" value="${s.holeshotBonus}"></label><label>Sub %<input type="number" id="adSb" value="${s.standbyPercent}"></label>
      <label>Remind me to start the draft (days before round 1)<input type="number" id="adLead" value="${s.draftLeadDays}"></label></div>
    <div class="hero-row"><button class="btn sm primary" data-act="savesettings">Save & rescore</button></div></div></details>`);

  out.push(`<details class="admin" data-key="accounts"><summary>Accounts</summary><div class="body">
    ${allAccounts().map(a => `<div class="row" style="padding:8px 0"><div class="row-main"><div class="row-title"><span class="t">${esc(a.name)}</span>${FSMXCore.isAdminAccount(a) ? `<span class="pill gold">admin</span>` : ""}</div><div class="row-sub">${a.teamId != null ? `Team: ${esc(L.teamName(state, a.teamId))}` : "Helper"}</div>${kidControls(a)}</div>
      ${FSMXCore.isAdminAccount(a) ? `<button class="btn sm" data-act="resetpin" data-acct="${a.id}">Reset PIN</button>` : ""}${FSMXCore.isAdminAccount(a) ? "" : `<button class="btn sm red" data-act="removeacct" data-acct="${a.id}">✕</button>`}</div>`).join("") || `<div class="muted small">No one has signed in yet.</div>`}</div></details>`);

  out.push(`<details class="admin" data-key="backups"><summary>Backups</summary><div class="body">
    <div class="row-sub wrap" style="margin-bottom:10px">A copy is saved every day and right before each new season.</div>
    ${backups ? (backups.length ? backups.map(b => `<div class="row" style="padding:8px 0"><div class="row-main"><div class="row-title"><span class="t">${esc(fmtWhen(b.at))}</span>${b.label !== "daily" ? `<span class="pill">${esc(b.label)}</span>` : ""}</div><div class="row-sub">${b.picks} picks · ${b.rounds} rounds scored</div></div><button class="btn sm" data-act="restore" data-key="${esc(b.key)}">Restore</button></div>`).join("") : `<div class="muted small">None yet.</div>`) : `<button class="btn sm" data-act="loadbackups">Show backups</button>`}
    <div class="hero-row"><button class="btn sm" data-act="export">⬇️ Download a copy</button></div></div></details>`);
  return out.join("");
}
// Admin → Accounts: the kids' teams an account runs (✕ to remove, dropdown to add).
function kidControls(a) {
  const kids = (a.kidTeamIds || []).map(Number).filter(id => teamById(id));
  const opts = (state.teams || []).filter(t => t.id !== Number(a.teamId) && !kids.includes(t.id));
  return `<div class="kid-ctl">${kids.map(id => `<span class="chip">👶 ${esc(L.teamName(state, id))}<button class="kid-x" data-act="kidremove" data-acct="${a.id}" data-team="${id}" aria-label="Remove">✕</button></span>`).join("")}
    ${opts.length ? `<select class="kid-add" data-acct="${a.id}"><option value="">+ Add a kid…</option>${opts.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("")}</select>` : ""}</div>`;
}
// The short list of things that actually need Jaren, each with a one-tap fix.
function needsYouCard(ph, ds, es) {
  const items = [];
  const now = Date.now();
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  if (state.draftPicks.length) {
    L.schedule(state).filter(r => !scored.has(Number(r.round)) && now - Number(r.startsAt) > 12 * 3600000).forEach(r => {
      items.push({ icon: "🏁", text: `<b>${esc(r.name)}</b> results haven't posted on the official site.`, btn: "Enter results", act: `data-act="adfocus" data-key="results" data-round="${r.round}"` });
    });
  }
  if (ph.phase === "signup" && ph.firstRaceAt && ph.firstRaceAt - now < (Number(L.settings(state).draftLeadDays) || 6) * 86400000) {
    items.push({ icon: "🎲", text: `<b>${esc(L.schedule(state)[0].name)}</b> is ${esc(fmtWhen(ph.firstRaceAt))}. Time to start the draft (${inTeams().length} in${state.teams.length > inTeams().length ? `, ${state.teams.length - inTeams().length} still haven't said` : ""}).`, btn: "Start the draft", act: `data-act="opennow"` });
  }
  if (ds.open && ds.next && ph.turnSince && now - ph.turnSince > 12 * 3600000) {
    items.push({ icon: "🎲", text: `<b>${esc(L.teamName(state, ds.next.teamId))}</b> has been up for ${esc(timeAgo(ph.turnSince).replace(/ ago$/, ""))}.`, btn: "Pick for them", act: `data-act="adfocus" data-key="draft"` });
  }
  if (es && es.status && es.status.engine && es.status.engine.error && now - Number(es.status.at) < 6 * 3600000) {
    items.push({ icon: "⚠️", text: `The last automatic check hit a problem: ${esc(String(es.status.engine.error).slice(0, 140))}. It tries again every hour.`, btn: "Run now", act: `data-act="runbot"` });
  }
  if (es && es.status && es.fetchedAt && now - es.fetchedAt < 10 * 60000 && Number(es.fetchedAt) - Number(es.status.at) > 3 * 3600000) {
    items.push({ icon: "⚙", text: `The last automatic check was ${esc(timeAgo(es.status.at))}.`, btn: "Run now", act: `data-act="runbot"` });
  }
  if (es && es.status && es.status.engine && es.status.engine.error) {
    items.push({ icon: "⚠️", text: `Last bot run hit a problem: ${esc(es.status.engine.error)}`, btn: "Try again", act: `data-act="runbot"` });
  }
  if (ph.phase === "signup" || ph.phase === "draft") {
    const nobody = state.teams.filter(t => !FSMXCore.managersOfTeam({ accounts: accountsMap() }, t.id).length);
    if (nobody.length) items.push({ icon: "📲", text: `${nobody.length === 1 ? "1 team hasn't" : `${nobody.length} teams haven't`} signed in yet, so they won't get pick notifications: ${esc(nobody.map(t => t.name).join(", "))}.`, btn: "Share link", act: `data-act="share"` });
  }
  if (!items.length) return `<div class="card needs ok"><div class="needs-row"><span class="needs-icon">✅</span><div class="grow"><b>Nothing needs you.</b></div></div></div>`;
  return `<div class="card needs"><div class="card-head"><div class="card-title">Needs you</div><span class="pill red">${items.length}</span></div>
    ${items.map(i => `<div class="needs-row"><span class="needs-icon">${i.icon}</span><div class="grow row-sub wrap" style="font-size:14px;color:var(--soft)">${i.text}</div><button class="btn sm primary" ${i.act}>${i.btn}</button></div>`).join("")}</div>`;
}
function nextResultsText() {
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const ing = (state.autoResults || {}).ingested || {};
  const r = L.schedule(state).find(x => !scored.has(Number(x.round)) && !(ing[x.round] && ing[x.round].skipped));
  if (!r) return "—";
  const after = { sx: 2, mx: 3.5, smx: 2.5 }[state.season.series] || 2;
  const at = Number(r.startsAt) + after * 3600000;
  return at > Date.now() ? `${r.name}: from ${fmtWhen(at)}` : `${r.name}: checking every 10 min`;
}
function toLocalInput(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
async function workerCall(path, body) {
  const r = await fetch(`${PUSH_API}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  return r.json().catch(() => ({}));
}
function refreshEngineStatus() {
  workerCall("/engine-status").then(r => { engineStatus = Object.assign({}, r, { fetchedAt: Date.now() }); if (tab === "admin") renderAll(); }).catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && isAdmin() && (!engineStatus || Date.now() - (engineStatus.fetchedAt || 0) > 5 * 60000)) refreshEngineStatus(); });

// ─── After render: wire inputs that need live typing ───────────────────────
function afterRender(name, page) {
  if (name === "draft") {
    const s = page.querySelector("#draftSearch");
    if (s) s.oninput = () => { ui.draftQuery = s.value; const ds = L.draftStatus(state); if (ds.next) page.querySelector("#draftList").innerHTML = pickRows(ds.next, onClockMine()); };
    const p = page.querySelector("#poolSearch");
    if (p) p.oninput = () => { ui.poolQuery = p.value; const tmp = document.createElement("div"); tmp.innerHTML = poolCard(); page.querySelector("#poolList").innerHTML = tmp.querySelector("#poolList").innerHTML; };
    const strip = page.querySelector("#orderStrip .now");
    if (strip) strip.scrollIntoView({ block: "nearest", inline: "center" });
  }
  if (name === "results" && page.querySelector(".rd")) { window.raceDayFit(page); return; }
  if (name === "results") {
    const on = page.querySelector("#roundStrip .on");
    if (on) on.scrollIntoView({ block: "nearest", inline: "center" });
  }
  if (name === "admin") {
    const sel = page.querySelector("#adRound");
    if (sel) sel.onchange = () => { ui.adminRound = Number(sel.value); renderAll(true); };
    const tc = page.querySelector("#adTc");
    if (tc) tc.onchange = () => {
      const n = Number(ui.adminRound), on = tc.checked;
      commit("triple-crown", cur => {
        const list = (cur.season.tripleCrowns || []).map(Number).filter(x => x !== n);
        if (on) list.push(n);
        cur.season.tripleCrowns = list.sort((a, b) => a - b);
      }).then(r => r.ok && showToast(on ? `${L.roundName(state, n)} is a Triple Crown.` : `${L.roundName(state, n)} is a normal round.`, "success"));
    };
  }
}

// ═══ Actions ════════════════════════════════════════════════════════════════
const ACTIONS = {
  go: el => goTab(el.dataset.tab),
  share: async () => {
    const url = APP_URL;
    try { if (navigator.share) { await navigator.share({ title: "Fantasy SMX", text: "Join our family Fantasy SMX league:", url }); return; } } catch (e) { return; }
    try { await navigator.clipboard.writeText(url); showToast("Link copied. Send it to whoever's joining.", "success"); } catch (e) { prompt("Copy this link:", url); }
  },
  feed: () => showSheet("League activity", `<div class="card flush" style="border:0;background:none">${(state.feed || []).slice().sort((a, b) => b.at - a.at).map(feedItem).join("")}</div>`),
  team: el => { const id = Number(el.dataset.team); if (myTeams().includes(id) && !el.closest(".sheet")) { ui.team = id; goTab("team"); } else showTeamSheet(id); },
  myteam: el => { ui.team = Number(el.dataset.team); renderAll(true); },
  revack: () => { try { localStorage.setItem(revAckKey(), "1"); } catch (e) {} renderAll(true); },
  backin: el => answerInOut(Number(el.dataset.team), "in").then(ok => ok && showToast("You're in! 🏁", "success")),
  lastrace: el => { ui.round = Number(el.dataset.round); goTab("results"); },
  rider: el => showRiderSheet(Number(el.dataset.rider)),
  sheetback: () => sheetBack(),
  round: el => { ui.round = Number(el.dataset.round); renderAll(true); },
  rdGo: () => { ui.rdOff = false; ui.rdForce = !window.raceDayActive(); window.raceDayForce(ui.rdForce); goTab("results"); },
  // Back: return to the page Race Day was opened from (Results if opened there).
  rdOff: () => {
    const from = ui.rdFrom && ui.rdFrom !== "results" && document.getElementById(`page-${ui.rdFrom}`) ? ui.rdFrom : null;
    ui.rdForce = false; window.raceDayForce(false);
    if (from) { ui.rdOff = false; ui.rdFrom = null; goTab(from); }
    else { ui.rdOff = true; renderAll(true); }
  },
  rdOn: () => { ui.rdFrom = "results"; ui.rdOff = false; ui.rdForce = true; window.raceDayForce(true); renderAll(true); },
  trackmap: el => {
    const r = L.roundInfo(state, Number(el.dataset.round)), u = trackMapUrl(r);
    if (!r || !u) return;
    showSheet(`${esc(r.name)} track`, `<div class="trackmap${/\.svg(\?|$)/i.test(u) ? " drawing" : ""}"><img src="${esc(u)}" alt="${esc(r.name)} track map"></div>
      <div class="muted small" style="margin-top:8px">${esc([r.venue, r.city].filter((x, i, a) => x && a.indexOf(x) === i).join(" · "))}</div>`);
  },
  dview: el => { ui.draftView = el.dataset.v; renderAll(true); },
  dall: () => { ui.draftAll = true; renderAll(true); },
  breakdown: el => showBreakdown(Number(el.dataset.round), Number(el.dataset.team)),
  history: el => showHistory(Number(el.dataset.i)),
  pick: el => makePick(Number(el.dataset.rider)),
  standby: el => openStandbySheet(Number(el.dataset.team), Number(el.dataset.rider)),
  sbpick: el => {
    const team = Number(el.dataset.team), out = Number(el.dataset.out), rep = Number(el.dataset.rider);
    // Not needed yet (nobody on this team has missed a race) → say so first.
    const early = !riderOutTodos().some(t => Number(t.teamId) === team);
    const msg = (early ? `⚠️ You don't need a sub until ${L.riderName(state, out)} misses a race.\n\n` : "")
      + (early ? `🔒 ${L.riderName(state, rep)} gets locked in as the sub. This can’t be undone.` : `${L.riderName(state, rep)} fills in whenever ${L.riderName(state, out)} misses a race.\n\n🔒 This is final and can’t be undone.`);
    customConfirm(msg, () => addStandbyFor(team, out, rep),
      { title: `Use ${L.riderName(state, rep)}?`, okText: early ? "Set anyway" : "Yes, use him" });
  },
  unsub: (el, e) => { e.preventDefault(); removeStandbyFor(Number(el.dataset.team), Number(el.dataset.rider)); },
  // Admin
  adfocus: el => {
    const key = el.dataset.key;
    if (el.dataset.round) ui.adminRound = Number(el.dataset.round);
    ui.openDetails.add(key);
    renderAll(true);
    const d = document.querySelector(`#page-admin details[data-key="${key}"]`);
    if (d) { d.open = true; d.scrollIntoView({ behavior: "smooth", block: "start" }); }
  },
  runbot: async () => {
    showToast("Checking…");
    const r = await workerCall("/run").catch(() => null);
    const feed = r && r.engine && r.engine.feed;
    showToast(r && r.ok ? (feed && feed.length ? feed[0] : "Done. Nothing new to do.") : "Couldn't reach the server.", r && r.ok ? "success" : "error");
    refreshEngineStatus();
  },
  handseason: () => {
    const series = document.getElementById("hsSeries").value, year = Number(document.getElementById("hsYear").value);
    const plan = parseHandSchedule(document.getElementById("hsLines").value, series, year);
    if (typeof plan === "string") return showToast(plan, "error");
    customConfirm(`Set up ${year} ${L.SERIES_LABEL[series]} with ${plan.rounds.length} rounds, starting ${plan.rounds[0].name} on ${fmtDay(plan.first)}? The current season is archived if it has results.`, async () => {
      const r = await commit("hand-season", cur => {
        if ((cur.draftPicks || []).length && !L.seasonOver(cur, Date.now())) fail("The current season is still going.");
        if (L.scoredRounds(cur).length) L.archiveSeason(cur, Date.now());
        L.startSeason(cur, plan);
        pushFeed(cur, "📅", `${L.seasonTitle(cur)} is set up. ${plan.rounds.length} rounds starting with ${plan.rounds[0].name}.`);
      });
      if (r.ok) { showToast("Season set up. Rebuilding the rider pool…", "success"); workerCall("/run", { rebuildPool: true }).catch(() => {}); }
    }, { title: "Set up a season", okText: "Set it up" });
  },
  rebuildpool: () => customConfirm("Rebuild the rider pool from last season's Supercross and Motocross 450 results? Riders you added by hand are dropped.", async () => {
    showToast("Rebuilding the rider pool…");
    const r = await workerCall("/run", { rebuildPool: true }).catch(() => null);
    showToast(r && r.ok ? "Rider pool rebuilt." : "Couldn't reach the server.", r && r.ok ? "success" : "error");
  }, { title: "Rebuild rider pool", okText: "Rebuild" }),
  opennow: () => customConfirm(`${entryListConfirmed() ? "" : `⚠️ The ${(L.schedule(state)[0] || {}).name || "round 1"} entry list hasn't been posted yet, so the rider pool isn't confirmed (rookies may be missing). `}Start the draft with the ${inTeams().length} team${inTeams().length === 1 ? "" : "s"} that ${inTeams().length === 1 ? "is" : "are"} in?${state.teams.length > inTeams().length ? ` ${state.teams.length - inTeams().length} haven't said they're in and will sit this season out.` : ""} The order is drawn at random, everyone gets notified, and joining closes.`, () =>
    commit("open-draft", cur => {
      const ds = L.draftStatus(cur);
      if (ds.open || ds.started) fail("The draft is already open.");
      L.openDraft(cur, Date.now());
      pushFeed(cur, "🎲", `The draft is open! Order: ${cur.draftOrder.map(id => L.teamName(cur, id)).join(", ")}.`);
    }).then(r => r.ok && showToast("Draft opened! 🏁", "success")), { title: "Start the draft", okText: "Start it" }),
  reshuffle: () => commit("reshuffle", cur => {
    if (cur.draftPicks.length) fail("Picks have been made already.");
    cur.draftOrder = L.shuffle(cur.teams.map(t => t.id));
    pushFeed(cur, "🎲", `Draft order redrawn: ${cur.draftOrder.map(id => L.teamName(cur, id)).join(", ")}.`);
  }),
  undopick: () => {
    const last = state.draftPicks.slice().sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-1)[0];
    if (!last) return;
    customConfirm(`Undo ${L.teamName(state, last.teamId)}'s pick of ${L.riderName(state, last.riderId)}? They go back on the clock.`, () =>
      commit("undo-pick", cur => {
        const seqIdx = p => L.draftSequence(cur).findIndex(s => s.teamId === Number(p.teamId) && s.round === Number(p.round));
        const lastP = cur.draftPicks.slice().sort((a, b) => seqIdx(a) - seqIdx(b)).slice(-1)[0];
        cur.draftPicks = cur.draftPicks.filter(p => p !== lastP);
        if (cur.draftPicks.length) { const m = cur.draftPicks.reduce((x, p) => Math.max(x, p.at || 0), 0); void m; }
        pushFeed(cur, "↩️", `${L.teamName(cur, lastP.teamId)}'s pick of ${L.riderName(cur, lastP.riderId)} was undone.`);
      }), { title: "Undo pick", okText: "Undo" });
  },
  resetdraft: () => requirePin("Reset the draft? This clears every pick, sub and result for this season and starts the draft over. (Last season's history is kept.)", () =>
    commit("reset-draft", cur => {
      cur.draftPicks = []; cur.replacements = []; cur.roundResults = {}; cur.preWildcards = {};
      delete cur.meta.draftOpenedAt; delete cur.meta.draftOrderDrawnAt; delete cur.meta.draftCompletedAt;
      cur.meta.currentRound = 1;
      cur.autoResults.ingested = {};
      pushFeed(cur, "🎲", "The draft was reset. Jaren can start it again from Admin.");
    }).then(r => r.ok && showToast("Draft reset.", "success")), { title: "Reset draft" }),
  adminpick: () => { const id = Number(document.getElementById("adPickRider").value); if (id) makePick(id, true); },
  seths: () => {
    const h1 = Number(document.getElementById("adHs1").value) || 0;
    const h2el = document.getElementById("adHs2");
    const h2 = h2el ? Number(h2el.value) || 0 : 0;
    const h3el = document.getElementById("adHs3");
    const h3 = h3el ? Number(h3el.value) || 0 : 0;
    const n = Number(ui.adminRound);
    commit("holeshot", cur => {
      const rr = cur.roundResults[n];
      if (!rr) fail("That round isn't scored.");
      rr.holeshotRiderId = h1; rr.holeshotRiderId2 = h2; if (h3el) rr.holeshotRiderId3 = h3;
      L.recalcAll(cur);
    }).then(r => r.ok && showToast("Holeshot saved. Points updated.", "success"));
  },
  setwc: () => {
    const v = Number(document.getElementById("adWc").value);
    const n = Number(ui.adminRound);
    if (!(v >= 1 && v <= 22)) return showToast("Wildcard must be 1–22.", "error");
    commit("wildcard", cur => {
      const rr = cur.roundResults[n];
      if (rr && rr.positions) { rr.wildcardPosition = v; rr.wildcardReshuffle = 0; L.recalcAll(cur); }
      else { cur.preWildcards[n] = v; }
      pushFeed(cur, "", `${L.roundName(cur, n)} wildcard set to P${v}.`);
    }).then(r => r.ok && showToast("Wildcard saved.", "success"));
  },
  manualresults: () => {
    const rows = parsePasted(document.getElementById("adPaste").value);
    const n = Number(ui.adminRound);
    if (rows.length < 10) return showToast(`Found ${rows.length} riders. Need at least 10.`, "error");
    customConfirm(`Score ${L.roundName(state, n)} with ${rows.length} riders? Winner: ${rows[0].name}.`, () =>
      commit("manual-results", cur => {
        const story = L.applyResults(cur, n, rows, { manual: true, source: "entered by Jaren" });
        if (!story) fail("Couldn't match enough riders.");
        cur.autoResults.ingested[n] = { done: true, at: Date.now(), source: "manual" };
        pushFeed(cur, "🏁", `${L.roundName(cur, n)} is scored. Wildcard P${story.trail[story.trail.length - 1]}${story.winners.length ? ` → ${story.winners.join(" & ")}` : ""}.`);
        return story;
      }).then(r => { if (r.ok) { showToast("Round scored! 🏁", "success"); document.getElementById("adPaste").value = ""; } }),
      { title: "Score round", okText: "Score it" });
  },
  delresults: () => {
    const n = Number(ui.adminRound);
    openDialog({ title: "Delete results", message: `Delete ${L.roundName(state, n)}'s results?`, okText: "Delete", okClass: "red",
      html: `<label class="acct-row acct-toggle" style="margin-bottom:10px"><span>Fetch them again automatically</span><input type="checkbox" id="dlgRefetch" checked></label>`,
      onOk: () => {
        const refetch = document.getElementById("dlgRefetch").checked;
        commit("delete-results", cur => {
          delete cur.roundResults[n];
          if (refetch) delete cur.autoResults.ingested[n]; else cur.autoResults.ingested[n] = { skipped: true, at: Date.now() };
          L.recalcAll(cur);
        });
      } });
  },
  addteam: () => promptText("Add a team", "Their name as it shows in the league. They'll show as waiting until they sign in and say they're in.", "Name", v => { joinLeague(v, "Jaren", true); }),
  renameteam: el => { const id = Number(el.dataset.team); promptText("Rename team", "", "Name", v => { commit("rename-team", cur => { const t = L.team(cur, id); if (t) t.name = v; }); }, L.teamName(state, id)); },
  removeteam: el => {
    const id = Number(el.dataset.team);
    customConfirm(`Remove ${L.teamName(state, id)} from the league? Their picks and points this season go too.`, () =>
      commit("remove-team", cur => {
        cur.teams = cur.teams.filter(t => t.id !== id);
        cur.draftOrder = cur.draftOrder.filter(x => Number(x) !== id);
        cur.draftPicks = cur.draftPicks.filter(p => Number(p.teamId) !== id);
        cur.replacements = cur.replacements.filter(p => Number(p.teamId) !== id);
        L.recalcAll(cur);
      }), { title: "Remove team", okText: "Remove", okClass: "red" });
  },
  adminstandby: () => {
    const tid = Number(document.getElementById("adSbTeam").value);
    const slots = L.teamSlots(state, tid);
    if (!slots.length) return showToast("That team has no riders yet.", "error");
    showSheet(`Standby · ${esc(L.teamName(state, tid))}`, slots.map(s => `<div class="row tap" data-act="standby" data-team="${tid}" data-rider="${s.chain[s.chain.length - 1]}"><span class="slot-tag">R${s.round}</span><div class="row-main"><div class="row-title"><span class="t">${esc(s.chain.map(id => L.riderName(state, id)).join(" → "))}</span></div></div><span class="muted">›</span></div>`).join(""));
  },
  addrider: () => promptText("Add rider", "Full name, e.g. Haiden Deegan.", "Rider name", v => { commit("add-rider", cur => { if (L.resolveRider(cur, v)) fail("That rider is already in the pool."); L.addRider(cur, v); }); }),
  addalias: () => openDialog({ title: "Name alias", message: "If the results site spells a rider differently, map that spelling to the rider.", okText: "Save",
    html: `<input class="input" id="dlgAlias" placeholder="Spelling on the results site" style="margin-bottom:8px"><select class="input" id="dlgAliasRider" style="margin-bottom:12px">${L.rankedRiders(state).map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join("")}</select>`,
    onOk: () => {
      const alias = document.getElementById("dlgAlias").value.trim(), rid = Number(document.getElementById("dlgAliasRider").value);
      if (!alias) { setDialogMsg("Type the spelling."); return false; }
      commit("alias", cur => { cur.riderAliases.push({ alias, riderId: rid }); });
    } }),
  renamerider: el => { const id = Number(el.dataset.rider); promptText("Rename rider", "", "Name", v => { commit("rename-rider", cur => { const r = L.rider(cur, id); if (r) r.name = v; }); }, L.riderName(state, id)); },
  removerider: el => {
    const id = Number(el.dataset.rider);
    if (L.riderInUse(state, id)) return showToast("That rider is on a team.", "error");
    customConfirm(`Keep ${L.riderName(state, id)} out of the pool? (Stays out next season too. Comes back if he races.)`, () => commit("keep-out", cur => { const e = L.keepOut(cur, id, "Kept out by Jaren", Date.now()); if (e) fail(e); }), { okText: "Keep out", okClass: "red" });
  },
  putback: el => { const n = el.dataset.name; commit("put-back", cur => L.putBack(cur, n)); },
  riderphoto: el => pickRiderPhoto(Number(el.dataset.rider)),
  riderphotodel: el => {
    const id = Number(el.dataset.rider);
    workerCall("/photo", { riderId: id, remove: true }).catch(() => {});
    commit("rider-photo", cur => { const r = cur.riders.find(x => x.id === id); if (r) { r.photo = ""; delete r.photoManual; r.photoAt = 0; } });
  },
  rtab: el => {
    ui.riderTab = el.dataset.v;
    const body = document.getElementById("sheetBody");
    body.querySelectorAll('[data-act="rtab"]').forEach(b => b.classList.toggle("on", b.dataset.v === ui.riderTab));
    body.querySelector(".rpane-stats")?.classList.toggle("hidden", ui.riderTab === "news");
    body.querySelector(".rpane-news")?.classList.toggle("hidden", ui.riderTab !== "news");
    const top = sheetStack[sheetStack.length - 1];
    if (top && typeof top.content === "function") top.painted = top.content();
  },
  careerall: () => { ui.careerAll = !ui.careerAll; const h = document.querySelector("#sheetBody [data-rinfo]"); if (h) refreshRiderPanes(h.dataset.rinfo); },
  story: el => {
    const h = document.querySelector("#sheetBody [data-rinfo]");
    const name = h && h.dataset.rinfo, info = name && riderInfoCache[name] && riderInfoCache[name].data;
    const n = info && (info.news || []).find(x => x.url === el.dataset.url);
    if (n) { const ms = n.mentions || [n.mention]; showStorySheet(n, name, ms[((ui.newsIdx || {})[n.url] || 0) % ms.length]); }
  },
  storynext: el => { ui.storyIdx = (ui.storyIdx + Number(el.dataset.d) + ui.storyCount) % ui.storyCount; paintSheet(); },
  teamview: el => { ui.teamView = el.dataset.v; if (ui.teamView === "mine" && !myTeams().includes(ui.team)) ui.team = myTeams()[0]; renderAll(true); },
  teamlabel: el => {
    const id = Number(el.dataset.team), t = teamById(id);
    openDialog({ title: "Team name", message: "Everyone sees it. Leave blank to remove.", okText: "Save", input: { placeholder: "e.g. Holeshot Hunters", value: t.label || "" },
      onOk: v => { const label = String(v || "").trim().slice(0, 28); commit("team-label", cur => { const x = cur.teams.find(y => y.id === id); if (x) { if (label) x.label = label; else delete x.label; } }).then(r => r.ok && showToast(label ? "Team name saved." : "Team name removed.", "success")); } });
  },
  teamwall: el => pickTeamWall(Number(el.dataset.team)),
  wallpos: el => openWallPos(Number(el.dataset.team)),
  walldel: el => {
    const id = Number(el.dataset.team);
    customConfirm("Remove your team photo?", () => {
      workerCall("/photo", { riderId: `team-${id}`, remove: true }).catch(() => {});
      commit("team-wall", cur => { const x = cur.teams.find(y => y.id === id); if (x) { delete x.wall; delete x.wallPos; } });
    }, { title: "Team photo", okText: "Remove" });
  },
  wallpick: (el, e) => {
    const box = el.getBoundingClientRect();
    const x = Math.round(Math.min(100, Math.max(0, (e.clientX - box.left) / box.width * 100)));
    const y = Math.round(Math.min(100, Math.max(0, (e.clientY - box.top) / box.height * 100)));
    ui.wallPos = `${x}% ${y}%`;
    const dot = el.querySelector(".wall-dot"); dot.style.left = x + "%"; dot.style.top = y + "%";
    document.getElementById("wallPreview").style.backgroundPosition = ui.wallPos;
  },
  wallsave: el => {
    const id = Number(el.dataset.team), pos = ui.wallPos;
    commit("team-wall", cur => { const x = cur.teams.find(y => y.id === id); if (x) x.wallPos = pos; }).then(r => { if (r.ok) { closeSheet("sheet"); showToast("Team photo saved.", "success"); } });
  },
  nnext: el => {
    const url = el.dataset.url, h = document.querySelector("#sheetBody [data-rinfo]");
    const info = h && riderInfoCache[h.dataset.rinfo] && riderInfoCache[h.dataset.rinfo].data;
    const n = info && (info.news || []).find(x => x.url === url);
    if (!n || !n.mentions) return;
    ui.newsIdx[url] = ((ui.newsIdx[url] || 0) + 1) % n.mentions.length;
    const i = ui.newsIdx[url], item = el.closest(".news-item");
    item.querySelector(".news-quote").textContent = `“${n.mentions[i]}”`;
    el.querySelector("span").textContent = `${i + 1}/${n.mentions.length}`;
    const top = sheetStack[sheetStack.length - 1];
    if (top && typeof top.content === "function") top.painted = top.content();
  },
  rfollow: el => {
    const acct = myAccount(); if (!acct) return;
    const id = Number(el.dataset.rider), r = (state.riders || []).find(x => x.id === id);
    const list = (acct.followRiders || []).map(Number);
    const on = !list.includes(id);
    acct.followRiders = on ? list.concat(id) : list.filter(x => x !== id);
    saveAccount(acct);
    el.classList.toggle("on", on); el.textContent = on ? "🔔" : "🔕";
    const top = sheetStack[sheetStack.length - 1];
    if (top && typeof top.content === "function") top.painted = top.content();
    showToast(on ? `You'll get a buzz when there's news about ${r ? r.name.split(" ").pop() : "him"}.` : "News alerts off.", on ? "success" : "");
  },
  cseries: el => {
    ui.careerSeries = new Set([el.dataset.v]); // one series at a time
    ui.careerAll = false;
    const h = document.querySelector("#sheetBody [data-rinfo]"); if (h) refreshRiderPanes(h.dataset.rinfo);
  },
  savesettings: () => {
    const nums = sel => [...document.querySelectorAll(sel)].map(i => Number(i.value) || 0);
    const pts = nums("#adPts label:not(:last-child) input");
    const rev = nums("#adRev input");
    const g = id => Number(document.getElementById(id).value);
    const next = { pointsTable: [0, ...pts], reversePointsTable: [0, ...rev], pointsLowerTier: g("adLower"), wildcardBonus: g("adWcB"), wildcardMin: g("adWcMin"), wildcardMax: g("adWcMax"), holeshotBonus: g("adHsB"), standbyPercent: g("adSb"), draftLeadDays: g("adLead") };
    if (next.wildcardMin > next.wildcardMax) return showToast("Wildcard range is backwards.", "error");
    commit("settings", cur => {
      cur.settings = Object.assign({}, cur.settings, next);
      L.recalcAll(cur);
    }).then(r => r.ok && showToast("Saved. All rounds rescored.", "success"));
  },
  resetpin: el => {
    const a = allAccounts().find(x => x.id === el.dataset.acct);
    if (a) customConfirm(`Reset ${a.name}'s PIN? They'll choose a new one next time they sign in.`, async () => { a.pinHash = ""; await saveAccount(a); showToast("PIN reset.", "success"); renderAll(true); }, { title: "Reset PIN", okText: "Reset" });
  },
  kidremove: el => {
    const a = allAccounts().find(x => x.id === el.dataset.acct), id = Number(el.dataset.team);
    if (!a) return;
    const nm = L.teamName(state, id);
    customConfirm(`Take ${nm} off ${a.name}'s account? ${a.name} won't run ${nm}'s team or get its alerts.`, async () => {
      a.kidTeamIds = (a.kidTeamIds || []).map(Number).filter(x => x !== id);
      if (a.kidAdded) delete a.kidAdded[id];
      await saveAccount(a); showToast(`${nm} removed from ${a.name}.`, "success"); renderAll(true);
    }, { title: "Remove kid", okText: "Remove", okClass: "red" });
  },
  removeacct: el => {
    const a = allAccounts().find(x => x.id === el.dataset.acct);
    if (a) customConfirm(`Remove ${a.name}'s account? Their team stays. They can sign in again.`, async () => { a.deleted = true; await saveAccount(a); renderAll(true); }, { title: "Remove account", okText: "Remove", okClass: "red" });
  },
  loadbackups: async () => { const r = await workerCall("/backups").catch(() => null); backups = (r && r.backups) || []; renderAll(true); },
  restore: el => {
    const key = el.dataset.key;
    customConfirm("Restore this backup? The league goes back to exactly how it was then (accounts are kept).", async () => {
      const r = await workerCall("/backup", { key }).catch(() => null);
      const b = r && r.backup && r.backup.state;
      if (!b) return showToast("Couldn't load that backup.", "error");
      const res = await commit("restore", cur => {
        new Set([...Object.keys(cur), ...Object.keys(b)]).forEach(k => { if (!SERVER_ONLY.has(k)) cur[k] = b[k]; });
        normalize(cur);
        pushFeed(cur, "", "The league was restored from a backup.");
      });
      if (res.ok) showToast("Restored.", "success");
    }, { title: "Restore backup", okText: "Restore" });
  },
  export: () => {
    const copy = clone(state); delete copy.accounts;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(copy, null, 2)], { type: "application/json" }));
    a.download = `fantasy-smx-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  }
};
document.addEventListener("click", e => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const fn = ACTIONS[el.dataset.act];
  if (el.tagName === "A") e.preventDefault();
  if (fn) fn(el, e);
});

// Results pasted from the official site or typed by hand → [{position, name}]
function parsePasted(text) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  let auto = 1;
  lines.forEach(line => {
    const cols = line.split(/\t|\s{2,}/).map(c => c.trim()).filter(Boolean);
    let pos = 0, name = "";
    // A copied table row: position first, then the rider somewhere after it.
    const known = cols.length >= 3 && /^\d{1,2}$/.test(cols[0]) ? cols.slice(1).find(c => L.resolveRider(state, c.replace(/^#?\d+\s+/, ""))) : null;
    if (known) {
      pos = Number(cols[0]); name = known.replace(/^#?\d+\s+/, "");
      if (!rows.some(r => r.position === pos)) { rows.push({ position: pos, name }); auto = pos + 1; }
      return;
    }
    const m = line.match(/^(\d{1,2})[\s.)\-:\t]+(.+)$/);
    if (m) { pos = Number(m[1]); name = m[2].split(/\t|\s{2,}/)[0]; }
    else if (cols.length >= 2 && /^\d{1,2}$/.test(cols[0])) { pos = Number(cols[0]); name = cols[1]; }
    else if (/^[A-Za-z][A-Za-z .'\-]+$/.test(line)) { pos = auto; name = line; }
    name = name.replace(/^#?\d+\s+/, "").replace(/\s+\d.*$/, "").trim();
    if (!pos || !/[A-Za-z]{2}/.test(name) || rows.some(r => r.position === pos)) return;
    rows.push({ position: pos, name });
    auto = pos + 1;
  });
  if (rows.length >= 10) return rows.sort((a, b) => a.position - b.position);
  // A table copied off the results site comes out a cell per line. Riders are
  // in finishing order, so number them as they appear: any known rider, or a
  // name-like cell right after a racing number (a rookie we don't know yet).
  const toks = String(text || "").split(/[\t\r\n]+/).map(t => t.trim()).filter(Boolean);
  const out = [];
  toks.forEach((t, i) => {
    const nm = t.replace(/^#?\d+\s+/, "");
    const known = L.resolveRider(state, nm);
    const nameLike = /^[A-Za-z][A-Za-z.'\-]*(\s+[A-Za-z][A-Za-z.'\-]*)+$/.test(nm) && toks.slice(Math.max(0, i - 3), i).some(x => /^\d{1,3}$/.test(x));
    if ((known || nameLike) && !out.some(r => L.normName(r.name) === L.normName(nm))) out.push({ position: out.length + 1, name: nm });
  });
  return out.length > rows.length ? out.slice(0, 40) : rows.sort((a, b) => a.position - b.position);
}

// ─── Draft pick ─────────────────────────────────────────────────────────────
function makePick(riderId, asAdmin) {
  const ds = L.draftStatus(state);
  if (!ds.open || !ds.next) return showToast("The draft isn't open.", "error");
  const next = ds.next;
  if (!asAdmin && !myTeams().includes(next.teamId)) return showToast("It's not your pick.", "error");
  const err = L.validatePick(state, next.teamId, next.round, riderId);
  if (err) return showToast(err, "error");
  customConfirm(`${L.riderName(state, riderId)} → ${L.teamName(state, next.teamId)}${next.round === 3 ? " as the Reverse Pick" : ""}.`, () =>
    commit("pick", cur => {
      const d = L.draftStatus(cur);
      if (!d.open || !d.next || d.next.teamId !== next.teamId || d.next.round !== next.round) fail("The draft moved on. Take another look.");
      const e = L.validatePick(cur, next.teamId, next.round, riderId);
      if (e) fail(e);
      L.addPick(cur, next.teamId, next.round, riderId, Date.now(), { by: (myAccount() || {}).id || "" });
      pushFeed(cur, "", `${L.teamName(cur, next.teamId)} took ${L.riderName(cur, riderId)} (${L.pickLabel(next)}).`);
      if (L.draftStatus(cur).complete) {
        const wc1 = L.announceFirstWildcard(cur);
        pushFeed(cur, "✅", `The draft is complete. Good luck this season!${wc1 ? ` ${L.schedule(cur)[0].name} wildcard: P${wc1}.` : ""}`, { kind: "draft-done", notify: "all" });
      }
    }).then(r => { if (r.ok) { showToast("Pick is in! ✅", "success"); ui.draftQuery = ""; } }),
    { title: `Draft ${L.riderName(state, riderId)}?`, okText: "Draft him" });
}

// ─── Standbys ───────────────────────────────────────────────────────────────
// A rider's form in one short line: last race, season average, races run.
function riderStatsLine(r) {
  const scored = L.scoredRounds(state);
  if (!scored.length) return r.rank ? `Ranked #${r.rank} from last season` : "";
  const fin = scored.map(rr => Number((rr.positions || {})[r.id] || 0));
  const raced = fin.filter(Boolean);
  const lastF = fin[fin.length - 1];
  const avg = raced.length ? (raced.reduce((x, y) => x + y, 0) / raced.length).toFixed(1) : "";
  return [lastF ? `Last race P${lastF}` : "Missed last race", avg ? `Avg P${avg}` : "", `Raced ${raced.length} of ${scored.length}`, raced.length ? `Best P${Math.min(...raced)}` : ""].filter(Boolean).join(" · ");
}
// The "pick a sub" screen — built to be one obvious tap: the best choice on
// top, everyone else underneath. Riders who actually raced last time first
// (they're healthy), then by ranking.
function openStandbySheet(teamId, outRiderId) {
  const last = L.scoredRounds(state).slice(-1)[0];
  const lastPos = id => last ? Number((last.positions || {})[id] || 0) : 0;
  const pool = L.rankedRiders(state).filter(r => L.standbyPool(state, teamId, outRiderId).some(p => p.id === r.id))
    .sort((a, b) => (lastPos(a.id) || 99) - (lastPos(b.id) || 99) || (a.rank || 999) - (b.rank || 999));
  const own = myAccount() && Number(myAccount().teamId) === teamId;
  const outName = L.riderName(state, outRiderId);
  const pct = L.settings(state).standbyPercent;
  const why = r => riderStatsLine(r);
  const best = pool[0];
  const row = r => `<div class="row tap" data-act="rider" data-rider="${r.id}" data-name="${esc(L.normName(r.name))}">${riderPic(r.id)}<div class="row-main"><div class="row-title"><span class="t">${esc(r.name)}</span></div><div class="row-sub wrap">${esc(why(r))}</div></div><button class="btn sm primary" data-act="sbpick" data-team="${teamId}" data-out="${outRiderId}" data-rider="${r.id}">Use</button></div>`;
  showSheet(`Pick a sub`, `
    <div class="sub-explain">${riderOutTodos().some(t => Number(t.teamId) === teamId) ? `<b>${riderLink(outRiderId, outName)}</b> missed ${last ? esc(L.roundName(state, last.round)) : "the last race"}. Choose a rider to fill in for ${own ? "you" : esc(L.teamName(state, teamId))}.` : `Choose who fills in if <b>${riderLink(outRiderId, outName)}</b> misses a race.`}
      <div class="row-sub wrap" style="margin-top:6px">Scores ${pct}% when ${esc(shortName(outName))} misses.</div></div>
    ${best ? `<div class="sub-best"><div class="sub-best-k">Best choice</div><div class="inline tap" data-act="rider" data-rider="${best.id}" style="gap:10px">${riderPic(best.id, 44)}<div><div class="sub-best-name">${esc(best.name)}</div><div class="row-sub wrap">${esc(why(best))}</div></div></div>
      <button class="btn primary sub-go" data-act="sbpick" data-team="${teamId}" data-out="${outRiderId}" data-rider="${best.id}">Use ${esc(best.name)}</button></div>
      ${pool.length > 1 ? `<div class="sheet-label">Or pick someone else</div>
      <input class="search" id="sbSearch" placeholder="Search riders" autocomplete="off" style="margin-bottom:6px">
      <div id="sbList">${pool.slice(1).map(row).join("")}</div>` : ""}` : `<div class="empty small">No riders are available to sub in.</div>`}`);
}
// Sub search (delegated, so it still works after coming back from a rider).
document.addEventListener("change", e => {
  if (e.target && e.target.classList && e.target.classList.contains("kid-add") && e.target.value) {
    const sel = e.target, a = allAccounts().find(x => x.id === sel.dataset.acct), id = Number(sel.value);
    sel.value = "";
    if (!a) return;
    const nm = L.teamName(state, id);
    const others = FSMXCore.managersOfTeam({ accounts: accountsMap() }, id).filter(x => x.id !== a.id).map(x => x.name);
    customConfirm(`Add ${nm} as a kid on ${a.name}'s account? ${a.name} gets a notification and can run ${nm}'s team.${others.length ? `\n\n${others.join(" & ")} will still run it too.` : ""}`, async () => {
      a.kidTeamIds = [...new Set([...(a.kidTeamIds || []).map(Number), id])];
      a.kidsAsked = true;
      if (a.id !== (myAccount() || {}).id) a.kidAdded = Object.assign({}, a.kidAdded || {}, { [id]: Date.now() });
      await saveAccount(a); showToast(`${a.name} now runs ${nm}'s team. They've been notified.`, "success"); renderAll(true);
    }, { title: "Add kid", okText: "Add" });
    return;
  }
  if (e.target && e.target.id === "otherTeam" && e.target.value) { ui.teamView = "all"; ui.team = Number(e.target.value); renderAll(true); scrollTo(0, 0); }
});
document.addEventListener("input", e => {
  if (e.target.id !== "sbSearch") return;
  const q = L.normName(e.target.value);
  document.querySelectorAll("#sbList [data-name]").forEach(r => { r.style.display = !q || r.dataset.name.includes(q) ? "" : "none"; });
});
function addStandbyFor(teamId, outId, repId) {
  sheetDone();
  commit("standby", cur => {
    const e = L.addStandby(cur, teamId, outId, repId);
    if (e) fail(e);
    L.recalcAll(cur);
    pushFeed(cur, "🤕", `${L.teamName(cur, teamId)}: ${L.riderName(cur, repId)} is standing by for ${L.riderName(cur, outId)}.`);
  }).then(r => r.ok && showToast(`Done ✅ ${shortName(L.riderName(state, repId))} fills in for ${shortName(L.riderName(state, outId))}.`, "success"));
}
function removeStandbyFor(teamId, repId) {
  if (!isAdmin()) return showToast("Subs are final. Ask Jaren if it was a mistake.", "error");
  customConfirm(`Remove ${L.riderName(state, repId)} as a standby?`, () =>
    commit("standby-remove", cur => { const e = L.removeStandby(cur, teamId, repId); if (e) fail(e); L.recalcAll(cur); }).then(r => r.ok && showToast("Sub removed.", "success")),
    { title: "Remove sub", okText: "Remove" });
}

// ─── Joining the league (open until the draft, reopens after the season) ───
async function joinLeague(name, addedBy, pending) {
  name = String(name || "").trim().replace(/\s+/g, " ").slice(0, 24);
  if (name.length < 2) { showToast("Type a name.", "error"); return null; }
  const admin = isAdmin();
  const res = await commit("join", cur => {
    if (!L.phase(cur, Date.now()).joinOpen && !admin) fail("Joining is closed while the season is on. It reopens after the last race.");
    if (cur.teams.some(t => L.normName(t.name) === L.normName(name))) fail(`${name} is already in the league.`);
    const back = (cur.sittingOut || []).find(t => L.normName(t.name) === L.normName(name));
    if (back) { L.setInOut(cur, back.id, "in"); pushFeed(cur, "", `${back.name} is back in!`); return back.id; }
    const id = cur.teams.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0) + 1;
    cur.teams.push({ id, name });
    if (!cur.draftOrder.map(Number).includes(id)) cur.draftOrder.push(id);
    if (!pending) L.setInOut(cur, id, "in");
    pushFeed(cur, "", addedBy ? `${addedBy} added ${name} to the league.` : `${name} joined the league!`);
    return id;
  });
  if (res.ok) { state = normalize(state); if (!teamById(res.result)) state.teams.push({ id: res.result, name }); }
  return res.ok ? res.result : null;
}

// ─── Sheets: round breakdown + history ─────────────────────────────────────
// ─── Team / rider details (tap any team or rider anywhere) ──────────────────
function showTeamSheet(teamId) {
  if (!teamById(teamId)) return;
  showSheet(`${avatar(teamId)} ${esc(L.teamName(state, teamId))}`, () => `<div class="sheet-cards">${teamWall(teamId, true) || (teamLabel(teamId) ? `<div class="team-label-line">${esc(teamLabel(teamId))}</div>` : "")}${teamCard(teamId, { inSheet: true })}${teamRoundsCard(teamId)}</div>`);
}
function showRiderSheet(riderId, opts) {
  const r = L.riderById ? L.riderById(state, riderId) : (state.riders || []).find(x => Number(x.id) === riderId);
  if (!r) return;
  const a = L.riderAvailability(state, riderId);
  const own = [];
  a.r1Teams.forEach(id => own.push({ id, how: `Round 1 · Pick ${draftSpot(id, 1)}` }));
  a.r2Teams.forEach(id => own.push({ id, how: `Round 2 · Pick ${draftSpot(id, 2)}` }));
  a.reverseTeams.forEach(id => own.push({ id, how: `💣 Reverse Pick · ${draftSpot(id, 3)}` }));
  state.teams.forEach(t => L.teamSlots(state, t.id).forEach(sl => { if (sl.chain.indexOf(riderId) > 0) own.push({ id: t.id, how: `Standby for ${shortName(L.riderName(state, sl.riderId))}` }); }));
  const scored = L.scoredRounds(state);
  const lv = liveNow();
  const finishes = scored.map(rr => Number((rr.positions || {})[riderId] || 0));
  const raced = finishes.filter(Boolean);
  const avg = raced.length ? (raced.reduce((x, y) => x + y, 0) / raced.length).toFixed(1) : "–";
  ui.riderTab = (opts && opts.tab) || "stats"; ui.careerAll = false; ui.careerSeries = null; ui.newsIdx = {};
  showSheet(esc(r.name), () => {
    const rr = (state.riders || []).find(x => Number(x.id) === riderId) || r;
    const tabs = `<div class="seg" style="margin-bottom:12px"><button class="${ui.riderTab !== "news" ? "on" : ""}" data-act="rtab" data-v="stats">Stats</button><button class="${ui.riderTab === "news" ? "on" : ""}" data-act="rtab" data-v="news">News</button></div>`;
    const admin = isAdmin() ? `<div class="sheet-label">Admin</div><div class="hero-row" style="margin-top:0"><button class="btn sm" data-act="riderphoto" data-rider="${riderId}">${rr.photoManual ? "Change photo" : "Upload photo"}</button>${rr.photoManual ? `<button class="btn sm" data-act="riderphotodel" data-rider="${riderId}">Use automatic photo</button>` : ""}${!L.riderInUse(state, riderId) ? `<button class="btn sm red" data-act="removerider" data-rider="${riderId}">Keep out of pool</button>` : ""}</div><div class="tiny muted" style="margin-top:6px">Photo: square, 400 × 400 px, face centered.</div>` : "";
    return `<div data-rinfo="${esc(r.name)}"></div>
    <div class="rider-hero">${riderPic(riderId, 96)}<div style="flex:1;min-width:0"><div class="rider-hero-name">${esc(r.name)}</div>${r.rank ? `<div class="row-sub">Pool rank #${r.rank}</div>` : ""}${own.filter(o => !/^Standby/.test(o.how)).map(o => `<div class="rider-drafted">${esc(o.how.replace(/^💣 Reverse Pick · /, "💣 Reverse · ").replace(/^Round \d · Pick /, "Pick "))} · ${teamLink(o.id)}</div>`).join("")}</div>${myAccount() ? `<button class="rbell ${followsRider(riderId) ? "on" : ""}" data-act="rfollow" data-rider="${riderId}" aria-label="News alerts">${followsRider(riderId) ? "🔔" : "🔕"}</button>` : ""}</div>
    ${tabs}
    <div class="rpane-news ${ui.riderTab === "news" ? "" : "hidden"}"><div id="rnews">${newsHtml(r)}</div></div>
    <div class="rpane-stats ${ui.riderTab === "news" ? "hidden" : ""}">
    ${scored.length ? `<div class="stat-row" style="margin-top:0">
      <div class="stat"><span>Avg finish</span><b>${raced.length ? "P" + avg : "–"}</b></div>
      <div class="stat"><span>Best</span><b>${raced.length ? "P" + Math.min(...raced) : "–"}</b></div>
      <div class="stat"><span>Raced</span><b>${raced.length}/${scored.length}</b></div>
    </div>` : ""}
    ${lv && lv.positions[riderId] ? `<div class="warn-row live-row"><span style="color:var(--accent)">●</span> <div class="grow">Running <b>P${lv.positions[riderId]}</b> right now in ${esc(lv.session)}</div></div>` : ""}
    ${own.length ? `<div class="sheet-label">On these teams</div>${own.map(o => `<div class="row tap" data-act="team" data-team="${o.id}"><div class="row-main"><div class="row-title"><span class="t">${esc(L.teamName(state, o.id))}</span></div><div class="row-sub">${esc(o.how)}</div></div><span class="chev">›</span></div>`).join("")}` : ""}
    ${scored.length ? `<div class="sheet-label">This season</div>
      ${scored.slice().reverse().map(rr => { const f = Number((rr.positions || {})[riderId] || 0); const hs = L.holeshotIds(rr).includes(riderId); return `<div class="row" style="min-height:0;padding:9px 0"><div class="row-main"><div class="row-title"><span class="t">${esc(L.roundName(state, rr.round))}</span>${hs ? `<span class="tag">HS</span>` : ""}${L.wildcardPositions(rr).includes(f) && f ? `<span class="tag">WC</span>` : ""}</div></div><div class="row-end"><div class="num sm">${f ? "P" + f : "—"}</div><div class="delta">${f ? L.pointsForFinish(state, f) + " pts" : "didn't race"}</div></div></div>`; }).join("")}` : ""}
    <div class="sheet-label">Past seasons</div>
    <div id="rcareer">${careerHtml(r)}</div></div>
    ${admin}`;
  });
}
function showBreakdown(round, teamId) {
  const rr = state.roundResults[round];
  if (!rr) return;
  const sc = L.scoreRound(state, rr);
  const ln = sc.lines[teamId];
  if (!ln) return;
  const rows = ln.slots.map(s => `<div class="row tap" data-act="rider" data-rider="${s.riderId}"><span class="slot-tag">R${teamSlotRound(teamId, s.originalRiderId)}</span>${riderPic(s.riderId, 36)}<div class="row-main"><div class="row-title"><span class="t">${esc(L.riderName(state, s.riderId))}</span>${s.usedStandby ? `<span class="pill blue">standby ${L.settings(state).standbyPercent}%</span>` : ""}</div>
      <div class="row-sub">${s.finish ? `P${s.finish} · ${s.base} pts${s.hs ? ` · holeshot +${s.hs}` : ""}${s.wc ? ` · wildcard +${s.wc}` : ""}` : "Didn't race"}</div></div><div class="num sm">${s.pts}</div></div>`);
  if (ln.reverse) rows.push(`<div class="row tap" data-act="rider" data-rider="${ln.reverse.riderId}"><span class="slot-tag rev" title="Reverse Pick">💣</span>${riderPic(ln.reverse.riderId, 36)}<div class="row-main"><div class="row-title"><span class="t">${esc(L.riderName(state, ln.reverse.riderId))}</span></div><div class="row-sub">${ln.reverse.finish ? `P${ln.reverse.finish}` : "Didn't race"}</div></div><div class="num sm">${ln.reverse.pts}</div></div>`);
  rows.push(`<div class="row"><div class="row-main"><div class="row-title">Total</div></div><div class="num">${ln.total}</div></div>`);
  showSheet(`${esc(L.teamName(state, teamId))} · ${esc(L.roundName(state, round))}`, rows.join(""));
}
function teamSlotRound(teamId, riderId) { const s = L.teamSlots(state, teamId).find(x => x.riderId === riderId); return s ? s.round : ""; }
function showHistory(i) {
  const h = state.seasonHistory[i];
  if (!h) return;
  const teams = (h.teams || []).slice().sort((a, b) => b.totalPoints - a.totalPoints);
  const awards = (h.awards || []).length ? `<div class="sheet-section-head" style="margin-top:0"><span>Awards</span></div>${h.awards.map(a => `<div class="row" style="min-height:0;padding:9px 2px"><div class="row-main"><div class="row-sub" style="text-transform:uppercase;letter-spacing:.6px;font-size:11px;font-weight:800">${esc(a.k)}</div><div class="row-title"><span class="t">${esc(a.who)}</span></div></div><span class="muted small">${esc(a.what)}</span></div>`).join("")}<div class="sheet-section-head"><span>Final standings</span></div>` : "";
  showSheet(`${esc(h.year)} ${h.type === "motocross" ? "Pro Motocross" : h.type === "smx" ? "SMX Playoffs" : "Supercross"}`,
    awards + teams.map((t, j) => {
      const roster = (h.rosters || []).find(r => r.id === t.id);
      return `<div class="row"><span class="rank ${j < 3 ? "r" + (j + 1) : ""}">${j + 1}</span><div class="row-main"><div class="row-title"><span class="t">${esc(t.name)}</span></div><div class="row-sub">${roster ? esc(roster.picks.map(p => p.name).join(" · ")) : ""}</div></div><div class="num sm">${t.totalPoints}</div></div>`;
    }).join(""));
}
// ═══════════════════════════════════════════════════
//  APP SHELL — install as an app → sign in → notifications on
// ═══════════════════════════════════════════════════
// The league runs as an installed app so every phone can get push alerts
// (iPhones only allow web push for Home Screen apps). Each device signs in to
// one family account; that account can edit its own team plus any kids'
// teams it manages. Alerts come from the Cloudflare worker (worker/worker.js),
// which reads the same league document and uses the same notify-core.js rules.
const PUSH_API = "https://fantasy-smx-push.jarens-contests.workers.dev";
const VAPID_PUBLIC_KEY = "BCS-NAOjbx_Pf2fDQ3qZfjq4ddm3pM18PHp7lDt6D-ys2kMK1npI8pTzM3ecctfJI8wHv-itFuo5XXr8CS__6o8";
const SESSION_KEY = STORAGE_KEY + "_session";
const PUSH_SYNC_KEY = STORAGE_KEY + "_pushsync";
const BROWSER_PASS_KEY = "fsmx_browser_pass";
const APP_URL = "https://jeells96.github.io/FantasySuperMotocross/";

let remoteAccounts = null;        // accounts from the latest server snapshot
let remoteTeams = null;
let remoteLoaded = false;
let deferredInstallPrompt = null;
let commissionerOverrideUntil = 0;
let gateState = { step: null, view: null, teamId: null, accountId: null, pin: "", pin1: "", error: "", creating: null };
let pendingDeepLink = null;
let swRegistration = null;
let appReady = false;

// ─── Accounts ───────────────────────────────────────────────────────────────
function accountsMap(){ return remoteAccounts || state.accounts || {}; }
function allAccounts(){ return FSMXCore.accountsList({ accounts: accountsMap() }); }
function gateTeams(){ return ((remoteTeams && remoteTeams.length ? remoteTeams : state.teams) || []).concat(state.sittingOut || []); }
function getSession(){ try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch(e){ return null; } }
function setSession(accountId){
  const copy = accountsMap()[accountId] || null;
  try { localStorage.setItem(SESSION_KEY, JSON.stringify({ accountId, at: Date.now(), copy })); } catch(e){}
  tellServiceWorkerAccount(accountId);
}
function clearSession(){ try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(PUSH_SYNC_KEY); } catch(e){} }
function myAccount(){
  const s = getSession();
  if(!s) return null;
  const live = allAccounts().find(a => a.id === s.accountId);
  if(live) return live;
  // Not in the league copy (yet, or it got lost) — use this phone's own copy
  // unless the commissioner deliberately removed the account.
  const raw = accountsMap()[s.accountId];
  if(raw && raw.deleted) return null;
  return s.copy && s.copy.id === s.accountId ? s.copy : null;
}
function myTeamIds(){ return FSMXCore.teamsForAccount(myAccount()); }
// Jaren is the league's one and only admin.
function isAdmin(){ return FSMXCore.isAdminAccount(myAccount()); }
function adminName(){ return teamById(FSMXCore.ADMIN_TEAM_ID)?.name || "Jaren"; }
function commissionerMode(){ return isAdmin(); }
function grantCommissionerOverride(){ /* admin rights come from the account now */ }
function canEditTeam(teamId){ return isAdmin() || myTeamIds().includes(Number(teamId)); }
function showAdminOnly(msg, title){
  customConfirm(msg || `Only ${adminName()} (admin) can do this.`, () => {}, { title: title || "🔒 Admin only", okText: "OK", okClass: "secondary", noCancel: true });
}

function onAccountsSnapshot(data){
  remoteAccounts = (data && typeof data.accounts === "object" && data.accounts) || {};
  remoteTeams = Array.isArray(data?.teams) ? data.teams : null;
  remoteLoaded = true;
  const s = getSession();
  if(s){
    const raw = remoteAccounts[s.accountId];
    if(raw && raw.deleted){
      // The commissioner removed this account → sign this phone out.
      clearSession();
      showToast("You've been signed out on this device.", "warn");
    } else if(!raw && s.copy && s.copy.id === s.accountId){
      // Account missing from the league copy → put it back from this phone.
      saveAccount(Object.assign({}, s.copy));
    } else if(raw){
      try { localStorage.setItem(SESSION_KEY, JSON.stringify(Object.assign({}, s, { copy: raw }))); } catch(e){}
    }
  }
  // Re-evaluate the steps (e.g. "loading" → "sign in"), but don't yank someone
  // out of the middle of typing a PIN or choosing kids.
  if(gateVisible()){
    if(gateState.view) renderGate();
    else runGates();
  }
  renderAccountChip();
  renderBell();
}

async function hashPin(pin, salt){
  const bytes = new TextEncoder().encode(`fsmx:${salt}:${pin}`);
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function newId(prefix){ return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`; }
function deviceTz(){ try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch(e){ return ""; } }

// Accounts are merged field-by-field so two people setting up at once never
// overwrite each other, and league saves (which skip this field) never touch them.
function saveAccount(acct){
  acct.updatedAt = Date.now();
  const clean = JSON.parse(JSON.stringify(acct));
  state.accounts = Object.assign({}, state.accounts || {}, { [acct.id]: clean });
  remoteAccounts = Object.assign({}, remoteAccounts || {}, { [acct.id]: clean });
  writeLocalCache();
  const sess = getSession();
  if(sess && sess.accountId === acct.id){
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(Object.assign({}, sess, { copy: clean }))); } catch(e){}
  }
  renderAccountChip();
  renderBell();
  return LEAGUE_DOC.set({ accounts: { [acct.id]: clean } }, { merge: true })
    .then(() => { kickPushWorker(); return true; })
    .catch(err => {
      console.error("Account save failed:", err);
      showToast("Couldn't save. Check your connection and try again.", "error");
      return false;
    });
}

// ─── Platform detection (for install / notification instructions) ─────────
function detectPlatform(){
  const ua = navigator.userAgent || "";
  const isIPadOS = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const ios = /iPad|iPhone|iPod/.test(ua) || isIPadOS;
  const android = /Android/i.test(ua);
  const ipad = /iPad/.test(ua) || isIPadOS;
  let os = ios ? "ios" : android ? "android" : /Mac OS X/.test(ua) ? "mac" : /Windows/.test(ua) ? "windows" : /CrOS/.test(ua) ? "chromeos" : /Linux/.test(ua) ? "linux" : "other";
  let iosVersion = null, iosVersionText = "";
  if(ios){
    const m = ua.match(/OS (\d+)[_.](\d+)/) || ua.match(/Version\/(\d+)\.(\d+)/);
    if(m){ iosVersion = Number(m[1]) + Number(m[2]) / 100; iosVersionText = `${m[1]}.${m[2]}`; }
  }
  const inAppMatch = ua.match(/FBAN|FBAV|FB_IAB|Instagram|Messenger|Snapchat|TikTok|musical_ly|LinkedInApp|Pinterest|Line\/|MicroMessenger|Twitter|GSA\//);
  const androidWebView = android && /; wv\)/.test(ua);
  let browser = "other";
  if(inAppMatch || androidWebView) browser = "inapp";
  else if(/Ddg\/|DuckDuckGo/.test(ua)) browser = "duckduckgo";
  else if(/SamsungBrowser/.test(ua)) browser = "samsung";
  else if(/EdgiOS|EdgA|Edg\//.test(ua)) browser = "edge";
  else if(/OPiOS|OPT\/|OPR\/|Opera/.test(ua)) browser = "opera";
  else if(/FxiOS|Firefox\//.test(ua)) browser = "firefox";
  else if(navigator.brave) browser = "brave";
  else if(/CriOS|Chrome\//.test(ua)) browser = "chrome";
  else if(/Safari\//.test(ua) && (ios || os === "mac")) browser = "safari";
  let inAppName = "";
  if(inAppMatch){
    const n = inAppMatch[0];
    inAppName = /FB|Messenger/.test(n) ? "Facebook" : /Instagram/.test(n) ? "Instagram" : /Snapchat/.test(n) ? "Snapchat" : /TikTok|musical/.test(n) ? "TikTok" : /GSA/.test(n) ? "Google" : /Twitter/.test(n) ? "X" : n.replace(/\W/g, "");
  }
  let safariVersion = null;
  if(browser === "safari"){ const m = ua.match(/Version\/(\d+)/); if(m) safariVersion = Number(m[1]); }
  return { os, ios, android, ipad, iosVersion, iosVersionText, browser, inAppName, safariVersion, mobile: ios || android };
}

function isStandalone(){
  try {
    if(navigator.standalone === true) return true;
    return ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"].some(m => window.matchMedia(`(display-mode: ${m})`).matches);
  } catch(e){ return false; }
}
function browserPassRequested(){ try { return sessionStorage.getItem(BROWSER_PASS_KEY) === "1"; } catch(e){ return false; } }
// Only the admin may use the league in a plain browser tab (e.g. on a laptop).
function hasBrowserPass(){ return !isStandalone() && browserPassRequested() && isAdmin(); }
function pushSupported(){ return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window; }

// ─── Gate flow ──────────────────────────────────────────────────────────────
function gateVisible(){ return document.getElementById("appGate")?.classList.contains("show"); }
function currentGateStep(){
  const standalone = isStandalone();
  if(!standalone && !browserPassRequested()) return "install";
  if(!myAccount()) return (remoteLoaded || allAccounts().length || getSession()) ? "signin" : "loading";
  if(!myAccount().kidsAsked) return "kids";          // one yes/no: do you run any kids' teams?
  if(!standalone){
    if(isAdmin()) return null;                       // admin in a browser tab: no install / push needed
    try { sessionStorage.removeItem(BROWSER_PASS_KEY); } catch(e){}
    showToast(`Only ${adminName()} can use the league in a browser. Install the app instead.`, "warn");
    return "install";
  }
  if(!pushSupported()) return "nopush";
  if(Notification.permission !== "granted") return "notify";
  return null;
}
function runGates(){
  const step = currentGateStep();
  const gate = document.getElementById("appGate");
  if(!step){
    if(gate.classList.contains("show")){
      gate.classList.remove("show");
      document.documentElement.classList.remove("gate-open");
    }
    gateState.step = null;
    onAppReady();
    return;
  }
  if(gateState.step !== step){
    gateState = Object.assign(gateState, { step, view: null, pin: "", pin1: "", error: "", kidSel: null });
  }
  gate.classList.add("show");
  document.documentElement.classList.add("gate-open");
  renderGate();
}

function onAppReady(){
  const first = !appReady;
  appReady = true;
  renderAccountChip();
  renderBell();
  // Cheap when nothing changed; also covers signing in as someone else.
  syncPushSubscription(false);
  fetchInbox();
  if(first) refreshAccountTz();
  if(pendingDeepLink){ const l = pendingDeepLink; pendingDeepLink = null; handleDeepLink(l); }
  if(first && isAdmin()) refreshEngineStatus();
  renderAll();
}

const SHARE_ICON = `<svg class="gi" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const ADD_ICON = `<svg class="gi" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const DOTS_V = `<b class="gk">⋮</b>`;
const DOTS_H = `<b class="gk">•••</b>`;
const MENU_ICON = `<b class="gk">☰</b>`;
const k = (t) => `<b class="gk">${t}</b>`;
const CHEVRON_ICON = `<svg class="gi" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function stepsHtml(steps){
  return `<ol class="gate-steps">${steps.map((s, i) => `<li class="gate-step"><span class="gate-step-num">${i + 1}</span><div>${s}</div></li>`).join("")}</ol>`;
}

function installInstructions(p){
  const openFromHome = p.os === "mac" ? `Open <b>Fantasy SMX</b> from your Dock or Launchpad.`
    : p.mobile ? `Close this browser and open <b>Fantasy SMX</b> from your Home Screen.` : `Open <b>Fantasy SMX</b> from your desktop, Start menu, or app launcher.`;
  const copyLink = `<button class="btn sm" data-gate="copy">📋 Copy link</button>`;

  if(p.browser === "inapp"){
    const where = p.ios ? "Safari" : "Chrome";
    return {
      heading: `Open this page in ${where} first`,
      intro: `You're viewing this inside ${p.inAppName ? `the ${p.inAppName} app` : "another app"}, which can't install apps.`,
      steps: [
        p.ios ? `Tap ${DOTS_H} or the ${k("🧭")} compass/share button in the corner and choose <b>Open in Safari</b> (or <b>Open in browser</b>).`
              : `Tap ${DOTS_V} in the corner and choose <b>Open in Chrome</b> (or <b>Open in browser</b>).`,
        `No option? ${copyLink} and paste it into ${where}'s address bar.`,
        `Then follow the install steps shown there.`
      ]
    };
  }

  if(p.ios){
    // iosVersion = major + minor/100, so iOS 16.4 is 16.04
    if(p.iosVersion && p.iosVersion < 16.04){
      return {
        heading: "Update your iPhone first",
        intro: `App notifications need iOS 16.4 or newer. This ${p.ipad ? "iPad" : "iPhone"} is on iOS ${p.iosVersionText}.`,
        steps: [
          `Open the <b>Settings</b> app → <b>General</b> → <b>Software Update</b>.`,
          `Install the update, then come back to this page in Safari.`,
          `Can't update (iPhone 7 or older)? Ask a parent or Jaren to manage your team from their phone. They can add you as a kid's team.`
        ]
      };
    }
    // iOS 26 Safari (its UA still says iOS 18, but Safari reports Version/26):
    // Share lives behind ••• / ☰, and the new share sheet hides
    // "Add to Home Screen" behind "View More".
    if(p.browser === "safari" && (p.safariVersion >= 26 || p.iosVersion >= 26)){
      return {
        heading: `Add Fantasy SMX to your Home Screen`,
        intro: `Takes 15 seconds. ${p.ipad ? "iPads" : "iPhones"} only send notifications to apps on the Home Screen.`,
        steps: [
          `Tap ${DOTS_H} next to the address bar, then tap <b>Share</b> ${k(SHARE_ICON)}.<div class="gate-tip">Address bar at the top? Tap ${MENU_ICON} on its left side instead. Don't see the bar? Scroll up a little.</div>`,
          `In the row of round buttons at the bottom, tap <b>View More</b> ${k(CHEVRON_ICON)}.<div class="gate-tip">It's the last button, after Copy, Add to Bookmarks and Add to Reading List.</div>`,
          `Scroll down and tap <b>Add to Home Screen</b> ${k(ADD_ICON)}.`,
          `Keep <b>Open as Web App</b> switched on, then tap <b>Add</b>.`,
          openFromHome
        ]
      };
    }
    if(p.browser === "safari"){
      const shareWhere = p.ipad ? "at the top right of the address bar" : "in the toolbar at the bottom of the screen";
      return {
        heading: `Add Fantasy SMX to your Home Screen`,
        intro: `Takes 15 seconds. ${p.ipad ? "iPads" : "iPhones"} only send notifications to apps on the Home Screen.`,
        arrow: !p.ipad,
        steps: [
          `Tap the <b>Share</b> button ${k(SHARE_ICON)} ${shareWhere}.<div class="gate-tip">Don't see it? Tap ${DOTS_H} or ${MENU_ICON} next to the address bar, then <b>Share</b>. No toolbar at all? Scroll up a little.</div>`,
          `Scroll down and tap <b>Add to Home Screen</b> ${k(ADD_ICON)}.<div class="gate-tip">Only see round buttons like Copy and Add to Bookmarks? Tap <b>View More</b> ${k(CHEVRON_ICON)} first. Still missing? Tap <b>Edit Actions…</b> at the bottom and add it.</div>`,
          `Keep <b>Open as Web App</b> switched on, then tap <b>Add</b>.`,
          openFromHome
        ]
      };
    }
    const viaMenu = {
      chrome: `Tap the <b>Share</b> button ${k(SHARE_ICON)} in the address bar (top right).<div class="gate-tip">Older Chrome: tap ${DOTS_H} at the bottom right, then <b>Share</b>.</div>`,
      firefox: `Tap ${MENU_ICON} at the bottom right, then <b>Share</b> ${k(SHARE_ICON)}.`,
      edge: `Tap ${DOTS_H} at the bottom, then <b>Share</b> ${k(SHARE_ICON)}.`,
      opera: `Tap ${MENU_ICON} at the bottom, then <b>Share</b> ${k(SHARE_ICON)}.`,
      duckduckgo: `Tap ${DOTS_H} (or ${MENU_ICON}), then <b>Share</b> ${k(SHARE_ICON)}.`,
      brave: `Tap ${DOTS_H} at the bottom right, then <b>Share</b> ${k(SHARE_ICON)}.`
    }[p.browser];
    return {
      heading: `Add Fantasy SMX to your Home Screen`,
      intro: `${p.ipad ? "iPads" : "iPhones"} only send notifications to apps on the Home Screen.`,
      steps: [
        viaMenu || `Easiest: open this page in <b>Safari</b>. ${copyLink}`,
        `Scroll down and tap <b>Add to Home Screen</b> ${k(ADD_ICON)}.<div class="gate-tip">Don't see it? Tap <b>View More</b> ${k(CHEVRON_ICON)} or <b>More</b> first.</div>`,
        `Keep <b>Open as Web App</b> on if you see it, then tap <b>Add</b>.`,
        openFromHome,
        `Stuck? ${copyLink}. Paste it into <b>Safari</b> and follow the Safari steps.`
      ]
    };
  }

  if(p.android){
    const menus = {
      chrome: [`Tap ${DOTS_V} at the top right.`, `Tap <b>Add to Home screen</b> (or <b>Install app</b>), then <b>Install</b>.`],
      samsung: [`Tap the ${k("⤓")} install icon in the address bar. Or ${MENU_ICON} at the bottom right.`, `Choose <b>Add page to</b> → <b>Home screen</b> (or <b>Install</b>).`],
      firefox: [`Tap ${DOTS_V} (top or bottom right).`, `Tap <b>Add app to Home screen</b> (or <b>Install</b>), then <b>Add</b>.`],
      edge: [`Tap ${DOTS_H} at the bottom.`, `Tap <b>Add to phone</b> (or <b>Install app</b>), then <b>Install</b>.`],
      opera: [`Tap ${DOTS_V} at the top right.`, `Tap <b>Add to…</b> → <b>Home screen</b>.`],
      brave: [`Tap ${DOTS_V}.`, `Tap <b>Install app</b> (or <b>Add to Home screen</b>), then <b>Install</b>.`],
      duckduckgo: [`Tap ${DOTS_V}.`, `Tap <b>Add to Home Screen</b>.`]
    };
    const m = menus[p.browser] || [`Open your browser's menu (${DOTS_V} or ${MENU_ICON}).`, `Tap <b>Install app</b> or <b>Add to Home screen</b>.<div class="gate-tip">Not there? ${copyLink} and open it in <b>Chrome</b>.</div>`];
    return {
      heading: "Install Fantasy SMX",
      intro: "Install it once and you'll get alerts like a normal app.",
      oneTap: true,
      steps: [...m, openFromHome]
    };
  }

  // Desktop
  if(p.browser === "safari"){
    if(p.safariVersion && p.safariVersion < 17){
      return {
        heading: "Update Safari or use Chrome",
        intro: "Installing web apps on a Mac needs Safari 17 (macOS Sonoma) or newer.",
        steps: [`Update macOS (Apple menu → <b>System Settings</b> → <b>General</b> → <b>Software Update</b>). Or open this page in <b>Chrome</b> or <b>Edge</b>. ${copyLink}`]
      };
    }
    return {
      heading: "Add Fantasy SMX to your Dock",
      intro: "Macs send notifications to web apps added to the Dock.",
      steps: [`In the menu bar, click <b>File</b> → <b>Add to Dock…</b> (or the Share button ${k(SHARE_ICON)} → <b>Add to Dock</b>).`, `Click <b>Add</b>.`, openFromHome]
    };
  }
  if(p.browser === "firefox" || p.browser === "opera" || p.browser === "duckduckgo" || p.browser === "other"){
    return {
      heading: "Open this page in Chrome or Edge",
      intro: `${p.browser === "firefox" ? "Firefox" : "This browser"} can't install web apps with notifications on a computer.`,
      steps: [`${copyLink} and paste it into <b>Google Chrome</b> or <b>Microsoft Edge</b>.`, `Then use the install steps shown there.`]
    };
  }
  const desk = p.browser === "edge"
    ? [`Click ${DOTS_H} at the top right → <b>Apps</b> → <b>Install this site as an app</b>.`, `Click <b>Install</b>.`]
    : [`Click the install icon ${k("⊕")} at the right end of the address bar.<div class="gate-tip">Or ${DOTS_V} → <b>Cast, save, and share</b> → <b>Install page as app…</b></div>`, `Click <b>Install</b>.`];
  return { heading: "Install Fantasy SMX", intro: "Install it as an app on this computer to get alerts.", oneTap: true, steps: [...desk, openFromHome] };
}

function gateShell(inner, opts){
  opts = opts || {};
  const steps = ["install", "signin", "notify"];
  const prog = opts.progress || (gateState.step === "kids" ? "signin" : gateState.step);
  const idx = Math.max(0, steps.indexOf(prog));
  return `
    <div class="gate-wrap">
      <div class="gate-head">
        <img class="gate-logo" src="icons/icon-192.png" alt="" />
        <div class="gate-progress">${steps.map((s, i) => `<span class="gate-dot ${i < idx ? "done" : i === idx ? "on" : ""}"></span>`).join("")}</div>
      </div>
      ${inner}
    </div>`;
}

function renderGate(){
  const gate = document.getElementById("appGate");
  if(!gate) return;
  const step = gateState.step;
  if(step === "install") gate.innerHTML = renderInstallGate();
  else if(step === "loading") gate.innerHTML = gateShell(`<div class="gate-title">Loading the league…</div><div class="gate-sub">Connecting to the family league.</div><div class="gate-spinner"></div>`, { progress: "signin" });
  else if(step === "signin") gate.innerHTML = renderSigninGate();
  else if(step === "kids") gate.innerHTML = renderKidsGate();
  else if(step === "notify" || step === "nopush") gate.innerHTML = renderNotifyGate();
  wireGate();
}

function renderInstallGate(){
  const p = detectPlatform();
  const info = installInstructions(p);
  const oneTap = info.oneTap && deferredInstallPrompt
    ? `<button class="gate-big-btn" data-gate="install-now">⬇️ Install Fantasy SMX</button><div class="gate-or">or do it by hand</div>` : "";
  return gateShell(`
    <div class="gate-title">${escHtml(info.heading)}</div>
    <div class="gate-sub">${info.intro}</div>
    ${oneTap}
    ${stepsHtml(info.steps)}
    <div class="gate-note">✅ Already installed? Open <b>Fantasy SMX</b> from your ${p.mobile ? "Home Screen" : "apps"}. The league only runs in the app so everyone gets their alerts.</div>
    <button class="gate-link" data-gate="browser-pass">Admin: sign in to use this browser</button>
    ${info.arrow ? `<div class="gate-arrow" aria-hidden="true">↓</div>` : ""}
  `, { progress: "install" });
}

function teamStatusFor(teamId){
  const owner = FSMXCore.ownerOfTeam({ accounts: accountsMap() }, teamId);
  const managers = FSMXCore.managersOfTeam({ accounts: accountsMap() }, teamId).filter(a => !owner || a.id !== owner.id);
  return { owner, managers };
}

function renderSigninGate(){
  const v = gateState.view;
  const teams = gateTeams();
  if(v === "pin" || v === "create" || v === "confirm"){
    const acct = gateState.accountId ? allAccounts().find(a => a.id === gateState.accountId) : null;
    const name = acct ? acct.name : (gateState.creating?.name || "");
    const title = v === "pin" ? `Hi ${escHtml(name)}` : v === "create" ? `Create a PIN for ${escHtml(name)}` : "Type it once more";
    const sub = v === "pin" ? "Enter your 4-digit PIN." : v === "create" ? "Pick any 4 digits. You'll only need it when you sign in on a new phone." : "Just to be sure.";
    return gateShell(`
      <button class="gate-back" data-gate="back">‹ Back</button>
      <div class="gate-title">${title}</div>
      <div class="gate-sub">${sub}</div>
      <div class="pin-dots">${[0,1,2,3].map(i => `<span class="${i < gateState.pin.length ? "on" : ""}"></span>`).join("")}</div>
      <div class="pin-error">${escHtml(gateState.error || "")}</div>
      <div class="pin-pad">
        ${[1,2,3,4,5,6,7,8,9].map(n => `<button data-pin="${n}">${n}</button>`).join("")}
        <span></span><button data-pin="0">0</button><button data-pin="del" aria-label="Delete">⌫</button>
      </div>
      ${v === "pin" ? `<button class="gate-link" data-gate="forgot">Forgot your PIN?</button>` : ""}
    `, { progress: "signin" });
  }
  if(v === "join"){
    return gateShell(`
      <button class="gate-back" data-gate="back">‹ Back</button>
      <div class="gate-title">Join the league 🏁</div>
      <div class="gate-sub">Your name the way the family knows you.</div>
      <input id="gateJoinName" class="gate-input" placeholder="e.g. Uncle Mike" maxlength="24" autocomplete="off" />
      <div class="pin-error">${escHtml(gateState.error || "")}</div>
      <button class="gate-big-btn" data-gate="join-next">Join</button>
    `, { progress: "signin" });
  }
  if(v === "helper"){
    return gateShell(`
      <button class="gate-back" data-gate="back">‹ Back</button>
      <div class="gate-title">What's your name?</div>
      
      <input id="gateHelperName" class="gate-input" placeholder="e.g. Mom" maxlength="24" autocomplete="off" />
      <div class="pin-error">${escHtml(gateState.error || "")}</div>
      <button class="gate-big-btn" data-gate="helper-next">Next</button>
    `, { progress: "signin" });
  }
  // Team picker
  return gateShell(`
    <div class="gate-title">Which one is <span style="color:var(--accent)">you</span>?</div>
    <div class="gate-sub">Your own name, not your kids'. You'll add kids next.</div>
    <div class="gate-team-grid">
      ${teams.map(t => {
        const { owner, managers } = teamStatusFor(t.id);
        const meta = owner ? "Sign in" : managers.length ? `Kid's team · run by ${managers.map(m => m.name).join(" & ")}` : "New. Set up";
        return `<button class="gate-team-btn ${owner ? "claimed" : ""}" data-team="${t.id}">
          ${avatar(t.id, t.name)}
          <span class="gt-name">${escHtml(t.name)}</span>
          <span class="gt-meta">${escHtml(meta)}</span>
        </button>`;
      }).join("")}
    </div>
    ${allAccounts().filter(a => a.teamId == null || a.teamId === "").map(a => `
      <button class="gate-team-btn wide claimed" data-account="${a.id}">
        <span class="gt-name">${escHtml(a.name)}</span><span class="gt-meta">Helper · Sign in</span>
      </button>`).join("")}
    ${joinBlock()}
    <button class="gate-link" data-gate="helper">I don't have my own team. I only run a kid's team</button>
  `, { progress: "signin" });
}

// The "I'm new" button on the sign-in screen (only while joining is open).
function joinBlock(){
  const ph = L.phase(state, Date.now());
  if(!synced && !state.teams.length) return "";
  if(ph.joinOpen){
    return `<button class="gate-team-btn wide join" data-gate="join">
      <span class="gt-name">➕ I'm new. Add me to the league</span>
      <span class="gt-meta">Not on the list? Join any time before the draft starts.</span></button>`;
  }
  return `<div class="gate-note warn">🔒 New players can't join right now. The ${escHtml(L.seasonTitle(state))} ${ph.phase === "draft" ? "draft is underway" : "season is underway"}. Joining reopens after the last race. Ask ${escHtml(adminName())} if you need in.</div>`;
}
function kidTeamOptions(acct){
  // Any team without its own account (other than yours). A kid can have several
  // parents — every parent who picks them gets their alerts and can manage them.
  return gateTeams().filter(t => t.id !== Number(acct.teamId) && !FSMXCore.ownerOfTeam({ accounts: accountsMap() }, t.id));
}
function renderKidsGate(){
  const acct = myAccount();
  if(!acct) return "";
  const view = gateState.kidsView || (acct.teamId == null ? "pick" : "ask");
  if(view === "ask"){
    return gateShell(`
      <div class="gate-title">Do you run a team for any kids?</div>
      <div class="gate-sub">Both parents can add the same kid.</div>
      <button class="gate-big-btn" data-gate="kids-yes">Yes, I run a kid's team</button>
      <button class="gate-big-btn gate-btn-secondary" data-gate="kids-no">No, just me</button>
      <div class="gate-note">You can change this anytime from your name at the top of the app.</div>
    `);
  }
  if(view === "newkid"){
    return gateShell(`
      <button class="gate-back" data-gate="kids-pick">‹ Back</button>
      <div class="gate-title">Add a kid to the league</div>
      <div class="gate-sub">You'll run their team and get their alerts.</div>
      <input id="gateKidName" class="gate-input" placeholder="Kid's name" maxlength="24" autocomplete="off" />
      <div class="pin-error">${escHtml(gateState.error || "")}</div>
      <button class="gate-big-btn" data-gate="kid-new-save">Add to the league</button>
    `);
  }
  if(!gateState.kidSel) gateState.kidSel = [...(acct.kidTeamIds || [])];
  const sel = new Set(gateState.kidSel);
  const options = kidTeamOptions(acct);
  return gateShell(`
    ${acct.teamId != null ? `<button class="gate-back" data-gate="kids-back">‹ Back</button>` : ""}
    <div class="gate-title">Pick your kids' teams</div>
    <div class="gate-sub">Tap every kid you run. If the other parent already added them, add them too. You'll <b>both</b> get their alerts and can both manage their team.</div>
    <div class="gate-team-grid">
      ${options.map(t => {
        const others = FSMXCore.managersOfTeam({ accounts: accountsMap() }, t.id).filter(m => m.id !== acct.id);
        return `<button class="gate-team-btn ${sel.has(t.id) ? "sel" : ""}" data-kidpick="${t.id}">
          <span class="gt-check">${sel.has(t.id) ? "✓" : ""}</span>
          <span class="gt-name">${escHtml(t.name)}</span>
          <span class="gt-meta">${others.length ? `Also run by ${escHtml(others.map(m => m.name).join(" & "))}` : "Kid's team"}</span>
        </button>`;
      }).join("") || `<div class="gate-sub">Every team already has its own account.</div>`}
    </div>
    ${L.phase(state, Date.now()).joinOpen ? `<button class="gate-team-btn wide join" data-gate="kid-new"><span class="gt-name">➕ Add a kid who isn't listed</span><span class="gt-meta">Creates their team. You'll run it.</span></button>` : ""}
    <button class="gate-big-btn" data-gate="kids-done">${sel.size ? `Done, I run ${sel.size} kid${sel.size > 1 ? "s'" : "'s"} team${sel.size > 1 ? "s" : ""}` : "Done"}</button>
  `);
}

function renderNotifyGate(){
  const p = detectPlatform();
  if(gateState.step === "nopush"){
    const steps = p.ios
      ? [`Update to iOS 16.4 or newer: <b>Settings</b> → <b>General</b> → <b>Software Update</b>.`, `Then open Fantasy SMX from your Home Screen again.`]
      : [`Open this page in <b>Chrome</b> or <b>Edge</b> and install it from there. <button class="btn sm" data-gate="copy">📋 Copy link</button>`];
    return gateShell(`<div class="gate-title">This device can't get alerts</div><div class="gate-sub">Notifications are how the league tells you it's your pick or a rider is hurt, so they're required.</div>${stepsHtml(steps)}`, { progress: "notify" });
  }
  const perm = Notification.permission;
  if(perm === "denied"){
    let steps;
    if(p.ios) steps = [`Open the iPhone <b>Settings</b> app.`, `Tap <b>Notifications</b> → <b>Fantasy SMX</b>.`, `Turn on <b>Allow Notifications</b> (Banners + Sounds recommended).`, `Come back here and tap <b>Check again</b>.`];
    else if(p.android) steps = [`Press and hold the <b>Fantasy SMX</b> icon on your Home screen → <b>App info</b> ${k("ⓘ")}.`, `Tap <b>Notifications</b> and switch them <b>on</b>.`, `<span class="gate-tip-inline">No App info? Chrome → ${DOTS_V} → <b>Settings</b> → <b>Site settings</b> → <b>Notifications</b> → allow this site.</span>`, `Come back and tap <b>Check again</b>.`];
    else if(p.os === "mac" && p.browser === "safari") steps = [`Open  → <b>System Settings</b> → <b>Notifications</b>.`, `Choose <b>Fantasy SMX</b> and turn on <b>Allow notifications</b>.`, `Come back and click <b>Check again</b>.`];
    else steps = [`Click the ${k("ⓘ")} / ${k("🔒")} icon at the left of the app's title or address bar.`, `Set <b>Notifications</b> to <b>Allow</b>.`, `On Windows/Mac also make sure ${p.browser === "edge" ? "Edge" : "Chrome"} is allowed in the system notification settings.`, `Click <b>Check again</b>.`];
    return gateShell(`
      <div class="gate-title">Notifications are blocked</div>
      <div class="gate-sub">They're switched off for Fantasy SMX on this device. Here's how to turn them back on:</div>
      ${stepsHtml(steps)}
      <button class="gate-big-btn" data-gate="recheck">Check again</button>
    `, { progress: "notify" });
  }
  const acct = myAccount();
  const kids = (acct?.kidTeamIds || []).map(id => teamById(id)?.name).filter(Boolean);
  return gateShell(`
    <div class="gate-title">Last step: turn on alerts</div>
    <div class="gate-sub">The league only buzzes you when it matters${kids.length ? `. For you and ${escHtml(kids.join(" & "))}` : ""}:</div>
    <div class="gate-perks">
      <div>🏁 <b>It's your pick</b> in the draft</div>
      <div>🤕 <b>A rider got hurt</b> or missed a race and needs a sub</div>
      <div>🏁 <b>Results are in</b>: your points and where you rank</div>
      <div>📅 <b>New season</b> and draft announcements</div>
    </div>
    <button class="gate-big-btn" data-gate="enable-push">🔔 Turn on notifications</button>
    <div class="pin-error">${escHtml(gateState.error || "")}</div>
    <div class="gate-note">When your ${p.ios ? "iPhone" : p.android ? "phone" : "browser"} asks, tap <b>Allow</b>.</div>
  `, { progress: "notify" });
}

function wireGate(){
  const gate = document.getElementById("appGate");
  gate.querySelectorAll("[data-gate]").forEach(el => { el.onclick = () => onGateAction(el.dataset.gate, el); });
  gate.querySelectorAll("[data-team]").forEach(el => { el.onclick = () => onPickTeam(Number(el.dataset.team)); });
  gate.querySelectorAll("[data-account]").forEach(el => {
    el.onclick = () => {
      const a = allAccounts().find(x => x.id === el.dataset.account);
      if(!a) return;
      gateState.accountId = a.id; gateState.pin = ""; gateState.error = "";
      if(!FSMXCore.isAdminAccount(a)) return signInNoPin(a);
      if(!a.pinHash){ gateState.creating = { existingId: a.id, name: a.name }; gateState.view = "create"; }
      else gateState.view = "pin";
      renderGate();
    };
  });
  gate.querySelectorAll("[data-kidpick]").forEach(el => {
    el.onclick = () => {
      const id = Number(el.dataset.kidpick);
      const set = new Set(gateState.kidSel || []);
      set.has(id) ? set.delete(id) : set.add(id);
      gateState.kidSel = [...set];
      renderGate();
    };
  });
  gate.querySelectorAll("[data-pin]").forEach(el => { el.onclick = () => onPinKey(el.dataset.pin); });
  ["gateJoinName", "gateKidName"].forEach(id => {
    const el = document.getElementById(id);
    if(el){ setTimeout(() => el.focus(), 50); el.onkeydown = (e) => { if(e.key === "Enter") onGateAction(id === "gateJoinName" ? "join-next" : "kid-new-save"); }; }
  });
  const helper = document.getElementById("gateHelperName");
  if(helper){ setTimeout(() => helper.focus(), 50); helper.onkeydown = (e) => { if(e.key === "Enter") onGateAction("helper-next"); }; }
}

document.addEventListener("keydown", (e) => {
  if(!gateVisible() || !["pin", "create", "confirm"].includes(gateState.view)) return;
  if(/^[0-9]$/.test(e.key)) onPinKey(e.key);
  else if(e.key === "Backspace") onPinKey("del");
});

function onPickTeam(teamId, confirmed){
  const { owner, managers } = teamStatusFor(teamId);
  if(!owner && managers.length && !confirmed){
    const nm = gateTeams().find(t => t.id === teamId)?.name || "This team";
    customConfirm(`${nm} is a kid's team run by ${managers.map(m => m.name).join(" & ")}. Kids don't need their own phone.\n\nIf you're a parent, tap Cancel and pick YOUR name. You can add ${nm} right after.\n\nOnly continue if you are ${nm}, on your own phone.`,
      () => onPickTeam(teamId, true), { title: `Are you ${nm}?`, okText: `Yes, I'm ${nm}` });
    return;
  }
  gateState.teamId = teamId;
  gateState.error = "";
  gateState.pin = "";
  // Only the admin account has a PIN. Everyone else just taps their name.
  if(owner && !FSMXCore.isAdminAccount(owner)) return signInNoPin(owner);
  if(!owner && teamId !== FSMXCore.ADMIN_TEAM_ID){
    gateState.accountId = null;
    gateState.creating = { teamId, name: teamById(teamId)?.name || gateTeams().find(t => t.id === teamId)?.name || "Player", kidTeamIds: [] };
    return finishCreateAccount();
  }
  if(owner && !owner.pinHash){
    // PIN was reset by the commissioner → straight to choosing a new one.
    gateState.accountId = owner.id;
    gateState.creating = { existingId: owner.id, name: owner.name };
    gateState.view = "create";
  } else if(owner){
    gateState.accountId = owner.id;
    gateState.view = "pin";
  } else {
    gateState.accountId = null;
    gateState.creating = { teamId, name: teamById(teamId)?.name || gateTeams().find(t => t.id === teamId)?.name || "Player", kidTeamIds: [] };
    if(teamId === FSMXCore.ADMIN_TEAM_ID){
      // The admin team can't be claimed by just anyone — prove it with the league PIN.
      requirePin(`${gateState.creating.name} is the admin account. Enter the league PIN to set it up.`, () => {
        gateState.view = "create"; renderGate();
      }, { title: "Admin setup", leaguePin: true });
      return;
    }
    gateState.view = "create";
  }
  renderGate();
}

function signInNoPin(acct){
  setSession(acct.id);
  showToast(`Signed in as ${acct.name}`, "success");
  runGates();
}
async function onPinKey(key){
  if(key === "del"){ gateState.pin = gateState.pin.slice(0, -1); gateState.error = ""; renderGate(); return; }
  if(gateState.pin.length >= 4) return;
  gateState.pin += key;
  gateState.error = "";
  renderGate();
  if(gateState.pin.length < 4) return;
  const pin = gateState.pin;
  await new Promise(r => setTimeout(r, 120));
  if(gateState.view === "pin"){
    const acct = allAccounts().find(a => a.id === gateState.accountId);
    if(!acct){ gateState.view = null; renderGate(); return; }
    // The league PIN doubles as a recovery key, but only for the admin account.
    const recovery = pin === RESULTS_PIN && FSMXCore.isAdminAccount(acct);
    const ok = (await hashPin(pin, acct.salt)) === acct.pinHash || recovery;
    if(!ok){ gateState.pin = ""; gateState.error = "That's not it. Try again."; renderGate(); shakePin(); return; }
    if(recovery && (await hashPin(pin, acct.salt)) !== acct.pinHash){
      // League PIN works as a recovery key → set a fresh personal PIN.
      gateState.creating = { existingId: acct.id, name: acct.name };
      gateState.view = "create"; gateState.pin = "";
      showToast("League PIN accepted. Choose a new personal PIN.", "info");
      renderGate();
      return;
    }
    setSession(acct.id);
    showToast(`Signed in as ${acct.name}`, "success");
    runGates();
    return;
  }
  if(gateState.view === "create"){
    gateState.pin1 = pin; gateState.pin = ""; gateState.view = "confirm"; renderGate(); return;
  }
  if(gateState.view === "confirm"){
    if(pin !== gateState.pin1){ gateState.pin = ""; gateState.pin1 = ""; gateState.view = "create"; gateState.error = "Those didn't match. Start again."; renderGate(); shakePin(); return; }
    const c = gateState.creating || {};
    if(c.existingId){
      const acct = allAccounts().find(a => a.id === c.existingId);
      if(acct){
        acct.salt = newId("s");
        acct.pinHash = await hashPin(pin, acct.salt);
        await saveAccount(acct);
        setSession(acct.id);
        showToast("New PIN saved.", "success");
      }
      runGates();
      return;
    }
    gateState.creating.pin = pin;
    gateState.pin = "";
    await finishCreateAccount();
  }
}
function shakePin(){
  const el = document.querySelector("#appGate .pin-dots");
  if(el){ el.classList.remove("shake"); void el.offsetWidth; el.classList.add("shake"); }
  try { navigator.vibrate && navigator.vibrate(120); } catch(e){}
}

async function finishCreateAccount(){
  const c = gateState.creating || {};
  if(!c.pin && c.teamId === FSMXCore.ADMIN_TEAM_ID) return;   // only the admin has a PIN
  if(c.newTeam && c.teamId == null){
    const id = await joinLeague(c.name);
    if(!id){ gateState.view = "join"; gateState.error = "Couldn't add you. Joining may have just closed."; renderGate(); return; }
    c.teamId = id;
  }
  // Someone else may have claimed this team a moment ago.
  if(c.teamId != null && FSMXCore.ownerOfTeam({ accounts: accountsMap() }, c.teamId)){
    gateState.view = null; gateState.error = "";
    showToast("Someone just set up that team. Tap it to sign in.", "warn");
    renderGate();
    return;
  }
  const salt = newId("s");
  const acct = {
    id: newId("a_"),
    name: c.name,
    salt,
    pinHash: c.pin ? await hashPin(c.pin, salt) : "",
    teamId: c.teamId != null ? c.teamId : null,
    kidTeamIds: [],
    // Helpers exist to run kids' teams, so they go straight to picking them.
    kidsAsked: false,
    prefs: { results: true },
    tz: deviceTz(),
    createdAt: Date.now()
  };
  // A kid getting their own phone: they take over their team from the parents.
  allAccounts().forEach(other => {
    if(acct.teamId != null && (other.kidTeamIds || []).includes(acct.teamId)){
      other.kidTeamIds = other.kidTeamIds.filter(id => id !== acct.teamId);
      saveAccount(other);
    }
  });
  const ok = await saveAccount(acct);
  if(!ok) return;
  setSession(acct.id);
  gateState.creating = null;
  showToast(`Welcome, ${acct.name}! 🏁`, "success");
  gateState.step = null;                    // fresh start for the kids question
  gateState.kidsView = acct.teamId == null ? "pick" : "ask";
  runGates();
}

async function onGateAction(action){
  const p = detectPlatform();
  if(action === "copy"){
    const url = APP_URL;
    try { await navigator.clipboard.writeText(url); showToast("Link copied. Paste it into your browser.", "success"); }
    catch(e){ prompt("Copy this link:", url); }
    return;
  }
  if(action === "install-now" && deferredInstallPrompt){
    const ev = deferredInstallPrompt;
    deferredInstallPrompt = null;
    ev.prompt();
    try {
      const choice = await ev.userChoice;
      if(choice && choice.outcome === "accepted") showGateInstalled();
      else renderGate();
    } catch(e){ renderGate(); }
    return;
  }
  if(action === "browser-pass"){
    // Goes to sign-in; only the admin account is let through without the app.
    try { sessionStorage.setItem(BROWSER_PASS_KEY, "1"); } catch(e){}
    runGates();
    return;
  }
  if(action === "back"){
    // Backing out of "Change PIN" while signed in just closes the screen.
    if(gateState.view === "create" && gateState.creating?.existingId && myAccount()){ gateState.creating = null; runGates(); return; }
    if(gateState.view === "confirm"){ gateState.view = "create"; }
    else gateState.view = null;
    gateState.pin = ""; gateState.error = "";
    renderGate();
    return;
  }
  if(action === "forgot"){
    const acct = allAccounts().find(a => a.id === gateState.accountId);
    customConfirm(FSMXCore.isAdminAccount(acct)
      ? "Type the league PIN in the PIN box to choose a new personal PIN."
      : `Ask ${adminName()} to reset it (Settings → Accounts). You'll pick a new one the next time you sign in.`, () => {}, { title: "Forgot PIN", okText: "Got it", okClass: "secondary" });
    return;
  }
  if(action === "helper"){ gateState.view = "helper"; gateState.error = ""; renderGate(); return; }
  if(action === "join"){ gateState.view = "join"; gateState.error = ""; renderGate(); return; }
  if(action === "join-next"){
    const name = (document.getElementById("gateJoinName")?.value || "").trim().replace(/\s+/g, " ");
    if(name.length < 2){ gateState.error = "Type your name."; renderGate(); return; }
    if(gateTeams().some(t => L.normName(t.name) === L.normName(name))){ gateState.error = `${name} is already on the list. Go back and tap it to sign in.`; renderGate(); return; }
    if(allAccounts().some(a => a.name.toLowerCase() === name.toLowerCase())){ gateState.error = "That name's taken. Sign in from the list instead."; renderGate(); return; }
    gateState.creating = { newTeam: true, name, kidTeamIds: [] };
    gateState.pin = ""; gateState.error = "";
    await finishCreateAccount();
    return;
  }
  if(action === "kid-new"){ gateState.kidsView = "newkid"; gateState.error = ""; renderGate(); return; }
  if(action === "kids-pick"){ gateState.kidsView = "pick"; gateState.error = ""; renderGate(); return; }
  if(action === "kid-new-save"){
    const name = (document.getElementById("gateKidName")?.value || "").trim();
    if(name.length < 2){ gateState.error = "Type their name."; renderGate(); return; }
    const id = await joinLeague(name, myAccount()?.name);
    if(!id){ gateState.error = "Couldn't add them. See the message above."; renderGate(); return; }
    gateState.kidSel = [...new Set([...(gateState.kidSel || []), id])];
    gateState.kidsView = "pick"; gateState.error = "";
    renderGate();
    return;
  }
  if(action === "helper-next"){
    const name = (document.getElementById("gateHelperName")?.value || "").trim();
    if(name.length < 2){ gateState.error = "Type your name."; renderGate(); return; }
    if(allAccounts().some(a => a.name.toLowerCase() === name.toLowerCase())){ gateState.error = "That name's taken. Sign in from the list instead."; renderGate(); return; }
    gateState.creating = { teamId: null, name, kidTeamIds: [] };
    gateState.pin = ""; gateState.error = "";
    await finishCreateAccount();
    return;
  }
  if(action === "kids-no" || action === "kids-done"){
    const acct = myAccount();
    if(!acct) return;
    acct.kidTeamIds = action === "kids-no" ? (acct.kidTeamIds || []) : [...(gateState.kidSel || [])];
    acct.kidsAsked = true;
    await saveAccount(acct);
    gateState.kidsView = null; gateState.kidSel = null;
    if(acct.kidTeamIds.length) showToast(`You run ${acct.kidTeamIds.map(id => teamById(id)?.name || "").join(" & ")}. Their alerts come to you.`, "success");
    runGates();
    return;
  }
  if(action === "kids-yes"){ gateState.kidsView = "pick"; renderGate(); return; }
  if(action === "kids-back"){ gateState.kidsView = "ask"; renderGate(); return; }
  if(action === "recheck"){ runGates(); if(Notification.permission === "granted") syncPushSubscription(true); return; }
  if(action === "enable-push"){
    try {
      const perm = await Notification.requestPermission();
      if(perm !== "granted"){ runGates(); return; }
      gateState.error = "";
      const ok = await syncPushSubscription(true);
      if(ok) sendTestPush(true);
    } catch(err){
      gateState.error = `Couldn't turn them on: ${err.message || err}`;
      renderGate();
      return;
    }
    runGates();
    return;
  }
  void p;
}

function showGateInstalled(){
  const p = detectPlatform();
  document.getElementById("appGate").innerHTML = gateShell(`
    <div class="gate-title">Installed!</div>
    <div class="gate-sub">Now open <b>Fantasy SMX</b> from your ${p.mobile ? "Home Screen" : "apps"} to sign in and turn on alerts. You can close this ${p.mobile ? "browser tab" : "tab"}.</div>
  `, { progress: "signin" });
}

// ─── Push subscription ──────────────────────────────────────────────────────
function urlB64ToUint8Array(base64){
  const pad = "=".repeat((4 - base64.length % 4) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function deviceLabel(){
  const p = detectPlatform();
  const dev = p.ios ? (p.ipad ? "iPad" : "iPhone") : p.android ? "Android" : p.os === "mac" ? "Mac" : p.os === "windows" ? "Windows PC" : p.os === "chromeos" ? "Chromebook" : "Computer";
  const br = { safari: "Safari", chrome: "Chrome", edge: "Edge", firefox: "Firefox", samsung: "Samsung Internet", opera: "Opera", brave: "Brave" }[p.browser] || "";
  return br && !p.ios ? `${dev} · ${br}` : dev;
}
async function registerServiceWorker(){
  if(!("serviceWorker" in navigator)) return null;
  try {
    swRegistration = await navigator.serviceWorker.register("sw.js", { scope: "./" });
    navigator.serviceWorker.addEventListener("message", (e) => {
      const msg = e.data || {};
      if(msg.type === "navigate" && msg.url) handleDeepLink(msg.url);
      if(msg.type === "push"){
        // Bump the count right away, then sync with the log once it's written.
        inbox.unread = Math.max(inbox.unread, Number(msg.data?.badge) || inbox.unread + 1);
        renderBell();
        fetchInbox(5000);
      }
    });
    const s = getSession();
    if(s) tellServiceWorkerAccount(s.accountId);
    return swRegistration;
  } catch(err){
    console.warn("Service worker registration failed:", err);
    return null;
  }
}
function tellServiceWorkerAccount(accountId){
  try {
    navigator.serviceWorker?.ready.then(reg => reg.active && reg.active.postMessage({ type: "account", accountId }));
  } catch(e){}
}
// Makes sure this device has a push subscription and the worker knows which
// account it belongs to. Cheap to call: only talks to the worker when needed.
async function syncPushSubscription(force){
  if(!pushSupported() || Notification.permission !== "granted") return false;
  const acct = myAccount();
  if(!acct) return false;
  try {
    const reg = swRegistration || await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if(!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY) });
    const json = sub.toJSON();
    let last = null;
    try { last = JSON.parse(localStorage.getItem(PUSH_SYNC_KEY) || "null"); } catch(e){}
    const fresh = last && last.accountId === acct.id && last.endpoint === json.endpoint && Date.now() - last.at < 3 * 86400000;
    if(fresh && !force) return true;
    const res = await fetch(`${PUSH_API}/subscribe`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: acct.id, subscription: json, device: deviceLabel() })
    });
    if(!res.ok) throw new Error(`push service said ${res.status}`);
    localStorage.setItem(PUSH_SYNC_KEY, JSON.stringify({ accountId: acct.id, endpoint: json.endpoint, at: Date.now() }));
    return true;
  } catch(err){
    console.warn("Push subscription sync failed:", err);
    return false;
  }
}
async function unregisterPushForThisDevice(){
  try {
    const reg = swRegistration || await navigator.serviceWorker?.ready;
    const sub = reg && await reg.pushManager.getSubscription();
    if(sub) await fetch(`${PUSH_API}/unsubscribe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
  } catch(e){}
}
async function sendTestPush(quiet){
  const acct = myAccount();
  if(!acct) return;
  try {
    const reg = swRegistration || await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const res = await fetch(`${PUSH_API}/test`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: acct.id, endpoint: sub?.endpoint })
    });
    const out = await res.json().catch(() => ({}));
    if(!quiet) showToast(out.ok ? "Test sent. Watch for it! 🔔" : (out.error || "Test didn't go through."), out.ok ? "success" : "error");
  } catch(err){
    if(!quiet) showToast("Couldn't reach the notification service.", "error");
  }
}
let kickTimer = null;
function kickPushWorker(){
  clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    try { fetch(`${PUSH_API}/kick`, { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {}); } catch(e){}
  }, 2500);
}
function refreshAccountTz(){
  const acct = myAccount();
  const tz = deviceTz();
  if(acct && tz && acct.tz !== tz){ acct.tz = tz; saveAccount(acct); }
}

// ─── Header: account chip + to-do bell ──────────────────────────────────────
function renderAccountChip(){
  const host = document.getElementById("acctChip");
  if(!host) return;
  const acct = myAccount();
  if(!acct){ host.style.display = "none"; return; }
  host.style.display = "inline-flex";
  const kids = (acct.kidTeamIds || []).length;
  host.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:none"><circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4.2 4-6.5 8-6.5s7.2 2.3 8 6.5"/></svg><span class="nm">${escHtml(acct.name)}</span>${kids ? `<span class="muted small">+${kids}</span>` : ""}`;
}
function myTodos(){
  const acct = myAccount();
  if(!acct) return [];
  return FSMXCore.todosForAccount(Object.assign({}, state, { accounts: accountsMap() }), acct.id);
}
// ─── Personal notification log + app badge ──────────────────────────────────
// Every alert the worker sends is also saved to that person's log. The app-icon
// badge (and the red number on the bell) = unread alerts; opening the bell
// marks them read and clears the badge. To-dos show as a gold dot until done.
let inbox = { items: [], unread: 0, loaded: false, accountId: null };
async function inboxCall(path, extra){
  const acct = myAccount();
  if(!acct) return null;
  const res = await fetch(`${PUSH_API}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ accountId: acct.id }, extra || {}))
  });
  return res.ok ? res.json() : null;
}
let inboxFetchTimer = null;
function fetchInbox(delay){
  clearTimeout(inboxFetchTimer);
  inboxFetchTimer = setTimeout(async () => {
    try {
      const acct = myAccount();
      if(!acct) return;
      const out = await inboxCall("/inbox");
      if(!out) return;
      inbox = { items: out.items || [], unread: out.unread || 0, loaded: true, accountId: acct.id };
      renderBell();
    } catch(e){ /* offline. Keep what we have */ }
  }, delay || 0);
}
async function closeDeliveredNotifications(){
  try {
    const reg = swRegistration || await navigator.serviceWorker?.ready;
    const list = reg ? await reg.getNotifications() : [];
    list.forEach(n => n.close());
  } catch(e){}
}
function markInboxRead(){
  closeDeliveredNotifications();
  if(!inbox.unread){ setAppBadgeCount(0); return; }
  inbox.items.forEach(i => { i.read = true; });
  inbox.unread = 0;
  renderBell();
  inboxCall("/inbox/read").catch(() => {});
}
function clearInbox(){
  inbox.items = []; inbox.unread = 0;
  renderBell();
  closeDeliveredNotifications();
  inboxCall("/inbox/clear").catch(() => {});
}
function setAppBadgeCount(n){
  try {
    if(!("setAppBadge" in navigator)) return;
    n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge();
  } catch(e){}
}
function timeAgo(ts){
  const m = Math.round((Date.now() - ts) / 60000);
  if(m < 1) return "just now";
  if(m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if(h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d}d ago` : new Date(ts).toLocaleDateString();
}

function renderBell(){
  const btn = document.getElementById("bellBtn");
  if(!btn) return;
  const acct = myAccount();
  btn.style.display = acct ? "flex" : "none";
  if(acct && inbox.accountId && inbox.accountId !== acct.id){ inbox = { items: [], unread: 0, loaded: false, accountId: null }; }
  const todos = myTodos();
  const unread = acct ? inbox.unread : 0;
  const badge = document.getElementById("bellBadge");
  badge.textContent = unread > 99 ? "99+" : unread;
  badge.style.display = unread ? "flex" : "none";
  document.getElementById("bellDot").style.display = !unread && todos.length ? "block" : "none";
  btn.classList.toggle("has-todos", unread > 0 || todos.length > 0);
  if(acct && inbox.loaded) setAppBadgeCount(unread);
  if(document.getElementById("todoSheet")?.classList.contains("show")) renderTodoSheet();
}

// Per-person notification settings (in the 🔔 sheet). Everything starts on
// and spoiler-free.
const NOTIF_CATS = [
  ["draft", "Draft", "Your turn to pick, the draft opening and finishing"],
  ["subs", "Rider out", "One of your riders missed a race and needs a sub"],
  ["results", "Results recap", "After each round is scored"],
  ["raceday", "Race day", "Reminder the day of a race, with the wildcard"],
  ["season", "Season", "New season, \"are you in?\""],
  ["news", "Rider news", "New stories about riders you follow (🔔 on a rider card)"]
];
function notifSettingsHtml(acct){
  const p = acct.prefs || {};
  const cats = NOTIF_CATS.concat(FSMXCore.isAdminAccount(acct) ? [["admin", "Admin alerts", "Results not posted, draft reminders, pool changes"]] : []);
  return `<details class="notif-settings" ${ui.openDetails && ui.openDetails.has("notifset") ? "open" : ""} data-key="notifset"><summary class="sheet-section-head"><span>Notification settings</span><span class="muted">›</span></summary>
    ${cats.map(([k, name, sub]) => `<label class="acct-row acct-toggle"><span><b>${name}</b><div class="muted small">${sub}</div></span><input type="checkbox" data-npref="${k}" ${p[k] !== false ? "checked" : ""}></label>`).join("")}
    <div class="acct-label" style="margin-top:12px">Spoilers in notifications</div>
    <div class="seg"><button class="${p.spoilers !== "safe" ? "on" : ""}" data-npref="spoilers" data-v="full">Show what happened</button><button class="${p.spoilers === "safe" ? "on" : ""}" data-npref="spoilers" data-v="safe">No spoilers</button></div>
    <div class="muted small" style="margin-top:6px">${p.spoilers !== "safe" ? "Recaps say your points, your place and who won the round. Rider news shows the headline." : "Recaps just say results are in. Rider news doesn't show the headline."}</div>
  </details>`;
}
function renderTodoSheet(){
  const body = document.getElementById("todoSheetBody");
  const todos = myTodos();
  const st = Object.assign({}, state, { accounts: accountsMap() });
  const ds = FSMXCore.draftStatus(st);
  const acct = myAccount();
  let html = `<div class="sheet-section-head" style="margin-top:0;"><span>To-dos</span><span>${todos.length || ""}</span></div>`;
  if(!todos.length){
    html += `<div class="todo-empty"><div class="todo-empty-icon">✅</div><div><b>You're all caught up.</b></div><div class="muted small">We'll buzz you when there's something to do.</div></div>`;
  } else {
    html += todos.map((t, i) => {
      const d = FSMXCore.describeTodo(st, t);
      return `<div class="todo-item todo-${t.kind}">
        <div class="todo-text"><div class="todo-title">${escHtml(d.title)}</div><div class="todo-body">${escHtml(d.body)}</div></div>
        <button class="btn green sm" data-todo="${i}">${escHtml(d.action)}</button>
      </div>`;
    }).join("");
  }
  // League pulse
  const pulse = [];
  if(ds.open && ds.next) pulse.push(`🎲 Draft: <b>${escHtml(teamById(ds.next.teamId)?.name || "")}</b> is on the clock (${escHtml(FSMXCore.pickLabel(ds))}) · ${ds.made}/${ds.total} picks made`);
  else if(ds.complete) pulse.push(`✅ Draft complete`);
  const last = FSMXCore.latestScoredRound(st);
  if(last) pulse.push(`🏁 Last scored: <b>${escHtml(FSMXCore.shortRoundName(st, last.round))}</b>`);
  const table = FSMXCore.standingsTable(st);
  if(table[0] && last) pulse.push(`🏆 Leader: <b>${escHtml(table[0].name)}</b> (${table[0].total})`);
  if(pulse.length) html += `<div class="card" style="margin-top:6px;padding:12px 14px;font-size:13px;color:var(--soft);display:flex;flex-direction:column;gap:6px">${pulse.map(x => `<div>${x}</div>`).join("")}</div>`;
  // Personal notification log
  html += `<div class="sheet-section-head"><span>Recent notifications</span>${inbox.items.length ? `<button class="btn sm" id="clearInboxBtn">Clear all</button>` : ""}</div>`;
  if(!inbox.items.length){
    html += `<div class="muted small" style="padding:6px 2px 10px;">${inbox.loaded ? "Nothing yet. Alerts you get will show up here." : "Loading…"}</div>`;
  } else {
    html += inbox.items.map((n, i) => `<div class="notif-item ${n.read ? "" : "unread"}" data-notif="${i}">
      <span class="notif-dot"></span>
      <div><div class="notif-title">${escHtml(n.title)}</div><div class="notif-body">${escHtml(n.body)}</div><div class="notif-time">${escHtml(timeAgo(n.at))}</div></div>
    </div>`).join("");
  }
  if(acct && hasBrowserPass()) html += `<div class="muted small" style="margin-top:10px;">This browser tab doesn't get push alerts. Your installed app does.</div>`;
  if(acct) html += notifSettingsHtml(acct);
  body.innerHTML = html;
  body.querySelectorAll("details[data-key]").forEach(d => d.addEventListener("toggle", () => { d.open ? ui.openDetails.add(d.dataset.key) : ui.openDetails.delete(d.dataset.key); }));
  body.querySelectorAll("[data-npref]").forEach(el => {
    el.onchange = el.onclick = (e) => {
      if(el.tagName === "BUTTON"){ acct.prefs = Object.assign({}, acct.prefs || {}, { spoilers: el.dataset.v }); }
      else if(e.type === "change"){ acct.prefs = Object.assign({}, acct.prefs || {}, { [el.dataset.npref]: el.checked }); }
      else return;
      saveAccount(acct); renderTodoSheet();
    };
  });
  const clr = document.getElementById("clearInboxBtn");
  if(clr) clr.onclick = () => clearInbox();
  body.querySelectorAll("[data-notif]").forEach(el => {
    el.onclick = () => {
      const n = inbox.items[Number(el.dataset.notif)];
      closeSheet("todoSheet");
      if(n && n.url) handleDeepLink(new URL(n.url, location.href).href);
    };
  });
  body.querySelectorAll("[data-todo]").forEach(btn => {
    btn.onclick = () => {
      const t = todos[Number(btn.dataset.todo)];
      closeSheet("todoSheet");
      if(t.kind === "draft-turn") routeTo({ go: "pick", team: t.teamId });
      else if(t.kind === "rider-out") routeTo({ go: "sub", team: t.teamId, rider: t.riderId });
      else if(t.kind === "rollcall") { inOutDismissed = false; maybeShowInOut(true); }
    };
  });
}

function renderAccountSheet(){
  const body = document.getElementById("acctSheetBody");
  const acct = myAccount();
  if(!acct){ body.innerHTML = ""; return; }
  const teams = state.teams || [];
  const kidOptions = teams.filter(t => t.id !== acct.teamId && !(acct.kidTeamIds || []).includes(t.id) && !FSMXCore.ownerOfTeam({ accounts: accountsMap() }, t.id));
  const coParents = (id) => FSMXCore.managersOfTeam({ accounts: accountsMap() }, id).filter(m => m.id !== acct.id).map(m => m.name);
  const perm = pushSupported() ? Notification.permission : "unsupported";
  const prefs = acct.prefs || {};
  body.innerHTML = `
    <div class="acct-hero">

      <div><div class="acct-hero-name">${escHtml(acct.name)}</div><div class="muted small">Signed in on this ${escHtml(deviceLabel())}</div></div>
    </div>

    <div class="acct-section">
      <div class="acct-label">My team</div>
      <div class="acct-row"><span>${acct.teamId != null ? escHtml(teamById(acct.teamId)?.name || "—") : "<span class='muted'>No team (helper)</span>"}</span></div>
    </div>

    <div class="acct-section">
      <div class="acct-label">Kids' teams I run</div>
      ${(acct.kidTeamIds || []).map(id => `<div class="acct-row"><span>${escHtml(teamById(id)?.name || "Team " + id)}${coParents(id).length ? ` <span class="muted small">with ${escHtml(coParents(id).join(" & "))}</span>` : ""}</span><button class="btn sm" data-acct="remove-kid" data-id="${id}">Remove</button></div>`).join("") || `<div class="muted small">None.</div>`}
      ${kidOptions.length ? `<div class="acct-row" style="gap:8px;"><select id="addKidSelect" class="input" style="flex:1;"><option value="" selected disabled>Choose a team…</option>${kidOptions.map(t => `<option value="${t.id}">${escHtml(t.name)}${coParents(t.id).length ? ` (also run by ${escHtml(coParents(t.id).join(" & "))})` : ""}</option>`).join("")}</select><button class="btn green sm" data-acct="add-kid">+ Add</button></div>` : ""}
      ${L.phase(state, Date.now()).joinOpen ? `<button class="btn sm" style="margin-top:6px" data-acct="new-kid">➕ Add a kid who isn't in the league</button>` : ""}
    </div>

    <div class="acct-section">
      <div class="acct-label">Text size on this device</div>
      <div class="seg">${[["1", "Standard"], ["1.12", "Old"], ["1.25", "Almost blind"]].map(([z, n]) => `<button class="${textZoom() === z ? "on" : ""}" data-acct="zoom" data-z="${z}" style="font-size:${13 * Number(z)}px">${n}</button>`).join("")}</div>
    </div>

    <div class="acct-section">
      <div class="acct-label">Notifications</div>
      <div class="acct-row"><span>${perm === "granted" ? "🔔 On for this device" : perm === "denied" ? "🔕 Blocked on this device" : perm === "unsupported" ? "Not supported here" : "Off"}</span>${perm === "granted" ? `<button class="btn sm" data-acct="test">Send test</button>` : ""}</div>
      <div class="muted small">Choose which alerts you get (and spoilers) in the 🔔.</div>
    </div>

    <div class="acct-section">
      <div class="acct-label">Account</div>
      ${isAdmin() ? `<div class="acct-row"><span>PIN</span><button class="btn sm" data-acct="change-pin">Change PIN</button></div>` : ""}
      ${FSMXCore.isAdminAccount(acct) ? `<div class="acct-row"><span>League admin</span><button class="btn sm" data-acct="admin">Open Admin</button></div>` : `<div class="acct-row"><span class="muted small">League admin: ${escHtml(adminName())}</span></div>`}
      <button class="btn red" style="width:100%;margin-top:10px;" data-acct="signout">Sign out of this device</button>
    </div>
  `;
  body.querySelectorAll("[data-acct]").forEach(el => { el.onclick = () => onAccountAction(el.dataset.acct, el); });
}

function onAccountAction(action, el){
  const acct = myAccount();
  if(!acct) return;
  if(action === "add-kid"){
    const id = Number(document.getElementById("addKidSelect")?.value);
    if(!id) return;
    acct.kidTeamIds = [...new Set([...(acct.kidTeamIds || []), id])];
    saveAccount(acct).then(() => { renderAccountSheet(); showToast(`You now run ${teamById(id)?.name || "that team"}.`, "success"); });
    return;
  }
  if(action === "remove-kid"){
    const id = Number(el.dataset.id);
    customConfirm(`Stop running ${teamById(id)?.name || "this team"}? You won't get their alerts or be able to edit their team.`, () => {
      acct.kidTeamIds = (acct.kidTeamIds || []).filter(x => x !== id);
      saveAccount(acct).then(renderAccountSheet);
    }, { title: "Remove kid's team", okText: "Remove" });
    return;
  }
  if(action === "zoom"){ try { localStorage.setItem("fsmx_zoom", el.dataset.z); } catch(e){} applyZoom(); renderAccountSheet(); renderAll(true); return; }
  if(action === "test"){ syncPushSubscription(true).then(() => sendTestPush(false)); return; }
  if(action === "admin"){ closeSheet("acctSheet"); goTab("admin"); return; }
  if(action === "new-kid"){
    promptText("Add a kid", "They'll get their own team in the league, run by you.", "Kid's name", async (v) => {
      const id = await joinLeague(v, acct.name);
      if(!id) return false;
      acct.kidTeamIds = [...new Set([...(acct.kidTeamIds || []), id])];
      await saveAccount(acct);
      renderAccountSheet();
      showToast(`${v} is in. You run their team.`, "success");
    });
    return;
  }
  if(action === "change-pin"){
    closeSheet("acctSheet");
    gateState = Object.assign(gateState, { step: "signin", view: "create", creating: { existingId: acct.id, name: acct.name }, pin: "", pin1: "", error: "" });
    document.getElementById("appGate").classList.add("show");
    renderGate();
    return;
  }
  if(action === "signout"){
    customConfirm(`Sign out of this device? ${isAdmin() ? "You'll need your PIN to sign back in, and this" : "This"} device stops getting your alerts.`, async () => {
      await unregisterPushForThisDevice();
      clearSession();
      closeSheet("acctSheet");
      renderAccountChip(); renderBell();
      runGates();
    }, { title: "Sign out", okText: "Sign out" });
  }
}

// ─── Deep links (?go=draft from a notification) ─────────────────────────────
function handleDeepLink(href){
  if(!appReady){ pendingDeepLink = href; return; }
  let url;
  try { url = new URL(href, location.href); } catch(e){ return; }
  const q = k => url.searchParams.get(k);
  try { history.replaceState({ tab }, "", location.pathname); } catch(e){}
  routeTo({ go: q("go"), team: Number(q("team")) || 0, rider: Number(q("rider")) || 0, round: Number(q("round")) || 0 });
}
// Every notification lands exactly where the job is:
//   pick → Draft, on the rider list (or the board if it's no longer your turn)
//   sub  → the "pick a sub" screen for that rider (old "swap" links too)
//   results / admin (+round) → that round; team → that team's card
// ─── "Are you in?" (full screen, after the season-end notification) ────────
let inOutDismissed = false, inOutStep = null;
function inOutPending() {
  const acct = myAccount();
  if (!acct || !synced) return [];
  return FSMXCore.rollcallFor(Object.assign({}, state, { accounts: accountsMap() }), acct);
}
function maybeShowInOut(force) {
  const host = document.getElementById("inOut");
  if (!host) return;
  if (inOutStep && inOutStep.view === "remind") return paintInOut();
  const pend = inOutPending();
  if (!pend.length || gateVisible() || (inOutDismissed && !force)) { if (!inOutStep) host.classList.remove("show"); return; }
  inOutStep = { view: "ask", team: pend[0] };
  paintInOut();
}
function paintInOut() {
  const host = document.getElementById("inOut");
  const st = inOutStep;
  if (!st) { host.classList.remove("show"); return; }
  const title = L.seasonTitle(state), first = L.schedule(state)[0];
  if (st.view === "remind") {
    host.innerHTML = `<div class="gate-wrap">
      <div class="gate-title">No problem</div>
      <div class="gate-sub">You're sitting out ${esc(title)}, so we've turned your notifications off. Want a heads-up when the next season starts up?</div>
      <button class="gate-big-btn in" data-io="remind-yes">Yes, remind me</button>
      <button class="gate-big-btn gate-btn-secondary" data-io="remind-no">No thanks</button></div>`;
  } else {
    const t = st.team;
    host.innerHTML = `<div class="gate-wrap"><div class="io-av">${avatar(t.teamId, t.name, "lg")}</div>
      <div class="gate-title">${t.kid ? `Is ${esc(t.name)} in for ${esc(title)}?` : `Are you in for ${esc(title)}?`}</div>
      <div class="gate-sub">${first ? `First gate drop: <b>${esc(first.name)}</b>, ${esc(fmtWhen(first.startsAt))}.` : ""} Same league, same rules. Jaren starts the draft before the first race.</div>
      <button class="gate-big-btn in" data-io="in">${t.kid ? `Yes, ${esc(t.name)}'s in` : "I'm in"}</button>
      <button class="gate-big-btn gate-btn-secondary" data-io="out">No thanks</button></div>`;
  }
  host.classList.add("show");
  host.querySelectorAll("[data-io]").forEach(b => b.onclick = () => onInOut(b.dataset.io, b));
}
async function answerInOut(teamId, answer) {
  const r = await commit("in-out", cur => {
    if (!L.phase(cur, Date.now()).joinOpen) fail("The draft has already started.");
    L.setInOut(cur, teamId, answer);
  });
  if (!r.ok) return false;
  state = normalize(state); L.setInOut(state, teamId, answer);
  const acct = myAccount();
  if (answer === "in" && acct && acct.muted) { acct.muted = false; delete acct.remindNext; await saveAccount(acct); }
  renderAll(true);
  return true;
}
async function onInOut(what, btn) {
  const acct = myAccount();
  if (btn) btn.disabled = true;
  if (what === "remind-yes" || what === "remind-no") {
    acct.muted = true; acct.remindNext = what === "remind-yes";
    await saveAccount(acct);
    inOutStep = null; paintInOut();
    showToast(what === "remind-yes" ? "Got it. We'll ask you next season." : "Got it. You can always rejoin from Home.", "success");
    return;
  }
  const t = inOutStep.team;
  if (!(await answerInOut(t.teamId, what))) { if (btn) btn.disabled = false; return; }
  const next = inOutPending().filter(x => x.teamId !== t.teamId)[0];
  if (next) { inOutStep = { view: "ask", team: next }; paintInOut(); return; }
  // Done. Everyone this account looks after is out (and it isn't Jaren) → notifications off + ask about next time.
  const stillIn = myTeamIds().some(id => teamById(id));
  if (!stillIn && !isAdmin()) { inOutStep = { view: "remind" }; paintInOut(); return; }
  inOutStep = null; paintInOut();
  showToast(what === "in" ? "You're in! 🏁" : `Got it. ${t.name} is sitting this one out.`, "success");
}

function routeTo(r, tries){
  const go = r.go || "home";
  if(go === "rollcall"){ goTab("home"); inOutDismissed = false; setTimeout(() => maybeShowInOut(true), 300); return; }
  // Opened from a notification before the league has loaded? Wait for it (up to ~6s).
  if((go === "sub" || go === "swap" || go === "pick") && !synced && (tries || 0) < 30){ setTimeout(() => routeTo(r, (tries || 0) + 1), 200); return; }
  if(document.querySelector(".sheet.show")) document.querySelectorAll(".sheet.show").forEach(sh => closeSheet(sh.id));
  const after = fn => setTimeout(fn, 120);
  if(go === "pick" || go === "draft"){
    ui.draftQuery = "";
    ui.draftView = go === "pick" && onClockMine() ? "riders" : (go === "pick" ? "board" : ui.draftView);
    goTab("draft");
    if(go === "pick" && !onClockMine() && L.draftStatus(state).open) after(() => showToast("Someone already picked. Here's the board.", ""));
    return;
  }
  if(go === "sub" || go === "swap"){
    if(r.team) ui.team = r.team;
    goTab("team");
    const outs = riderOutTodos().filter(t => !r.team || t.teamId === r.team);
    const t = outs.find(x => !r.rider || x.riderId === r.rider || x.originalRiderId === r.rider) || outs[0];
    after(() => {
      if(t) openStandbySheet(t.teamId, t.riderId);
      else { showToast("All set. That's already been covered ✅", "success"); if(r.team) showTeamSheet(r.team); }
    });
    return;
  }
  if(go === "rider" && r.rider){
    if(!synced && (tries || 0) < 30){ setTimeout(() => routeTo(r, (tries || 0) + 1), 200); return; }
    const rd = (state.riders || []).find(x => x.id === r.rider);
    if(!rd){ goTab("home"); return; }
    after(() => { showRiderSheet(r.rider, { tab: "news" }); loadRiderInfo(rd.name); });
    return;
  }
  if(go === "results" || go === "standings" && r.round){ if(r.round) ui.round = r.round; goTab("results"); return; }
  if(go === "admin" || go === "settings"){
    if(r.round){ ui.adminRound = r.round; ui.openDetails.add("results"); }
    goTab("admin");
    return;
  }
  if(go === "team" || go === "teams"){
    if(r.team && !myTeams().includes(r.team)){ goTab("home"); after(() => showTeamSheet(r.team)); return; }
    if(r.team) ui.team = r.team;
    goTab("team"); return;
  }
  goTab({ league: "league", home: "home", standings: "home" }[go] || "home");
}

// ─── Boot ───────────────────────────────────────────────────────────────────
function startAppShell(){
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if(gateState.step === "install") renderGate();
  });
  window.addEventListener("appinstalled", () => { deferredInstallPrompt = null; if(gateState.step === "install") showGateInstalled(); });
  document.addEventListener("visibilitychange", () => {
    if(document.hidden) return;
    runGates();                       // permission may have changed in Settings
    if(appReady){ syncPushSubscription(false); fetchInbox(); }
    renderBell();
  });
  document.getElementById("bellBtn").onclick = () => {
    renderTodoSheet();
    openSheet("todoSheet");
    fetchInbox();
    // Seeing the list = read: clears the app badge and the bell's number.
    setTimeout(markInboxRead, 600);
  };
  document.getElementById("acctChip").onclick = () => { renderAccountSheet(); openSheet("acctSheet"); };
  document.querySelectorAll("[data-close-sheet]").forEach(el => { el.onclick = () => closeSheet(el.dataset.closeSheet); });
  document.querySelectorAll(".tab").forEach(b => { b.onclick = () => goTab(b.dataset.tab); });
  document.getElementById("adminBtn").onclick = () => goTab(tab === "admin" ? "home" : "admin");
  document.getElementById("dialogOk").onclick = () => dialogOk && dialogOk();
  document.getElementById("dialogCancel").onclick = closeDialog;
  document.querySelectorAll(".sheet").forEach(sh => { sh.addEventListener("click", (e) => { if(e.target === sh) closeSheet(sh.id); }); });
  try { history.replaceState({ tab }, ""); } catch(e){}

  if(new URL(location.href).searchParams.get("go")) pendingDeepLink = location.href;
  registerServiceWorker();
  // If the league is slow to load, fall back to the cached copy for sign-in.
  setTimeout(() => { if(!remoteLoaded){ remoteLoaded = true; if(gateVisible()) runGates(); } }, 8000);
  runGates();
}


// ═══ Boot ═══════════════════════════════════════════════════════════════════
renderAll(true);
startSync();
startAppShell();
// Countdowns tick every second; the page refreshes itself when the phase flips
// (draft opens, race starts) even if nothing else changed.
let lastPhaseKey = "", raceDayOpened = false;
// Race Day: new live data → redraw just that page, keeping inner list scroll spots.
if (typeof window.raceDayOnChange === "function") window.raceDayOnChange(() => {
  if (tab !== "results" || !raceDayOn() || document.hidden || isEditing()) return;
  if (document.getElementById("sheet").classList.contains("show")) return;
  const page = document.getElementById("page-results");
  const keep = [...page.querySelectorAll(".rd-body")].map(b => b.scrollTop);
  page.innerHTML = renderResults();
  window.raceDayFit(page);
  page.querySelectorAll(".rd-body").forEach((b, i) => { if (keep[i]) b.scrollTop = keep[i]; });
});
let fitTimer = 0;
window.addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => {
  const sl = document.getElementById("seasonLabel"); if (sl) fitLine(sl, 8.5);
  const page = document.getElementById("page-results"); if (tab === "results" && page.querySelector(".rd")) window.raceDayFit(page);
}, 150); });
setInterval(() => {
  tickCountdowns();
  if (synced) pollLive();
  if (synced && typeof window.raceDayPoll === "function") {
    const on = window.raceDayPoll(tab === "results" && raceDayOn());
    if (on && !raceDayOpened) { raceDayOpened = true; if (tab === "home" && !pendingDeepLink && !sheetStack.length) goTab("results"); }
    if (tab === "results") window.raceDayTick && window.raceDayTick();
  }
  const ph = phaseNow();
  const key = `${ph.phase}|${(L.nextRound(state) || {}).round}|${!!liveNow()}|${ph.draft && ph.draft.made}`;
  if (key !== lastPhaseKey) { lastPhaseKey = key; scheduleRender(); }
}, 1000);
setInterval(() => { if (!document.hidden && !isEditing()) scheduleRender(); }, 60000);
// Rider cards: warm the cache shortly after opening, then keep it topped up.
setTimeout(() => prefetchRiderInfo(), 2500);
setInterval(() => { if (!document.hidden) prefetchRiderInfo(); }, 10 * 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { livePollAt = 0; pollLive(); } });

// An installed app can sit open in the background for days. Coming back after a
// while: if a newer version is out, reload into it (unless something's mid-way).
let loadedVersion = null, hiddenAt = 0;
function liveVersion() { return fetch("sw.js", { cache: "no-store" }).then(r => r.text()).then(t => (t.match(/VERSION = "([^"]+)"/) || [])[1] || null).catch(() => null); }
liveVersion().then(v => { loadedVersion = v; });
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (!hiddenAt || Date.now() - hiddenAt < 20 * 60000 || !loadedVersion) return;
  const v = await liveVersion();
  const busy = isEditing() || document.querySelector(".sheet.show, .dialog.show, .tut") || (document.getElementById("appGate") && document.getElementById("appGate").offsetParent);
  if (v && v !== loadedVersion && !busy) location.reload();
});
