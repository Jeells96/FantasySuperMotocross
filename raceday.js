// ═══ RACE DAY ═══════════════════════════════════════════════════════════════
// Replaces the Results tab on race day. Four stages, one dense "timing
// screen" look: pre (countdown + last round), practice (450 Group A Q1/Q2 +
// combined), heats/LCQ (live timing + main-event grid filling up), main
// (live fantasy leaderboard + live timing).
//
// renderRaceDay(rd) takes a plain object so it can be drawn from live data or
// from a test snapshot:
//   rd.stage      "pre" | "practice" | "heats" | "main"
//   rd.round      schedule round ({ round, name, venue, city, startsAt })
//   rd.qualAt     when qualifying starts (ms)        rd.mainAt  main event (ms)
//   rd.practice   { q1: rows, q2: rows, overall: rows, live: "q1"|"q2"|null }
//                 rows: [{ pos, num, name, best, gap }]
//   rd.session    live race: { name, lapsLeft, fastest, fastestBy, rows }
//                 rows: [{ pos, num, name, gap, last, best, move }]
//   rd.grid       main event line-up so far: [{ num, name, from }] (22 slots)
//   rd.transfers  spots that go to the main from the live race (9 heat, 4 LCQ)
//   rd.board      live fantasy rows [{ teamId, name, pts, move }]
//   rd.lastRound  scored round result object (pre-race only)

(function () {
  const STAGES = [["pre", "Pre-race"], ["practice", "Practice"], ["heats", "Heats / LCQ"], ["main", "Main"]];

  // Which fantasy teams have this rider (drafted slots, subs in play, reverse)?
  function ownersOf(name) {
    const r = (state.riders || []).find(x => x.name.toLowerCase().trim() === String(name || "").toLowerCase().trim());
    if (!r) return [];
    return (state.teams || []).filter(t => {
      const slots = L.teamSlots(state, t.id);
      const rev = L.reversePick(state, t.id);
      return slots.some(s => s.chain.includes(r.id)) || (rev && rev.riderId === r.id);
    }).map(t => t.id);
  }
  function tag(ids) {
    if (!ids.length) return "";
    const mine = ids.filter(id => myTeams().includes(id));
    const first = mine[0] || ids[0];
    const nm = L.teamName(state, first).slice(0, 3).toUpperCase();
    return `<span class="rd-own${mine.length ? " me" : ""}">${esc(nm)}${ids.length > 1 ? `+${ids.length - 1}` : ""}</span>`;
  }
  function move(m) {
    if (!m) return `<span class="rd-mv">·</span>`;
    return m > 0 ? `<span class="rd-mv up">▲${m}</span>` : `<span class="rd-mv dn">▼${-m}</span>`;
  }
  // "Dylan Ferrandis" → "D. Ferrandis" (timing-screen style, keeps rows to one line)
  function short(name) { const p = String(name || "").trim().split(/\s+/); return p.length > 1 ? `${p[0][0]}. ${p.slice(1).join(" ")}` : p[0] || ""; }
  function lapT(t) { return String(t || "").replace(/^0:/, ""); }
  function title(n) { return String(n || "").replace(/\s*\(.*?\)\s*/g, " ").trim().toUpperCase(); }
  function nameCell(name) { return `<td class="l"><div class="rd-nm"><span>${esc(short(name))}</span>${tag(ownersOf(name))}</div></td>`; }
  function hms(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = n => String(n).padStart(2, "0");
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }
  function clock(ms) { return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

  function head(rd) {
    const r = rd.round;
    const i = STAGES.findIndex(s => s[0] === rd.stage);
    const live = rd.stage === "heats" || rd.stage === "main" || (rd.stage === "practice" && rd.practice && rd.practice.live);
    return `<div class="rd-head">
      <div class="rd-top"><span class="rd-kick">${live ? `<span class="pulse-dot"></span> LIVE` : "RACE DAY"}</span><span class="rd-where">RD ${r.round} · ${esc(r.name).toUpperCase()}${L.isTripleCrown(state, r.round) ? " · 👑 TRIPLE CROWN" : ""}</span></div>
      <div class="rd-steps">${STAGES.map((s, k) => `<div class="rd-step${k < i ? " done" : k === i ? " on" : ""}"><i></i><span>${s[1]}</span></div>`).join("")}</div></div>`;
  }

  // ── Pre-race: countdown to qualifying + last round at a glance ───────────
  function pre(rd) {
    const out = [`<div class="rd-card rd-count">
      <div class="rd-label">QUALIFYING STARTS IN</div>
      <div class="rd-big" data-rd-count="${rd.qualAt}">${hms(rd.qualAt - Date.now())}</div>
      <div class="rd-sub">Qualifying ${esc(clock(rd.qualAt))} · Main event ${esc(clock(rd.mainAt))}</div>
      ${typeof weatherLine === "function" ? weatherLine(rd.round).replace('class="wx"', 'class="wx rd-wx"') : ""}</div>`];
    const rr = rd.lastRound;
    if (rr) {
      const info = L.roundInfo(state, rr.round) || { name: `Round ${rr.round}` };
      const tp = rr.teamPoints || {};
      const rows = (state.teams || []).map(t => ({ id: t.id, name: t.name, pts: Number(tp[t.id] || 0) })).sort((a, b) => b.pts - a.pts);
      const top = Object.entries(rr.positions || {}).sort((a, b) => a[1] - b[1]).slice(0, 5);
      out.push(`<div class="rd-card"><div class="rd-card-h"><span>LAST ROUND · ${esc(info.name).toUpperCase()}</span><button class="rd-link" data-act="round" data-round="${rr.round}">Full results ›</button></div>
        <table class="rd-t"><thead><tr><th>#</th><th class="l">TEAM</th><th>PTS</th><th>SEASON</th></tr></thead><tbody>
        ${rows.map((x, k) => { const st = L.standings(state).find(s => s.teamId === x.id); return `<tr class="${myTeams().includes(x.id) ? "me" : ""}"><td class="n">${k + 1}</td><td class="l">${esc(x.name)}</td><td class="b">${x.pts}</td><td class="m">${st ? st.total : ""}</td></tr>`; }).join("")}
        </tbody></table></div>`);
      out.push(`<div class="rd-card"><div class="rd-card-h"><span>450 PODIUM · ${esc(info.name).toUpperCase()}</span></div>
        <table class="rd-t"><tbody>${top.map(([id, p]) => `<tr><td class="n">P${p}</td>${nameCell(L.riderName(state, id))}</tr>`).join("")}</tbody></table></div>`);
    }
    return out.join("");
  }

  // ── Practice: 450 Group A Q1 / Q2 / combined ─────────────────────────────
  function practice(rd) {
    const p = rd.practice || {};
    const tab = ui.rdPractice || (p.overall && p.overall.length ? "overall" : p.q2 && p.q2.length ? "q2" : "q1");
    const rows = p[tab] || [];
    const tabs = [["q1", "A · Q1"], ["q2", "A · Q2"], ["overall", "Combined"]];
    return `<div class="rd-card flush">
      <div class="rd-seg">${tabs.map(([k, n]) => `<button class="${k === tab ? "on" : ""}" data-act="rdpractice" data-v="${k}" ${p[k] && p[k].length ? "" : "disabled"}>${n}${p.live === k ? ` <span class="pulse-dot"></span>` : ""}</button>`).join("")}</div>
      <table class="rd-t"><thead><tr><th>POS</th><th>#</th><th class="l">RIDER</th><th>BEST</th><th>GAP</th></tr></thead><tbody>
      ${rows.map(r => `<tr class="${ownersOf(r.name).some(id => myTeams().includes(id)) ? "me" : ""}"><td class="n">${r.pos}</td><td class="m">${esc(r.num)}</td>${nameCell(r.name)}<td class="t">${esc(lapT(r.best))}</td><td class="t m">${r.pos === 1 ? "—" : esc(r.gap)}</td></tr>`).join("")}
      </tbody></table></div>
      <div class="rd-card rd-next"><span class="rd-label">HEATS START IN</span><b data-rd-count="${rd.heatsAt}">${hms(rd.heatsAt - Date.now())}</b></div>`;
  }

  // ── Live timing table (heats, LCQ, main) ─────────────────────────────────
  function timing(s, cut) {
    return `<div class="rd-card flush">
      <div class="rd-card-h pad"><span><span class="pulse-dot"></span> ${esc(title(s.name))}</span><span class="rd-laps">${s.lapsLeft != null ? `${s.lapsLeft} ${s.lapsLeft === 1 ? "LAP" : "LAPS"} LEFT` : ""}</span></div>
      <table class="rd-t"><thead><tr><th>POS</th><th></th><th>#</th><th class="l">RIDER</th><th>GAP</th><th>LAST</th></tr></thead><tbody>
      ${s.rows.map(r => `<tr class="${ownersOf(r.name).some(id => myTeams().includes(id)) ? "me" : ""}${cut && r.pos === cut ? " cut" : ""}"><td class="n">${r.pos}</td><td>${move(r.move)}</td><td class="m">${esc(r.num)}</td>${nameCell(r.name)}<td class="t">${r.pos === 1 ? "LEAD" : "+" + esc(r.gap)}</td><td class="t m${r.last === s.fastest ? " fl" : ""}">${esc(lapT(r.last))}</td></tr>`).join("")}
      </tbody></table>
      <div class="rd-foot">${cut ? `Top ${cut} go to the main · ` : ""}Fast lap ${esc(lapT(s.fastest))} · ${esc(short(s.fastestBy))}</div></div>`;
  }

  function heats(rd) {
    const g = rd.grid || [];
    const slots = Array.from({ length: 22 }, (_, i) => g[i] || null);
    return timing(rd.session, rd.transfers) + `<div class="rd-card flush">
      <div class="rd-card-h pad"><span>MAIN EVENT LINE-UP</span><span class="rd-laps">${g.length}/22</span></div>
      <div class="rd-grid">${slots.map((x, i) => x ? `<div class="rd-slot${ownersOf(x.name).some(id => myTeams().includes(id)) ? " me" : ""}"><span class="n">${i + 1}</span><span class="l">${esc(x.name.split(" ").slice(-1)[0])}</span>${tag(ownersOf(x.name))}<span class="m">${esc(x.from)}</span></div>` : `<div class="rd-slot open"><span class="n">${i + 1}</span><span class="l">—</span></div>`).join("")}</div></div>`;
  }

  function main(rd) {
    const b = rd.board || [];
    return `<div class="rd-card flush">
      <div class="rd-card-h pad"><span>LIVE LEADERBOARD</span><span class="rd-laps">IF IT ENDED NOW</span></div>
      <table class="rd-t"><thead><tr><th>POS</th><th></th><th class="l">TEAM</th><th>TONIGHT</th><th>SEASON</th></tr></thead><tbody>
      ${b.map((r, k) => `<tr class="${myTeams().includes(r.teamId) ? "me" : ""}"><td class="n">${k + 1}</td><td>${move(r.move)}</td><td class="l">${esc(r.name)}</td><td class="b">${r.pts}</td><td class="m">${r.season}</td></tr>`).join("")}
      </tbody></table></div>` + timing(rd.session, 0);
  }

  window.renderRaceDay = function (rd) {
    const body = rd.stage === "pre" ? pre(rd) : rd.stage === "practice" ? practice(rd) : rd.stage === "heats" ? heats(rd) : main(rd);
    return `<div class="rd">${head(rd)}${body}</div>`;
  };
  window.raceDayTick = function () {
    document.querySelectorAll("[data-rd-count]").forEach(el => { el.textContent = hms(Number(el.dataset.rdCount) - Date.now()); });
  };
})();
