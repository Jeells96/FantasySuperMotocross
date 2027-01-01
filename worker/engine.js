/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX. The league engine (runs inside the Cloudflare worker)
   ---------------------------------------------------------------------------
   Runs hourly (and every 10 minutes while race results are due), plus right
   after anyone saves something in the app. It does whatever is due:
     • New season on the official schedule (Supercross → Pro Motocross → SMX
       Playoffs) → archive the old one, build the rider pool from last year's
       results, set up all the rounds.
     • The draft is started by Jaren (Admin → Draft); a week before round 1
       he gets a reminder if he hasn't. No pick timer, ever.
     • Race over → score it from the official results, draw/reshuffle the
       wildcard, announce next week's wildcard. If results are late, Jaren
       gets a heads-up (and they can be entered by hand in Admin).
   Live points during a race are worked out in the app itself (no server work).
   All rules come from league-core.js. The same file the app uses.
   ═══════════════════════════════════════════════════════════════════════════ */

const L = globalThis.LeagueCore;
const SCHEDULE_URL = "https://www.supermotocross.com/schedule/";
const RESULTS_BASE = { sx: "https://results.supercrosslive.com", mx: "https://results.promotocross.com", smx: "https://results.supermotocross.com" };
// When official results are usually up, hours after the advertised start.
const OFFICIAL_AFTER = { sx: 2, mx: 3.5, smx: 2.5 };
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
    s[series === plan.series || (plan.series === "smx" && series === "mx") ? "same" : "other"] = pts / Math.max(1, best);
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
  // SMX Playoffs mix both disciplines, so there both series count fully.
  const otherW = plan.series === "smx" ? 1 : 0.85;
  Object.values(scores).forEach(s => { s.score = Math.max(s.same, s.other * otherW) + 0.15 * Math.min(s.same, s.other); });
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
    // Supercross box scores often lack start data (none at a normal round, no
    // race 3 at a Triple Crown) — fill the gaps from supermotocross.com.
    const races = Math.max(1, ...best.rows.map(x => (x.starts || []).length));
    const missing = [...Array(races).keys()].some(m => !best.rows.some(x => Number((x.starts || [])[m]) === 1));
    const holeshotNames = missing && series === "sx" ? await fetchSxHoleshots(env, state, r).catch(() => []) : [];
    return { rows: best.rows, source: "official box score", eventName: ev.name, holeshotNames };
  }

  // 2) Season points table — every round in one page.
  const link = L.parseSeriesLinks(page).find(l => seriesLinkOk(series, l.label));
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
          const holeshotNames = series === "sx" ? await fetchSxHoleshots(env, state, r).catch(() => []) : [];
          return { rows, source: "official season results", eventName: ev.name, holeshotNames };
        }
      }
    } catch (e) { /* try live timing */ }
  }
  return null;
}
function seriesLinkOk(series, label) {
  if (!/450/.test(label)) return false;
  if (series === "smx") return /smx\s*playoffs/i.test(label) && !/next|250/i.test(label);
  const word = series === "sx" ? /\bsx\b|supercross/i : /pro\s*motocross|\bmx\b/i;
  return word.test(label) && !/playoff|combined|smx/i.test(label);
}
// Supercross holeshot: supermotocross.com badges it on each main event page.
// Holeshots off supermotocross.com: [main event] or, at a Triple Crown, [race 1, race 2, race 3].
async function fetchSxHoleshots(env, state, r) {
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
  if (!slug || !bestScore) return [];
  const base = `https://www.supermotocross.com/results/${year}/${slug}`;
  const index = await getText(`${base}/`).catch(() => "");
  if (/450-race-1\//.test(index)) {
    const out = [];
    for (let n = 1; n <= 3; n++) out.push(L.parseHoleshotName(await getText(`${base}/450-race-${n}/`).catch(() => "")) || "");
    return out;
  }
  const one = L.parseHoleshotName(await getText(`${base}/450-main-event/`));
  return one ? [one] : [];
}

// ─── Daily backup (14 kept) ─────────────────────────────────────────────────
// ─── Rider headshots ────────────────────────────────────────────────────────
// A few riders per run: Racer X rider page (og:image), then the official riders
// page. Stores the image URL; the app asks the image CDN for a small face crop.
// Misses retry monthly, hits refresh twice a year (new team kit).
const NICK = { freddie: "fredrik", tony: "antonio", rj: "rj" };
function riderSlugs(name) {
  const base = String(name || "").replace(/ø/gi, "o").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\./g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const out = [base], first = base.split("-")[0];
  if (NICK[first] && NICK[first] !== first) out.push(base.replace(first, NICK[first]));
  return out;
}
let officialPhotos = null;
// Racer X rider page → headshot, team history ("(2026 - Present)" = has a ride)
// and the latest headlines.
function parseRiderPage(html) {
  const m = html.match(/property="og:image"\s+content="([^"]+)"/) || html.match(/og:image" content="([^"]+)"/);
  const photo = m && /rx\.iscdn\.net/.test(m[1]) && !/default|placeholder|logo/i.test(m[1]) ? m[1].split("?")[0] : "";
  const teams = [];
  const ti = html.search(/>\s*Teams\s*<\/(?:h\d|dt|strong|b|span|div)>/i);
  const tseg = ti >= 0 ? html.slice(ti, html.indexOf("News", ti + 10) > 0 ? html.indexOf("News", ti + 10) : ti + 4000) : "";
  for (const t of stripTags(tseg).matchAll(/([A-Z0-9][^()]{2,80}?)\s*\((\d{4})\s*-\s*(Present|\d{4})\)/g)) teams.push({ name: t[1].replace(/^Teams\s*/, "").trim(), from: Number(t[2]), to: t[3] === "Present" ? 0 : Number(t[3]) });
  const news = [];
  const ni = html.search(/News<\/h2>/);
  const nseg = ni >= 0 ? html.slice(ni, html.indexOf("More News", ni) > 0 ? html.indexOf("More News", ni) : ni + 12000) : "";
  for (const a of nseg.matchAll(/<a\b[^>]*href="(\/\d{4}\/\d{2}\/\d{2}\/[^"]+)"[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const date = (a[3].match(/content="(\d{4}-\d{2}-\d{2})/) || [])[1] || a[1].slice(1, 11).replace(/\//g, "-");
    const img = (a[3].match(/data-src="([^"]+)"/) || [])[1] || "";
    news.push({ title: stripTags(a[2]), url: "https://racerxonline.com" + a[1], date, img: img ? (img.startsWith("//") ? "https:" + img : img).split("?")[0] : "" });
  }
  return { photo, teams, news: news.slice(0, 6) };
}
// Plain-letter form for matching names in headlines (Tøndel → tondel).
function foldName(s) { return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ø/gi, "o").replace(/æ/gi, "ae").toLowerCase(); }
// Racer X tags a rider on any story that mentions him. Keep the ones whose
// headline names him (last name as a word, plural ok: "the Lawrences").
function riderNameRe(name) {
  const last = foldName(String(name).trim().split(/\s+/).slice(1).join(" ") || name).replace(/[^a-z0-9 ]/g, "");
  return last ? new RegExp(`(^|[^a-z])${last.replace(/ /g, "\\s+")}(s|'s|’s)?([^a-z]|$)`) : null;
}
// Each place the article mentions him: the sentence (plus the next one if
// it's short), one per paragraph, in order.
function mentionSnippets(html, re, max = 6) {
  const out = [];
  for (const p of String(html || "").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)) {
    if (out.length >= max) break;
    const raw = p[1];
    if (raw.length < 40) continue;
    const text = stripTags(raw).replace(/\s+/g, " ").trim();
    if (text.length < 40 || !re.test(foldName(text))) continue;
    const sents = text.match(/[^.!?]+[.!?]+["”’)]*\s*|[^.!?]+$/g) || [text];
    const i = sents.findIndex(s => re.test(foldName(s)));
    let snip = (sents[i] || text).trim();
    if (snip.length < 140 && sents[i + 1]) snip += " " + sents[i + 1].trim();
    snip = snip.length > 300 ? snip.slice(0, 297).replace(/\s+\S*$/, "") + "…" : snip;
    if (!out.includes(snip)) out.push(snip);
  }
  return out;
}
// The passage around each mention: the paragraph before, the one with him,
// and the one after (same order as mentionSnippets).
function storySections(html, name) {
  const re = riderNameRe(name);
  const paras = [...String(html || "").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(p => stripTags(p[1]).replace(/\s+/g, " ").trim()).filter(t => t.length >= 40);
  const out = [];
  paras.forEach((t, i) => {
    if (out.length >= 6 || !re || !re.test(foldName(t))) return;
    out.push([paras[i - 1] || "", t, paras[i + 1] || ""]);
  });
  const title = stripTags((String(html).match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "");
  return { title, sections: out };
}
function mentionSnippet(html, re) { return mentionSnippets(html, re, 1)[0] || ""; }
function parseNewsList(html) {
  const seen = new Set(), items = [];
  for (const a of String(html || "").matchAll(/<a\b[^>]*href="(\/\d{4}\/\d{2}\/\d{2}\/[^"]+)"[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    if (seen.has(a[1])) continue; seen.add(a[1]);
    const date = (a[3].match(/content="(\d{4}-\d{2}-\d{2})/) || [])[1] || a[1].slice(1, 11).replace(/\//g, "-");
    const img = (a[3].match(/data-src="([^"]+)"/) || [])[1] || "";
    items.push({ title: stripTags(a[2]).trim(), url: "https://racerxonline.com" + a[1], date, img: img ? (img.startsWith("//") ? "https:" + img : img).split("?")[0] : "" });
  }
  return items;
}
async function newsList(name) {
  for (const slug of riderSlugs(name)) {
    const items = parseNewsList(await getText(`https://racerxonline.com/rider/${slug}/news`, 12000).catch(() => ""));
    if (items.length) return { slug, items };
  }
  return { slug: riderSlugs(name)[0], items: [] };
}
// Riders someone follows (bell on the rider card): one look at the rider's
// Racer X news list every 6 hours, a few riders per run. Articles are only
// opened for brand-new stories whose headline doesn't name him.
async function newsWatch(env, state, now, max = 3) {
  const follows = new Set();
  Object.values(state.accounts || {}).forEach(a => (a && !a.muted && a.followRiders || []).forEach(id => follows.add(Number(id))));
  const seen = state.newsSeen || (state.newsSeen = {});
  Object.keys(seen).forEach(id => { if (!follows.has(Number(id))) delete seen[id]; });
  state.newsAlerts = (state.newsAlerts || []).filter(x => now - x.at < 2 * L.DAY);
  const due = [...follows].map(id => (state.riders || []).find(r => r.id === id)).filter(Boolean)
    .filter(r => !seen[r.id] || now - seen[r.id].at > 6 * L.HOUR)
    .sort((a, b) => ((seen[a.id] || {}).at || 0) - ((seen[b.id] || {}).at || 0)).slice(0, max);
  for (const r of due) {
    const { slug, items } = await newsList(r.name);
    if (!items.length) { seen[r.id] = Object.assign({ urls: [] }, seen[r.id], { at: now }); continue; }
    const known = new Set((seen[r.id] || {}).urls || []);
    const first = !seen[r.id];
    const fresh = first ? [] : items.slice(0, 12).filter(n => !known.has(n.url)).slice(0, 4);
    const re = riderNameRe(r.name);
    let real = 0, title = "";
    for (const n of fresh) {
      if (re && re.test(foldName(n.title))) { real++; title = title || n.title; continue; }
      const html = await getText(n.url, 10000).catch(() => "");
      if (re && mentionSnippet(html, re)) { real++; title = title || n.title; }
    }
    seen[r.id] = { at: now, urls: items.slice(0, 15).map(n => n.url) };
    if (real) {
      state.newsAlerts.push({ id: `${r.id}-${now.toString(36)}`, riderId: r.id, at: now, count: real, title });
      await env.SUBS.delete(`rnews5:${slug}`).catch(() => {}); // card shows it right away
    }
  }
}
async function riderNews(name) {
  for (const slug of riderSlugs(name)) {
    const items = parseNewsList(await getText(`https://racerxonline.com/rider/${slug}/news`, 12000).catch(() => ""));
    if (!items.length) continue;
    // Headlines that name him stand on their own; for stories that only
    // mention him, pull the line about him from the article.
    const re = riderNameRe(name);
    if (!re) return [];
    const picked = items.slice(0, 10);
    await Promise.all(picked.map(async n => {
      const html = await getText(n.url, 10000).catch(() => "");
      n.mentions = mentionSnippets(html, re);
      n.mention = n.mentions[0] || "";
      if (!n.mentions.length && !re.test(foldName(n.title))) n.drop = true;
      if (!n.mentions.length) delete n.mentions;
    }));
    return picked.filter(n => !n.drop).slice(0, 8);
  }
  return [];
}
async function scanRider(name) {
  for (const slug of riderSlugs(name)) {
    const html = await getText(`https://racerxonline.com/rider/${slug}`, 12000).catch(() => "");
    if (!/og:title|Information and Statistics/.test(html)) continue;
    return Object.assign({ slug }, parseRiderPage(html));
  }
  return null;
}
async function officialPhoto(name) {
  if (!officialPhotos) {
    officialPhotos = {};
    const html = await getText("https://www.supermotocross.com/riders/", 12000).catch(() => "");
    for (const m of html.matchAll(/<img[^>]*src="([^"]+\/uploads\/[^"]+)"[^>]*alt="([^"]+)"/g)) if (!/default/.test(m[1])) officialPhotos[L.normName(m[2])] = m[1];
  }
  return officialPhotos[L.normName(name)] || "";
}
// A few riders per run. Before the draft each rider is re-checked weekly (so a
// retirement shows up), otherwise every couple of months.
async function scanRiders(state, now, max = 5) {
  const pre = L.phase(state, now).phase === "signup" && !(state.draftPicks || []).length;
  const every = (pre ? 7 : 60) * L.DAY;
  const due = (state.riders || []).filter(r => !r.photoAt || !r.teamAt || now - r.photoAt > every)
    .sort((a, b) => (a.teamAt ? 1 : 0) - (b.teamAt ? 1 : 0) || (a.photoAt || 0) - (b.photoAt || 0) || (a.rank || 999) - (b.rank || 999)).slice(0, max);
  for (const r of due) {
    try {
      const info = await scanRider(r.name);
      if (!r.photoManual) { const url = (info && info.photo) || await officialPhoto(r.name); if (url || !r.photo) r.photo = url; }
      if (info && info.teams.length) {
        const cur = info.teams.find(t => !t.to);
        r.noRide = !cur;
        r.lastTeam = cur ? cur.name : `${info.teams[0].name} (${info.teams[0].from}–${info.teams[0].to})`;
      } else delete r.noRide;
      r.photoAt = now; r.teamAt = now;
    } catch (e) { break; }
  }
}
// Before the draft, once the official round-1 entry list is posted (usually the
// week before): any 450 rider entered who isn't in the pool joins it (rookies
// moving up, riders coming back). Checked every 6 hours until the draft starts.
async function entryListCheck(env, state, now, note) {
  if (L.phase(state, now).phase !== "signup" || (state.draftPicks || []).length) return;
  const first = L.schedule(state)[0];
  if (!first || Number(first.startsAt) - now > 16 * L.DAY) return;
  if (state.meta.entryCheckedAt && now - state.meta.entryCheckedAt < 6 * L.HOUR) return;
  state.meta.entryCheckedAt = now;
  const series = state.season.series;
  const events = await getEvents(env, series, now, true);
  const day = Date.parse(`${first.date}T12:00:00Z`);
  const ev = events.find(e => e.date === first.date) || events.find(e => Math.abs(e.ms - day) <= L.DAY);
  if (!ev) return;
  const lists = L.parseEntryList(await getText(`${RESULTS_BASE[series]}/results/?p=view_entry_list&id=${ev.id}`).catch(() => ""));
  const entered = lists["450"] || [];
  if (entered.length < 10) return;
  const added = [], back = [];
  const firstTime = state.meta.entryListSeason !== state.season.key;
  let rank = (state.riders || []).reduce((m, r) => Math.max(m, r.rank || 0), 0);
  entered.forEach(e => {
    const name = L.titleCaseName(e.name);
    if (L.resolveRider(state, name)) return;
    const wasOut = L.isKeptOut(state, name);
    const o = wasOut && (state.poolOut || []).find(x => L.normName(x.name) === L.normName(name));
    if (wasOut && o && !/no current team/i.test(o.why || "")) return; // Jaren's call stands
    if (wasOut) { L.putBack(state, name); back.push(name); return; }
    L.addRider(state, name, { rank: ++rank, number: e.num });
    added.push(name);
  });
  if (firstTime) {
    // One heads-up to Jaren: the pool has been checked against the real list.
    state.meta.entryListSeason = state.season.key;
    state.meta.entryListAt = now;
    const enteredSet = new Set(entered.map(e => L.normName(L.titleCaseName(e.name))));
    const missing = (state.riders || []).filter(r => !enteredSet.has(L.normName(r.name)) && !(state.riderAliases || []).some(a => Number(a.riderId) === r.id && enteredSet.has(L.normName(a.pdfName || "")))).map(r => r.name);
    note("✅", `Rider pool confirmed with the ${first.name} entry list (${entered.length} riders entered).${added.length ? ` Added: ${added.join(", ")}.` : ""}${back.length ? ` Back in: ${back.join(", ")}.` : ""}${missing.length ? ` Not entered (still in the pool): ${missing.slice(0, 12).join(", ")}${missing.length > 12 ? ` +${missing.length - 12} more` : ""}.` : ""} Ready to start the draft.`, { kind: "admin", notify: "admin" });
    if (added.length) note("➕", `New to the rider pool: ${added.join(", ")}.`, { kind: "pool", notify: "none" });
    return;
  }
  if (added.length) note("➕", `From the ${first.name} entry list, new to the pool: ${added.join(", ")}.`, { kind: "pool", notify: "none" });
  if (back.length) note("➕", `Back in the pool (entered for ${first.name}): ${back.join(", ")}.`, { kind: "pool", notify: "admin" });
}
// Before the draft: riders whose team history has ended (retired / no ride)
// leave the pool unless Jaren put them back. They return if they race again.
function retireCheck(state, now, note) {
  if (L.phase(state, now).phase !== "signup" || (state.draftPicks || []).length) return;
  const keep = new Set((state.poolKeep || []).map(L.normName));
  const gone = (state.riders || []).filter(r => r.noRide && !keep.has(L.normName(r.name)));
  if (!gone.length) return;
  gone.forEach(r => L.keepOut(state, r.id, "No current team", now));
  note("⚠️", `Out of the pool (no current team on Racer X): ${gone.map(r => `${r.name}${r.lastTeam ? ` — last rode for ${r.lastTeam}` : ""}`).join("; ")}. Put anyone back in Admin → Riders.`, { kind: "admin", notify: "admin" });
}

// ─── Rider careers (Racer X: season standings + race-by-race) ───────────────
// Asked for by the app when someone opens a rider. Cached a week in KV.
const ENT = { nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", eacute: "é", oslash: "ø", Oslash: "Ø", uuml: "ü", ouml: "ö", auml: "ä", aring: "å" };
// Which Supercross rounds are Triple Crowns? The league announces them in a news
// story (usually with tickets going on sale). Checked once a day until found.
async function tripleCrownCheck(state, now) {
  const s = state.season;
  if (!s || s.series !== "sx" || (s.tripleCrowns || []).length || now > L.lastRaceAt(state)) return;
  if (!state.meta) state.meta = {};
  if (state.meta.tcCheckedAt && now - state.meta.tcCheckedAt < 24 * L.HOUR) return;
  state.meta.tcCheckedAt = now;
  const posts = JSON.parse(await getText(`https://www.supercrosslive.com/wp-json/wp/v2/posts?search=${encodeURIComponent(`triple crown ${s.year}`)}&per_page=6&_fields=link`)) || [];
  for (const p of posts) {
    if (!/^https:\/\/www\.supercrosslive\.com\//.test(p.link || "")) continue;
    const rounds = L.parseTripleCrowns(stripTags(await getText(p.link).catch(() => "")), s);
    if (rounds.length) { s.tripleCrowns = rounds; return; }
  }
}
function stripTags(t) {
  return String(t || "").replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n] || m)
    .replace(/\s+/g, " ").replace(/\s+([,.;:!?)’”]|'s\b)/g, "$1").replace(/([(“‘])\s+/g, "$1").trim();
}
function parseCareer(pointsHtml, racesHtml) {
  const seasons = [];
  const pi = pointsHtml.indexOf("Overall Season Results");
  const ptab = pi >= 0 ? pointsHtml.slice(pi, pointsHtml.indexOf("</table>", pi)) : "";
  for (const m of ptab.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
    if (tds.length < 4) continue;
    const year = Number(stripTags(tds[0]));
    const tag = stripTags((tds[1].match(/<div class="tag">([\s\S]*?)<\/div>/) || [])[1]);
    const cls = stripTags(tds[1].replace(/<div class="tag">[\s\S]*?<\/div>/, ""));
    if (!year) continue;
    seasons.push({ year, series: tag, cls, pos: Number(stripTags(tds[2])) || 0, pts: Number(stripTags(tds[3])) || 0, races: [] });
  }
  const ri = racesHtml.indexOf("<tbody");
  const rtab = ri >= 0 ? racesHtml.slice(ri, racesHtml.indexOf("</table>", ri)) : "";
  for (const m of rtab.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
    if (tds.length < 4) continue;
    const tag = stripTags((tds[1].match(/<div class="tag">([\s\S]*?)<\/div>/) || [])[1]);
    const name = stripTags(tds[1].replace(/<div class="tag">[\s\S]*?<\/div>/, ""));
    const cls = stripTags(tds[2]), date = stripTags(tds[3]);
    const year = Number((date.match(/(\d{4})/) || [])[1]);
    const p = Number(stripTags(tds[0])) || 0;
    const s = seasons.find(x => x.year === year && x.series === tag && x.cls === cls);
    if (s) s.races.push({ p, name, date });
  }
  seasons.forEach(s => {
    const fin = s.races.map(r => r.p).filter(Boolean);
    s.starts = s.races.length; s.wins = fin.filter(p => p === 1).length; s.podiums = fin.filter(p => p <= 3).length;
    s.best = fin.length ? Math.min(...fin) : 0;
    s.avg = fin.length ? Math.round(fin.reduce((a, b) => a + b, 0) / fin.length * 10) / 10 : 0;
    if (s.year < new Date().getUTCFullYear() - 6) s.races = [];
  });
  return seasons;
}
async function riderInfo(env, name) {
  const career = await riderCareer(env, name);
  const key = `rnews5:${riderSlugs(name)[0]}`;
  let news = await kvJson(env, key);
  if (!news) {
    news = { at: Date.now(), items: await riderNews(name).catch(() => []) };
    await kvPut(env, key, news, 12 * 3600).catch(() => {});
  }
  return Object.assign({}, career, { news: news.items });
}
async function riderCareer(env, name) {
  const key = `career:${riderSlugs(name)[0]}`;
  const hit = await kvJson(env, key);
  if (hit) return hit;
  for (const slug of riderSlugs(name)) {
    const pts = await getText(`https://racerxonline.com/rider/${slug}/points`, 12000).catch(() => "");
    if (!/Overall Season Results/.test(pts)) continue;
    const races = await getText(`https://racerxonline.com/rider/${slug}/races`, 15000).catch(() => "");
    const out = { name, at: Date.now(), seasons: parseCareer(pts, races) };
    await kvPut(env, key, out, 7 * 86400).catch(() => {});
    return out;
  }
  const none = { name, at: Date.now(), seasons: [] };
  await kvPut(env, key, none, 2 * 86400).catch(() => {});
  return none;
}

async function backupState(env, state, now, label) {
  const z = L.zoned(now, L.LEAGUE_TZ);
  const day = `${z.y}-${String(z.mo).padStart(2, "0")}-${String(z.d).padStart(2, "0")}`;
  const key = label ? `backup:${day}:${label}` : `backup:${day}`;
  if (!label && await env.SUBS.get(key)) return;
  const copy = Object.assign({}, state);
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
      note("📅", `${L.seasonTitle(state)}: ${plan.rounds.length} rounds, starting ${plan.rounds[0].name} on ${fmtWhen(L.firstRaceAt(state))}.`, { kind: "season", notify: "all" });
    }
  } else {
    const plan = plans.find(p => p.key === curKey);
    if (plan) refreshSchedule(state, plan);
    if (L.seasonOver(state, now)) {
      const next = plans.filter(p => p.key !== curKey && p.first > now).sort((a, b) => a.first - b.first)[0];
      // Can't find the next season (schedule page changed?) → tell Jaren, once.
      const last = L.lastRaceAt(state);
      if (!next && last && now > last + 10 * L.DAY && state.meta.noNextWarned !== curKey) {
        state.meta.noNextWarned = curKey;
        note("⚠️", `Next season's schedule isn't on supermotocross.com yet. If it's out, add it in Admin → Automation → Set up a season by hand.`, { kind: "admin", notify: "admin" });
      }
      if (next) {
        await backupState(env, state, now, "before-new-season");
        const champ = L.standings(state)[0];
        const oldTitle = L.seasonTitle(state);
        L.archiveSeason(state, now);
        const pool = await buildPool(env, next, now);
        L.startSeason(state, next, pool);
        if (!pool.length || state.riders.length < 25) note("⚠️", `Heads up: couldn't build a fresh rider pool from last season's results, so the pool has ${state.riders.length} riders. Riders who race get added automatically; you can add or rename riders in Admin → Rider pool.`, { kind: "admin", notify: "admin" });
        // No winner in the text: this one is pushed, and some people watch races later.
        note("🏆", `${oldTitle} is final. ${L.seasonTitle(state)} starts ${fmtWhen(L.firstRaceAt(state))}.`, { kind: "season", notify: "all" });
      }
    }
  }
  if (!state.season || !state.season.key) return out;

  // Admin asked for a fresh rider pool (only before anyone has picked).
  if (opts.rebuildPool && !(state.draftPicks || []).length) {
    const pool = await buildPool(env, state.season, now);
    if (pool.length) {
      L.applyPool(state, pool);
      note("", `Rider pool rebuilt from last season's results. ${state.riders.length} riders, ranked.`, { kind: "pool", notify: "none" });
    }
  }

  // Race night: the 450 main (Moto 1 / Triple Crown races) is next → one push to everyone.
  if (opts.mainSoon && opts.mainSoon.key) {
    if (!state.meta.mainSoon) state.meta.mainSoon = {};
    if (!state.meta.mainSoon[opts.mainSoon.key]) {
      state.meta.mainSoon = { [opts.mainSoon.key]: now };   // only the latest round is kept
      note("🏁", opts.mainSoon.body, { kind: "main-soon", notify: "all", title: opts.mainSoon.title, round: opts.mainSoon.round });
    }
  }

  await scanRiders(state, now);
  await newsWatch(env, state, now).catch(() => {});
  await entryListCheck(env, state, now, note);
  await tripleCrownCheck(state, now).catch(() => {});
  retireCheck(state, now, note);

  // 2) Draft ──────────────────────────────────────────────────────────────
  let ph = L.phase(state, now);
  // A couple of days after a season ends: ask everyone "in or out?" (the app
  // shows it full-screen; notify-core sends the push).
  if (L.rollcallDue(state, now)) {
    L.openRollcall(state, now);
    note("📅", `Who's in for ${L.seasonTitle(state)}?`, { kind: "rollcall", notify: "none" });
  }
  // The draft is started by hand (Admin → Draft). A week before round 1, if it
  // hasn't been, Jaren gets one reminder.
  const first = L.firstRaceAt(state);
  const lead = (Number(L.settings(state).draftLeadDays) || 6) * L.DAY;
  if (ph.phase === "signup" && first && now > first - lead && !state.meta.draftReminded) {
    state.meta.draftReminded = true;
    note("🎲", `${L.schedule(state)[0].name} is ${fmtWhen(first)}. Time to start the draft (${state.teams.length} teams in). Tap to open Admin → Draft.`, { kind: "admin", notify: "admin" });
  }
  if (ph.phase === "draft") {
    // No pick timer. If the draft still isn't finished a day before round 1,
    // Jaren gets one heads-up so he can nudge people or pick for them.
    const first = L.firstRaceAt(state);
    if (first && now > first - L.DAY && now < first && !state.meta.draftLateWarned) {
      state.meta.draftLateWarned = true;
      const ds = L.draftStatus(state);
      note("⏰", `The draft isn't finished and ${L.schedule(state)[0].name} is tomorrow. ${L.teamName(state, ds.next.teamId)} is up (${L.pickLabel(ds.next)}). You can pick for anyone in Admin → Draft.`, { kind: "admin", notify: "admin" });
    }
  }
  const wc1 = L.announceFirstWildcard(state);
  if (wc1) note("", `${L.schedule(state)[0].name} wildcard: P${wc1} pays +${L.settings(state).wildcardBonus}.`, { kind: "wildcard", notify: "none" });

  // 3) Races ──────────────────────────────────────────────────────────────
  if (!(state.draftPicks || []).length) return out;
  const series = state.season.series;
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const ing = (state.autoResults = state.autoResults || {}).ingested = state.autoResults.ingested || {};
  let attempts = 0;                                       // stay well inside the per-run request budget
  // First time the draft was complete (kept, so a later undo/redo of a pick doesn't move it).
  if (L.draftStatus(state).complete && !state.meta.draftCompletedAt) state.meta.draftCompletedAt = L.draftDoneAt(state);
  const doneAt = (L.draftStatus(state).complete && (state.meta.draftCompletedAt || L.draftDoneAt(state))) || Infinity;
  for (const r of L.schedule(state)) {
    if (scored.has(Number(r.round)) || (ing[r.round] && ing[r.round].skipped)) continue;
    const since = now - Number(r.startsAt);
    if (since < -30 * L.MIN) break;                       // future rounds: nothing yet
    // Gate dropped before the last pick was in → this race doesn't count
    // (nobody gets to draft knowing its results).
    if (Number(r.startsAt) < doneAt) {
      if (since > OFFICIAL_AFTER[series] * L.HOUR) {
        ing[r.round] = { skipped: true, preDraft: true, at: now };
        note("🏁", `${r.name} doesn't count (raced before the draft finished).`, { kind: "info", notify: "none", round: r.round });
      }
      continue;
    }

    if (since < OFFICIAL_AFTER[series] * L.HOUR) continue;
    const tryKey = `try:${state.season.key}:${r.round}`;
    const lastTry = Number(await env.SUBS.get(tryKey) || 0);
    const every = since < 12 * L.HOUR ? 4 * L.MIN : 20 * L.MIN;
    if (!opts.force && now - lastTry < every) continue;
    if (++attempts > 2) break;
    await env.SUBS.put(tryKey, String(now), { expirationTtl: 7 * 86400 });

    const res = await fetchOfficial(env, state, r, now).catch(() => null);
    if (res) {
      const story = L.applyResults(state, r.round, res.rows, { source: res.source, eventName: res.eventName, holeshotNames: res.holeshotNames, now });
      if (story) {
        ing[r.round] = { done: true, at: now, source: res.source };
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
    // Backup plan: results still missing the next morning → tell Jaren only.
    // The bot keeps trying in the background for 4 days either way.
    if (since > 12 * L.HOUR && !(ing[r.round] && ing[r.round].warned)) {
      ing[r.round] = Object.assign({}, ing[r.round], { warned: true });
      note("⚠️", `${r.name} results aren't posted on the official site yet. Still checking, or enter them in Admin → Results.`, { kind: "admin", notify: "admin", round: r.round });
    }
    if (since > 4 * L.DAY) {
      ing[r.round] = { skipped: true, at: now };
      note("⚠️", `${r.name}: official results never posted, so checking has stopped. Enter them in Admin → Results.`, { kind: "admin", notify: "admin", round: r.round });
    }
  }
  if (state.live) delete state.live;      // old server-side live board (now worked out in the app)
  return out;
}

// When the next results check is worthwhile (drives the 10-minute race-night cron).
function resultsDue(state, now) {
  if (!state.season || !state.season.key || !(state.draftPicks || []).length) return false;
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const ing = (state.autoResults || {}).ingested || {};
  return L.schedule(state).some(r => {
    if (scored.has(Number(r.round)) || (ing[r.round] && ing[r.round].skipped)) return false;
    const since = now - Number(r.startsAt);
    return since >= OFFICIAL_AFTER[state.season.series] * L.HOUR && since < 16 * L.HOUR;
  });
}

// Keep round dates/times/names in step with the official schedule (unscored rounds only).
function refreshSchedule(state, plan) {
  const scored = new Set(L.scoredRounds(state).map(r => Number(r.round)));
  const cur = state.season.rounds || [];
  let changed = false;
  plan.rounds.forEach(p => {
    const c = cur.find(x => Number(x.round) === p.round);
    if (!c) { cur.push({ round: p.round, name: p.name, venue: p.venue, city: p.city, state: p.state || "", date: p.date, startsAt: p.startsAt, tz: p.tz }); changed = true; return; }
    if (scored.has(p.round)) return;
    ["name", "venue", "city", "state", "date", "startsAt", "tz"].forEach(k => { if (p[k] && c[k] !== p[k]) { c[k] = p[k]; changed = true; } });
  });
  if (changed) {
    state.season.rounds = cur.sort((a, b) => a.round - b.round);
    state.meta.totalRounds = state.season.rounds.length;
    state.autoResults.roundNames = Object.fromEntries(state.season.rounds.map(r => [r.round, r.name]));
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
