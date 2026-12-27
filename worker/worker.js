/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX — push notification worker (Cloudflare Workers)
   ---------------------------------------------------------------------------
   • Stores each device's Web Push subscription in KV, keyed by account.
   • Every 5 minutes (and right after anyone saves in the app) it reads the
     league from Firestore, works out who needs to do what (shared logic in
     notify-core.js), and sends each alert once — with gentle reminders.
   • Nudges everyone when a race has finished but the league hasn't scored it
     yet, so the app opens and Auto-Results takes care of the rest.
   Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) is implemented directly on
   WebCrypto — no dependencies.
   Deploy: see worker/README.md
   ═══════════════════════════════════════════════════════════════════════════ */
import "../notify-core.js";

const Core = globalThis.FSMXCore;

const FIRESTORE_DOC = "https://firestore.googleapis.com/v1/projects/fantasy-supermotocross/databases/(default)/documents/league/state";
const RESULTS_SITES = {
  sx: "https://results.supercrosslive.com/results",
  mx: "https://results.promotocross.com/results"
};
const SUPPORT_EVENT_RE = /combine|wmx|women|amateur|vet|futures|mini|support|practice/i;
const LOG_KEY = "log";
const INBOX_MAX = 60;                 // personal notification log: newest 60
const INBOX_DAYS = 60;
const EVENTS_KEY = "events-cache";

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
        ctx.waitUntil(runCheck(env, { source: "subscribe", onlyAccount: accountId }));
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

      if (path === "/kick") {
        // Someone just saved in the app — check right away instead of waiting
        // for the next cron tick. Throttled so a flurry of saves = one run.
        const last = Number(await env.SUBS.get("kick-at") || 0);
        if (Date.now() - last < 15000) return json(req, { ok: true, throttled: true });
        await env.SUBS.put("kick-at", String(Date.now()), { expirationTtl: 60 });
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

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env, { source: "cron" }));
  }
};

// ─── The check ──────────────────────────────────────────────────────────────
// Only one check at a time (cron, a save "kick" and a new device can all fire
// together). Losers leave a "rerun" note so the winner goes round once more.
async function runCheck(env, opts = {}) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const held = await env.SUBS.get("lock");
  if (held && Date.now() - Number(held.split("-")[0]) < 50000) {
    await env.SUBS.put("rerun", "1", { expirationTtl: 300 });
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
  } finally {
    if ((await env.SUBS.get("lock")) === token) await env.SUBS.delete("lock");
  }
}

async function runCheckLocked(env, opts = {}) {
  const now = Date.now();
  const state = await loadLeague();
  if (!state) return { ok: false, error: "league unavailable" };

  const subs = await listSubs(env);
  if (!subs.length) return { ok: true, sent: 0, note: "no devices" };
  const byAccount = {};
  subs.forEach(s => { (byAccount[s.accountId] = byAccount[s.accountId] || []).push(s); });

  const alerts = Core.computeAlerts(state, now);
  alerts.push(...await resultsWaitingAlerts(env, state, now));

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

    const payload = { title: a.title, body: a.body, url: a.url, tag: a.tag, kind: a.kind, reminder: !!entry };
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
  return { ok: true, sent, alerts: alerts.length };
}

function shouldSend(a, entry, now, local) {
  if (!entry) return true;
  const rep = a.repeat || "";
  if (rep.startsWith("hours:")) {
    const h = Number(rep.split(":")[1]) || 24;
    return entry.n < 6 && now - entry.l >= h * Core.HOUR;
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

// A race finished but the league hasn't scored it → poke everyone once the
// next morning. Opening the app is all Auto-Results needs.
async function resultsWaitingAlerts(env, state, now) {
  const ar = state.autoResults || {};
  if (ar.enabled === false || !(state.draftPicks || []).length) return [];
  if (Core.draftStatus(state).open) return [];
  let events = await env.SUBS.get(EVENTS_KEY, "json");
  if (!events || now - events.at > 30 * 60000) {
    const list = [];
    for (const series of ["sx", "mx"]) {
      try {
        const r = await fetch(`${RESULTS_SITES[series]}/events/`, { headers: { "User-Agent": "Mozilla/5.0 (FantasySMX notifier)" } });
        if (!r.ok) continue;
        const html = await r.text();
        const re = /view_event&(?:amp;)?id=(\d+)"[^>]*>([^<]+)<\/a>\s*<\/td>\s*<td[^>]*>\s*([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})/g;
        let m;
        while ((m = re.exec(html))) list.push({ id: m[1], name: m[2].trim(), date: m[3], series });
      } catch (e) { /* try again next tick */ }
    }
    events = { at: now, list };
    await env.SUBS.put(EVENTS_KEY, JSON.stringify(events), { expirationTtl: 86400 });
  }
  const ingested = ar.ingested || {};
  const out = [];
  events.list.forEach(ev => {
    const d = new Date(`${ev.date} 12:00:00 GMT`);
    if (isNaN(d)) return;
    if (d.getUTCDay() !== 6 || SUPPORT_EVENT_RE.test(ev.name)) return;      // championship Saturdays only
    const age = now - d.getTime();
    if (age < 20 * Core.HOUR || age > 4 * Core.DAY) return;               // from the next morning, for a few days
    if (ingested[ev.id] && (ingested[ev.id].done || ingested[ev.id].skipped)) return;
    const series = ar.seasonKey ? ar.seasonKey.split("-")[1] : null;
    if (series && series !== ev.series) return;
    Core.accountsList(state).forEach(acct => {
      out.push({
        accountId: acct.id,
        key: `wait:${ev.id}`,
        kind: "results-waiting",
        title: `🏁 ${ev.name} results are in`,
        body: "Tap to score the round — the app grabs the official results and updates the standings automatically.",
        url: "./?go=standings",
        tag: "results"
      });
    });
  });
  return out;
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
async function loadLeague() {
  const r = await fetch(FIRESTORE_DOC);
  if (!r.ok) return null;
  const doc = await r.json();
  return fromFirestore({ mapValue: { fields: doc.fields || {} } });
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
globalThis.__FSMX_WORKER_TEST__ = { encryptPayload, sendWebPush, vapidJWT, runCheck, shouldSend, localClock, fromFirestore, resultsWaitingAlerts };
