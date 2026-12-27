/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX — the league engine (runs inside the Cloudflare worker)
   ---------------------------------------------------------------------------
   Every minute this looks at the league and does whatever is due, so nobody
   has to open the app or press a button:
     • New season on the official schedule → archive the old one, build the
       rider pool from last year's results, set up all the rounds.
     • Draft time (6 days before round 1, 6 PM Pacific) → draw a random order
       and open the draft. Joining the league closes.
     • Pick clock runs out (12 daytime hours) → auto-pick the best available
       rider. 2 hours before round 1 every remaining pick is made.
     • Race night → copy the live running order in every minute (live points).
     • Race over → score it from the official results, draw/reshuffle the
       wildcard, announce next week's wildcard.
   All rules come from league-core.js — the same file the app uses.
   ═══════════════════════════════════════════════════════════════════════════ */

const L = globalThis.LeagueCore;
const SCHEDULE_URL = "https://www.supermotocross.com/schedule/";
const RESULTS_BASE = { sx: "https://results.supercrosslive.com", mx: "https://results.promotocross.com" };
const LIVE_FEED = { sx: "https://americansupercrosslive.com/xml/sx/RaceResults.json", mx: "https://americanmotocrosslive.com/xml/mx/RaceResults.json" };
const FETCH_HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; FantasySMX league bot)", "Accept": "text/html,application/json,*/*" };
const FEED_MAX = 40;

async function getText(url, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: FETCH_HEADERS, signal: ctrl.signal, cf: { cacheTtl: 0 } });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return await r.text();
  } finally { clearTimeout(t); }
}
async function kvJson(env, key) { try { return await env.SUBS.get(key, "json"); } catch (e) { return null; } }
async function kvPut(env, key, val, ttl) { await env.SUBS.put(key, JSON.stringify(val), ttl ? { expirationTtl: ttl } : undefined); }

// ─── Official schedule (supermotocross.com, cached 6h) ──────────────────────
async function getPlans(env, now, force) {
  const c = await kvJson(env, "plans");
  if (c && !force && now - c.at < 6 * L.HOUR && c.plans && c.plans.length) return c.plans;
  try {
    const plans = L.parseSmxSchedule(await getText(SCHEDULE_URL));
    if (plans.length) { await kvPut(env, "plans", { at: now, plans }); return plans; }
  } catch (e) { /* keep the old copy */ }
  return (c && c.plans) || [];
}
// Which season should the league be on? The one running now, else the next.
function pickPlan(plans, now) {
  const live = plans.filter(p => now >= p.first - L.DAY && now <= p.last + 3 * L.DAY).sort((a, b) => b.first - a.first)[0];
  if (live) return live;
  return plans.filter(p => p.first > now).sort((a, b) => a.first - b.first)[0] || null;
}

// ─── Results site event lists (cached 20 min) ───────────────────────────────
async function getEvents(env, series, now, force) {
  const key = `events:${series}`;
  const c = await kvJson(env, key);
  if (c && !force && now - c.at < 20 * L.MIN) return c.events;
  try {
    const events = L.parseResultsEvents(await getText(`${RESULTS_BASE[series]}/events/`));
    if (events.length) { await kvPut(env, key, { at: now, events }, 7 * 86400); return events; }
  } catch (e) { /* fall through */ }
  return (c && c.events) || [];
}

// ─── Rider pool from last year's results ────────────────────────────────────
// Takes the 450 class from the most recent season of each series and ranks
// riders (same series counts most). Rookies the tables miss can be added by
// the admin, and anyone who scores in a race joins automatically.
async function buildPool(env, plan, now) {
  // Each rider's points as a share of that series' champion. Ranking = best
  // series (the upcoming series counts full, the other 85%) plus a small bonus
  // for the other one — so a star who skipped a series still ranks near the top.
  const scores = {};
  const add = (name, pts, series, best) => {
    const k = L.normName(name);
    if (!k) return;
    const s = scores[k] || (scores[k] = { name, same: 0, other: 0 });
    s[series === plan.series ? "same" : "other"] = pts / Math.max(1, best);
  };
  for (const series of ["sx", "mx"]) {
    try {
      const events = await getEvents(env, series, now);
      const past = events.filter(e => e.ms < now - L.DAY).sort((a, b) => b.ms - a.ms);
      if (!past.length) continue;
      const year = Number(past[0].date.slice(0, 4));
      const anchor = past[0];
      const page = await getText(`${RESULTS_BASE[series]}/results/?p=view_event&id=${anchor.id}`);
      const word = series === "sx" ? /\bsx\b|supercross/i : /pro\s*motocross|\bmx\b/i;
      const link = L.parseSeriesLinks(page).find(l => /450/.test(l.label) && word.test(l.label) && !/playoff|combined|smx/i.test(l.label) && l.label.includes(String(year)));
      if (!link) continue;
      const totals = L.parseSeriesTotals(await getText(`${RESULTS_BASE[series]}/results/?p=view_series_points&id=${link.id}&event_id=${anchor.id}`, 45000));
      const rows = totals.filter(t => t.points > 0).sort((a, b) => b.points - a.points);
      if (!rows.length) continue;
      const best = rows.length ? rows[0].points : 1;
      rows.slice(0, 45).forEach(r => add(r.name, r.points, series, best));
    } catch (e) { /* a missing table just means a smaller pool */ }
  }
  Object.values(scores).forEach(s => { s.score = Math.max(s.same, s.other * 0.85) + 0.15 * Math.min(s.same, s.other); });
  return Object.values(scores).sort((a, b) => b.score - a.score).slice(0, 50).map(s => ({ name: s.name, score: Math.round(s.score * 100) / 100 }));
}

// ─── Official results for one round ─────────────────────────────────────────
async function fetchOfficial(env, state, r, now) {
  const series = state.season.series;
  const base = RESULTS_BASE[series];
  const events = await getEvents(env, series, now, true);
  const day = Date.parse(`${r.date}T12:00:00Z`);
  const ev = events.find(e => e.date === r.date) || events.find(e => Math.abs(e.ms - day) <= L.DAY && !/combine|wmx|futures|amateur/i.test(e.name));
  if (!ev) return null;
  const page = await getText(`${base}/results/?p=view_event&id=${ev.id}`);

  // 1) Box score — carries start positions, i.e. the holeshots.
  let best = null;
  for (const cls of L.parseEventClassIds(page).slice(0, 5)) {
    try {
      const rows = L.parseBoxScore(await getText(`${base}/results/?p=box_score_report&id=${ev.id}&class_id=${cls}`));
      const m = L.matchCount(state, rows);
      if (!best || m > best.m) best = { rows, m };
      if (m >= 10) break;
    } catch (e) { /* next class */ }
  }
  if (best && L.looksComplete(state, best.rows)) {
    // Supercross box scores carry no start data — read the holeshot off supermotocross.com.
    const hasStarts = best.rows.some(x => (x.starts || []).some(v => Number(v) > 0));
    let holeshot = null;
    if (!hasStarts && series === "sx") holeshot = await fetchSxHoleshot(env, state, r).catch(() => null);
    return { rows: best.rows, source: "official box score", eventName: ev.name, holeshotNames: holeshot ? [holeshot] : [] };
  }

  // 2) Season points table — every round in one page.
  const word = series === "sx" ? /\bsx\b|supercross/i : /pro\s*motocross|\bmx\b/i;
  const link = L.parseSeriesLinks(page).find(l => /450/.test(l.label) && word.test(l.label) && !/playoff|combined|smx/i.test(l.label));
  if (link) {
    try {
      const table = L.parseSeriesTable(await getText(`${base}/results/?p=view_series_points&id=${link.id}&event_id=${ev.id}`, 45000));
      if (table) {
        const want = L.normName(r.name), city = L.normName(r.city);
        const col = table.columns.find(c => L.normName(c.name) === want) ||
                    table.columns.find(c => city && L.normName(c.name).includes(city)) ||
                    table.columns.find(c => c.round === r.round);
        const rows = col ? table.byRound[col.round] : null;
        if (rows && L.looksComplete(state, rows)) {
          let holeshot = null;
          if (series === "sx") holeshot = await fetchSxHoleshot(env, state, r).catch(() => null);
          return { rows, source: "official season results", eventName: ev.name, holeshotNames: holeshot ? [holeshot] : [] };
        }
      }
    } catch (e) { /* try live timing */ }
  }
  return null;
}
// Supercross holeshot: supermotocross.com badges it on each main event page.
async function fetchSxHoleshot(env, state, r) {
  const year = state.season.year;
  let idx = await kvJson(env, `smx-slugs:${year}`);
  if (!idx) {
    const html = await getText("https://www.supermotocross.com/results/");
    const slugs = [...new Set([...html.matchAll(new RegExp(`/results/${year}/([a-z0-9-]+)/`, "g"))].map(m => m[1]))];
    idx = { slugs };
    await kvPut(env, `smx-slugs:${year}`, idx, 6 * 3600);
  }
  const tokens = L.normName(r.name).split(" ").filter(Boolean);
  let slug = null, bestScore = 0;
  (idx.slugs || []).forEach(s => {
    const parts = s.split("-");
    const sc = tokens.filter(t => parts.includes(t)).length;
    if (sc > bestScore || (sc === bestScore && slug && s.length < slug.length && sc > 0)) { slug = s; bestScore = sc; }
  });
  if (!slug || !bestScore) return null;
  return L.parseHoleshotName(await getText(`https://www.supermotocross.com/results/${year}/${slug}/450-main-event/`));
}

// ─── Live race positions ────────────────────────────────────────────────────
function feedIsOurRace(feed, r) {
  const hay = L.normName(`${feed.event} ${feed.track}`);
  return [r.city, r.venue, r.name].some(x => { const n = L.normName(x).split(" ")[0]; return n && n.length > 2 && hay.includes(n); });
}
function liveSessionOk(series, session) {
  if (!/450/.test(session)) return false;
  return series === "sx" ? /main\s*event/i.test(session) : /moto/i.test(session);
}
async function updateLive(env, state, r, now, note) {
  const series = state.season.series;
  let feed;
  try { feed = L.parseLiveFeed(await getText(LIVE_FEED[series], 15000)); } catch (e) { return null; }
  if (!feed.rows.length || !feedIsOurRace(feed, r) || !liveSessionOk(series, feed.session)) return null;
  const positions = {};
  feed.rows.forEach(row => {
    if (row.position > 22) return;
    const rd = L.resolveRider(state, row.name);
    if (rd && !positions[rd.id]) positions[rd.id] = row.position;
  });
  if (Object.keys(positions).length < 5) return null;
  const sig = JSON.stringify([feed.session, positions]);
  const prev = state.live;
  if (!prev || prev.round !== r.round) note("🔴", `${r.name} is live — ${feed.session.replace(/\s*\(.*\)$/, "")}. Watch your points update in the app.`, { kind: "live", notify: "results" });
  const same = prev && prev.round === r.round && prev.sig === sig;
  if (!same) {
    state.live = { round: r.round, session: feed.session.replace(/\s*\(.*\)$/, ""), at: now, positions, sig, lapsLeft: feed.lapsLeft == null ? null : Number(feed.lapsLeft) };
  }
  // How long the order has sat unchanged (a last-resort "final" for Supercross).
  return { feed, stableSince: same ? Number(prev.at) : now };
}

// ─── Daily backup (14 kept) ─────────────────────────────────────────────────
async function backupState(env, state, now, label) {
  const z = L.zoned(now, L.LEAGUE_TZ);
  const day = `${z.y}-${String(z.mo).padStart(2, "0")}-${String(z.d).padStart(2, "0")}`;
  const key = label ? `backup:${day}:${label}` : `backup:${day}`;
  if (!label && await env.SUBS.get(key)) return;
  const copy = Object.assign({}, state);
  delete copy.live;
  await env.SUBS.put(key, JSON.stringify({ at: now, label: label || "daily", state: copy }), { expirationTtl: (label ? 60 : 14) * 86400 });
}

// ─── The engine pass ────────────────────────────────────────────────────────
// Mutates `state`; returns a list of feed entries describing what it did.
async function runEngine(env, state, now, opts = {}) {
  const out = [];
  const note = (icon, text, extra) => out.push(Object.assign({ id: `${now.toString(36)}${out.length}`, at: now, icon, text }, extra || {}));
  if (!state.teams || !state.teams.length) return out;
  if (!state.meta) state.meta = {};
  await backupState(env, state, now);

  // 1) Season ─────────────────────────────────────────────────────────────
  const plans = await getPlans(env, now, opts.force);
  const curKey = state.season && state.season.key;
  if (!curKey) {
    const plan = pickPlan(plans, now);
    if (plan) {
      const pool = await buildPool(env, plan, now);
      L.startSeason(state, plan, pool);
      note("🆕", `${L.seasonTitle(state)} is set up — ${plan.rounds.length} rounds starting with ${plan.rounds[0].name}. The draft opens ${fmtWhen(L.draftOpensAt(state))}.`, { kind: "season", notify: "all" });
    }
  } else {
    const plan = plans.find(p => p.key === curKey);
    if (plan) refreshSchedule(state, plan);
    if (L.seasonOver(state, now)) {
      const next = plans.filter(p => p.key !== curKey && p.first > now).sort((a, b) => a.first - b.first)[0];
      if (next) {
        await backupState(env, state, now, "before-new-season");
        const champ = L.standings(state)[0];
        const oldTitle = L.seasonTitle(state);
        L.archiveSeason(state, now);
        const pool = await buildPool(env, next, now);
        L.startSeason(state, next, pool);
        note("🏆", `${oldTitle} is in the books${champ && champ.total ? ` — ${champ.name} wins with ${champ.total}` : ""}! ${L.seasonTitle(state)} is set up and the draft opens ${fmtWhen(L.draftOpensAt(state))}. Joining is open.`, { kind: "season", notify: "all" });
      }
    }
  }
  if (!state.season || !state.season.key) return out;

  // Admin asked for a fresh rider pool (only before anyone has picked).
  if (opts.rebuildPool && !(state.draftPicks || []).length) {
    const pool = await buildPool(env, state.season, now);
    if (pool.length) {
      L.applyPool(state, pool);
      note("🏍️", `Rider pool rebuilt from last season's results — ${state.riders.length} riders, ranked.`, { kind: "pool", notify: "none" });
    }
  }

  // 2) Draft ──────────────────────────────────────────────────────────────
  let ph = L.phase(state, now);
  if (ph.phase === "signup" && ph.draftOpensAt && now >= ph.draftOpensAt && state.teams.length >= 2) {
    L.openDraft(state, now);
    const first = L.draftStatus(state).next;
    note("📣", `The draft is open! Order drawn: ${state.draftOrder.map(id => L.teamName(state, id)).join(", ")}. ${L.teamName(state, first.teamId)} is on the clock.`, { kind: "draft-open", notify: "none" });
    ph = L.phase(state, now);
  }
  if (ph.phase === "draft") {
    for (let guard = 0; guard < 60; guard++) {
      const ds = L.draftStatus(state);
      if (!ds.open || !ds.next) break;
      const due = L.pickDueAt(state);
      if (!due || now < due) break;
      const rid = L.autoPickRider(state, ds.next.teamId, ds.next.round);
      if (!rid) break;
      const deadline = L.draftDeadline(state);
      L.addPick(state, ds.next.teamId, ds.next.round, rid, now, { auto: true });
      note("🤖", `Auto-pick: ${L.riderName(state, rid)} → ${L.teamName(state, ds.next.teamId)} (${ds.next.round === 3 ? "Reverse Pick, " : ""}${deadline && now >= deadline ? "draft deadline" : "pick clock ran out"}).`, { kind: "auto-pick", notify: [ds.next.teamId], teamId: ds.next.teamId });
    }
    if (L.draftStatus(state).complete) note("✅", "The draft is complete — good luck this season!", { kind: "draft-done", notify: "all" });
  }

  // 3) Races ──────────────────────────────────────────────────────────────
  if (!(state.draftPicks || []).length) return out;
  const series = state.season.series;
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const ing = (state.autoResults = state.autoResults || {}).ingested = state.autoResults.ingested || {};
  let attempts = 0;                                       // stay well inside the per-run request budget
  for (const r of L.schedule(state)) {
    if (scored.has(Number(r.round)) || (ing[r.round] && ing[r.round].skipped)) continue;
    const since = now - Number(r.startsAt);
    if (since < -30 * L.MIN) break;                       // future rounds: nothing yet

    let live = null;
    if (since < 7 * L.HOUR) live = await updateLive(env, state, r, now, note);

    const officialAfter = (series === "sx" ? 2 : 3.5) * L.HOUR;
    if (since < officialAfter) continue;
    const tryKey = `try:${state.season.key}:${r.round}`;
    const lastTry = Number(await env.SUBS.get(tryKey) || 0);
    const every = since < 12 * L.HOUR ? 4 * L.MIN : 20 * L.MIN;
    if (!opts.force && now - lastTry < every) continue;
    if (++attempts > 2) break;
    await env.SUBS.put(tryKey, String(now), { expirationTtl: 7 * 86400 });

    let res = await fetchOfficial(env, state, r, now).catch(() => null);
    // Last resort for Supercross: the live timing order once the main event
    // has sat unchanged for 20 minutes (the SX site is slow to post).
    if (!res && live && series === "sx" && now - live.stableSince >= 20 * L.MIN && L.looksComplete(state, live.feed.rows)) {
      res = { rows: live.feed.rows, source: "live timing (final)", eventName: r.name };
    }
    if (res) {
      const story = L.applyResults(state, r.round, res.rows, { source: res.source, eventName: res.eventName, holeshotNames: res.holeshotNames, now });
      if (story) {
        ing[r.round] = { done: true, at: now, source: res.source };
        if (state.live && Number(state.live.round) === Number(r.round)) delete state.live;
        scored.add(Number(r.round));
        const s = L.settings(state);
        const wc = story.trail.length > 1
          ? `Wildcard P${story.trail[0]} missed everyone, reshuffled to P${story.trail[story.trail.length - 1]}`
          : `Wildcard P${story.trail[0]}`;
        const hit = story.winners.length ? ` → ${story.winners.join(" & ")} +${s.wildcardBonus}` : " (nobody hit it)";
        note("🏁", `${r.name} is scored. ${wc}${hit}.${story.holeshots.length ? ` Holeshot: ${story.holeshots.join(" & ")}.` : ""}${story.nextWildcard ? ` Next week's wildcard: P${story.nextWildcard}.` : ""}`, { kind: "scored", notify: "none", round: r.round });
        if (story.added.length) note("➕", `New to the rider pool: ${story.added.join(", ")}.`, { kind: "pool", notify: "none" });
        continue;
      }
    }
    if (since > 4 * L.DAY) {
      ing[r.round] = { skipped: true, at: now };
      note("⚠️", `${r.name}: official results never posted. Jaren can enter them in Admin → Results.`, { kind: "admin", notify: "admin" });
    }
  }
  // Clear a stale live board (race over and scored, or feed went quiet).
  if (state.live && (scored.has(Number(state.live.round)) || now - Number(state.live.at) > 3 * L.HOUR)) delete state.live;
  return out;
}

// Keep round dates/times/names in step with the official schedule (unscored rounds only).
function refreshSchedule(state, plan) {
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const cur = state.season.rounds || [];
  let changed = false;
  plan.rounds.forEach(p => {
    const c = cur.find(x => Number(x.round) === p.round);
    if (!c) { cur.push({ round: p.round, name: p.name, venue: p.venue, city: p.city, date: p.date, startsAt: p.startsAt, tz: p.tz }); changed = true; return; }
    if (scored.has(p.round)) return;
    ["name", "venue", "city", "date", "startsAt", "tz"].forEach(k => { if (p[k] && c[k] !== p[k]) { c[k] = p[k]; changed = true; } });
  });
  if (changed) {
    state.season.rounds = cur.sort((a, b) => a.round - b.round);
    state.meta.totalRounds = state.season.rounds.length;
    state.autoResults.roundNames = Object.fromEntries(state.season.rounds.map(r => [r.round, r.name]));
    if (!state.meta.draftOpenedAt) state.meta.draftOpensAt = L.autoDraftOpensAt(state);
  }
}

function fmtWhen(ms) {
  if (!ms) return "soon";
  const z = L.zoned(ms, L.LEAGUE_TZ);
  const d = new Date(Date.UTC(z.y, z.mo - 1, z.d));
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const h = z.h % 12 || 12;
  return `${day} at ${h}${z.mi ? ":" + String(z.mi).padStart(2, "0") : ""} ${z.h < 12 ? "AM" : "PM"} PT`;
}

// ─── Firestore writes (only the fields that changed, never accounts) ───────
function toFirestore(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (Array.isArray(v)) return { arrayValue: { values: v.filter(x => x !== undefined).map(toFirestore) } };
  if (typeof v === "object") {
    const fields = {};
    for (const k of Object.keys(v)) if (v[k] !== undefined) fields[k] = toFirestore(v[k]);
    return { mapValue: { fields } };
  }
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  return { stringValue: String(v) };
}
function changedKeys(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  keys.delete("accounts");
  return [...keys].filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
}
async function saveLeague(env, state, keys, updateTime) {
  if (!keys.length) return { ok: true, skipped: true };
  const params = new URLSearchParams();
  keys.forEach(k => params.append("updateMask.fieldPaths", "`" + k.replace(/`/g, "\\`") + "`"));
  if (updateTime) params.append("currentDocument.updateTime", updateTime);
  const fields = {};
  keys.forEach(k => { if (state[k] !== undefined) fields[k] = toFirestore(state[k]); });
  fields.__lastSavedBy = { stringValue: "League bot" };
  fields.__lastSavedAt = { integerValue: String(Date.now()) };
  fields.__lastSavedReason = { stringValue: "auto" };
  ["__lastSavedBy", "__lastSavedAt", "__lastSavedReason"].forEach(k => params.append("updateMask.fieldPaths", k));
  const r = await fetch(`${FIRESTORE_DOC}?${params}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) return { ok: false, status: r.status, error: (await r.text()).slice(0, 300) };
  return { ok: true };
}
