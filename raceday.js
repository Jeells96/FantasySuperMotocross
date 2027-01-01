// ═══ RACE DAY ═══════════════════════════════════════════════════════════════
// Replaces the Results tab on race day: a live "race control" screen.
//   pre       countdown + the day's timeline · your teams · last round | its top 10
//   practice  your riders · Quali 1 | Quali 2 · combined qualifying (centered)
//   heats     lap bar · your riders (in / on track / waiting) · live race | main line-up
//   main      lap bar · your teams live · leaderboard | running order
// Lists sit side by side (stacked at big text). Nothing is ever cut off: a
// line shrinks to fit, and every line of the same kind on a screen shares the
// smallest size any of them needed (so names all match).
//
// renderRaceDay(rd) draws from a plain snapshot:
//   rd.stage      "pre" | "practice" | "heats" | "main"
//   rd.round      schedule round;  rd.qualAt / rd.heatsAt / rd.mainAt (ms)
//   rd.practice   { q1, q2, overall: [{ pos, name, best, gap }], live: "q1"|"q2"|null }
//   rd.session    { name, kind: "heat"|"lcq"|"main", lap, lapsLeft, fastest, fastestBy,
//                   rows: [{ pos, name, gap, movedBy, movedAt }] }
//   rd.grid       main event line-up so far [{ name, from }]
//   rd.transfers  spots that go to the main from the live race (9 heat, 4 LCQ)
//   rd.board      [{ teamId, name, pts, season, movedBy, movedAt }]
//   rd.lastRound  scored round result (pre-race)

(function () {
  const STAGES = [["pre", "Pre-race"], ["practice", "Qualifying"], ["heats", "Heats · LCQ"], ["main", "Main event"]];
  const BADGE_MS = 10000;

  // ── Whose view: your own team; a parent can switch to a kid's team ────────
  function viewTeam() {
    const all = myTeams();
    let saved = NaN; try { saved = Number(localStorage.getItem("rdTeam")); } catch (e) {}
    return all.includes(saved) ? saved : all[0];
  }
  const viewTeams = () => { const v = viewTeam(); return v == null ? [] : [v]; };
  function teamPicker() {
    const all = myTeams();
    if (all.length < 2) return "";
    return `<select class="rd-pick" aria-label="Whose team">${all.map(id => `<option value="${id}"${id === viewTeam() ? " selected" : ""}>${esc(L.teamName(state, id))}</option>`).join("")}</select>`;
  }

  // ── Who has whom ─────────────────────────────────────────────────────────
  function riderByName(name) { const n = String(name || "").toLowerCase().trim(); return (state.riders || []).find(x => x.name.toLowerCase().trim() === n); }
  function ownersOf(name) {
    const r = riderByName(name);
    if (!r) return [];
    const out = [];
    (state.teams || []).forEach(t => {
      const rev = L.reversePick(state, t.id);
      if (rev && rev.riderId === r.id) out.push({ id: t.id, rev: true });
      else if (L.teamSlots(state, t.id).some(s => s.chain.includes(r.id))) out.push({ id: t.id, rev: false });
    });
    return out;
  }
  const mineIn = own => own.some(o => viewTeams().includes(o.id));
  // My teams' riders: [{ riderId, name, teamId, rev }]
  function myRiders() {
    const out = [];
    viewTeams().forEach(id => {
      L.teamSlots(state, id).forEach(s => out.push({ riderId: s.riderId, name: L.riderName(state, s.riderId), teamId: id, rev: false }));
      const rp = L.reversePick(state, id);
      if (rp) out.push({ riderId: rp.riderId, name: L.riderName(state, rp.riderId), teamId: id, rev: true });
    });
    return out;
  }

  // ── Little pieces ────────────────────────────────────────────────────────
  function short(name) { const p = String(name || "").trim().split(/\s+/); return p.length > 1 ? `${p[0][0]}. ${p.slice(1).join(" ")}` : p[0] || ""; }
  function lapT(t) { return String(t || "").replace(/^0:/, ""); }
  function title(n) { return String(n || "").replace(/\s*\(.*?\)\s*/g, " ").trim().toUpperCase(); }
  function two(n) { return String(n).padStart(2, "0"); }
  function clock(ms) { return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  function owners(own) {
    if (!own.length) return `<div class="rd-who fit">&nbsp;</div>`;
    return `<div class="rd-who fit">${own.map(o => `<span class="${viewTeams().includes(o.id) ? "me" : ""}">${esc(L.teamName(state, o.id))}${o.rev ? "💣" : ""}</span>`).join("")}</div>`;
  }
  function riderCell(name, extra) {
    return `<td class="l"><div class="rd-nm fit">${esc(short(name))}${extra || ""}</div>${owners(ownersOf(name))}</td>`;
  }
  // Position change: a badge that glows, then fades out after 10 seconds.
  function badge(by, at) {
    const age = Date.now() - Number(at || 0);
    if (!by || !at || age > BADGE_MS) return "";
    return `<span class="rd-badge ${by > 0 ? "up" : "dn"}" style="animation-delay:-${age}ms" data-until="${Number(at) + BADGE_MS}">${by > 0 ? "▲" : "▼"}${Math.abs(by)}</span>`;
  }
  const pair = (a, b) => `<div class="rd-pair"><div class="rd-col">${a}</div><div class="rd-col">${b}</div></div>`;
  function panel(h, body, opts) {
    opts = opts || {};
    return `<section class="rd-panel${opts.cls ? " " + opts.cls : ""}"><header><span class="fit">${h}</span>${opts.right ? `<em>${opts.right}</em>` : ""}</header>${opts.top || ""}<div class="rd-body">${body}</div>${opts.foot ? `<footer>${opts.foot}</footer>` : ""}</section>`;
  }
  function countdown(at) {
    const s = Math.max(0, Math.floor((at - Date.now()) / 1000));
    return `<div class="rd-cd" data-rd-cd="${at}"><div><b>${two(Math.floor(s / 3600))}</b><i>HRS</i></div><span>:</span><div><b>${two(Math.floor(s / 60) % 60)}</b><i>MIN</i></div><span>:</span><div><b>${two(s % 60)}</b><i>SEC</i></div></div>`;
  }

  // ── Header: where / clock / stage rail ───────────────────────────────────
  function head(rd) {
    const r = rd.round;
    const i = STAGES.findIndex(s => s[0] === rd.stage);
    const live = rd.stage === "heats" || rd.stage === "main" || (rd.stage === "practice" && rd.practice && rd.practice.live);
    return `<div class="rd-hud">
      <div class="rd-hud-top"><span class="rd-state${live ? " live" : ""}">${live ? `<span class="pulse-dot"></span>LIVE` : "RACE DAY"}</span>
        <span class="rd-place fit">RD ${r.round} · ${esc(r.name).toUpperCase()}${r.venue && r.venue !== r.name ? ` · ${esc(r.venue).toUpperCase()}` : ""}${L.isTripleCrown(state, r.round) ? " · 👑 TRIPLE CROWN" : ""}</span>
        <span class="rd-clock" data-rd-clock>${esc(clock(Date.now()))}</span></div>
      <div class="rd-rail">${STAGES.map((s, k) => `<div class="${k < i ? "done" : k === i ? "on" : ""}"><i></i><span>${k < i ? "✓ " : ""}${s[1]}</span></div>`).join("")}</div></div>`;
  }

  // Lap progress: one segment per lap (main) — "LAP 14 OF 20".
  function lapBar(s) {
    if (s.lap == null || s.lapsLeft == null) return "";
    const total = s.lap + s.lapsLeft;
    return `<div class="rd-lapbar"><div class="rd-lapbar-t"><span><span class="pulse-dot"></span>${esc(title(s.name))}</span><b>LAP ${s.lap}<small> OF ${total}</small></b></div>
      <div class="rd-segs" style="--n:${total}">${Array.from({ length: total }, (_, k) => `<i class="${k < s.lap ? "on" : ""}${k === s.lap - 1 ? " now" : ""}"></i>`).join("")}</div>
      <div class="rd-lapbar-b"><span>${s.lapsLeft === 0 ? "🏁 FINAL LAP" : `${s.lapsLeft} TO GO`}</span><span>FAST LAP <b>${esc(lapT(s.fastest))}</b> ${esc(short(s.fastestBy))}</span></div></div>`;
  }

  // ── Pre-race ─────────────────────────────────────────────────────────────
  function dayTimeline(rd) {
    const pts = [[rd.qualAt, "Qualifying"], [rd.heatsAt, "Heats"], [rd.mainAt, "Main event"]].filter(p => p[0]);
    const a = pts[0][0] - 3600e3, b = pts[pts.length - 1][0] + 3600e3;
    const pct = t => Math.max(0, Math.min(100, (t - a) / (b - a) * 100));
    return `<div class="rd-line"><div class="rd-line-bar"><i style="width:${pct(Date.now())}%"></i>${pts.map(p => `<b style="left:${pct(p[0])}%"></b>`).join("")}<u style="left:${pct(Date.now())}%"></u></div>
      <div class="rd-line-l">${pts.map(p => `<div style="left:${pct(p[0])}%"><span>${esc(clock(p[0]))}</span>${p[1]}</div>`).join("")}</div></div>`;
  }
  const fill = (items, cols, cls) => items.concat(Array.from({ length: (cols - items.length % cols) % cols }, () => `<div class="${cls} blank"></div>`));
  function myTeamsPanel(rows) {
    if (!rows.length) return "";
    return panel("YOUR TEAM", `<div class="rd-mine one">${rows.join("")}</div>`, { cls: "accent", right: teamPicker() });
  }
  function pre(rd) {
    const std = L.standings(state);
    const leader = std[0];
    const out = [panel("QUALIFYING STARTS IN", `<div class="rd-count">${countdown(rd.qualAt)}${dayTimeline(rd)}
      ${typeof weatherLine === "function" ? weatherLine(rd.round).replace('class="wx"', 'class="wx rd-wx"') : ""}</div>`)];
    out.push(myTeamsPanel(viewTeams().map(id => {
      const st = std.find(s => s.teamId === id) || {};
      const behind = leader && st.total != null ? leader.total - st.total : 0;
      const riders = myRiders().filter(m => m.teamId === id);
      return `<div class="rd-mt"><div class="rd-mt-h"><span class="rd-tm">${esc(L.teamName(state, id))}</span><b>${st.total != null ? st.total : 0}<small>PTS</small></b></div>
        <div class="rd-mt-s">${st.rank ? `${ordinal(st.rank)} of ${std.length}` : ""}${behind > 0 ? ` · ${behind} point${behind === 1 ? "" : "s"} behind 1st` : st.rank === 1 ? " · leading" : ""}</div>
        <div class="rd-mt-r fit">${riders.map(m => `<span>${m.rev ? "💣" : ""}${esc(short(m.name))}</span>`).join("")}</div></div>`;
    })));
    const rr = rd.lastRound;
    if (rr) {
      const info = L.roundInfo(state, rr.round) || { name: `Round ${rr.round}` };
      const tp = rr.teamPoints || {};
      const teams = (state.teams || []).map(t => ({ id: t.id, name: t.name, pts: Number(tp[t.id] || 0) })).sort((a, b) => b.pts - a.pts);
      const max = Math.max(1, ...teams.map(t => t.pts));
      const top = Object.entries(rr.positions || {}).sort((a, b) => a[1] - b[1]).slice(0, 10);
      out.push(pair(
        panel(`LAST ROUND · ${esc(info.name).toUpperCase()}`, `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">TEAM</th><th class="b">PTS</th></tr></thead><tbody>${teams.map((x, k) => `<tr class="${viewTeams().includes(x.id) ? "me" : ""}"><td class="n">${k + 1}</td><td class="l"><div class="rd-tm fit">${esc(x.name)}</div><div class="rd-bar"><i style="width:${x.pts / max * 100}%"></i></div></td><td class="b">${x.pts}</td></tr>`).join("")}</tbody></table>`,
          { foot: `<button class="rd-link" data-act="round" data-round="${rr.round}">Full results ›</button>` }),
        panel("450 TOP 10", `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">RIDER · WHO HAS HIM</th></tr></thead><tbody>${top.map(([id, p]) => { const nm = L.riderName(state, id); return `<tr class="${mineIn(ownersOf(nm)) ? "me" : ""}"><td class="n">${p}</td>${riderCell(nm)}</tr>`; }).join("")}</tbody></table>`)
      ));
    }
    return out.join("");
  }

  // ── Practice ─────────────────────────────────────────────────────────────
  // Qualifying: Quali 1 | Quali 2 side by side, the official Combined
  // Qualifying (sets gate picks and heat split) centered underneath.
  function practice(rd) {
    const p = rd.practice || {};
    const gapSec = g => parseFloat(String(g || "0").replace("+", "")) || 0;
    const list = k => (p[k] || []).length
      ? `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">RIDER · WHO HAS HIM</th><th class="t">BEST</th></tr></thead><tbody>${p[k].map(r => `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}"><td class="n">${r.pos}</td>${riderCell(r.name)}<td class="t">${esc(lapT(r.best))}<div class="rd-gapbar"><i style="width:${Math.min(100, gapSec(r.gap) / 3 * 100)}%"></i></div></td></tr>`).join("")}</tbody></table>`
      : `<div class="rd-empty">${k === "overall" ? "Posted after Quali 2" : "No times yet"}</div>`;
    const sess = (k, name) => panel(`${p.live === k ? `<span class="pulse-dot"></span>` : ""}${name}`, list(k), { right: p.live === k ? "ON TRACK" : "" });
    const has = k => (p[k] || []).length > 0;
    const spot = (k, nm) => { const r = (p[k] || []).find(x => x.name === nm); return r ? r.pos : null; };
    const seen = new Set();
    const chips = myRiders().filter(m => !seen.has(m.riderId) && seen.add(m.riderId)).map(m => {
      const c = spot("overall", m.name), q1 = spot("q1", m.name), q2 = spot("q2", m.name);
      const big = c || q2 || q1;
      return `<div class="rd-chip${big ? "" : " dim"}"><span class="fit">${m.rev ? "💣" : ""}${esc(short(m.name))}</span><b>${big ? "P" + big : "—"}</b><small class="fit">Q1 ${q1 ? "P" + q1 : "—"} · Q2 ${q2 ? "P" + q2 : "—"}</small></div>`;
    });
    return panel(`YOUR RIDERS · ${has("overall") ? "COMBINED" : has("q2") ? "QUALI 2" : "QUALI 1"}`, `<div class="rd-chips">${fill(chips, 3, "rd-chip").join("")}</div>`, { cls: "accent", right: teamPicker() }) +
      pair(sess("q1", "QUALI 1"), sess("q2", "QUALI 2")) +
      `<div class="rd-center">${panel("COMBINED QUALIFYING", list("overall"), { foot: "Sets gate picks and who’s in which heat" })}</div>` +
      panel("HEATS START IN", `<div class="rd-count sm">${countdown(rd.heatsAt)}</div>`);
  }

  // ── Live race table (narrow) ─────────────────────────────────────────────
  function raceTable(s, cut, wc) {
    const rows = s.rows.map(r => {
      const isWc = wc && r.pos === wc;
      return `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}${cut && r.pos === cut ? " cut" : ""}${isWc ? " wc" : ""}"><td class="n">${r.pos}${badge(r.movedBy, r.movedAt)}</td>${riderCell(r.name)}<td class="t">${r.pos === 1 ? `<span class="rd-lead">LEADER</span>` : `+${esc(r.gap)}`}${isWc ? `<div class="rd-wc">WILDCARD</div>` : ""}</td></tr>`;
    }).join("");
    return `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">RIDER · WHO HAS HIM</th><th class="t">BEHIND</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function heats(rd) {
    const s = rd.session, g = rd.grid || [], cut = rd.transfers;
    const inGrid = n => g.find(x => x.name === n);
    const onTrack = n => s.rows.find(r => r.name === n);
    const seen = new Set();
    const status = myRiders().filter(m => !seen.has(m.riderId) && seen.add(m.riderId)).map(m => {
      const gr = inGrid(m.name), tr = onTrack(m.name);
      const st = gr ? ["in", "IN THE MAIN", gr.from] : tr ? (tr.pos <= cut ? ["go", `P${tr.pos} · MAKING IT`, "on track"] : ["risk", `P${tr.pos} · ${s.kind === "lcq" ? "OUT" : "TO LCQ"}`, "on track"]) : ["wait", "NOT YET", ""];
      return `<div class="rd-st ${st[0]}"><span class="fit">${m.rev ? "💣" : ""}${esc(short(m.name))}</span><b>${st[1]}</b></div>`;
    });
    const slots = Array.from({ length: 22 }, (_, i) => g[i] || null);
    const meter = `<div class="rd-segs fill" style="--n:22">${slots.map(x => `<i class="${x ? "on" : ""}${x && mineIn(ownersOf(x.name)) ? " me" : ""}"></i>`).join("")}</div>`;
    const lineup = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">RIDER</th><th class="sm">VIA</th></tr></thead><tbody>${slots.map((x, i) => x
        ? `<tr class="${mineIn(ownersOf(x.name)) ? "me" : ""}"><td class="n">${i + 1}</td>${riderCell(x.name)}<td class="sm">${esc(x.from)}</td></tr>`
        : `<tr class="open"><td class="n">${i + 1}</td><td class="l" colspan="2"><div class="rd-open">open</div></td></tr>`).join("")}</tbody></table>`;
    return lapBar(s) + panel("YOUR RIDERS", `<div class="rd-sts">${fill(status, 3, "rd-st").join("")}</div>`, { cls: "accent", right: teamPicker() }) +
      pair(panel(`<span class="pulse-dot"></span>${esc(title(s.name))}`, raceTable(s, cut, 0), { foot: `<span class="rd-cutkey"></span> top ${cut} → main${s.kind === "heat" ? " · rest → LCQ" : ""}` }),
        panel("MAIN EVENT LINE-UP", lineup, { right: `${g.length}/22`, top: meter }));
  }

  function main(rd) {
    const s = rd.session, b = rd.board || [];
    const wc = L.announcedWildcard(state, rd.round.round);
    const max = Math.max(1, ...b.map(r => r.pts));
    const live = { round: rd.round.round, positions: Object.fromEntries(s.rows.map(r => { const x = riderByName(r.name); return x ? [x.id, r.pos] : null; }).filter(Boolean)) };
    const ls = L.liveScores(state, live);
    const mine = viewTeams().map(id => {
      const k = b.findIndex(r => r.teamId === id);
      const row = b[k], ln = ls && ls.rows.find(r => r.teamId === id);
      if (!row || !ln) return "";
      const up = k > 0 ? b[k - 1] : null;
      const line = (id, fin, pts, rev) => `<div class="rd-mr"><span class="rd-mr-n fit">${rev ? "💣" : ""}${esc(short(L.riderName(state, id)))}</span><b>${fin ? "P" + fin : "—"}</b><small>+${pts}</small></div>`;
      const riders = (ln.lines.slots || []).map(sl => line(sl.riderId, sl.finish, sl.pts, false))
        .concat(ln.lines.reverse ? [line(ln.lines.reverse.riderId, ln.lines.reverse.finish, ln.lines.reverse.pts, true)] : []);
      return `<div class="rd-mt"><div class="rd-mt-h"><span class="rd-tm">${esc(row.name)}</span><b>${row.pts}<small>PTS</small></b></div>
        <div class="rd-mt-s">${ordinal(k + 1)} tonight${up ? (up.pts === row.pts ? ` · tied with ${esc(up.name)}` : ` · ${up.pts - row.pts} point${up.pts - row.pts === 1 ? "" : "s"} behind ${esc(up.name)}`) : " · leading"}</div>
        <div class="rd-mrs">${riders.join("")}</div></div>`;
    }).filter(Boolean);
    const board = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">TEAM</th><th class="ss">SEASON</th><th class="b">TONIGHT</th></tr></thead><tbody>${b.map((r, k) => `<tr class="${viewTeams().includes(r.teamId) ? "me" : ""}"><td class="n">${k + 1}${badge(r.movedBy, r.movedAt)}</td><td class="l"><div class="rd-tm fit">${esc(r.name)}</div><div class="rd-bar"><i style="width:${r.pts / max * 100}%"></i></div></td><td class="ss">${r.season}</td><td class="b">${r.pts}</td></tr>`).join("")}</tbody></table>`;
    return lapBar(s) + myTeamsPanel(mine) +
      pair(panel("LEADERBOARD", board, { right: "IF IT ENDED NOW", foot: wc ? `<span class="rd-wckey">WILDCARD</span> P${wc} pays +${L.settings(state).wildcardBonus}` : "" }),
        panel("RUNNING ORDER", raceTable(s, 0, wc)));
  }

  window.renderRaceDay = function (rd) {
    const body = rd.stage === "pre" ? pre(rd) : rd.stage === "practice" ? practice(rd) : rd.stage === "heats" ? heats(rd) : main(rd);
    return `<div class="rd">${head(rd)}${body}</div>`;
  };

  // Fit: shrink a line only as much as it needs, then give every line of the
  // same kind the smallest size any of them needed, so they all match.
  window.raceDayFit = function (root) {
    root = root || document;
    const groups = {};
    root.querySelectorAll(".rd .fit").forEach(el => {
      el.style.fontSize = ""; el.classList.remove("wrap");
      const kind = el.classList.contains("rd-nm") || el.classList.contains("rd-tm") ? "name" : el.classList.contains("rd-who") ? "who" : el.classList.contains("rd-mt-r") ? "mtr" : el.classList.contains("rd-mr-n") ? "mr" : el.closest(".rd-chip, .rd-st") ? "chip" : "solo";
      let fs = parseFloat(getComputedStyle(el).fontSize);
      const base = fs;
      while (el.scrollWidth > el.clientWidth + 0.5 && fs > 5.5) { fs -= 0.5; el.style.fontSize = fs + "px"; }
      if (kind === "solo") { if (el.scrollWidth > el.clientWidth + 0.5) el.classList.add("wrap"); return; }
      (groups[kind] = groups[kind] || { min: base, els: [] }).els.push(el);
      groups[kind].min = Math.min(groups[kind].min, fs);
    });
    Object.values(groups).forEach(g => g.els.forEach(el => {
      el.style.fontSize = g.min + "px";
      if (el.scrollWidth > el.clientWidth + 0.5) el.classList.add("wrap");   // still too long: wrap, never cut
    }));
  };
  // Side-by-side boxes: same height (the shorter list's, at least ~9 rows);
  // the longer one scrolls inside with its column heads pinned.
  function equalize(root) {
    root.querySelectorAll(".rd-pair").forEach(pr => {
      const ps = [...pr.querySelectorAll(":scope > .rd-col > .rd-panel")];
      if (ps.length !== 2) return;
      ps.forEach(p => { p.style.height = ""; p.classList.remove("scrolls"); });
      if (getComputedStyle(pr).gridTemplateColumns.split(" ").length < 2) return;   // stacked (big text)
      const hs = ps.map(p => p.getBoundingClientRect().height);
      const row = (pr.querySelector(".rd-t tbody tr") || {}).offsetHeight || 34;
      let target = Math.min(Math.max(...hs), Math.max(Math.min(...hs), row * 9 + 80));
      if (Math.max(...hs) - target < row * 2) target = Math.max(...hs);   // nearly equal: grow, don't scroll
      ps.forEach((p, k) => {
        p.style.height = target + "px";
        const b = p.querySelector(".rd-body");
        if (hs[k] > target + 1 && b) { p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b); }
      });
    });
  }
  function shade(b) { b.classList.toggle("more", b.scrollTop + b.clientHeight < b.scrollHeight - 2); }
  const fitOnly = window.raceDayFit;
  window.raceDayFit = function (root) { root = root || document; fitOnly(root); equalize(root); };

  // Picking a kid's team redraws with the last snapshot.
  let last = null;
  const draw = window.renderRaceDay;
  window.renderRaceDay = function (rd) { last = rd; return draw(rd); };
  document.addEventListener("change", e => {
    const sel = e.target.closest && e.target.closest(".rd-pick");
    if (!sel || !last) return;
    try { localStorage.setItem("rdTeam", sel.value); } catch (err) {}
    const host = sel.closest(".rd").parentElement;
    const y = window.scrollY;
    host.innerHTML = draw(last);
    window.raceDayFit(host);
    window.scrollTo(0, y);
  });

  window.raceDayTick = function () {
    const now = Date.now();
    document.querySelectorAll("[data-rd-cd]").forEach(el => {
      const s = Math.max(0, Math.floor((Number(el.dataset.rdCd) - now) / 1000));
      const b = el.querySelectorAll("b");
      if (b.length === 3) { b[0].textContent = two(Math.floor(s / 3600)); b[1].textContent = two(Math.floor(s / 60) % 60); b[2].textContent = two(s % 60); }
    });
    document.querySelectorAll("[data-rd-clock]").forEach(el => { el.textContent = clock(now); });
    document.querySelectorAll(".rd-badge[data-until]").forEach(el => { if (Number(el.dataset.until) < now) el.remove(); });
  };
})();
