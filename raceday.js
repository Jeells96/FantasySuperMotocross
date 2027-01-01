// ═══ RACE DAY ═══════════════════════════════════════════════════════════════
// Replaces the Results tab on race day. Four stages, one dense "timing
// screen" look, lists paired side by side (stacked at big text sizes):
//   pre       countdown · last round's fantasy results | its top 10 riders
//   practice  latest 450 Group A session | combined (or Q1)
//   heats     live heat/LCQ | main event line-up filling up
//   main      live fantasy leaderboard (+ wildcard, fast lap) | running order
// Nothing is ever cut off: names wrap instead of "…".
//
// renderRaceDay(rd) takes a plain snapshot so it can be drawn from live data
// or from a test:
//   rd.stage      "pre" | "practice" | "heats" | "main"
//   rd.round      schedule round ({ round, name, startsAt, ... })
//   rd.qualAt / rd.mainAt / rd.heatsAt   times (ms)
//   rd.practice   { q1, q2, overall: [{ pos, num, name, best, gap }], live: "q1"|"q2"|null }
//   rd.session    live race { name, lapsLeft, fastest, fastestBy, rows: [{ pos, num, name, gap, last, move }] }
//   rd.grid       main event line-up so far [{ num, name, from }]
//   rd.transfers  spots that go to the main from the live race (9 heat, 4 LCQ)
//   rd.board      live fantasy rows [{ teamId, name, pts, season, move }]
//   rd.lastRound  scored round result (pre-race)

(function () {
  const STAGES = [["pre", "Pre-race"], ["practice", "Practice"], ["heats", "Heats / LCQ"], ["main", "Main"]];

  // Every fantasy team that has this rider, and whether he's their Reverse Pick.
  function ownersOf(name) {
    const r = (state.riders || []).find(x => x.name.toLowerCase().trim() === String(name || "").toLowerCase().trim());
    if (!r) return [];
    const out = [];
    (state.teams || []).forEach(t => {
      const rev = L.reversePick(state, t.id);
      if (rev && rev.riderId === r.id) out.push({ id: t.id, rev: true });
      else if (L.teamSlots(state, t.id).some(s => s.chain.includes(r.id))) out.push({ id: t.id, rev: false });
    });
    return out;
  }
  const mineIn = own => own.some(o => myTeams().includes(o.id));
  function owners(own) {
    if (!own.length) return "";
    return `<div class="rd-who fit">${own.map(o => `<span class="${myTeams().includes(o.id) ? "me" : ""}">${esc(L.teamName(state, o.id))}${o.rev ? "💣" : ""}</span>`).join(" ")}</div>`;
  }
  function rider(name, opts) {
    const own = ownersOf(name);
    return `<td class="l"><div class="rd-nm fit">${opts && opts.num ? `<i>${esc(opts.num)}</i> ` : ""}${esc(short(name))}</div>${owners(own)}</td>`;
  }
  function move(m) {
    if (!m) return `<td class="mv"></td>`;
    return `<td class="mv ${m > 0 ? "up" : "dn"}">${m > 0 ? "▲" : "▼"}${Math.abs(m)}</td>`;
  }
  // "Dylan Ferrandis" → "D. Ferrandis"
  function short(name) { const p = String(name || "").trim().split(/\s+/); return p.length > 1 ? `${p[0][0]}. ${p.slice(1).join(" ")}` : p[0] || ""; }
  function lapT(t) { return String(t || "").replace(/^0:/, ""); }
  function title(n) { return String(n || "").replace(/\s*\(.*?\)\s*/g, " ").trim().toUpperCase(); }
  function hms(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = n => String(n).padStart(2, "0");
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }
  function clock(ms) { return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  const pair = (a, b) => `<div class="rd-pair"><div class="rd-col">${a}</div><div class="rd-col">${b}</div></div>`;
  const card = (h, body, foot, right) => `<div class="rd-card flush"><div class="rd-card-h pad"><span class="fit">${h}</span>${right ? `<span class="rd-laps">${right}</span>` : ""}</div>${body}${foot ? `<div class="rd-foot">${foot}</div>` : ""}</div>`;

  function head(rd) {
    const r = rd.round;
    const i = STAGES.findIndex(s => s[0] === rd.stage);
    const live = rd.stage === "heats" || rd.stage === "main" || (rd.stage === "practice" && rd.practice && rd.practice.live);
    return `<div class="rd-head">
      <div class="rd-top"><span class="rd-kick">${live ? `<span class="pulse-dot"></span> LIVE` : "RACE DAY"}</span><span class="rd-where">RD ${r.round} · ${esc(r.name).toUpperCase()}${L.isTripleCrown(state, r.round) ? " · 👑" : ""}</span></div>
      <div class="rd-steps">${STAGES.map((s, k) => `<div class="rd-step${k < i ? " done" : k === i ? " on" : ""}"><i></i><span>${s[1]}</span></div>`).join("")}</div></div>`;
  }

  // ── Pre-race ─────────────────────────────────────────────────────────────
  function pre(rd) {
    const out = [`<div class="rd-card rd-count">
      <div class="rd-label">QUALIFYING STARTS IN</div>
      <div class="rd-big" data-rd-count="${rd.qualAt}">${hms(rd.qualAt - Date.now())}</div>
      <div class="rd-sub">Qualifying ${esc(clock(rd.qualAt))} · Main ${esc(clock(rd.mainAt))}</div>
      ${typeof weatherLine === "function" ? weatherLine(rd.round).replace('class="wx"', 'class="wx rd-wx"') : ""}</div>`];
    const rr = rd.lastRound;
    if (rr) {
      const info = L.roundInfo(state, rr.round) || { name: `Round ${rr.round}` };
      const tp = rr.teamPoints || {};
      const std = L.standings(state);
      const teams = (state.teams || []).map(t => ({ id: t.id, name: t.name, pts: Number(tp[t.id] || 0), season: (std.find(s => s.teamId === t.id) || {}).total })).sort((a, b) => b.pts - a.pts);
      const top = Object.entries(rr.positions || {}).sort((a, b) => a[1] - b[1]).slice(0, 10);
      out.push(pair(
        card(`${esc(info.name).toUpperCase()} · TEAMS`, `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="ss">SEASON</th><th class="b">PTS</th></tr></thead><tbody>${teams.map((x, k) => `<tr class="${myTeams().includes(x.id) ? "me" : ""}"><td class="n">${k + 1}</td><td class="l"><div class="rd-nm fit">${esc(x.name)}</div></td><td class="ss">${x.season != null ? x.season : ""}</td><td class="b">${x.pts}</td></tr>`).join("")}</tbody></table>`,
          `<button class="rd-link" data-act="round" data-round="${rr.round}">Full results ›</button>`),
        card("450 TOP 10", `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th></tr></thead><tbody>${top.map(([id, p]) => { const nm = L.riderName(state, id); return `<tr class="${mineIn(ownersOf(nm)) ? "me" : ""}"><td class="n">${p}</td>${rider(nm)}</tr>`; }).join("")}</tbody></table>`)
      ));
    }
    return out.join("");
  }

  // ── Practice: latest session | combined (or Q1) ──────────────────────────
  function practice(rd) {
    const p = rd.practice || {};
    const NAMES = { q1: "A · QUALI 1", q2: "A · QUALI 2", overall: "COMBINED" };
    const left = p.live || (p.q2 && p.q2.length ? "q2" : "q1");
    const right = p.overall && p.overall.length ? "overall" : left === "q2" ? "q1" : null;
    const list = k => `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="t">BEST</th></tr></thead><tbody>${(p[k] || []).map(r => `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}"><td class="n">${r.pos}</td>${rider(r.name)}<td class="t">${esc(lapT(r.best))}</td></tr>`).join("") || `<tr><td class="l m">No times yet</td></tr>`}</tbody></table>`;
    const l = card(`${p.live === left ? `<span class="pulse-dot"></span> ` : ""}${NAMES[left]}`, list(left));
    const r = right ? card(NAMES[right], list(right)) : card(NAMES.overall, `<div class="rd-empty">After Quali 2</div>`);
    return pair(l, r) + `<div class="rd-card rd-next"><span class="rd-label">HEATS START IN</span><b data-rd-count="${rd.heatsAt}">${hms(rd.heatsAt - Date.now())}</b></div>`;
  }

  // ── Live race (narrow column) ────────────────────────────────────────────
  function race(s, cut) {
    const rows = s.rows.map(r => `<tr class="${mineIn(ownersOf(r.name)) ? "me" : ""}${cut && r.pos === cut ? " cut" : ""}"><td class="n">${r.pos}</td>${move(r.move)}${rider(r.name)}<td class="t">${r.pos === 1 ? `<span class="rd-lead">LEAD</span>` : "+" + esc(r.gap)}</td></tr>`).join("");
    return card(`<span class="pulse-dot"></span> ${esc(title(s.name))}`, `<table class="rd-t"><thead><tr><th class="n"></th><th class="mv"></th><th class="l"></th><th class="t">GAP</th></tr></thead><tbody>${rows}</tbody></table>`,
      `${cut ? `Top ${cut} to the main<br>` : ""}Fast lap ${esc(lapT(s.fastest))}<br>${esc(short(s.fastestBy))}`,
      s.lapsLeft != null ? `${s.lapsLeft} TO GO` : "");
  }

  function heats(rd) {
    const g = rd.grid || [];
    const slots = Array.from({ length: 22 }, (_, i) => g[i] || null);
    const lineup = `<table class="rd-t"><thead><tr><th class="n"></th><th class="l"></th><th class="sm">FROM</th></tr></thead><tbody>${slots.map((x, i) => x
      ? `<tr class="${mineIn(ownersOf(x.name)) ? "me" : ""}"><td class="n">${i + 1}</td>${rider(x.name)}<td class="m sm">${esc(x.from)}</td></tr>`
      : `<tr class="open"><td class="n">${i + 1}</td><td class="l m">—</td><td></td></tr>`).join("")}</tbody></table>`;
    return pair(race(rd.session, rd.transfers), card("MAIN LINE-UP", lineup, "", `${g.length}/22`));
  }

  function main(rd) {
    const b = rd.board || [];
    const board = card("LEADERBOARD", `<table class="rd-t"><thead><tr><th class="n"></th><th class="mv"></th><th class="l"></th><th class="ss">SEASON</th><th class="b">PTS</th></tr></thead><tbody>${b.map((r, k) => `<tr class="${myTeams().includes(r.teamId) ? "me" : ""}"><td class="n">${k + 1}</td>${move(r.move)}<td class="l"><div class="rd-nm fit">${esc(r.name)}</div></td><td class="ss">${r.season}</td><td class="b">${r.pts}</td></tr>`).join("")}</tbody></table>`, "", "IF IT ENDED NOW");
    const wc = L.announcedWildcard(state, rd.round.round);
    const wcRow = wc && rd.session.rows.find(r => r.pos === wc);
    const info = `<div class="rd-card rd-facts">
      ${wc ? `<div><span class="rd-label">WILDCARD P${wc}</span><b>${wcRow ? esc(short(wcRow.name)) : "—"}</b>${wcRow ? owners(ownersOf(wcRow.name)) : ""}</div>` : ""}
      <div><span class="rd-label">FAST LAP</span><b>${esc(lapT(rd.session.fastest))}</b><div class="rd-who"><span>${esc(short(rd.session.fastestBy))}</span></div></div></div>`;
    return pair(board + info, race(rd.session, 0));
  }

  window.renderRaceDay = function (rd) {
    const body = rd.stage === "pre" ? pre(rd) : rd.stage === "practice" ? practice(rd) : rd.stage === "heats" ? heats(rd) : main(rd);
    return `<div class="rd">${head(rd)}${body}</div>`;
  };
  // One line each: shrink a name/owner line only as far as it needs to fit.
  window.raceDayFit = function (root) {
    (root || document).querySelectorAll(".rd .fit").forEach(el => {
      el.style.fontSize = ""; el.classList.remove("wrap");
      let fs = parseFloat(getComputedStyle(el).fontSize);
      while (el.scrollWidth > el.clientWidth + 0.5 && fs > 5.5) { fs -= 0.5; el.style.fontSize = fs + "px"; }
      if (el.scrollWidth > el.clientWidth + 0.5) el.classList.add("wrap");   // still too long: wrap, never cut
    });
  };
  window.raceDayTick = function () {
    document.querySelectorAll("[data-rd-count]").forEach(el => { el.textContent = hms(Number(el.dataset.rdCount) - Date.now()); });
  };
})();
