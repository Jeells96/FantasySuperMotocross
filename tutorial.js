/* "How it works" — the ❓ button. Walks through a pretend season in a fake
 * 10-team league, using the app's real screens: each step builds the fake
 * league at a point in the season (draft order drawn, your pick, races
 * scored…), renders the real page with it, then puts everything back.
 * Nothing here is saved anywhere. */
(function () {
  const DAY = 86400000, HOUR = 3600000;
  const ME = 101;
  const FAKE = [
    [101, "You"], [102, "Alex", "Whoop Dreams", "img/team/3.jpg", "50% 40%"], [103, "Sam"], [104, "Jordan", "Berm Burners"],
    [105, "Riley", "Holeshot Hunters", "img/results/2.jpg", "50% 30%"], [106, "Casey"], [107, "Morgan", "Send It"], [108, "Taylor"],
    [109, "Jamie"], [110, "Drew"]
  ];
  // Draft order: you pick 4th in Round 1 (so 7th in Round 2).
  const ORDER = [105, 102, 108, 101, 103, 110, 104, 107, 106, 109];

  function seeded(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

  // ─── The fake league at a point in the season ─────────────────────────────
  // stage: signup | draft-watch | draft-mine | draft-r2 | draft-r3 | season
  function demoLeague(stage) {
    if (!state.season || !(state.season.rounds || []).length || !(state.riders || []).length) return null;
    const now = Date.now();
    const d = JSON.parse(JSON.stringify(state));
    d.teams = FAKE.map(([id, name, label, wall, pos]) => Object.assign({ id, name }, label ? { label } : {}, wall ? { wall, wallPos: pos } : {}));
    d.sittingOut = [];
    d.accounts = { demo: { id: "demo", name: "You", teamId: ME, prefs: {} } };
    d.feed = []; d.draftPicks = []; d.roundResults = {}; d.replacements = []; d.preWildcards = {};
    d.autoResults = {};
    delete d.live;
    d.meta = Object.assign({}, d.meta);
    delete d.meta.draftOpenedAt; delete d.meta.draftCompletedAt; delete d.meta.draftOrderDrawnAt;
    d.season = Object.assign({}, d.season, { key: "demo-" + d.season.key });
    d.rollcall = { season: d.season.key, openedAt: now - 30 * DAY, answers: {} };
    d.teams.forEach(t => { d.rollcall.answers[t.id] = "in"; });
    const pre = stage === "signup" || stage.startsWith("draft");
    const offsets = pre ? [12] : [-15, -8, -1];
    d.season.rounds = d.season.rounds.map((r, i) => {
      const off = i < offsets.length ? offsets[i] : offsets[offsets.length - 1] + 7 * (i - offsets.length + 1);
      return Object.assign({}, r, { startsAt: now + off * DAY });
    });
    const feed = (text, ago) => d.feed.push({ id: "f" + d.feed.length, icon: "", text, at: now - ago });
    if (stage === "signup") {
      // A few people still haven't answered.
      [106, 109, 110].forEach(id => delete d.rollcall.answers[id]);
      return d;
    }

    // The draft, made "best available" until the step's moment.
    d.draftOrder = ORDER.slice();
    d.meta.draftOpenedAt = d.meta.draftOrderDrawnAt = now - (pre ? 3 * HOUR : 20 * DAY);
    const stopAt = { "draft-watch": [1, 2], "draft-mine": [1, ME], "draft-r2": [2, ME], "draft-r3": [3, ME] }[stage];
    const rng = seeded(11);
    for (let guard = 0; guard < 200; guard++) {
      const ds = L.draftStatus(d);
      if (!ds.next) break;
      if (stopAt && ds.next.round === stopAt[0] && (stopAt[1] === ME ? ds.next.teamId === ME : ds.made >= stopAt[1])) break;
      // A little variety, so it's not purely in ranking order.
      const ranked = L.rankedRiders(d);
      const list = ds.next.round === 3 ? ranked.slice().reverse() : ranked;
      const ok = list.filter(r => !L.validatePick(d, ds.next.teamId, ds.next.round, r.id)).slice(0, ds.next.round === 1 ? 2 : 4);
      const pick = ok[Math.floor(rng() * ok.length)];
      if (!pick) break;
      L.addPick(d, ds.next.teamId, ds.next.round, pick.id, now - (pre ? 2 * HOUR : 19 * DAY));
      feed(`${L.teamName(d, ds.next.teamId)} took ${L.riderName(d, pick.id)} (${L.pickLabel(ds.next)}).`, (pre ? 2 * HOUR : 19 * DAY) - ds.made * 600000);
    }
    if (pre) return d;
    d.meta.draftCompletedAt = now - 19 * DAY;

    // Three races. In the last one your Round 1 rider misses the main.
    const myR1 = (d.draftPicks.find(p => p.teamId === ME && p.round === 1) || {}).riderId;
    const ranked = L.rankedRiders(d);
    [1, 2, 3].forEach(round => {
      const order = ranked.slice(0, 32).map(r => ({ r, k: r.rank + (rng() - 0.5) * 12 })).sort((a, b) => a.k - b.k).map(x => x.r)
        .filter(r => !(round === 3 && r.id === myR1)).slice(0, 22);
      const rows = order.map((r, i) => ({ position: i + 1, name: r.name, starts: i === 2 ? [1, 0] : i === 0 ? [0, 1] : [] }));
      L.applyResults(d, round, rows, { now: now + [-15, -8, -1][round - 1] * DAY + 3 * HOUR, rng });
      feed(`${L.roundName(d, round)} is scored.`, -[-15, -8, -1][round - 1] * DAY - 3 * HOUR);
    });
    L.recalcAll(d);
    return d;
  }

  // Render with the fake league in place of the real one (and "You" signed in).
  function withDemo(d, fn, extra) {
    if (!d) return `<div class="card empty">The tour shows up once the season's schedule is set.</div>`;
    const keep = { state, liveBoard, showSheet, myAccount, accountsMap };
    const uiCopy = Object.assign({}, ui);
    let captured = null;
    try {
      state = d;
      liveBoard = (extra && extra.live) || null;
      myAccount = () => d.accounts.demo;
      accountsMap = () => d.accounts;
      if (extra && extra.ui) Object.assign(ui, extra.ui);
      showSheet = (title, content) => { captured = { title, content }; };
      const out = fn();
      if (captured) return `<div class="tut-sheet"><div class="sheet-title">${captured.title}</div>${typeof captured.content === "function" ? captured.content() : captured.content}</div>`;
      return out;
    } catch (e) {
      console.warn("tutorial", e);
      return `<div class="card empty">Preview not available.</div>`;
    } finally {
      ({ state, liveBoard, showSheet, myAccount, accountsMap } = keep);
      Object.keys(ui).forEach(k => { if (!(k in uiCopy)) delete ui[k]; });
      Object.assign(ui, uiCopy);
    }
  }

  const page = html => `<section class="page active">${html}</section>`;
  const openDetails = html => html.replace(/<details class="admin" data-key="fin-/g, '<details open class="admin" data-key="fin-');
  const note = (title, body) => `<div class="tut-push"><img src="icons/icon-192.png" alt=""><div><div class="tut-push-app">FANTASY SMX · now</div><b>${title}</b><div>${body}</div></div></div>`;
  const confirmBox = msg => `<div class="tut-dialog"><div class="dialog-card"><h4>Are you sure?</h4><p>${msg}</p><div class="inline" style="justify-content:flex-end;gap:8px"><button class="btn">Cancel</button><button class="btn primary">OK</button></div></div></div>`;
  // Highlight the first element whose text matches.
  const rowWith = (sel, re) => scr => [...scr.querySelectorAll(sel)].find(el => re.test(el.textContent));

  function steps() {
    const cache = {};
    const lg = st => (st in cache ? cache[st] : (cache[st] = demoLeague(st)));
    const other = 105; // Riley: has a team name and photo
    return [
      { eyebrow: "Welcome", title: "A pretend season",
        text: "This is a made-up league with 10 teams. You're <b>You</b>. Every screen is the real app, so this is exactly what you'll see. Nothing here is saved.",
        screen: () => withDemo(lg("signup"), () => page(renderHome())) },

      { eyebrow: "Before the season", title: "Say you're in",
        text: "Before each season the app asks <b>Are you in?</b> Only teams that say yes are in the draft. <b>Who's in</b> at the bottom of Home shows who's still deciding.",
        spot: "details[data-key='whosin']",
        screen: () => withDemo(lg("signup"), () => page(renderHome().replace('<details class="admin" data-key="whosin">', '<details open class="admin" data-key="whosin">'))) },

      { eyebrow: "Before the season", title: "Invite anyone",
        text: "Tap <b>Share app link</b> to text the app to anyone who wants to play. It's there until the draft starts.",
        spot: ".share-card",
        screen: () => withDemo(lg("signup"), () => page(renderHome())) },

      { eyebrow: "The draft · 1 of 7", title: "The order is drawn",
        text: "Jaren starts the draft and the order is drawn at random. The strip at the top shows who's up and who's next. <b>There's no timer.</b>",
        spot: "#orderStrip",
        screen: () => withDemo(lg("draft-watch"), () => page(renderDraft()), { ui: { draftView: "riders" } }) },

      { eyebrow: "The draft · 2 of 7", title: "Your turn",
        text: "You get a notification when you're up. Riders are listed best first. Tap a <b>name</b> to see his stats; tap <b>Pick</b> to take him.",
        spot: "[data-act='pick']",
        screen: () => withDemo(lg("draft-mine"), () => page(renderDraft()), { ui: { draftView: "riders" } }) },

      { eyebrow: "The draft · 3 of 7", title: "Confirm your pick",
        text: "The app double-checks before it locks in. Tap <b>OK</b> and it's the next person's turn.",
        screen: () => withDemo(lg("draft-mine"), () => { const r = L.rankedRiders(state).find(x => !L.validatePick(state, ME, 1, x.id));
          return page(renderDraft()) + confirmBox(`${esc(r ? r.name : "Your rider")} → You.`); }, { ui: { draftView: "riders" } }) },

      { eyebrow: "The draft · 4 of 7", title: "The draft board",
        text: "Tap <b>Board</b> to see every pick so far, round by round.",
        spot: ".seg",
        screen: () => withDemo(lg("draft-r2"), () => page(renderDraft()), { ui: { draftView: "board" } }) },

      { eyebrow: "The draft · 5 of 7", title: "Round 2 goes backwards",
        text: "Round 2 runs in reverse order. Round 1 riders are off limits, but <b>two teams can pick the same Round 2 rider</b>. \"R2 Sam\" under a name means Sam has him and you can still take him too.",
        spot: rowWith(".row", /R2 /),
        screen: () => withDemo(lg("draft-r2"), () => page(renderDraft()), { ui: { draftView: "riders" } }) },

      { eyebrow: "The draft · 6 of 7", title: "Round 3: the Reverse Pick",
        text: "Your last pick is a <b>Reverse Pick</b>: the worse he finishes, the more points you get. He still has to make the main event. You can pick any drafted rider, even one of yours.",
        screen: () => withDemo(lg("draft-r3"), () => page(renderDraft()), { ui: { draftView: "riders" } }) },

      { eyebrow: "The draft · 7 of 7", title: "Draft done",
        text: "When every pick is in, the Draft tab goes away until next season. Your riders are on <b>My team</b>.",
        screen: () => withDemo(lg("season"), () => page(renderDraft())) },

      { eyebrow: "The season", title: "Home: how you're doing",
        text: "After each race, Home shows your points, where you finished that race and where you are for the season.",
        spot: ".tiles",
        screen: () => withDemo(lg("season"), () => page(renderHome())) },

      { eyebrow: "The season", title: "The leaderboard",
        text: "Season standings, with each team's riders and how many points they got last race. Arrows show who moved up or down. <b>Tap any team</b> to see it.",
        spot: ".board",
        screen: () => withDemo(lg("season"), () => page(standingsCard())) },

      { eyebrow: "The season", title: "Someone else's team",
        text: "Tapping a team shows its riders, its points each round, and its team name and photo.",
        screen: () => withDemo(lg("season"), () => { showTeamSheet(other); return ""; }) },

      { eyebrow: "Results", title: "Every round's results",
        text: "The <b>Results</b> tab has each round: the wildcard, the holeshot, and every team's points. Swipe the strip at the top to pick a round.",
        spot: ".board",
        screen: () => withDemo(lg("season"), () => page(renderResults()), { ui: { round: 3 } }) },

      { eyebrow: "Results", title: "The full finishing order",
        text: "Below that is the whole main event, with who owns each rider. <b>WC</b> marks the wildcard spot, <b>HS</b> the holeshot.",
        spot: "details[open]",
        screen: () => withDemo(lg("season"), () => page(openDetails(renderResults())), { ui: { round: 3 } }) },

      { eyebrow: "Results", title: "Where the points came from",
        text: "Tap a team on Results to see what each of its riders scored.",
        screen: () => withDemo(lg("season"), () => { showBreakdown(2, ME); return ""; }) },

      { eyebrow: "Race day", title: "Points update live",
        text: "During the main event, Home shows live points as the race runs. The <b>wildcard</b> is a random finishing spot worth bonus points; it's announced before the race. At a <b>Triple Crown</b>, live points follow the overall across all three races.",
        screen: () => { const d = lg("season"); const lv = { round: 4, positions: Object.assign({}, (d.roundResults[3] || {}).positions), at: Date.now() };
          return withDemo(d, () => page(renderHome()), { live: lv }); } },

      { eyebrow: "Rider out", title: "Missed a race? Pick a sub",
        text: "If one of your riders misses the main event, you get a notification and this shows up on Home. Tap <b>Pick a sub</b>.",
        spot: ".sub-alert",
        screen: () => withDemo(lg("season"), () => page(renderHome())) },

      { eyebrow: "Rider out", title: "Choosing the sub",
        text: "The best choices are at the top. Tap a name for his card. <b>Use</b> makes him your sub, and <b>that's final</b>: he's locked in as that rider's sub.",
        spot: "[data-act='sbpick']",
        screen: () => withDemo(lg("season"), () => { const out = riderOutTodos()[0]; if (out) openStandbySheet(out.teamId, out.riderId); return ""; }) },

      { eyebrow: "My team", title: "Your riders",
        text: "<b>My team</b> shows your riders, their last finish and your points every round.",
        screen: () => withDemo(lg("season"), () => page(renderMyTeam()), { ui: { team: ME, teamView: "mine" } }) },

      { eyebrow: "My team", title: "Name it, add a photo",
        text: "Give your team a name and a photo. Everyone sees them, on your team page and in the standings.",
        spot: rowWith(".card", /^Customize/),
        screen: () => withDemo(lg("season"), () => page(renderMyTeam()), { ui: { team: ME, teamView: "mine" } }) },

      { eyebrow: "Other teams", title: "Look at anyone's team",
        text: "Tap <b>All teams ▾</b> on My team and choose a team. You can look but not change anything.",
        spot: ".team-seg",
        screen: () => withDemo(lg("season"), () => page(renderMyTeam()), { ui: { team: other, teamView: "all" } }) },

      { eyebrow: "Riders", title: "Rider cards",
        text: "Tap any rider's name, anywhere, for his card: this season, past seasons, and news about him. Tap the <b>bell</b> to get a notification when there's a new story.",
        spot: ".rbell",
        screen: () => withDemo(lg("season"), () => { const r = L.rankedRiders(state)[0]; showRiderSheet(r.id); return ""; }) },

      { eyebrow: "Points", title: "How points work",
        text: "The <b>League</b> tab has the scoring table, the rules and the schedule anytime you need them.",
        screen: () => withDemo(lg("season"), () => page(renderLeague())) },

      { eyebrow: "Notifications", title: "Notifications tell you what happened",
        text: "Notifications say how you did. If you'd rather watch the race later without spoilers, tap <b>🔔 → Notification settings → No spoilers</b>. You can turn off any kind of alert there too.",
        spot: ".notif-settings .seg", noScroll: true,
        screen: () => page(`<div class="tut-pushes"><div class="sheet-label">Normal</div>${note("🏁 Anaheim 2 is scored", "You: 24 pts (2nd) · 3rd overall. Top: Riley 29.")}
          <div class="sheet-label">With No spoilers on</div>${note("🏁 Anaheim 2 is scored", "Results are in. Tap when you're ready to see how everyone did.")}</div>
          <div class="card">${notifSettingsHtml({ id: "demo", name: "You", prefs: {} }).replace("<details", "<details open")}</div>`) },

      { eyebrow: "Season's over", title: "In for next season?",
        text: "After the last race, the app asks if you're in for next season. Your team, name and photo carry over.",
        screen: () => page(`<div class="card" style="text-align:center;padding:26px 18px"><div style="font-size:40px">🏁</div><div class="hero-title" style="font-size:30px;margin:6px 0">Next season</div><div class="row-sub wrap" style="margin-bottom:14px">Are you in?</div><div class="inline" style="justify-content:center;gap:10px"><button class="btn primary">I'm in</button><button class="btn">No thanks</button></div></div>`) },

      { eyebrow: "That's it", title: "Tap ❓ anytime",
        text: "Results come in on their own and the wildcard is drawn for you. You'll get a notification whenever you need to do something.",
        screen: () => withDemo(lg("season"), () => page(renderHome())) }
    ];
  }

  // ─── Menu, pause (✕ keeps your spot) and exit ─────────────────────────────
  const POS_KEY = "fsmx_tut_pos";
  const TOPIC_NAMES = { "The season": "Standings & other teams", "Rider out": "Subs (rider out)", "Riders": "Rider cards", "Points": "How points work", "Other teams": "Looking at other teams" };
  const topicOf = st => st.eyebrow.replace(/ · .*$/, "");
  let tut = null;
  const savedPos = () => { try { const v = localStorage.getItem(POS_KEY); return v == null ? -1 : Number(v); } catch (e) { return -1; } };
  const savePos = i => { try { i < 0 ? localStorage.removeItem(POS_KEY) : localStorage.setItem(POS_KEY, String(i)); } catch (e) {} };
  function host() {
    let h = document.getElementById("tutorial");
    if (!h) { h = document.createElement("div"); h.id = "tutorial"; h.className = "tut"; document.body.appendChild(h); }
    return h;
  }
  function show() { host().classList.add("show"); document.body.classList.add("tut-open"); pill(); }
  function hide() { host().classList.remove("show"); document.body.classList.remove("tut-open"); }
  function ensureSteps() { if (!tut) tut = { i: 0, steps: steps(), mode: "menu" }; }

  // ❓: the menu (continue / full tour / a topic).
  function openTutorial() { ensureSteps(); tut.mode = "menu"; show(); paint(); }
  function goStep(i) { ensureSteps(); tut.mode = "step"; tut.i = Math.max(0, Math.min(tut.steps.length - 1, i)); savePos(tut.i); show(); paint(); }
  // ✕: hide, keep the spot, show "Back to tutorial".
  function pauseTutorial() {
    if (tut && tut.mode === "step") savePos(tut.i);
    hide(); tut = null; pill();
    if (savedPos() >= 0 && typeof showToast === "function") showToast("Tutorial paused. Tap Back to tutorial anytime.", "success");
  }
  // Exit: done with it.
  function exitTutorial() { savePos(-1); hide(); tut = null; pill(); }

  function pill() {
    let p = document.getElementById("tutPill");
    const i = savedPos(), open = document.body.classList.contains("tut-open");
    if (i < 0 || open) { if (p) p.remove(); return; }
    if (!p) { p = document.createElement("div"); p.id = "tutPill"; p.className = "tut-pill"; document.body.appendChild(p); }
    p.innerHTML = `<button class="tut-pill-go" data-tut="resume">↩ Back to tutorial</button><button class="tut-pill-x" data-tut="exit" aria-label="Exit tutorial">✕</button>`;
  }

  function paintMenu() {
    const h = host(), list = tut.steps, i = savedPos();
    const topics = [];
    list.forEach((st, k) => { const t = topicOf(st); if (t === "Welcome" || t === "That's it") return; const ex = topics.find(x => x.t === t); if (ex) ex.n++; else topics.push({ t, k, n: 1 }); });
    h.innerHTML = `
      <div class="tut-top"><span class="tut-head">How it works</span><button class="icon-btn" data-tut="exit" aria-label="Close">✕</button></div>
      <div class="tut-menu">
        ${i >= 0 && list[i] ? `<button class="tut-opt main" data-tut="go" data-i="${i}"><b>↩ Continue where you left off</b><span>${i + 1} of ${list.length} · ${list[i].title}</span></button>` : ""}
        <button class="tut-opt ${i >= 0 ? "" : "main"}" data-tut="go" data-i="0"><b>▶ Full tour</b><span>A pretend season, start to finish · ${list.length} quick screens</span></button>
        <div class="sheet-label" style="margin-top:14px">Or jump to</div>
        ${topics.map(x => `<button class="tut-opt" data-tut="go" data-i="${x.k}"><b>${TOPIC_NAMES[x.t] || x.t}</b><span>${x.n} screen${x.n > 1 ? "s" : ""}</span></button>`).join("")}
      </div>`;
  }

  function paint() {
    if (tut.mode === "menu") return paintMenu();
    const h = host();
    const s = tut.steps[tut.i], n = tut.steps.length;
    h.innerHTML = `
      <div class="tut-top"><button class="btn sm" data-tut="menu">☰ Topics</button><span class="muted small grow" style="text-align:center">${tut.i + 1} / ${n}</span><button class="btn sm" data-tut="exit">Exit tutorial</button><button class="icon-btn" data-tut="pause" aria-label="Hide for now (keeps your spot)" title="Hide for now (keeps your spot)">✕</button></div>
      <div class="tut-frame"><div class="tut-screen">${s.screen()}</div></div>
      <div class="tut-card">
        <div class="tut-bar"><i style="width:${((tut.i + 1) / n) * 100}%"></i></div>
        <div class="eyebrow">${s.eyebrow}</div>
        <div class="tut-title">${s.title}</div>
        <div class="tut-text">${s.text}</div>
        <div class="tut-nav">
          <button class="btn" data-tut="prev" ${tut.i ? "" : "disabled"}>‹ Back</button>
          <button class="btn primary" data-tut="next">${tut.i === n - 1 ? "Done" : "Next ›"}</button>
        </div>
      </div>`;
    const frame = h.querySelector(".tut-frame"), scr = h.querySelector(".tut-screen");
    scr.style.width = "390px";
    scr.style.zoom = Math.min(1, (frame.clientWidth - 2) / 390);
    if (typeof tickCountdowns === "function") tickCountdowns();
    requestAnimationFrame(() => {
      if (!s.spot) return;
      const el = typeof s.spot === "function" ? s.spot(scr) : scr.querySelector(s.spot);
      if (!el) return;
      el.classList.add("tut-spot");
      if (!s.noScroll) frame.scrollTop = Math.max(0, el.getBoundingClientRect().top - scr.getBoundingClientRect().top - 60);
    });
  }
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-tut]");
    if (!b) return;
    const a = b.dataset.tut;
    if (a === "resume") return goStep(Math.max(0, savedPos()));
    if (a === "exit") return exitTutorial();
    if (!tut) return;
    if (a === "pause") return pauseTutorial();
    if (a === "menu") { tut.mode = "menu"; return paint(); }
    if (a === "go") return goStep(Number(b.dataset.i));
    if (a === "prev" && tut.i > 0) goStep(tut.i - 1);
    if (a === "next") { if (tut.i >= tut.steps.length - 1) exitTutorial(); else goStep(tut.i + 1); }
  });
  document.addEventListener("keydown", e => {
    if (!tut || !document.body.classList.contains("tut-open")) return;
    if (e.key === "Escape") return tut.mode === "step" ? pauseTutorial() : exitTutorial();
    if (tut.mode !== "step") return;
    if (e.key === "ArrowRight" && tut.i < tut.steps.length - 1) goStep(tut.i + 1);
    if (e.key === "ArrowLeft" && tut.i > 0) goStep(tut.i - 1);
  });
  const hb = document.getElementById("helpBtn");
  if (hb) hb.addEventListener("click", openTutorial);
  pill();
  window.openTutorial = openTutorial;
  window.closeTutorial = exitTutorial;
  window.__demoLeague = demoLeague;
})();
