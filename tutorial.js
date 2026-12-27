/* "How it works" — the ❓ button. Walks through a made-up season using the
 * app's real screens: each step builds a demo copy of the league (draft run,
 * races scored…), renders the real page with it, then puts everything back.
 * Nothing here is saved anywhere. */
(function () {
  const DAY = 86400000, HOUR = 3600000;

  // Same random sequence every time, so the demo season looks the same.
  function seeded(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

  function myDemoTeam(d) { return (myTeams()[0]) || (d.teams[0] && d.teams[0].id); }

  // A copy of the league, moved to a point in a pretend season.
  function demoLeague(stage) {
    const d = JSON.parse(JSON.stringify(state));
    const now = Date.now();
    d.teams = (d.teams || []).concat(d.sittingOut || []).sort((a, b) => a.id - b.id);
    d.sittingOut = [];
    d.feed = [];
    delete d.live;
    if (!d.meta) d.meta = {};
    if (!d.season || !(d.season.rounds || []).length) return null;
    const key = d.season.key;
    d.rollcall = { season: key, openedAt: now - 30 * DAY, answers: {} };
    d.teams.forEach(t => { d.rollcall.answers[t.id] = "in"; });
    // Schedule: round 1 in 12 days before the season; otherwise 3 races done.
    const offsets = stage === "signup" || stage === "draft" ? [12] : [-15, -8, -1];
    d.season.rounds.forEach((r, i) => {
      const off = i < offsets.length ? offsets[i] : offsets[offsets.length - 1] + 7 * (i - offsets.length + 1);
      r.startsAt = now + off * DAY + (stage === "live" && i === 3 ? -6.5 * DAY : 0);
    });
    d.draftPicks = []; d.roundResults = {}; d.replacements = d.replacements || {};
    delete d.meta.draftOpenedAt; delete d.meta.draftCompletedAt;
    d.preWildcards = {};
    if (stage === "signup") return d;

    // The draft: order drawn, picks made by "best available".
    const rng = seeded(7);
    L.openDraft(d, now - 20 * DAY, rng);
    const me = myDemoTeam(d);
    let guard = 0;
    for (;;) {
      const ds = L.draftStatus(d);
      if (!ds.next || guard++ > 200) break;
      if (stage === "draft" && ds.next.teamId === me && ds.made >= 3) break;
      const id = L.autoPickRider(d, ds.next.teamId, ds.next.round);
      if (!id) break;
      L.addPick(d, ds.next.teamId, ds.next.round, id, now - 19 * DAY);
    }
    if (stage === "draft") return d;
    d.meta.draftCompletedAt = now - 19 * DAY;

    // Three races. In the last one, your Round 1 rider doesn't finish.
    const myR1 = (d.draftPicks.find(p => p.teamId === me && p.round === 1) || {}).riderId;
    const ranked = L.rankedRiders(d);
    [1, 2, 3].forEach(round => {
      const order = ranked.slice(0, 30).map(r => ({ r, k: r.rank + (rng() - 0.5) * 14 })).sort((a, b) => a.k - b.k).map(x => x.r)
        .filter(r => !(round === 3 && r.id === myR1)).slice(0, 22);
      const rows = order.map((r, i) => ({ position: i + 1, name: r.name, starts: i === 2 ? [1, 0] : i === 0 ? [0, 1] : [] }));
      L.applyResults(d, round, rows, { now: now + ([-15, -8, -1][round - 1]) * DAY + 3 * HOUR, rng });
    });
    L.recalcAll(d);
    return d;
  }

  // Render something with the demo league in place of the real one.
  function withDemo(d, fn, extra) {
    const realState = state, realLive = liveBoard, uiCopy = Object.assign({}, ui), realShow = showSheet;
    let captured = null;
    try {
      state = d;
      liveBoard = (extra && extra.live) || null;
      if (extra && extra.ui) Object.assign(ui, extra.ui);
      // Sheets (rider card, sub picker) are captured instead of opened.
      showSheet = (title, content) => { captured = { title, content }; };
      const out = fn();
      if (captured) return `<div class="tut-sheet"><div class="sheet-title">${captured.title}</div>${typeof captured.content === "function" ? captured.content() : captured.content}</div>`;
      return out;
    } catch (e) {
      console.warn("tutorial", e);
      return `<div class="card empty">Preview not available yet.</div>`;
    } finally {
      state = realState; liveBoard = realLive; showSheet = realShow;
      Object.keys(ui).forEach(k => { if (!(k in uiCopy)) delete ui[k]; });
      Object.assign(ui, uiCopy);
    }
  }

  const page = html => `<section class="page active">${html}</section>`;
  const note = (title, body) => `<div class="tut-push"><img src="icons/icon-192.png" alt=""><div><div class="tut-push-app">FANTASY SMX · now</div><b>${title}</b><div>${body}</div></div></div>`;

  // The steps. `screen` returns the preview; `spot` is highlighted in it.
  function steps() {
    const cache = {};
    const league = st => cache[st] || (cache[st] = demoLeague(st));
    const me = () => myDemoTeam(league("season"));
    return [
      { eyebrow: "Welcome", title: "Your season, start to finish",
        text: "This walks through a pretend season using the real screens. Nothing you see here is real or saved.",
        screen: () => withDemo(league("signup"), () => page(renderHome())) },
      { eyebrow: "Before the season", title: "Say you're in, invite anyone",
        text: "When a new season is coming, the app asks if you're in. Only teams that say yes are in the draft. Use <b>Share app link</b> to invite people.",
        spot: ".share-card",
        screen: () => withDemo(league("signup"), () => page(renderHome())) },
      { eyebrow: "The draft", title: "You get a buzz when it's your turn",
        text: "Jaren starts the draft. There's no timer. <b>Round 1</b> snakes, one team per rider. <b>Round 2</b> runs in reverse, and up to two teams can share a rider. Tap a rider to see their stats; only the <b>Pick</b> button picks.",
        spot: "[data-act='pick'], .pick-btn, .btn.primary",
        screen: () => withDemo(league("draft"), () => page(renderDraft())) },
      { eyebrow: "The draft", title: "Reverse Pick: points for doing badly",
        text: "Your third pick is a <b>Reverse Pick</b>. The worse that rider finishes, the more points you get, but he still has to finish the main event to score.",
        screen: () => withDemo(league("draft"), () => page(reverseExplainer().replace(/<button[^>]*data-act="revack"[^>]*>Got it<\/button>/, ""))) },
      { eyebrow: "Points", title: "How points work",
        text: "Your riders score by where they finish. The <b>League</b> tab always has the full scoring table, the rules and the schedule.",
        screen: () => withDemo(league("season"), () => page(renderLeague())) },
      { eyebrow: "Riders", title: "Tap any rider for his card",
        text: "Stats from this season and past seasons (SX, MX or SMX, one at a time), plus news. Tap the <b>bell</b> on his card to get a buzz when there's a new story about him.",
        spot: ".rbell, .seg",
        screen: () => withDemo(league("season"), () => { const r = L.rankedRiders(state)[0]; showRiderSheet(r.id); return ""; }) },
      { eyebrow: "Race day", title: "Points update live",
        text: "During the main event your points update as the race runs. The <b>wildcard</b> is a finishing position that pays bonus points, and there's a <b>holeshot</b> bonus too.",
        screen: () => { const d = league("season"); const lv = { round: 4, positions: Object.assign({}, (d.roundResults[3] || {}).positions), at: Date.now() };
          return withDemo(d, () => page(renderHome()), { live: lv }); } },
      { eyebrow: "After the race", title: "Results and standings",
        text: "Each round shows everyone's points and the full finishing order. Tap a team to see where its points came from.",
        screen: () => withDemo(league("season"), () => page(renderResults()), { ui: { round: 3 } }) },
      { eyebrow: "Rider out", title: "Missed a race? Pick a sub",
        text: "If one of your riders misses a race you get a buzz. Tap <b>Pick a sub</b>, then <b>Use</b> next to the rider you want. Once a sub has scored for you he's locked in; you can still sub for the sub.",
        spot: ".sub-alert .btn",
        screen: () => withDemo(league("season"), () => page(renderMyTeam()), { ui: { team: me(), teamView: "mine" } }) },
      { eyebrow: "Rider out", title: "Choosing the sub",
        text: "Best choices are at the top. Tap a name for his card. Only <b>Use</b> makes him your sub.",
        spot: "[data-act='sbpick']",
        screen: () => withDemo(league("season"), () => { const t = me(); const out = riderOutTodos().find(x => x.teamId === t); if (out) openStandbySheet(out.teamId, out.riderId); return ""; }) },
      { eyebrow: "Your team", title: "Name it, add a photo",
        text: "On <b>My team</b>, set a team name and a team photo that everyone sees. Use <b>All teams ▾</b> to look at anyone else's team.",
        spot: ".team-wall, .team-seg",
        screen: () => { const d = JSON.parse(JSON.stringify(league("season"))); const t = d.teams.find(x => x.id === me());
          if (t && !t.wall) { t.wall = "img/results/5.jpg"; t.wallPos = "50% 35%"; } if (t && !t.label) t.label = "Holeshot Hunters";
          return withDemo(d, () => page(renderMyTeam()), { ui: { team: me(), teamView: "mine" } }); } },
      { eyebrow: "Notifications", title: "No spoilers, unless you want them",
        text: "Notifications never give away results, so you can watch later. If you'd rather know right away, tap <b>🔔 → Notification settings → Show what happened</b>. You can also turn off any kind of alert there.",
        spot: ".notif-settings .seg", noScroll: true,
        screen: () => page(`<div class="tut-pushes"><div class="sheet-label">No spoilers (default)</div>${note("🏁 Anaheim 2 is scored", "Results are in. Tap when you're ready to see how everyone did.")}
          <div class="sheet-label">Show what happened</div>${note("🏁 Anaheim 2 is scored", "You: 24 pts (2nd) · 3rd overall. Top: Jaycee 29.")}</div>
          <div class="card">${notifSettingsHtml({ id: "demo", name: "You", prefs: { spoilers: "full" } }).replace("<details", "<details open")}</div>`) },
      { eyebrow: "Season's over", title: "In for next season?",
        text: "A couple of days after the last race, the app asks if you're in for next season. Say no and your notifications turn off until then. Your team, name and photo carry over.",
        screen: () => page(`<div class="card" style="text-align:center;padding:26px 18px"><div style="font-size:40px">🏁</div><div class="hero-title" style="font-size:30px;margin:6px 0">Next season</div><div class="row-sub wrap" style="margin-bottom:14px">Are you in?</div><div class="inline" style="justify-content:center;gap:10px"><button class="btn primary">I'm in</button><button class="btn">No thanks</button></div></div>`) },
      { eyebrow: "That's it", title: "Questions? Tap ❓ anytime",
        text: "Everything else happens on its own: results come in automatically, the wildcard is drawn for you, and you get a buzz when you need to do something.",
        screen: () => withDemo(league("season"), () => page(renderHome())) }
    ];
  }

  let tut = null;
  function openTutorial() {
    tut = { i: 0, steps: steps() };
    let host = document.getElementById("tutorial");
    if (!host) { host = document.createElement("div"); host.id = "tutorial"; host.className = "tut"; document.body.appendChild(host); }
    host.classList.add("show");
    document.body.classList.add("tut-open");
    paint();
    try { localStorage.setItem("fsmx_tut_seen", "1"); } catch (e) {}
    const hb = document.getElementById("helpBtn"); if (hb) hb.classList.remove("new");
  }
  function closeTutorial() {
    const host = document.getElementById("tutorial");
    if (host) host.classList.remove("show");
    document.body.classList.remove("tut-open");
    tut = null;
  }
  function paint() {
    const host = document.getElementById("tutorial");
    const s = tut.steps[tut.i], n = tut.steps.length;
    host.innerHTML = `
      <div class="tut-top"><span class="tut-head">How it works</span><span class="muted small">${tut.i + 1} / ${n}</span><button class="icon-btn" data-tut="close" aria-label="Close">✕</button></div>
      <div class="tut-frame"><div class="tut-screen">${s.screen()}</div></div>
      <div class="tut-card">
        <div class="eyebrow">${s.eyebrow}</div>
        <div class="tut-title">${s.title}</div>
        <div class="tut-text">${s.text}</div>
        <div class="tut-nav">
          <button class="btn" data-tut="prev" ${tut.i ? "" : "disabled"}>‹ Back</button>
          <div class="tut-dots">${tut.steps.map((_, k) => `<i class="${k === tut.i ? "on" : ""}"></i>`).join("")}</div>
          <button class="btn primary" data-tut="next">${tut.i === n - 1 ? "Done" : "Next ›"}</button>
        </div>
      </div>`;
    // Fit the 390px-wide screen into the frame, and highlight what matters.
    const frame = host.querySelector(".tut-frame"), scr = host.querySelector(".tut-screen");
    const k = Math.min(1, (frame.clientWidth - 2) / 390);
    scr.style.width = "390px";
    scr.style.zoom = k;
    frame.style.setProperty("--k", k);
    if (typeof tickCountdowns === "function") tickCountdowns();
    requestAnimationFrame(() => {
      frame.style.height = "";
      if (s.spot) {
        const el = scr.querySelector(s.spot);
        if (el) {
          el.classList.add("tut-spot");
          const top = el.getBoundingClientRect().top - scr.getBoundingClientRect().top;
          if (!s.noScroll) frame.scrollTop = Math.max(0, top - 60);
        }
      }
    });
  }
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-tut]");
    if (!b || !tut) return;
    const a = b.dataset.tut;
    if (a === "close") return closeTutorial();
    if (a === "prev" && tut.i > 0) { tut.i--; paint(); }
    if (a === "next") { if (tut.i >= tut.steps.length - 1) closeTutorial(); else { tut.i++; paint(); } }
  });
  document.addEventListener("keydown", e => { if (tut && e.key === "Escape") closeTutorial(); });
  const hb = document.getElementById("helpBtn");
  if (hb) {
    hb.addEventListener("click", openTutorial);
    try { if (!localStorage.getItem("fsmx_tut_seen")) hb.classList.add("new"); } catch (e) {}
  }
  window.openTutorial = openTutorial;
  window.closeTutorial = closeTutorial;
  window.__demoLeague = demoLeague;
})();
