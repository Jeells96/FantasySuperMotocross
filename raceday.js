// ═══ RACE DAY ═══════════════════════════════════════════════════════════════
// Replaces the Results tab on race day: a live "race control" screen.
//   pre       countdown + the day's timeline · your teams · last round | its top 10
//   practice  countdown · your riders · Qualifying 1 | Qualifying 2 · combined qualifying (centered)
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
//   rd.points     { tables: [{ label: "SX"|"MX"|"PLAYOFF"|"SMX", rows: [{ name, points }] }] } (pre-race)
//   rd.prior      earlier races tonight, MX Moto 1 / Triple Crown Races 1-2: [{ name: pos }]
//   rd.practice.heatOf  { name: 1|2 } from the official heat sheets (else odd/even)
// Formats: Supercross (heats, LCQ, main) · Triple Crown (LCQ, 3 races) ·
// Motocross and SMX (Moto 1, Moto 2). Stage keys stay pre/practice/heats/main.

(function () {
  function fmt(rd) {
    const series = (state.season || {}).series || "sx";
    if (series !== "sx") return { id: series, stages: [["pre", "Pre-race"], ["practice", "Qualifying"], ["heats", "Moto 1"], ["main", "Moto 2"]], next: "MOTO 1", line: ["Qualifying", "Moto 1", "Moto 2"], races: 2, race: "MOTO" };
    if (L.isTripleCrown(state, rd.round.round)) return { id: "tc", stages: [["pre", "Pre-race"], ["practice", "Qualifying"], ["heats", "LCQ"], ["main", "Races 1·2·3"]], next: "THE LCQ", line: ["Qualifying", "LCQ", "Race 1"], races: 3, race: "RACE" };
    return { id: "sx", stages: [["pre", "Pre-race"], ["practice", "Qualifying"], ["heats", "Heats · LCQ"], ["main", "Main event"]], next: "HEATS", line: ["Qualifying", "Heats", "Main event"], races: 1, race: "MAIN" };
  }
  const nth = n => (typeof ordinal === "function" ? ordinal(Number(n)) : n);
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
    return `<div class="rd-who fit">${own.map(o => `<span class="${viewTeams().includes(o.id) ? "me" : ""}" data-rd-team="${o.id}">${esc(L.teamName(state, o.id))}${o.rev ? "💣" : ""}</span>`).join("")}</div>`;
  }
  function riderCell(name, extra) {
    return `<td class="l"><div class="rd-nm fit" data-rd-rider="${esc(name)}">${esc(short(name))}${extra || ""}</div>${owners(ownersOf(name))}</td>`;
  }
  // Position change: a badge that glows, then fades out after 10 seconds.
  function badge(by, at) {
    const age = Date.now() - Number(at || 0);
    if (!by || !at || age > BADGE_MS) return "";
    return `<span class="rd-badge ${by > 0 ? "up" : "dn"}" style="animation-delay:-${age}ms" data-until="${Number(at) + BADGE_MS}">${by > 0 ? "▲" : "▼"}${Math.abs(by)}</span>`;
  }
  // Two-way switch (e.g. last round: League | Race). Remembers the pick.
  function segPick(k, d) { try { return localStorage.getItem("rdSeg_" + k) || d; } catch (e) { return d; } }
  function segSwitch(k, opts) {
    const on = segPick(k, opts[0][0]);
    return `<div class="rd-seg" data-rd-seg="${k}"${k === "pts" ? ` data-redraw="1"` : ""} style="--i:${Math.max(0, opts.findIndex(o => o[0] === on))}">${opts.map(o => `<button type="button" data-v="${o[0]}" class="${o[0] === on ? "on" : ""}">${o[1]}</button>`).join("")}<i></i></div>`;
  }
  const pair = (a, b, rows) => `<div class="rd-pair"${rows ? ` data-rows="${rows}"` : ""}><div class="rd-col">${a}</div><div class="rd-col">${b}</div></div>`;
  function panel(h, body, opts) {
    opts = opts || {};
    return `<section class="rd-panel${opts.cls ? " " + opts.cls : ""}"${opts.hint ? ` data-hint="${opts.hint}"` : ""}><header><span class="fit">${h}</span>${opts.right ? `<em>${opts.right}</em>` : ""}</header>${opts.top || ""}<div class="rd-body">${body}</div>${opts.foot ? `<footer>${opts.foot}</footer>` : ""}</section>`;
  }
  // More than a day out: DAYS : HRS : MIN, else HRS : MIN : SEC.
  function cdParts(s) { return s >= 86400 ? [[Math.floor(s / 86400), "DAYS"], [Math.floor(s / 3600) % 24, "HRS"], [Math.floor(s / 60) % 60, "MIN"]] : [[Math.floor(s / 3600), "HRS"], [Math.floor(s / 60) % 60, "MIN"], [s % 60, "SEC"]]; }
  function countdown(at) {
    const s = Math.max(0, Math.floor((at - Date.now()) / 1000));
    return `<div class="rd-cd" data-rd-cd="${at}">${cdParts(s).map(([v, u]) => `<div><b>${two(v)}</b><i>${u}</i></div>`).join("<span>:</span>")}</div>`;
  }

  // ── Header: where / clock / stage rail ───────────────────────────────────
  function head(rd) {
    const r = rd.round;
    const STAGES = fmt(rd).stages;
    const i = STAGES.findIndex(s => s[0] === rd.stage);
    const live = rd.stage === "heats" || rd.stage === "main" || (rd.stage === "practice" && rd.practice && rd.practice.live);
    return `<div class="rd-hud">
      <div class="rd-hud-top"><span class="rd-state${live ? " live" : ""}">${live ? `<span class="pulse-dot"></span>LIVE` : "RACE DAY"}</span>
        <span class="rd-place fit">RD ${r.round} · ${esc(r.name).toUpperCase()}${r.venue && r.venue !== r.name ? ` · ${esc(r.venue).toUpperCase()}` : ""}${L.isTripleCrown(state, r.round) ? " · 👑 TRIPLE CROWN" : ""}</span>
        <span class="rd-clock" data-rd-clock>${esc(clock(Date.now()))}</span></div>
      <div class="rd-rail">${STAGES.map((s, k) => `<div class="${k < i ? "done" : k === i ? "on" : ""}"><i></i><span>${k < i ? "✓ " : ""}${s[1]}</span></div>`).join("")}</div></div>`;
  }

  // The top block pins under the header and carries a small Back button.
  const BACK = `<button type="button" class="rd-backmini" data-act="rdOff">‹ Back</button>`;
  function lapPin(s) {
    const bar = lapBar(s) || `<div class="rd-lapbar"><div class="rd-lapbar-t"><span>${esc(title(s.name))}</span></div></div>`;
    return `<div class="rd-pin rd-lappin">${bar.replace('<div class="rd-lapbar-t">', `<div class="rd-lapbar-t">${BACK}`)}</div>`;
  }
  // Below the side-by-side lists: a hint that there's more (track record, the road, the track).
  function belowHint() {
    const rd = document.querySelector("#page-results .rd");
    let hint = document.getElementById("rdBelow");
    const secs = rd ? [...rd.querySelectorAll("section.rd-panel[data-hint]")].filter(p => p.getBoundingClientRect().bottom > window.innerHeight - 4) : [];
    if (!rd || !secs.length || window.scrollY > 60) { if (hint) hint.classList.remove("show"); return; }
    if (!hint) { hint = document.createElement("button"); hint.id = "rdBelow"; hint.type = "button"; document.body.appendChild(hint); }
    hint.innerHTML = `<b>▼</b> Click here to see more`;
    hint.onclick = () => {
      // Land just under the pinned block (header + countdown / lap bar).
      const pin = rd.querySelector(".rd-pin"), top = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--top")) || 60;
      window.scrollTo({ top: secs[0].getBoundingClientRect().top + window.scrollY - top - (pin ? pin.offsetHeight : 0) - 10, behavior: "smooth" });
    };
    hint.classList.add("show");
  }
  window.addEventListener("scroll", belowHint, { passive: true });
  window.raceDayHint = belowHint;

  // Lap progress: one segment per lap (main) — "LAP 14 OF 20".
  function lapBar(s) {
    if (s.timeLeft != null && s.timeTotal) {
      const pct = Math.max(0, Math.min(100, (1 - s.timeLeft / s.timeTotal) * 100));
      const mmss = t => `${Math.floor(t / 60)}:${two(Math.floor(t % 60))}`;
      return `<div class="rd-lapbar"><div class="rd-lapbar-t"><span><span class="pulse-dot"></span>${esc(title(s.name))}</span><b>${mmss(s.timeLeft)}<small> LEFT</small></b></div>
        <div class="rd-clockbar"><i style="width:${pct}%"></i></div>
        <div class="rd-lapbar-b"><span>LAP ${s.lap || 0}${s.extraLaps ? ` · THEN +${s.extraLaps} LAPS` : ""}</span><span>FAST LAP <b>${esc(lapT(s.fastest))}</b> ${esc(short(s.fastestBy))}</span></div></div>`;
    }
    if (s.lap == null || s.lapsLeft == null) return "";
    const total = s.lap + s.lapsLeft;
    return `<div class="rd-lapbar"><div class="rd-lapbar-t"><span><span class="pulse-dot"></span>${esc(title(s.name))}</span><b>LAP ${s.lap}<small> OF ${total}</small></b></div>
      <div class="rd-segs" style="--n:${total}">${Array.from({ length: total }, (_, k) => `<i class="${k < s.lap ? "on" : ""}${k === s.lap - 1 ? " now" : ""}"></i>`).join("")}</div>
      <div class="rd-lapbar-b"><span>${s.lapsLeft === 0 ? "🏁 FINAL LAP" : `${s.lapsLeft} TO GO`}</span><span>FAST LAP <b>${esc(lapT(s.fastest))}</b> ${esc(short(s.fastestBy))}</span></div></div>`;
  }

  // ── Pre-race ─────────────────────────────────────────────────────────────
  function dayTimeline(rd) {
    const f = fmt(rd);
    const pts = [[rd.qualAt, f.line[0]], [rd.heatsAt, f.line[1]], [rd.mainAt, f.line[2]]].filter(p => p[0]);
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
  // ── Track history (from each rider's Racer X card, cached on the phone) ──
  const SERIES_RX = { sx: "Supercross", mx: "Motocross" };
  const placeKey = n => L.normName(String(n || "").replace(/\b(motocross classic|national|mx|\d+)\b/gi, " ")).trim();
  function trackStats(r) {
    const series = SERIES_RX[(state.season || {}).series];
    if (!series || !r) return null;
    const keys = [r.city, r.name, r.venue].map(placeKey).filter(k => k.length > 2);
    const same = k => k && keys.some(x => x === k || x.startsWith(k + " ") || k.startsWith(x + " "));
    const info = n => { const c = typeof riderInfoCache === "object" && riderInfoCache[n]; if (c && c.data) return c.data; const sv = typeof savedRiderInfo === "function" ? savedRiderInfo(n) : null; return sv && sv.data; };
    let since = 9999;
    const rows = (state.riders || []).map(rider => {
      const d = info(rider.name);
      const fin = [];
      ((d && d.seasons) || []).forEach(se => {
        if (se.series !== series || !/450/.test(se.cls || "")) return;
        (se.races || []).forEach(x => { if (same(placeKey(x.name)) && Number(x.p) >= 1) { fin.push(Number(x.p)); since = Math.min(since, Number(se.year) || since); } });
      });
      return fin.length ? { name: rider.name, n: fin.length, avg: fin.reduce((a, b) => a + b, 0) / fin.length, best: Math.min(...fin) } : null;
    }).filter(Boolean).sort((a, b) => a.avg - b.avg || b.n - a.n);
    const place = r.city || String(r.name || "").replace(/\s*\d+$/, "");
    return { rows, since: since === 9999 ? "" : since, place, label: series === "Supercross" ? "450SX" : "450MX" };
  }
  document.addEventListener("click", e => {
    if (!e.target.closest || !e.target.closest(".rd-tk-all") || !last) return;
    const ts = trackStats(last.round);
    if (!ts || typeof showSheet !== "function") return;
    showSheet(`At ${ts.place} · ${ts.label}`, `<div class="rd rd-sheet"><table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="pt">AVG</th><th class="pt">BEST</th><th class="pt">RACES</th></tr></thead><tbody>${ts.rows.map((x, k) => `<tr class="${mineIn(ownersOf(x.name)) ? "me" : ""}"><td class="n">${k + 1}</td>${riderCell(x.name)}<td class="pt b2">${x.avg.toFixed(1)}</td><td class="pt">${nth(x.best)}</td><td class="pt">${x.n}</td></tr>`).join("")}</tbody></table><p class="rd-sheet-f">450 ${ts.label.slice(3)} races in ${esc(ts.place)} since ${ts.since}</p></div>`);
    setTimeout(() => { const sb = document.getElementById("sheetBody"); if (sb) window.raceDayFit(sb); }, 60);
  });

  // Pre-race: always something to look at, even weeks before the season.
  function pre(rd) {
    const std = L.standings(state);
    const leader = std[0], N = Math.max(1, (state.teams || []).length);
    const rr = rd.lastRound;
    const tabs = (rd.points && rd.points.tables) || [];
    const main = tabs[0] && tabs[0].rows && tabs[0].rows.length ? tabs[0] : null;
    const smx = tabs.find(t => t.label === "SMX" && t !== main && t.rows && t.rows.length);
    const ptsYear = rd.points && rd.points.prevYear ? `${rd.points.prevYear} ` : "";
    const ptsName = main ? (main.label === "PLAYOFF" ? "PLAYOFF" : main.label) : "";
    const ptsBy = nm => { const x = main && main.rows.find(r => L.normName(r.name) === L.normName(nm)); return x ? Number(x.points) || 0 : 0; };
    // On paper: each team's riders' championship points added up.
    const paper = main ? (state.teams || []).map(t => ({ id: t.id, name: t.name, pts: L.teamSlots(state, t.id).reduce((a, sl) => a + ptsBy(L.riderName(state, sl.riderId)), 0) })).sort((a, b) => b.pts - a.pts) : [];
    const paperRank = id => paper.findIndex(x => x.id === id) + 1;

    const out = [panel(rd.qualAt - Date.now() > 86400e3 ? `${esc(rd.round.name).toUpperCase()} · QUALIFYING STARTS IN` : "QUALIFYING STARTS IN", `<div class="rd-count">${countdown(rd.qualAt)}${dayTimeline(rd)}
      ${typeof weatherLine === "function" ? weatherLine(rd.round).replace('class="wx"', 'class="wx rd-wx"') : ""}</div>`, { cls: "rd-pin", right: BACK })];
    out.push(myTeamsPanel(viewTeams().map(id => {
      const st = std.find(s => s.teamId === id) || {};
      const scored = !!rr;
      const behind = scored && leader && st.total != null ? leader.total - st.total : 0;
      const riders = myRiders().filter(m => m.teamId === id);
      const pr = paperRank(id);
      const line = scored && st.rank ? `${ordinal(st.rank)} of ${std.length}${behind > 0 ? ` · ${behind} point${behind === 1 ? "" : "s"} behind 1st` : " · leading"}` : `No points yet${pr ? ` · ${ordinal(pr)} of ${N} on paper` : ""}`;
      return `<div class="rd-mt"><div class="rd-mt-h"><span class="rd-tm">${esc(L.teamName(state, id))}</span><b>${st.total != null ? st.total : 0}<small>PTS</small></b></div>
        <div class="rd-mt-s">${line}</div>
        <div class="rd-mt-r fit">${riders.map(m => `<span>${m.rev ? "💣" : ""}${esc(short(m.name))}</span>`).join("")}</div></div>`;
    })));

    const teamList = (rows, cap) => { const max = Math.max(1, ...rows.map(t => t.pts)); return `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">TEAM</th><th class="b">${cap}</th></tr></thead><tbody>${rows.map((x, k) => `<tr class="tap${viewTeams().includes(x.id) ? " me" : ""}" data-rd-team="${x.id}"><td class="n">${k + 1}</td><td class="l"><div class="rd-tm fit">${esc(x.name)}</div><div class="rd-bar"><i style="width:${x.pts / max * 100}%"></i></div></td><td class="b">${x.pts}</td></tr>`).join("")}</tbody></table>`; };
    const paperPanel = paper.length ? panel("ON PAPER", teamList(paper, "PTS"), { foot: `Riders’ ${ptsYear}${ptsName} points` }) : "";
    const smxOf = nm => { const x = smx && smx.rows.find(r => L.normName(r.name) === L.normName(nm)); return x ? x.points : "—"; };
    const pointsPanel = main
      ? panel(`450 ${ptsName} POINTS${ptsYear ? ` · ${ptsYear}FINAL` : ""}`, `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="pt">${main.label === "PLAYOFF" ? "" : main.label + "<br>"}PTS</th>${smx ? `<th class="pt">SMX<br>PTS</th>` : ""}</tr></thead><tbody>${main.rows.map((x, k) => `<tr class="${mineIn(ownersOf(x.name)) ? "me" : ""}"><td class="n">${k + 1}</td>${riderCell(x.name)}<td class="pt b2">${x.points}</td>${smx ? `<td class="pt">${smxOf(x.name)}</td>` : ""}</tr>`).join("")}</tbody></table>`)
      : "";
    let left = paperPanel;
    if (rr) {
      const info = L.roundInfo(state, rr.round) || { name: `Round ${rr.round}` };
      const tp = rr.teamPoints || {};
      const teams = (state.teams || []).map(t => ({ id: t.id, name: t.name, pts: Number(tp[t.id] || 0) })).sort((a, b) => b.pts - a.pts);
      left = panel(`LAST ROUND · ${esc(info.name).toUpperCase()}`, `<div class="rd-seg-body">
          <div class="seg-league">${teamList(teams, "PTS")}</div>
          <table class="rd-t seg-race"><thead><tr><th class="n"></th><th class="l"></th></tr></thead><tbody>${Object.entries(rr.positions || {}).sort((a, b) => a[1] - b[1]).slice(0, 22).map(([id, p]) => { const nm = L.riderName(state, id); return `<tr class="${mineIn(ownersOf(nm)) ? "me" : ""}"><td class="n">${p}</td>${riderCell(nm)}</tr>`; }).join("")}</tbody></table></div>`,
        { top: segSwitch("last", [["league", "🏆 League"], ["race", "🏁 Race"]]), cls: `seg-on-${segPick("last", "league")}` });
    }
    if (left && pointsPanel) out.push(pair(left, pointsPanel, N)); else if (left || pointsPanel) out.push(left || pointsPanel);

    // At this track: pool riders' average 450 finish here, this series only.
    const ts = trackStats(rd.round);
    if (ts && ts.rows.length) {
      const card = (lab, x) => `<div class="rd-tk"><small>${lab}</small><b class="fit" data-rd-rider="${esc(x.name)}">${esc(short(x.name))}</b><em>${x.avg.toFixed(1)}</em><span>avg finish · ${x.n} race${x.n === 1 ? "" : "s"}</span>${owners(ownersOf(x.name))}</div>`;
      // Best / worst: drafted riders only (someone in the league has him).
      const drafted = ts.rows.filter(x => ownersOf(x.name).length);
      const pick = drafted.length ? drafted : ts.rows;
      const best = pick[0], worst = pick[pick.length - 1];
      out.push(panel(`AT ${esc(ts.place).toUpperCase()} · ${ts.label}`, `<div class="rd-tks">${card("BEST HERE", best)}${pick.length > 1 ? card("WORST HERE", worst) : ""}</div>
        <button type="button" class="rd-tk-all">All riders here ›</button>`, { right: `SINCE ${ts.since}`, hint: "Track record" }));
    }

    // The road ahead + the track.
    const sched = L.schedule(state), at = sched.findIndex(x => Number(x.round) === Number(rd.round.round));
    const ahead = sched.slice(Math.max(0, at));
    const day = ms => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
    const road = ahead.length ? panel("THE ROAD", `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">ROUND</th><th class="t">DATE</th></tr></thead><tbody>${ahead.map((x, k) => `<tr class="${k === 0 ? "me" : ""}"><td class="n">${x.round}</td><td class="l"><div class="rd-nm fit">${esc(x.name)}${L.isTripleCrown(state, x.round) ? " 👑" : ""}</div><div class="rd-who">${esc(x.city || x.venue || "")}${x.state ? ", " + esc(x.state) : ""}</div></td><td class="t">${esc(day(x.startsAt))}</td></tr>`).join("")}</tbody></table>`, { right: `${sched.length - ahead.length + 1} OF ${sched.length}`, hint: "The road" }) : "";
    const tm = typeof trackMapUrl === "function" ? trackMapUrl(rd.round) : "";
    const track = tm ? panel("THE TRACK", `<button class="rd-track" data-act="trackmap" data-round="${rd.round.round}"><img src="${esc(tm)}" alt="${esc(rd.round.name)} track map" loading="lazy"></button>`, { foot: esc(rd.round.venue || rd.round.name), hint: "Track map" }) : "";
    if (rr && paperPanel && road) out.push(pair(road, paperPanel, N));
    else if (road) out.push(road.replace('<section class="rd-panel', '<section data-rows="5" class="rd-panel'));
    if (track) out.push(track);
    return out.join("");
  }

  // ── Practice ─────────────────────────────────────────────────────────────
  // Qualifying: Qualifying 1 | Qualifying 2 side by side, the official Combined
  // Qualifying (sets gate picks and heat split) centered underneath.
  function practice(rd) {
    const p = rd.practice || {};
    const gapSec = g => parseFloat(String(g || "0").replace("+", "")) || 0;
    const f = fmt(rd);
    // Supercross: combined qualifying splits the heats (official sheet, else odd/even; top 40 race).
    const heatOf = r => f.id !== "sx" ? 0 : (p.heatOf && p.heatOf[r.name]) || (r.pos <= 40 ? (r.pos % 2 ? 1 : 2) : -1);
    const heatTag = r => { const h = heatOf(r); return !h ? "" : h < 0 ? `<div class="rd-heat out">DNQ</div>` : `<div class="rd-heat h${h}">HEAT ${h}</div>`; };
    const list = k => (p[k] || []).length
      ? `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="t">BEST</th></tr></thead><tbody>${p[k].map(r => `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}"><td class="n">${r.pos}</td>${riderCell(r.name)}<td class="t">${esc(lapT(r.best))}${k === "overall" && f.id === "sx" ? heatTag(r) : `<div class="rd-gapbar"><i style="width:${Math.min(100, gapSec(r.gap) / 3 * 100)}%"></i></div>`}</td></tr>`).join("")}</tbody></table>`
      : `<div class="rd-empty">${k === "overall" ? "Posted after Qualifying 2" : "No times yet"}</div>`;
    const sess = (k, name) => panel(`${p.live === k ? `<span class="pulse-dot"></span>` : ""}${name}`, list(k), { right: p.live === k ? "ON TRACK" : "" });
    const has = k => (p[k] || []).length > 0;
    const spot = (k, nm) => { const r = (p[k] || []).find(x => x.name === nm); return r ? r.pos : null; };
    const seen = new Set();
    const chips = myRiders().filter(m => !seen.has(m.riderId) && seen.add(m.riderId)).map(m => {
      const c = spot("overall", m.name), q1 = spot("q1", m.name), q2 = spot("q2", m.name);
      const big = c || q2 || q1;
      const h = c ? heatOf({ name: m.name, pos: c }) : 0;
      return `<div class="rd-chip${big ? "" : " dim"}"><span class="fit">${m.rev ? "💣" : ""}${esc(short(m.name))}</span><b>${big ? nth(big) : "—"}${h > 0 ? `<i class="rd-heat h${h}">HEAT ${h}</i>` : h < 0 ? `<i class="rd-heat out">DNQ</i>` : ""}</b><small class="fit">Qualifying 1 · ${q1 ? nth(q1) : "—"}</small><small class="fit">Qualifying 2 · ${q2 ? nth(q2) : "—"}</small></div>`;
    });
    return panel(`${f.next} ${f.id === "sx" ? "START" : "STARTS"} IN`, `<div class="rd-count sm">${countdown(rd.heatsAt)}</div>`, { cls: "rd-pin", right: BACK }) +
      panel(`YOUR RIDERS · ${has("overall") ? "COMBINED" : has("q2") ? "QUALIFYING 2" : "QUALIFYING 1"}`, `<div class="rd-chips">${fill(chips, 3, "rd-chip").join("")}</div>`, { cls: "accent", right: teamPicker() }) +
      pair(sess("q1", "QUALIFYING 1"), sess("q2", "QUALIFYING 2")) +
      `<div class="rd-center">${panel("COMBINED QUALIFYING", list("overall"), { foot: f.id === "sx" ? "Sets gate picks and who’s in which heat" : f.id === "tc" ? "Sets gate picks · top 18 → races" : "Top 40 make the gate" })}</div>`;
  }

  // ── Live race table (narrow) ─────────────────────────────────────────────
  function raceTable(s, cut, wc) {
    const rows = s.rows.map(r => {
      const isWc = wc && r.pos === wc;
      return `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}${cut && r.pos === cut ? " cut" : ""}${isWc ? " wc" : ""}"><td class="n">${r.pos}${badge(r.movedBy, r.movedAt)}</td>${riderCell(r.name)}<td class="t">${r.pos === 1 ? `<span class="rd-lead">LEADER</span>` : `+${esc(r.gap)}`}${isWc ? `<div class="rd-wc">WILDCARD</div>` : ""}</td></tr>`;
    }).join("");
    return `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="t">BEHIND</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function heats(rd) {
    const s = rd.session, g = rd.grid || [], cut = rd.transfers, tc = fmt(rd).id === "tc";
    const inGrid = n => g.find(x => x.name === n);
    const onTrack = n => s.rows.find(r => r.name === n);
    const seen = new Set();
    const status = myRiders().filter(m => !seen.has(m.riderId) && seen.add(m.riderId)).map(m => {
      const gr = inGrid(m.name), tr = onTrack(m.name);
      const st = gr ? ["in", tc ? "IN THE RACES" : "IN THE MAIN", gr.from] : tr ? (tr.pos <= cut ? ["go", `${nth(tr.pos)} · MAKING IT`, "on track"] : ["risk", `${nth(tr.pos)} · ${s.kind === "lcq" ? "OUT" : "TO LCQ"}`, "on track"]) : ["wait", "NOT YET", ""];
      return `<div class="rd-st ${st[0]}"><span class="fit">${m.rev ? "💣" : ""}${esc(short(m.name))}</span><b>${st[1]}</b></div>`;
    });
    const slots = Array.from({ length: 22 }, (_, i) => g[i] || null);
    const meter = `<div class="rd-segs fill" style="--n:22">${slots.map(x => `<i class="${x ? "on" : ""}${x && mineIn(ownersOf(x.name)) ? " me" : ""}"></i>`).join("")}</div>`;
    const lineup = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">RIDER</th><th class="sm">VIA</th></tr></thead><tbody>${slots.map((x, i) => x
        ? `<tr class="${mineIn(ownersOf(x.name)) ? "me" : ""}"><td class="n">${i + 1}</td>${riderCell(x.name)}<td class="sm">${String(x.from).replace(/\bP(\d+)\b/, (m, n) => nth(n)).replace(/^Q\b/, "QUALIFYING").split(" ").map(w => `<div>${esc(w)}</div>`).join("")}</td></tr>`
        : `<tr class="open"><td class="n">${i + 1}</td><td class="l" colspan="2"><div class="rd-open">open</div></td></tr>`).join("")}</tbody></table>`;
    return lapPin(s) + panel("YOUR RIDERS", `<div class="rd-sts">${fill(status, 3, "rd-st").join("")}</div>`, { cls: "accent", right: teamPicker() }) +
      pair(panel(`<span class="pulse-dot"></span>${esc(title(s.name))}`, raceTable(s, cut, 0), { foot: `<span class="rd-cutkey"></span> top ${cut} → ${tc ? "races" : "main"}${s.kind === "heat" ? " · rest → LCQ" : ""}` }),
        panel(tc ? "TRIPLE CROWN LINE-UP" : "MAIN EVENT LINE-UP", lineup, { right: `${g.length}/22`, top: meter }));
  }

  function main(rd) {
    const f = fmt(rd), s = rd.session, prior = rd.prior || [];
    const wc = L.announcedWildcard(state, rd.round.round);
    const idOf = nm => { const x = riderByName(nm); return x ? x.id : null; };
    const cur = Object.fromEntries(s.rows.map(r => [idOf(r.name), r.pos]).filter(x => x[0]));
    // Overall so far: MX motos and Triple Crown races add up (lowest total wins; ties → latest race).
    const races = prior.map(m => Object.fromEntries(Object.entries(m).map(([nm, p]) => [idOf(nm), p]).filter(x => x[0]))).concat([cur]);
    const overall = races.length > 1 ? L.tripleCrownOverall(races) : cur;
    const ls = L.liveScores(state, { round: rd.round.round, positions: overall });
    const std = L.standings(state);
    const moves = rd.moves || {};
    const b = ls.rows.map(r => Object.assign({ season: ((std.find(x => x.teamId === r.teamId) || {}).total || 0) + r.pts }, r, moves[r.teamId] || {}));
    const max = Math.max(1, ...b.map(r => r.pts));
    const mine = viewTeams().map(id => {
      const k = b.findIndex(r => r.teamId === id), row = b[k];
      if (!row) return "";
      const up = k > 0 ? b[k - 1] : null;
      const line = (rid, fin, pts, rev) => `<div class="rd-mr"><span class="rd-mr-n fit" data-rd-rider="${esc(L.riderName(state, rid))}">${rev ? "💣" : ""}${esc(short(L.riderName(state, rid)))}</span><b>${fin ? nth(fin) : "—"}</b><small>+${pts}</small></div>`;
      const riders = (row.lines.slots || []).map(sl => line(sl.riderId, sl.finish, sl.pts, false))
        .concat(row.lines.reverse ? [line(row.lines.reverse.riderId, row.lines.reverse.finish, row.lines.reverse.pts, true)] : []);
      return `<div class="rd-mt"><div class="rd-mt-h"><span class="rd-tm">${esc(row.name)}</span><b>${row.pts}<small>PTS</small></b></div>
        <div class="rd-mt-s">${nth(k + 1)} ${races.length > 1 ? "overall " : ""}tonight${up ? (b[0].pts === row.pts ? " · tied for 1st" : ` · ${b[0].pts - row.pts} point${b[0].pts - row.pts === 1 ? "" : "s"} behind 1st`) : " · leading"}</div>
        <div class="rd-mrs">${riders.join("")}</div></div>`;
    }).filter(Boolean);
    const board = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l">TEAM</th><th class="ss">SEASON</th><th class="b">TONIGHT</th></tr></thead><tbody>${b.map((r, k) => `<tr class="tap${viewTeams().includes(r.teamId) ? " me" : ""}" data-rd-team="${r.teamId}"><td class="n">${k + 1}${badge(r.movedBy, r.movedAt)}</td><td class="l"><div class="rd-tm fit">${esc(r.name)}</div><div class="rd-bar"><i style="width:${r.pts / max * 100}%"></i></div></td><td class="ss">${r.season}</td><td class="b">${r.pts}</td></tr>`).join("")}</tbody></table>`;
    // Running order; after the first moto/race it also shows each rider's overall.
    const ovr = races.length > 1;
    const rows = s.rows.map(r => {
      const id = idOf(r.name), o = id ? overall[id] : null;
      const isWc = wc && (ovr ? o === wc : r.pos === wc);
      return `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}${isWc ? " wc" : ""}"><td class="n">${r.pos}${badge(r.movedBy, r.movedAt)}</td>${riderCell(r.name)}<td class="t">${r.pos === 1 ? `<span class="rd-lead">LEADER</span>` : `+${esc(r.gap)}`}${ovr ? `<div class="rd-ovr${isWc ? " wcb" : ""}">${o ? nth(o) : "—"} OVR</div>` : isWc ? `<div class="rd-wc">WILDCARD</div>` : ""}</td></tr>`;
    }).join("");
    const order = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="t">BEHIND</th></tr></thead><tbody>${rows}</tbody></table>`;
    const n = races.length;
    const which = f.races > 1 ? `${f.race} ${n} OF ${f.races}` : "";
    return lapPin(s) + myTeamsPanel(mine) +
      pair(panel("LEADERBOARD", board, { right: "IF IT ENDED NOW", foot: wc ? `<span class="rd-wckey">WILDCARD</span> ${nth(wc)}${ovr || f.races > 1 ? " overall" : ""} pays +${L.settings(state).wildcardBonus}` : "" }),
        panel("RUNNING ORDER", order, { right: which, foot: ovr ? "OVR = overall so far" : "" }));
  }

  window.renderRaceDay = function (rd) {
    const moto = fmt(rd).race === "MOTO";   // Motocross / SMX: Moto 1 and Moto 2 are both live races
    const body = rd.stage === "pre" ? pre(rd) : rd.stage === "practice" ? practice(rd) : rd.stage === "heats" && !moto ? heats(rd) : main(rd);
    return `<div class="rd">${head(rd)}${body}</div>`;
  };

  // Fit: shrink a line only as much as it needs, then give every line of the
  // same kind the smallest size any of them needed, so they all match.
  window.raceDayFit = function (root) {
    root = root || document;
    const groups = {};
    root.querySelectorAll(".rd .fit").forEach(el => {
      el.style.fontSize = ""; el.classList.remove("wrap");
      const kind = el.classList.contains("rd-nm") ? "name" : el.classList.contains("rd-tm") ? "team" : el.classList.contains("rd-who") ? "who" : el.classList.contains("rd-mt-r") ? "mtr" : el.classList.contains("rd-mr-n") ? "mr" : el.closest(".rd-chip, .rd-st") ? "chip" : "solo";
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
      ps.forEach(p => { p.style.height = ""; p.classList.remove("scrolls"); const b = p.querySelector(".rd-body"); if (b) b.style.paddingTop = ""; });
      if (getComputedStyle(pr).gridTemplateColumns.split(" ").length < 2) {   // stacked (big text): cap each, scroll inside
        const row = (pr.querySelector(".rd-t tbody tr") || {}).offsetHeight || 34, cap = row * 12 + 90;
        ps.forEach(p => { const h = p.getBoundingClientRect().height, b = p.querySelector(".rd-body");
          if (pr.dataset.rows) { const f = firstRow(p), ft = p.querySelector(":scope > footer"), n = Number(pr.dataset.rows); const need = f ? f.getBoundingClientRect().top - p.getBoundingClientRect().top + n * row + (ft ? ft.offsetHeight : 0) + 2 : h; if (h > need + 1 && b) { p.style.height = need + "px"; p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b); } return; }
          if (h > cap + row * 2 && b) { p.style.height = cap + "px"; p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b); } });
        return;
      }
      // Line up row 1 of both lists (headers, switches and meters can differ in height).
      const firstTop = p => { const r = firstRow(p); return r ? r.getBoundingClientRect().top - p.getBoundingClientRect().top : null; };
      const tops = ps.map(firstTop);
      if (tops[0] != null && tops[1] != null && Math.abs(tops[0] - tops[1]) > 0.5) {
        const lo = tops[0] < tops[1] ? 0 : 1, b = ps[lo].querySelector(".rd-body");
        if (b) b.style.paddingTop = Math.abs(tops[0] - tops[1]) + "px";
      }
      const hs = ps.map(p => p.getBoundingClientRect().height);
      const row = (pr.querySelector(".rd-t tbody tr") || {}).offsetHeight || 34;
      if (pr.dataset.rows) {   // show exactly N rows (the league size), the rest scrolls
        const n = Number(pr.dataset.rows);
        const need = ps.map(p => { const f = firstRow(p), ft = p.querySelector(":scope > footer"); return f ? f.getBoundingClientRect().top - p.getBoundingClientRect().top + n * row + (ft ? ft.offsetHeight : 0) + 2 : 0; });
        const target = Math.min(Math.max(...hs), Math.max(...need));
        ps.forEach((p, k) => { p.style.height = target + "px"; const b = p.querySelector(".rd-body"); if (hs[k] > target + 1 && b) { p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b); } });
        return;
      }
      // Same box for both; each list scrolls on its own past ~12 rows.
      let target = Math.min(Math.max(...hs), row * 12 + 90);
      if (Math.max(...hs) - target < row * 2) target = Math.max(...hs);   // nearly equal: grow, don't scroll
      ps.forEach((p, k) => {
        p.style.height = target + "px";
        const b = p.querySelector(".rd-body");
        if (hs[k] > target + 1 && b) { p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b); }
      });
    });
  }
  function capSingles(root) {
    root.querySelectorAll(".rd > section.rd-panel[data-rows], .rd section.rd-panel[data-rows]").forEach(p => {
      if (p.closest(".rd-pair")) return;
      p.style.height = ""; p.classList.remove("scrolls");
      const f = firstRow(p), rows = [...p.querySelectorAll(".rd-body tbody tr")], n = Number(p.dataset.rows);
      if (!f || rows.length <= n) return;
      const ft = p.querySelector(":scope > footer");
      p.style.height = (f.getBoundingClientRect().top - p.getBoundingClientRect().top + n * f.offsetHeight + (ft ? ft.offsetHeight : 0) + 2) + "px";
      const b = p.querySelector(".rd-body"); p.classList.add("scrolls"); shade(b); b.onscroll = () => shade(b);
    });
  }
  const firstRow = p => [...p.querySelectorAll(".rd-body tbody tr, .rd-body .rd-empty")].find(r => r.offsetParent !== null);
  function shade(b) { b.classList.toggle("more", b.scrollTop + b.clientHeight < b.scrollHeight - 2); }

  const fitOnly = window.raceDayFit;
  window.raceDayFit = function (root) { root = root || document; fitOnly(root); equalize(root); capSingles(root); setTimeout(belowHint, 50); };

  // Tap a team name → that team's riders (a sheet; Race Day stays put).
  document.addEventListener("click", e => {
    const rEl = e.target.closest && e.target.closest("[data-rd-rider]");
    if (rEl && rEl.closest(".rd") && typeof showRiderSheet === "function") {
      const r = L.resolveRider(state, rEl.dataset.rdRider);
      if (r) { e.preventDefault(); e.stopPropagation(); showRiderSheet(Number(r.id)); }
      return;
    }
    const el = e.target.closest && e.target.closest("[data-rd-team]");
    if (!el || !el.closest(".rd") || typeof showTeamSheet !== "function") return;
    e.preventDefault(); e.stopPropagation();
    showTeamSheet(Number(el.dataset.rdTeam));
  }, true);

  // Picking a kid's team redraws with the last snapshot.
  let last = null;
  const draw = window.renderRaceDay;
  window.renderRaceDay = function (rd) { last = rd; return draw(rd); };
  document.addEventListener("change", e => {
    const sel = e.target.closest && e.target.closest(".rd-pick");
    if (!sel || !last) return;
    try { localStorage.setItem("rdTeam", sel.value); } catch (err) {}
    const rdEl = sel.closest(".rd");
    if (!rdEl || !rdEl.parentElement) return;
    const host = rdEl.parentElement;
    const y = window.scrollY;
    host.innerHTML = draw(last);
    window.raceDayFit(host);
    window.scrollTo(0, y);
  });

  document.addEventListener("click", e => {
    const btn = e.target.closest && e.target.closest(".rd-seg button");
    if (!btn) return;
    const seg = btn.parentElement, k = seg.dataset.rdSeg, v = btn.dataset.v;
    try { localStorage.setItem("rdSeg_" + k, v); } catch (err) {}
    seg.querySelectorAll("button").forEach((b, i) => { b.classList.toggle("on", b === btn); if (b === btn) seg.style.setProperty("--i", i); });
    if (seg.dataset.redraw && last) { const host = seg.closest(".rd").parentElement, y = window.scrollY; host.innerHTML = draw(last); window.raceDayFit(host); window.scrollTo(0, y); return; }
    const panelEl = seg.closest(".rd-panel");
    panelEl.className = panelEl.className.replace(/\bseg-on-\S+/, "") + " seg-on-" + v;
    const body = panelEl.querySelector(".rd-body"); if (body) body.scrollTop = 0;
    window.raceDayFit(panelEl.closest(".rd").parentElement);
  });

  window.raceDayTick = function () {
    const now = Date.now();
    document.querySelectorAll("[data-rd-cd]").forEach(el => {
      const s = Math.max(0, Math.floor((Number(el.dataset.rdCd) - now) / 1000));
      const b = el.querySelectorAll("b");
      const u = el.querySelectorAll("i"), parts = cdParts(s);
      if (b.length === 3) parts.forEach(([v, w], k) => { b[k].textContent = two(v); if (u[k]) u[k].textContent = w; });
    });
    document.querySelectorAll("[data-rd-clock]").forEach(el => { el.textContent = clock(now); });
    document.querySelectorAll(".rd-badge[data-until]").forEach(el => { if (Number(el.dataset.until) < now) el.remove(); });
  };
})();

// ═══ RACE DAY: live data ═══════════════════════════════════════════════════
// Live timing comes straight from the official feed (it allows any site and is
// built for crowds), every 5s, only while Race Day is on screen. Session
// results come from the worker (/rdresults, built at most every 45s at the
// edge) once a minute. Nothing is polled when the app is in the background.
(function () {
  const FEEDS = { sx: ["https://americansupercrosslive.com/xml/sx/RaceResults.json"], mx: ["https://americanmotocrosslive.com/xml/mx/RaceResults.json"], smx: ["https://americanmotocrosslive.com/xml/mx/RaceResults.json", "https://americansupercrosslive.com/xml/sx/RaceResults.json"] };
  const H = 3600e3, M = 60e3;
  const D = { round: 0, feed: null, feedAt: 0, results: null, resultsAt: 0, points: null, pointsAt: 0, busy: {}, fails: 0 };
  let onChange = () => {};

  // Race day: the morning of an unscored round until its results are in.
  // Race Day runs from the morning of a round through the end of that weekend's Sunday.
  function raceDayRound() {
    if (!state || !state.season || !(state.draftPicks || []).length) return null;
    const now = Date.now();
    return L.schedule(state).find(r => {
      const t = Number(r.startsAt), d = new Date(t);
      d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + ((7 - d.getDay()) % 7) + 1);   // midnight after Sunday
      return now >= t - 13 * H && now < Math.max(d.getTime(), t + 9 * H);
    }) || null;
  }
  // Opened by hand from Results: today's round, else the next one, else the last.
  function activeRound() {
    const r = raceDayRound();
    if (r || !D.force || !state || !state.season) return r;
    const sched = L.schedule(state), scored = new Set(L.scoredRounds(state).map(x => Number(x.round)));
    return sched.find(x => !scored.has(Number(x.round))) || sched[sched.length - 1] || null;
  }
  const isScored = r => L.scoredRounds(state).some(x => Number(x.round) === Number(r.round));
  // The day's times, from the TV start (night show / first motos). Shown with "~".
  function times(r) {
    const t = Number(r.startsAt), series = state.season.series;
    if (series !== "sx") return { qualAt: t - 3.5 * H, heatsAt: t + 1 * H, mainAt: t + 3 * H };
    return { qualAt: t - 6 * H, heatsAt: t, mainAt: t + 2.2 * H };
  }

  // ── fetching ──
  async function getFeed() {
    const urls = FEEDS[state.season.series] || FEEDS.sx;
    for (const u of D.direct === false ? [] : urls) {
      try {
        const r = await fetch(u, { cache: "no-store" });
        if (r.ok) { const j = await r.json(); if (j && j.B) { D.direct = true; return j; } }
      } catch (e) { D.directFails = (D.directFails || 0) + 1; if (D.directFails > 3) D.direct = false; }
    }
    const r = await fetch(`${PUSH_API}/live?series=${encodeURIComponent(state.season.series)}`, { cache: "no-store" });
    return r.json();
  }
  window.fetchLiveFeed = async function (maxAgeMs) {
    if (D.feedRaw && Date.now() - D.feedAt < (maxAgeMs || 4000)) return D.feedRaw;
    const j = await getFeed();
    D.feedRaw = j; D.feedAt = Date.now();
    return j;
  };
  async function job(name, fn) {
    if (D.busy[name]) return;
    D.busy[name] = true;
    try { await fn(); } catch (e) { D.fails++; }
    D.busy[name] = false;
  }

  // Called every second by the app. Fetches only what's due.
  window.raceDayPoll = function (visible) {
    const r = activeRound();
    if (!r) { if (D.round) { D.round = 0; D.results = null; D.feed = null; } return false; }
    if (D.round !== r.round) { Object.assign(D, { round: r.round, feed: null, feedAt: 0, feedRaw: null, results: null, resultsAt: 0 }); }
    const real = !!raceDayRound();
    if (!visible || document.hidden) return real;
    const now = Date.now(), t = times(r), done = isScored(r) || now > Number(r.startsAt) + 7 * H;
    if (!done && now >= t.qualAt - 30 * M && now - D.feedAt >= (D.direct === false ? 10000 : 5000)) job("feed", async () => { const j = await window.fetchLiveFeed(4000); const f = L.parseLiveFeed(j); f.raw = j; D.feed = f; onChange(); });
    const every = done ? 10 * M : now < t.qualAt - 30 * M ? 5 * M : 60000;
    if (now - D.resultsAt >= every) job("results", async () => {
      D.resultsAt = Date.now();
      const j = await (await fetch(`${PUSH_API}/rdresults?series=${encodeURIComponent(state.season.series)}&date=${encodeURIComponent(r.date || "")}`, { cache: "no-store" })).json();
      if (j && j.sessions) { D.results = j; onChange(); }
    });
    if (now - D.pointsAt >= 30 * M) job("points", async () => {
      D.pointsAt = Date.now();
      const get = y => fetch(`${PUSH_API}/points?series=${encodeURIComponent(state.season.series)}&year=${encodeURIComponent(y)}`).then(x => x.json());
      let j = await get(state.season.year);
      const empty = x => !x || !x.tables || !x.tables.some(t => t.rows && t.rows.length);
      if (empty(j)) { const k = await get(Number(state.season.year) - 1); if (!empty(k)) j = Object.assign(k, { prevYear: Number(state.season.year) - 1 }); }
      if (j && j.tables) { D.points = j; onChange(); }
    });
    return real;
  };
  window.raceDayActive = () => !!raceDayRound();
  window.raceDayForce = on => { D.force = !!on; D.resultsAt = 0; D.pointsAt = 0; };
  window.raceDayOnChange = fn => { onChange = fn; };

  // ── turning data into a screen ──
  const nameOf = n => { const rd = L.resolveRider(state, n); return rd ? rd.name : String(n || "").trim(); };
  const kindOf = s => {
    if (!/450/.test(s)) return null;
    let m;
    if (/group\s*[c-z]\b|unseeded|free practice/i.test(s)) return null;
    if ((m = s.match(/qualifying\s*#?\s*([12])\b/i))) return "q" + m[1];
    if ((m = s.match(/heat\s*#?\s*(\d)/i))) return "heat" + m[1];
    if (/\blcq\b|last chance|wildcard/i.test(s)) return "lcq";
    if ((m = s.match(/(?:race|main event)\s*#\s*([123])/i))) return "race" + m[1];
    if ((m = s.match(/moto\s*#?\s*([12])\b/i))) return "moto" + m[1];
    if (/main event/i.test(s)) return "main";
    return null;
  };
  function feedIsOurs(f, r) {
    if (!f || !f.session || !f.rows || !f.rows.length) return false;
    const hay = L.normName(`${f.event} ${f.track}`);
    return [r.city, r.venue, r.name].some(x => { const n = L.normName(x).split(" ")[0]; return n && n.length > 2 && hay.includes(n); });
  }
  function feedSession(f) {
    const raw = f.raw || {}, B = raw.B || [];
    const by = B.find(b => String(b.N) === String(raw.MBY));
    const dur = String(f.session).match(/\((\d+)\s*min\.?\s*\+\s*(\d+)\s*lap/i);
    const tl = Number(raw.TL);
    const s = { name: f.session, kind: kindOf(f.session), rows: B.filter(b => Number(b.A) >= 1).sort((a, b) => a.A - b.A).map(b => ({ pos: Number(b.A), name: nameOf(b.F), gap: /^[-.\s]*$/.test(String(b.D || "")) ? "" : String(b.D).replace(/^\+/, ""), best: b.BL || "", laps: Number(b.L) || 0 })), fastest: raw.MLT || "", fastestBy: by ? nameOf(by.F) : "" };
    s.lap = s.rows.length ? s.rows[0].laps : 0;
    if (dur && tl > 0) { s.timeTotal = Number(dur[1]) * 60; s.timeLeft = Math.round(tl * 60); s.extraLaps = Number(dur[2]); }
    else if (raw.A != null && Number(raw.A) >= 0) s.lapsLeft = Number(raw.A);
    return s;
  }
  const finalSession = (rows, label, kind) => ({ name: `${label} · FINAL`, kind, final: true, rows: rows.map(x => ({ pos: x.pos, name: nameOf(x.name), gap: x.gap, best: x.best })), fastest: "", fastestBy: "" });
  const posMap = rows => Object.fromEntries((rows || []).map(x => [nameOf(x.name), x.pos]));

  window.raceDaySnapshot = function () {
    const r = activeRound();
    if (!r) return null;
    const t = times(r), now = Date.now();
    const S = (D.results && D.results.sessions) || {}, SH = (D.results && D.results.sheets) || {};
    const series = state.season.series, tc = series === "sx" && L.isTripleCrown(state, r.round), moto = series !== "sx";
    const f = D.feed && feedIsOurs(D.feed, r) ? D.feed : null;
    const live = f ? feedSession(f) : null;
    const lk = live && live.kind;
    const has = k => (S[k] || []).length > 0;
    // Stage: the furthest the day has got (official results, the live feed, the clock).
    let st = 0;
    if (now >= t.qualAt - 15 * M || has("q1") || /^q/.test(lk || "")) st = 1;
    if (moto) { if (has("moto1") || lk === "moto1") st = 2; if (has("moto2") || lk === "moto2") st = 3; }
    else if (tc) { if (lk === "lcq" || has("lcq")) st = 2; if (/^race/.test(lk || "") || has("race1")) st = 3; }
    else { if (now >= t.heatsAt || /^heat|lcq/.test(lk || "") || has("heat1")) st = 2; if (lk === "main" || has("main")) st = 3; }
    const rd = Object.assign({ stage: ["pre", "practice", "heats", "main"][st], round: r, points: D.points }, t);
    rd.lastRound = L.scoredRounds(state).slice(-1)[0];
    // Qualifying
    // Official times so far + the group on track now, as one list by best lap.
    const qRows = k => { const done = (S[k] || []).map(x => ({ name: nameOf(x.name), best: x.best })); return L.mergeQualifying(done, lk === k ? live.rows.filter(x => x.best).map(x => ({ name: x.name, best: x.best })) : []); };
    const fixGaps = rows => rows;
    const heatOf = {};
    ["heat1", "heat2", "heat3", "heat4"].forEach((k, i) => (SH[k] || []).forEach(x => { heatOf[nameOf(x.name)] = i + 1; }));
    rd.practice = { q1: fixGaps(qRows("q1")), q2: fixGaps(qRows("q2")), overall: (S.combined || []).map(x => ({ pos: x.pos, name: nameOf(x.name), best: x.best, gap: x.gap })), live: /^q[12]$/.test(lk || "") ? lk : null, heatOf: Object.keys(heatOf).length ? heatOf : null };
    // Heats / LCQ (Supercross) or LCQ (Triple Crown)
    if (st === 2 && !moto) {
      const order = tc ? ["lcq"] : ["heat1", "heat2", "heat3", "heat4", "lcq"];
      const lastDone = order.filter(has).slice(-1)[0];
      rd.session = live && order.includes(lk) ? live : lastDone ? finalSession(S[lastDone], lastDone === "lcq" ? "450 LCQ" : `450 Heat #${lastDone.slice(4)}`, lastDone === "lcq" ? "lcq" : "heat") : { name: tc ? "450 LCQ" : "450 Heat #1", kind: tc ? "lcq" : "heat", rows: [], final: false };
      if (rd.session.kind && /^heat/.test(rd.session.kind)) rd.session.kind = "heat";
      rd.transfers = rd.session.kind === "lcq" ? 4 : 9;
      const sheet = tc ? SH.race1 : SH.main;
      if (sheet && sheet.length) {
        let q = 0;
        rd.grid = sheet.map(x => { const m = String(x.result).match(/^LCQ\s*\[(\d+)/i), h = String(x.result).match(/^(\d+)\s*\((\d)\)/); return { name: nameOf(x.name), from: m ? `LCQ P${m[1]}` : h && !tc ? `H${h[2]} P${h[1]}` : `Q P${++q}` }; });
      } else if (tc) {
        rd.grid = (S.combined || []).slice(0, 18).map((x, i) => ({ name: nameOf(x.name), from: `Q P${i + 1}` })).concat((S.lcq || []).slice(0, 4).map(x => ({ name: nameOf(x.name), from: `LCQ P${x.pos}` })));
      } else {
        rd.grid = [];
        ["heat1", "heat2", "heat3", "heat4"].forEach((k, i) => (S[k] || []).slice(0, 9).forEach(x => rd.grid.push({ name: nameOf(x.name), from: `H${i + 1} P${x.pos}` })));
        (S.lcq || []).slice(0, 4).forEach(x => rd.grid.push({ name: nameOf(x.name), from: `LCQ P${x.pos}` }));
      }
    }
    // The racing that scores
    if (st >= 2 && (moto || st === 3)) {
      let cur, prior = [];
      if (moto) { cur = st === 3 ? "moto2" : "moto1"; if (st === 3) prior = [posMap(S.moto1)]; }
      else if (tc) { const n = lk && /^race/.test(lk) ? Number(lk.slice(4)) : Math.max(1, ...[1, 2, 3].filter(i => has("race" + i))); cur = "race" + n; for (let i = 1; i < n; i++) prior.push(posMap(S["race" + i])); }
      else cur = "main";
      const label = { main: "450 Main Event", moto1: "450 Moto #1", moto2: "450 Moto #2", race1: "450 Race #1", race2: "450 Race #2", race3: "450 Race #3" }[cur];
      rd.session = live && lk === cur ? live : has(cur) ? finalSession(S[cur], label, "main") : { name: label, kind: "main", rows: [], final: false };
      rd.prior = prior;
      rd.moves = teamMoves(rd);
    }
    if (rd.session) riderMoves(rd.session);
    return rd;
  };
  // ▲▼ badges: a change since the last look, shown for 10s (the renderer fades it).
  const seen = { riders: {}, key: "", teams: {}, teamAt: {} };
  function riderMoves(s) {
    const key = s.name.replace(/\s*·\s*FINAL$/, "");
    if (seen.key !== key) { seen.key = key; seen.riders = {}; seen.riderAt = {}; }
    s.rows.forEach(r => {
      const was = seen.riders[r.name];
      if (was && was !== r.pos) seen.riderAt[r.name] = { movedBy: was - r.pos, movedAt: Date.now() };
      seen.riders[r.name] = r.pos;
      const mv = seen.riderAt[r.name];
      if (mv && Date.now() - mv.movedAt < 10000) Object.assign(r, mv);
    });
  }
  function teamMoves(rd) {
    const idOf = nm => { const x = L.resolveRider(state, nm); return x ? x.id : null; };
    const cur = Object.fromEntries(rd.session.rows.map(r => [idOf(r.name), r.pos]).filter(x => x[0]));
    const races = (rd.prior || []).map(m => Object.fromEntries(Object.entries(m).map(([nm, p]) => [idOf(nm), p]).filter(x => x[0]))).concat([cur]);
    const ls = L.liveScores(state, { round: rd.round.round, positions: races.length > 1 ? L.tripleCrownOverall(races) : cur });
    const out = {};
    ls.rows.forEach((r, k) => {
      const was = seen.teams[r.teamId];
      if (was && was !== k + 1 && rd.session.rows.length) seen.teamAt[r.teamId] = { movedBy: was - (k + 1), movedAt: Date.now() };
      seen.teams[r.teamId] = k + 1;
      const mv = seen.teamAt[r.teamId];
      if (mv && Date.now() - mv.movedAt < 10000) out[r.teamId] = mv;
    });
    return out;
  }
})();
