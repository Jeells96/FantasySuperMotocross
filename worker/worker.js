/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX — league bot + push notifications (Cloudflare Workers)
   ---------------------------------------------------------------------------
   • Right after anyone saves in the app, hourly, and every 10 minutes while a
     race's results are due, it reads the league from Firestore, runs the
     league engine (engine.js: seasons, draft opening, scoring), saves what
     changed, then works out who needs to hear about what (notify-core.js) and
     sends each alert once.
   • /live relays the official live timing feed to the app (cached a few
     seconds, nothing stored) so the app can show live points itself.
   • Stores each device's Web Push subscription in KV, keyed by account, and a
     personal notification log per account (the bell + app badge).
   Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) is implemented directly on
   WebCrypto — no dependencies.
   Deploy: see worker/README.md
   ═══════════════════════════════════════════════════════════════════════════ */
import "../league-core.js";
import "../notify-core.js";
import "./engine.js";

const Core = globalThis.FSMXCore;

const FIRESTORE_DOC = "https://firestore.googleapis.com/v1/projects/fantasy-supermotocross/databases/(default)/documents/league/state";
const LOG_KEY = "log";
const INBOX_MAX = 60;                 // personal notification log: newest 60
const INBOX_DAYS = 60;

const enc = new TextEncoder();

// ─── HTTP ───────────────────────────────────────────────────────────────────
function cors(req) {
  return {
    "Access-Control-Allow-Origin": req.headers.get("Origin") || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function json(req, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...cors(req) } });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/" || path === "/health") {
        return json(req, { ok: true, service: "fantasy-smx-push", vapidPublicKey: env.VAPID_PUBLIC_KEY });
      }
      if (path === "/vapid") return json(req, { publicKey: env.VAPID_PUBLIC_KEY });
      if (path === "/live") return liveRelay(req, url.searchParams.get("series"), ctx);
      if (path === "/results-link") return resultsLink(url, env);
      if (path === "/trackmap") return trackMap(req, url, ctx);
      if (path === "/points") return seriesPoints(req, url, env, ctx);
      if (path === "/rdresults") return rdResults(req, url, ctx);
      if (path === "/tc") return tcRelay(req, String(url.searchParams.get("date") || ""), ctx);
      if (path === "/calendar.ics") return calendarFeed(ctx);
      if (path === "/career") {
        const name = String(url.searchParams.get("name") || "").slice(0, 60);
        if (!name) return json(req, { error: "name required" }, 400);
        const out = await riderInfo(env, name);
        return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600", ...cors(req) } });
      }
      // The passage of a Racer X story that mentions a rider (opened from his card).
      if (path === "/story") {
        const link = String(url.searchParams.get("url") || "");
        const name = String(url.searchParams.get("name") || "").slice(0, 60);
        if (!/^https:\/\/racerxonline\.com\/\d{4}\/\d{2}\/\d{2}\/[\w-]+$/.test(link) || !name) return json(req, { error: "bad request" }, 400);
        const html = await getText(link, 10000).catch(() => "");
        return new Response(JSON.stringify(storySections(html, name)), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400", ...cors(req) } });
      }
      // Custom rider photos (uploaded by Jaren in Admin), stored in KV.
      if (path.startsWith("/photo/") && req.method === "GET") {
        const id = path.slice(7).replace(/[^\w-]/g, "");
        const { value, metadata } = await env.SUBS.getWithMetadata(`photo:${id}`, "arrayBuffer");
        if (!value) return new Response("not found", { status: 404, headers: cors(req) });
        return new Response(value, { headers: { "Content-Type": (metadata && metadata.type) || "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", ...cors(req) } });
      }

      if (req.method !== "POST") return json(req, { error: "POST only" }, 405);
      const body = await req.json().catch(() => ({}));

      if (path === "/subscribe") {
        const { accountId, subscription, device } = body;
        if (!accountId || !subscription || !subscription.endpoint || !subscription.keys) return json(req, { error: "accountId and subscription required" }, 400);
        const h = await hashEndpoint(subscription.endpoint);
        const prev = await env.SUBS.get(`dev:${h}`);
        if (prev && prev !== accountId) await env.SUBS.delete(`sub:${prev}:${h}`);
        const record = { accountId, subscription, device: String(device || "").slice(0, 80), at: Date.now() };
        await env.SUBS.put(`sub:${accountId}:${h}`, JSON.stringify(record));
        await env.SUBS.put(`dev:${h}`, accountId);
        // Bring the new device up to date (open to-dos) straight away.
        ctx.waitUntil(runCheck(env, { source: "subscribe", onlyAccount: accountId, skipEngine: true }));
        return json(req, { ok: true });
      }

      if (path === "/unsubscribe") {
        const { endpoint } = body;
        if (!endpoint) return json(req, { error: "endpoint required" }, 400);
        const h = await hashEndpoint(endpoint);
        const prev = await env.SUBS.get(`dev:${h}`);
        if (prev) await env.SUBS.delete(`sub:${prev}:${h}`);
        await env.SUBS.delete(`dev:${h}`);
        return json(req, { ok: true });
      }

      if (path === "/test") {
        const { accountId, endpoint } = body;
        const subs = await listSubs(env, accountId);
        const targets = endpoint ? subs.filter(s => s.subscription.endpoint === endpoint) : subs;
        if (!targets.length) return json(req, { ok: false, error: "No devices registered for this account yet." }, 404);
        const msg = {
          title: "✅ Notifications are working",
          body: "You'll hear from Fantasy SMX when it's your pick, a rider gets hurt, or results are in.",
          url: "./", tag: "test", kind: "test"
        };
        const unread = await addToInbox(env, accountId, [msg]);
        const results = await Promise.all(targets.map(s => deliver(env, s, Object.assign({ badge: unread }, msg))));
        return json(req, { ok: results.some(r => r.ok), sent: results.filter(r => r.ok).length, results });
      }

      if (path === "/photo") {
        const id = String(body.riderId || "").replace(/[^\w-]/g, "");
        if (!id) return json(req, { error: "riderId required" }, 400);
        if (body.remove) { await env.SUBS.delete(`photo:${id}`); return json(req, { ok: true }); }
        const m = String(body.data || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return json(req, { error: "Send a JPEG, PNG or WebP image." }, 400);
        const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
        if (bin.length > 400000) return json(req, { error: "Image too big (max 400 KB)." }, 400);
        await env.SUBS.put(`photo:${id}`, bin, { metadata: { type: m[1] } });
        return json(req, { ok: true, url: `${url.origin}/photo/${id}?v=${Date.now().toString(36)}` });
      }

      if (path === "/kick") {
        // Someone just saved in the app (a pick, a join…) — run now so the next
        // person hears about it straight away. Overlapping kicks fold into one
        // run via the lock's "rerun" note.
        ctx.waitUntil(runCheck(env, { source: "kick" }));
        return json(req, { ok: true });
      }

      // Personal notification log (the bell in the app) + app-badge count.
      if (path === "/inbox") {
        const { accountId } = body;
        if (!accountId) return json(req, { error: "accountId required" }, 400);
        const box = await readInbox(env, accountId);
        return json(req, { ok: true, items: box.items, unread: box.items.filter(i => !i.read).length });
      }
      if (path === "/inbox/read") {
        const { accountId } = body;
        if (!accountId) return json(req, { error: "accountId required" }, 400);
        const box = await readInbox(env, accountId);
        if (box.items.some(i => !i.read)) {
          box.items.forEach(i => { i.read = true; });
          await env.SUBS.put(`inbox:${accountId}`, JSON.stringify(box));
        }
        return json(req, { ok: true, unread: 0 });
      }
      if (path === "/inbox/clear") {
        const { accountId } = body;
        if (!accountId) return json(req, { error: "accountId required" }, 400);
        await env.SUBS.delete(`inbox:${accountId}`);
        return json(req, { ok: true, unread: 0 });
      }

      // Admin: run the league engine right now (skips the retry timers).
      if (path === "/run") {
        const out = await runCheck(env, { source: "manual", force: true, lockWaitMs: 200, rebuildPool: !!body.rebuildPool });
        return json(req, out);
      }
      // Admin: list / fetch the automatic backups.
      if (path === "/backups") {
        const page = await env.SUBS.list({ prefix: "backup:" });
        const list = [];
        for (const k of page.keys) {
          const v = await env.SUBS.get(k.name, "json");
          if (v) list.push({ key: k.name, at: v.at, label: v.label, picks: (v.state.draftPicks || []).length, rounds: Object.keys(v.state.roundResults || {}).length });
        }
        return json(req, { ok: true, backups: list.sort((a, b) => b.at - a.at) });
      }
      if (path === "/backup") {
        const v = body.key && String(body.key).startsWith("backup:") ? await env.SUBS.get(body.key, "json") : null;
        return v ? json(req, { ok: true, backup: v }) : json(req, { error: "not found" }, 404);
      }
      if (path === "/engine-status") {
        return json(req, { ok: true, status: await env.SUBS.get("engine-status", "json") });
      }

      if (path === "/status") {
        const { accountId } = body;
        const subs = accountId ? await listSubs(env, accountId) : [];
        return json(req, { ok: true, devices: subs.map(s => ({ device: s.device, at: s.at, endpointTail: s.subscription.endpoint.slice(-12) })) });
      }

      return json(req, { error: "not found" }, 404);
    } catch (err) {
      return json(req, { error: String(err && err.message || err) }, 500);
    }
  },

  // Two schedules: hourly (everything — season setup, the draft opening at
  // the top of the hour, reminders) and every 10 minutes on race weekends,
  // which only does anything while a race's official results are due.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const now = Date.now();
      let mainSoon = null;
      if (event.cron !== HOURLY_CRON) {
        const loaded = await loadLeague().catch(() => null);
        if (!loaded) return;
        mainSoon = await mainSoonWatch(loaded.state, now).catch(() => null);
        if (!mainSoon && !resultsDue(loaded.state, now)) return;
      }
      await runCheck(env, { source: "cron", lockWaitMs: 300, mainSoon });
    })());
  }
};

// ─── The check ──────────────────────────────────────────────────────────────
// Only one check at a time (cron, a save "kick" and a new device can all fire
// together). Losers leave a "rerun" note so the winner goes round once more.
const HOURLY_CRON = "0 * * * *";

// Race night (10-minute cron): read the live feed while a round is on and
// say when the 450 main / Moto 1 / Triple Crown races are next. Nothing is
// stored unless it fires (then once per round, in state.meta.mainSoon).
async function mainSoonWatch(state, now) {
  if (!state.season || !state.season.key || !(state.draftPicks || []).length) return null;
  const r = L.schedule(state).find(x => now > Number(x.startsAt) - L.HOUR && now < Number(x.startsAt) + 6 * L.HOUR);
  if (!r) return null;
  const key = `${state.season.key}:${r.round}`;
  if (((state.meta || {}).mainSoon || {})[key]) return null;
  for (const u of LIVE_FEEDS[state.season.series] || LIVE_FEEDS.sx) {
    try {
      const res = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FantasySMX)" }, cf: { cacheTtl: 0 } });
      if (!res.ok) continue;
      const hit = L.mainSoon(state, r, L.parseLiveFeed(await res.text()));
      if (hit) return Object.assign({ key, round: r.round }, hit);
    } catch (e) { /* next feed */ }
  }
  return null;
}

// Live timing relay: the official feed, cached 8 seconds at the edge.
const LIVE_FEEDS = {
  sx: ["https://americansupercrosslive.com/xml/sx/RaceResults.json"],
  mx: ["https://americanmotocrosslive.com/xml/mx/RaceResults.json"],
  smx: ["https://americanmotocrosslive.com/xml/mx/RaceResults.json", "https://americansupercrosslive.com/xml/sx/RaceResults.json"]
};
// Triple Crown, live: finished races' results, read off the official line-up
// sheets (the "450 Race #2" sheet carries race 1's finishes, #3 race 2's).
// Cached a minute at the edge; no KV.
// Admin "Enter results by hand": jump to that round's official 450 results
// (box score, else the event page, else the season's event list).
async function resultsLink(url, env) {
  const series = ["sx", "mx", "smx"].includes(url.searchParams.get("series")) ? url.searchParams.get("series") : "sx";
  const date = String(url.searchParams.get("date") || "");
  const base = RESULTS_BASE[series];
  let to = `${base}/events/`;
  try {
    const evs = await getEvents(env, series, Date.now(), false);
    const day = Date.parse(`${date}T12:00:00Z`);
    const ev = evs.find(e => e.date === date) || evs.find(e => Math.abs(e.ms - day) <= L.DAY && !/combine|wmx|futures|amateur/i.test(e.name));
    if (ev) {
      to = `${base}/results/?p=view_event&id=${ev.id}`;
      const m = (await getText(to)).match(/href="([^"]*box_score_report[^"]*)"[^>]*>\s*450[^<]*Box Score/i);
      if (m) to = base + m[1].replace(/&amp;/g, "&");
    }
  } catch (e) { /* the event list it is */ }
  return Response.redirect(to, 302);
}
// Track map for a round. Supercross: the league's "{year} Track Maps" page
// (overview picture named ..._SX_RdNN_...). Outdoors: the track drawing on the
// round's race page at promotocross.com (schedule lists races in round order).
// Cached 12h at the edge (6h when not posted yet); no KV.
async function trackMap(req, url, ctx) {
  const series = url.searchParams.get("series"), year = Number(url.searchParams.get("year")), round = Number(url.searchParams.get("round"));
  if (!["sx", "mx"].includes(series) || !(year > 2000) || !(round > 0)) return json(req, { url: "" });
  const cache = caches.default, key = new Request(`https://trackmap.fsmx/${series}/${year}/${round}`);
  let hit = await cache.match(key);
  if (!hit) {
    let img = "";
    try {
      if (series === "sx") {
        const page = await getText(`https://www.supercrosslive.com/${year}-track-maps/`);
        const rd = String(round).padStart(2, "0");
        const all = [...page.matchAll(new RegExp(`https://[^"'\\s]*?/${year}_SX_Rd${rd}_[^"'\\s]*?Overview01(-\\d+x\\d+)?\\.(?:jpe?g|png|webp)`, "gi"))].map(m => m[0]);
        img = all.find(u => /-1024x768\./.test(u)) || all.find(u => /-1536x/.test(u)) || all.find(u => !/-\d+x\d+\./.test(u)) || all[0] || "";
      } else {
        const sched = await getText("https://promotocross.com/schedule/");
        const races = [...new Set([...sched.matchAll(/href="(\/race\/[a-z0-9-]+)"/g)].map(m => m[1]))];
        if (races[round - 1]) {
          const page = await getText(`https://promotocross.com${races[round - 1]}`);
          if (new RegExp(`\\b${year}\\b`).test((page.match(/<title>[^<]*/) || [""])[0])) {
            const m = page.match(/class="track-map__image"[^>]*src="([^"]+)"/) || page.match(/src="([^"]*track-map[^"]*\.(?:svg|png|jpe?g))"/i);
            if (m) img = m[1].startsWith("//") ? `https:${m[1]}` : m[1];
          }
        }
      }
    } catch (e) { /* not posted */ }
    hit = new Response(JSON.stringify({ url: img }), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${img ? 43200 : 21600}` } });
    ctx.waitUntil(cache.put(key, hit.clone()));
  }
  return new Response(await hit.text(), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=3600", ...cors(req) } });
}
// Race Day: today's official 450 sessions (qualifying, combined, heats, LCQ,
// main / Triple Crown races / motos) + the line-up sheets, parsed small.
// Built at most every 45s at the edge however many phones ask; finished
// sessions are kept an hour. No KV.
async function rdResults(req, url, ctx) {
  const series = url.searchParams.get("series"), date = url.searchParams.get("date") || "";
  if (!RESULTS_BASE[series] || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(req, { sessions: {} });
  const cache = caches.default, key = new Request(`https://rd.fsmx/${series}/${date}`);
  let hit = await cache.match(key);
  if (!hit) {
    const out = { at: Date.now(), sessions: {}, sheets: {} };
    try {
      const base = RESULTS_BASE[series];
      const evId = await edgeText(`https://rd-ev.fsmx/${series}/${date}`, 1800, async () => {
        const evs = L.parseResultsEvents(await getText(`${base}/events/`));
        const day = Date.parse(`${date}T12:00:00Z`);
        const ev = evs.find(e => e.date === date && !/combine|wmx|futures|amateur/i.test(e.name)) || evs.find(e => Math.abs(e.ms - day) <= L.DAY && !/combine|wmx|futures|amateur/i.test(e.name));
        return ev ? ev.id : "";
      });
      if (evId) {
        out.event = evId;
        const ev = L.parseRdEvent(await getText(`${base}/results/?p=view_event&id=${evId}`));
        const ORDER = ["q1", "q1b", "q2", "q2b", "combined", "heat1", "heat2", "heat3", "heat4", "lcq", "main", "race1", "race2", "race3", "moto1", "moto2"];
        const present = ORDER.filter(k => ev[k]);
        const later = k => present.indexOf(k) < present.length - 1;
        await Promise.all(present.map(async k => {
          const s = ev[k];
          if (s.result) {
            const txt = await edgeText(base + s.result, 45, () => getText(base + s.result), t => later(k) && t.length > 80 ? 3600 : 45);
            const rows = k === "combined" ? L.parseRdTable(txt) : L.parseRdCsv(txt, /^q/.test(k));
            if (rows.length) out.sessions[k] = rows.slice(0, 44);
          }
          if (s.sheet && /^(heat\d|main|race1|moto1)$/.test(k)) {
            const txt = await edgeText(base + s.sheet, 120, () => getText(base + s.sheet), t => t.length > 2000 && later(k) ? 3600 : 120);
            const rows = L.parseRdTable(txt).map(r => ({ pos: r.pos, name: r.name, result: r.result }));
            if (rows.length) out.sheets[k] = rows.slice(0, 44);
          }
        }));
        // Qualifying runs in two groups: one list, by best lap.
        ["q1", "q2"].forEach(k => { if (out.sessions[k + "b"]) { out.sessions[k] = L.mergeQualifying(out.sessions[k] || [], out.sessions[k + "b"]).slice(0, 44); delete out.sessions[k + "b"]; } });
      }
    } catch (e) { out.error = String(e && e.message || e); }
    hit = new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=45" } });
    ctx.waitUntil(cache.put(key, hit.clone()));
  }
  return new Response(await hit.text(), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=20", ...cors(req) } });
}
// A text kept in the edge cache under `key`; `ttl` seconds (or ttlFor(text)).
async function edgeText(key, ttl, load, ttlFor) {
  const cache = caches.default, k = new Request(key.startsWith("http") ? key : `https://edge.fsmx/${encodeURIComponent(key)}`);
  const hit = await cache.match(k);
  if (hit) return hit.text();
  let txt = "";
  try { txt = String(await load() || ""); } catch (e) { txt = ""; }
  const t = ttlFor ? ttlFor(txt) : ttl;
  await cache.put(k, new Response(txt, { headers: { "Cache-Control": `max-age=${t}` } }));
  return txt;
}

// Championship points for Race Day's pre-race top 10: the series' own 450
// table (SX / MX / SMX Playoffs) plus the SMX 450 Combined ranking, read off
// the latest event of that year. Edge-cached 3h; no KV.
async function seriesPoints(req, url, env, ctx) {
  const series = url.searchParams.get("series"), year = Number(url.searchParams.get("year"));
  if (!["sx", "mx", "smx"].includes(series) || !(year > 2000)) return json(req, { tables: [] });
  const cache = caches.default, key = new Request(`https://points.fsmx/${series}/${year}`);
  let hit = await cache.match(key);
  if (!hit) {
    const tables = [];
    try {
      const base = RESULTS_BASE[series];
      const evs = (await getEvents(env, series, Date.now(), false)).filter(e => e.ms < Date.now() && e.date.startsWith(String(year)) && !/combine|wmx|futures|amateur/i.test(e.name)).sort((a, b) => b.ms - a.ms);
      if (evs.length) {
        const page = await getText(`${base}/results/?p=view_event&id=${evs[0].id}`);
        const links = L.parseSeriesLinks(page).filter(l => l.label.includes(String(year)));
        const want = [
          [series === "sx" ? "SX" : series === "mx" ? "MX" : "PLAYOFF", l => seriesLinkOk(series, l.label)],
          ["SMX", l => /450/.test(l.label) && /smx/i.test(l.label) && /combined/i.test(l.label)]
        ];
        for (const [label, test] of want) {
          const link = links.find(test);
          if (!link) continue;
          const rows = L.parseSeriesTotals(await getText(`${base}/results/?p=view_series_points&id=${link.id}&event_id=${evs[0].id}`, 45000))
            .filter(r => r.points > 0).sort((a, b) => b.points - a.points).slice(0, 40);
          if (rows.length) tables.push({ label, name: link.label, rows });
        }
      }
    } catch (e) { /* not posted */ }
    hit = new Response(JSON.stringify({ tables }), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${tables.length ? 10800 : 3600}` } });
    ctx.waitUntil(cache.put(key, hit.clone()));
  }
  return new Response(await hit.text(), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=1800", ...cors(req) } });
}
async function tcRelay(req, date, ctx) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(req, { error: "date" }, 400);
  const cache = caches.default;
  const key = new Request(`https://tc-cache.fsmx/sx/${date}`);
  let hit = await cache.match(key);
  if (!hit) {
    const races = {};
    try {
      const base = RESULTS_BASE.sx;
      const ev = L.parseResultsEvents(await getText(`${base}/events/`)).find(e => e.date === date);
      if (ev) {
        const page = await getText(`${base}/results/?p=view_event&id=${ev.id}`);
        const links = {};
        for (const m of page.matchAll(/href="([^"]*view_heat_sheet[^"]*)"[^>]*>\s*450[^<]*?(?:Race|Main Event)\s*#?\s*([123])\s*</gi)) links[m[2]] = m[1].replace(/&amp;/g, "&");
        for (const n of [2, 3]) {
          if (!links[n]) continue;
          const res = L.parseLineupResults(await getText(base + links[n]).catch(() => ""));
          if (res) races[n - 1] = res;
        }
      }
    } catch (e) { /* nothing yet */ }
    hit = new Response(JSON.stringify({ races }), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=60" } });
    ctx.waitUntil(cache.put(key, hit.clone()));
  }
  const body = await hit.text();
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(req) } });
}
async function liveRelay(req, series, ctx) {
  const urls = LIVE_FEEDS[series] || LIVE_FEEDS.sx;
  const cache = caches.default;
  const key = new Request(`https://live-cache.fsmx/${series}`);
  let hit = await cache.match(key);
  if (!hit) {
    let body = "{}";
    for (const u of urls) {
      try {
        const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FantasySMX)" }, cf: { cacheTtl: 0 } });
        if (r.ok) { body = await r.text(); if (body.includes('"B"')) break; }
      } catch (e) { /* next feed */ }
    }
    hit = new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=8" } });
    ctx.waitUntil(cache.put(key, hit.clone()));
  }
  return new Response(hit.body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(req) } });
}

// The lock is a short-lived KV key (it simply expires — no delete, to save writes).
async function runCheck(env, opts = {}) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const held = await env.SUBS.get("lock");
  if (held && Date.now() - Number(held.split("-")[0]) < 55000) {
    if (opts.source !== "cron") await env.SUBS.put("rerun", "1", { expirationTtl: 300 });
    return { ok: true, skipped: "busy" };
  }
  await env.SUBS.put("lock", token, { expirationTtl: 60 });
  await new Promise(r => setTimeout(r, opts.lockWaitMs == null ? 400 : opts.lockWaitMs));
  if ((await env.SUBS.get("lock")) !== token) {
    await env.SUBS.put("rerun", "1", { expirationTtl: 300 });
    return { ok: true, skipped: "busy" };
  }
  try {
    let out = await runCheckLocked(env, opts);
    if (await env.SUBS.get("rerun")) {
      await env.SUBS.delete("rerun");
      out = await runCheckLocked(env, Object.assign({}, opts, { onlyAccount: null }));
    }
    return out;
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

async function runCheckLocked(env, opts = {}) {
  const now = Date.now();
  let loaded = await loadLeague();
  if (!loaded) return { ok: false, error: "league unavailable" };
  let state = loaded.state;
  let engine = { actions: 0 };

  // ── League engine: do whatever is due, save only what changed ──
  if (!opts.skipEngine) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = JSON.parse(JSON.stringify(state));
      let feed = [];
      try { feed = await runEngine(env, state, now, opts); }
      catch (err) { engine.error = String(err && err.message || err); break; }
      if (feed.length) state.feed = [...feed, ...(state.feed || [])].slice(0, FEED_MAX);
      const keys = changedKeys(before, state);
      const saved = await saveLeague(env, state, keys, loaded.updateTime);
      engine = { actions: feed.length, keys, saved: saved.ok, error: saved.error, feed: feed.map(f => `${f.icon} ${f.text}`) };
      if (saved.ok) break;
      // Someone saved in the app at the same moment — reload and redo.
      loaded = await loadLeague();
      if (!loaded) break;
      state = loaded.state;
    }
    const prevStatus = await env.SUBS.get("engine-status", "json");
    if (engine.actions || engine.error || (engine.keys && engine.keys.length) || !prevStatus || now - prevStatus.at > 30 * 60000) {
      await env.SUBS.put("engine-status", JSON.stringify({ at: now, source: opts.source || "", engine }), { expirationTtl: 7 * 86400 });
    }
  }

  const subs = await listSubs(env);
  if (!subs.length) return { ok: true, sent: 0, note: "no devices", engine };
  const byAccount = {};
  subs.forEach(s => { (byAccount[s.accountId] = byAccount[s.accountId] || []).push(s); });

  const alerts = Core.computeAlerts(state, now);

  // Race-weekend reminders follow each person's own timezone
  // (saved by their phone), falling back to the commissioner's, then Pacific.
  const commish = Core.accountsList(state).find(a => Core.isAdminAccount(a) && a.tz);
  const defaultTz = (commish && commish.tz) || "America/Los_Angeles";
  const clocks = {};
  const clockFor = (accountId) => {
    if (!clocks[accountId]) {
      const acct = Core.accountById(state, accountId);
      const local = localClock(now, (acct && acct.tz) || defaultTz);
      clocks[accountId] = { local };
    }
    return clocks[accountId];
  };

  const log = (await env.SUBS.get(LOG_KEY, "json")) || {};
  let changed = false;
  let sent = 0;

  const dead = new Set();
  const inboxAdds = {};              // accountId → messages actually delivered this run
  const unreadNow = {};
  for (const a of alerts) {
    if (opts.onlyAccount && a.accountId !== opts.onlyAccount) continue;
    const devices = byAccount[a.accountId];
    if (!devices || !devices.length) continue;
    const lk = `${a.accountId}|${a.key}`;
    const entry = log[lk];
    const { local } = clockFor(a.accountId);
    // No quiet hours — alerts go out the moment they happen.
    if (!shouldSend(a, entry, now, local)) continue;

    const payload = { title: (!entry && a.firstTitle) || a.title, body: (!entry && a.firstBody) || a.body, url: a.url, tag: a.tag, kind: a.kind, reminder: !!entry };
    if (entry) payload.title = payload.title.replace(/^(\S+)\s/, "$1 Reminder: ");
    // App-icon badge = unread items in this person's notification log (+ this one).
    if (unreadNow[a.accountId] == null) {
      const box = await readInbox(env, a.accountId);
      unreadNow[a.accountId] = box.items.filter(i => !i.read).length;
    }
    payload.badge = unreadNow[a.accountId] + 1;
    let any = false;
    for (const d of devices) {
      if (dead.has(d.subscription.endpoint)) continue;
      const r = await deliver(env, d, payload, a.kind === "draft-turn" ? "high" : "normal");
      if (r.ok) any = true;
      if (r.status === 404 || r.status === 410) dead.add(d.subscription.endpoint);
    }
    if (any) {
      unreadNow[a.accountId] += 1;
      (inboxAdds[a.accountId] = inboxAdds[a.accountId] || []).push(payload);
      log[lk] = { f: entry ? entry.f : now, l: now, n: (entry ? entry.n : 0) + 1 };
      (a.alsoKeys || []).forEach(k => { if (!log[`${a.accountId}|${k}`]) log[`${a.accountId}|${k}`] = { f: now, l: now, n: 1 }; });
      changed = true;
      sent++;
    }
  }

  // Forget anything older than 90 days so the log never grows unbounded.
  for (const k of Object.keys(log)) {
    if (now - log[k].l > 90 * Core.DAY) { delete log[k]; changed = true; }
  }
  if (changed) await env.SUBS.put(LOG_KEY, JSON.stringify(log));
  for (const acctId of Object.keys(inboxAdds)) await addToInbox(env, acctId, inboxAdds[acctId]);
  return { ok: true, sent, alerts: alerts.length, engine };
}

function shouldSend(a, entry, now, local) {
  if (!entry) return true;
  const rep = a.repeat || "";
  if (rep.startsWith("hours:")) {
    const h = Number(rep.split(":")[1]) || 24;
    return entry.n < 6 && now - entry.l >= h * Core.HOUR;
  }
  if (rep.startsWith("daytime:")) {
    const h = Number(rep.split(":")[1]) || 6;
    return entry.n < 8 && now - entry.l >= h * Core.HOUR && local.hour >= 9 && local.hour < 21;
  }
  if (rep === "weekend") {
    // One nudge Friday evening and one Saturday morning while still unfixed.
    const inWindow = (local.weekday === 5 && local.hour >= 17 && local.hour < 21) ||
                     (local.weekday === 6 && local.hour >= 9 && local.hour < 13);
    return inWindow && now - entry.l >= 10 * Core.HOUR && entry.n < 8;
  }
  return false;
}

function localClock(now, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "numeric", hour12: false })
      .formatToParts(new Date(now));
    const get = t => (parts.find(p => p.type === t) || {}).value;
    const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
    const hour = (Number(get("hour")) % 24) + Number(get("minute")) / 60;
    return { weekday: wd, hour };
  } catch (e) {
    const d = new Date(now);
    return { weekday: d.getUTCDay(), hour: d.getUTCHours() + d.getUTCMinutes() / 60 };
  }
}

// ─── Personal notification log ──────────────────────────────────────────────
async function readInbox(env, accountId) {
  const box = (await env.SUBS.get(`inbox:${accountId}`, "json")) || { items: [] };
  const cutoff = Date.now() - INBOX_DAYS * Core.DAY;
  box.items = (box.items || []).filter(i => i.at > cutoff);
  return box;
}
// Adds delivered messages to the log; returns the new unread count.
async function addToInbox(env, accountId, messages) {
  const box = await readInbox(env, accountId);
  const now = Date.now();
  messages.forEach((m, i) => box.items.unshift({
    id: `${now.toString(36)}${i}${Math.random().toString(36).slice(2, 6)}`,
    at: now, title: m.title, body: m.body, url: m.url || "./", kind: m.kind || "", read: false
  }));
  box.items = box.items.slice(0, INBOX_MAX);
  await env.SUBS.put(`inbox:${accountId}`, JSON.stringify(box));
  return box.items.filter(i => !i.read).length;
}

// ─── Firestore (public read via REST) ───────────────────────────────────────
// Subscribable race calendar: always the league's current season, so a phone
// that subscribes once keeps getting every season's races.
async function calendarFeed(ctx) {
  const cache = caches.default, key = new Request("https://fsmx.cache/calendar.ics");
  const hit = await cache.match(key);
  if (hit) return hit;
  const loaded = await loadLeague().catch(() => null);
  const st = loaded && loaded.state;
  const esc = t => String(t || "").replace(/[\\;,]/g, m => "\\" + m).replace(/\n/g, " ");
  const stamp = ms => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fantasy SMX//Races//EN", "CALSCALE:GREGORIAN", "X-WR-CALNAME:Fantasy SMX races", "REFRESH-INTERVAL;VALUE=DURATION:PT12H", "X-PUBLISHED-TTL:PT12H"];
  if (st && st.season && st.season.key) {
    const LC = globalThis.LeagueCore, label = LC.seasonTitle(st);
    LC.schedule(st).forEach(r => {
      const start = Number(r.startsAt);
      if (!start) return;
      lines.push("BEGIN:VEVENT", `UID:${st.season.key}-${r.round}@fantasy-smx`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 3 * 3600000)}`,
        `SUMMARY:${esc(`${r.name} · ${label} Rd ${r.round}`)}`, `LOCATION:${esc([r.venue, r.city].filter(Boolean).join(", "))}`, "URL:https://jeells96.github.io/FantasySuperMotocross/", "END:VEVENT");
    });
  }
  lines.push("END:VCALENDAR");
  const res = new Response(lines.join("\r\n"), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
async function loadLeague() {
  const r = await fetch(FIRESTORE_DOC, { cf: { cacheTtl: 0 } });
  if (!r.ok) return null;
  const doc = await r.json();
  const state = fromFirestore({ mapValue: { fields: doc.fields || {} } });
  ["__lastSavedBy", "__lastSavedAt", "__lastSavedReason"].forEach(k => delete state[k]);
  return { state, updateTime: doc.updateTime };
}
function fromFirestore(v) {
  if (!v || typeof v !== "object") return null;
  if ("mapValue" in v) {
    const o = {};
    const f = v.mapValue.fields || {};
    for (const k of Object.keys(f)) o[k] = fromFirestore(f[k]);
    return o;
  }
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFirestore);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return !!v.booleanValue;
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("nullValue" in v) return null;
  return null;
}

// ─── Subscriptions (KV) ─────────────────────────────────────────────────────
async function listSubs(env, accountId) {
  const prefix = accountId ? `sub:${accountId}:` : "sub:";
  const out = [];
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix, cursor });
    for (const k of page.keys) {
      const v = await env.SUBS.get(k.name, "json");
      if (v && v.subscription) out.push(Object.assign({ key: k.name }, v));
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}
async function hashEndpoint(endpoint) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(endpoint));
  return b64url(new Uint8Array(d)).slice(0, 32);
}

async function deliver(env, record, payload, urgency = "normal") {
  try {
    const res = await sendWebPush(env, record.subscription, payload, { urgency });
    if (res.status === 404 || res.status === 410) {
      // Device unsubscribed / app removed — forget it.
      await env.SUBS.delete(record.key || "");
      const h = await hashEndpoint(record.subscription.endpoint);
      await env.SUBS.delete(`dev:${h}`);
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, device: record.device };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), device: record.device };
  }
}

// ─── Web Push: VAPID + aes128gcm ────────────────────────────────────────────
function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(str) {
  str = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

let vapidKeyPromise = null;
function vapidSigningKey(env) {
  if (!vapidKeyPromise) {
    const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
    vapidKeyPromise = crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d, ext: true },
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  }
  return vapidKeyPromise;
}
async function vapidJWT(env, audience) {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || "https://jeells96.github.io/FantasySuperMotocross/"
  })));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await vapidSigningKey(env), enc.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

async function encryptPayload(p256dh, auth, plaintext, opts = {}) {
  const uaPublic = unb64url(p256dh);
  const authSecret = unb64url(auth);
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const asKeys = opts.asKeys || await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));

  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const padded = concat(plaintext, new Uint8Array([2])); // single, final record
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ct);
}

async function sendWebPush(env, subscription, payload, opts = {}) {
  const endpoint = subscription.endpoint;
  const audience = new URL(endpoint).origin;
  const jwt = await vapidJWT(env, audience);
  const body = await encryptPayload(subscription.keys.p256dh, subscription.keys.auth, enc.encode(JSON.stringify(payload)));
  return fetch(endpoint, {
    method: "POST",
    headers: {
      "TTL": String(opts.ttl || 2 * 86400),
      "Urgency": opts.urgency || "normal",
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "Authorization": `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`
    },
    body
  });
}

// Exposed for the local test harness only (Workers allow only handler exports).
globalThis.__FSMX_WORKER_TEST__ = { encryptPayload, sendWebPush, vapidJWT, runCheck, shouldSend, localClock, fromFirestore, toFirestore, runEngine, changedKeys, resultsDue, mainSoonWatch };
