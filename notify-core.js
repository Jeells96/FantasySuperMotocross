/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX. Shared alert logic
   ---------------------------------------------------------------------------
   Pure functions over the league state. Loaded by the app (to show the to-do
   list and the bell badge) AND by the Cloudflare push worker (to decide which
   notifications to send), so both always agree on what needs doing.
   No DOM, no network. Just state in, alerts out.
   ═══════════════════════════════════════════════════════════════════════════ */
(function (root) {
  "use strict";

  const HOUR = 3600000;
  // The league has exactly one admin: whoever signs in as the Jaren team.
  const ADMIN_TEAM_ID = 1;
  function isAdminAccount(acct) { return !!acct && Number(acct.teamId) === ADMIN_TEAM_ID; }
  const DAY = 24 * HOUR;

  // ─── Accounts ─────────────────────────────────────────────────────────────
  function accountsList(state) {
    const a = state && state.accounts;
    if (!a || typeof a !== "object") return [];
    return Object.values(a).filter(x => x && x.id && !x.deleted);
  }
  function accountById(state, id) {
    return accountsList(state).find(a => a.id === id) || null;
  }
  // Teams an account looks after: their own team plus any kids they manage.
  function teamsForAccount(acct) {
    if (!acct) return [];
    const ids = [];
    if (acct.teamId != null && acct.teamId !== "") ids.push(Number(acct.teamId));
    (acct.kidTeamIds || []).forEach(t => { if (t != null && !ids.includes(Number(t))) ids.push(Number(t)); });
    return ids;
  }
  function ownerOfTeam(state, teamId) {
    return accountsList(state).find(a => Number(a.teamId) === Number(teamId)) || null;
  }
  function managersOfTeam(state, teamId) {
    return accountsList(state).filter(a => teamsForAccount(a).includes(Number(teamId)));
  }
  function isKidTeamFor(acct, teamId) {
    return !!acct && Number(acct.teamId) !== Number(teamId) && (acct.kidTeamIds || []).map(Number).includes(Number(teamId));
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────
  function team(state, id) { return (state.teams || []).find(t => t.id === Number(id)) || (state.sittingOut || []).find(t => t.id === Number(id)) || null; }
  function teamName(state, id) { const t = team(state, id); return t ? t.name : `Team ${id}`; }
  function riderName(state, id) {
    const r = (state.riders || []).find(x => x.id === Number(id));
    return r ? r.name : "a rider";
  }
  function shortRoundName(state, n) {
    const names = (state.autoResults && state.autoResults.roundNames) || {};
    const nm = names[n] || names[String(n)];
    if (!nm) return `Round ${n}`;
    return String(nm).split(/\s+[-–—]\s+/)[0].replace(/\s+(National|Supercross|SX|MX)$/i, "").trim() || `Round ${n}`;
  }
  function seasonKey(state) {
    return (state.autoResults && state.autoResults.seasonKey) || `${(state.meta && state.meta.season) || ""}`;
  }

  // ─── Draft ────────────────────────────────────────────────────────────────
  // Mirrors the Draft Board: R1 in order, R2 snakes back, R3 (Reverse Pick)
  // stays reversed so the original last pick goes first again.
  function draftStatus(state) {
    const order = (state.draftOrder || []).map(Number).filter(id => team(state, id));
    const n = order.length;
    const picks = state.draftPicks || [];
    const full = [...order, ...order.slice().reverse(), ...order.slice().reverse()];
    let next = null;
    for (let i = 0; i < full.length; i++) {
      const round = Math.floor(i / Math.max(1, n)) + 1;
      const teamId = full[i];
      if (!picks.some(p => Number(p.teamId) === teamId && Number(p.round) === round)) {
        next = { index: i, round, pickInRound: (i % n) + 1, teamId };
        break;
      }
    }
    const meta = state.meta || {};
    const made = picks.length;
    // Once races are being scored the draft is over, even if a slot was never
    // filled (e.g. a season drafted before the Reverse Pick round existed).
    const seasonUnderway = scoredRounds(state).length > 0;
    return {
      teams: n,
      total: full.length,
      made,
      complete: n > 0 && !next,
      started: made > 0,
      // A draft counts as "live" once the commissioner opens it, or as soon as
      // the first pick lands. Before that nobody gets nagged about pick 1.
      open: n > 0 && !!next && (made > 0 || !!meta.draftOpenedAt),
      openedAt: meta.draftOpenedAt || 0,
      seasonUnderway,
      next
    };
  }
  function pickLabel(ds) {
    if (!ds.next) return "";
    return ds.next.round === 3 ? `Reverse Pick 3.${ds.next.pickInRound}` : `Pick ${ds.next.round}.${ds.next.pickInRound}`;
  }

  // ─── Standby chains (same rules as the Rider Swap page) ───────────────────
  function standbyChain(state, teamId, draftedRiderId) {
    const chain = [Number(draftedRiderId)];
    const reps = (state.replacements || []).filter(r => Number(r.teamId) === Number(teamId) && r.active !== false);
    const seen = new Set(chain);
    let cur = Number(draftedRiderId);
    for (;;) {
      const nx = reps.find(r => Number(r.originalRiderId) === cur);
      if (!nx || seen.has(Number(nx.replacementRiderId))) break;
      cur = Number(nx.replacementRiderId);
      chain.push(cur);
      seen.add(cur);
    }
    return chain;
  }
  function teamSlots(state, teamId) {
    return (state.draftPicks || [])
      .filter(p => Number(p.teamId) === Number(teamId) && Number(p.round) <= 2)
      .sort((a, b) => a.round - b.round)
      .slice(0, 2)
      .map(p => ({ riderId: Number(p.riderId), chain: standbyChain(state, teamId, p.riderId) }));
  }

  // ─── Results ──────────────────────────────────────────────────────────────
  function scoredRounds(state) {
    const rr = state.roundResults || {};
    return Object.keys(rr)
      .map(k => rr[k])
      .filter(r => r && r.submitted && r.positions && Object.keys(r.positions).length)
      .sort((a, b) => Number(a.round) - Number(b.round));
  }
  function latestScoredRound(state) {
    const all = scoredRounds(state);
    return all.length ? all[all.length - 1] : null;
  }
  function standingsTable(state) {
    const totals = {};
    (state.teams || []).forEach(t => { totals[t.id] = 0; });
    scoredRounds(state).forEach(r => {
      Object.keys(r.teamPoints || {}).forEach(tid => { totals[tid] = (totals[tid] || 0) + Number(r.teamPoints[tid] || 0); });
    });
    const rows = (state.teams || []).map(t => ({ teamId: t.id, name: t.name, total: totals[t.id] || 0 }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return rows;
  }
  function dueText(ms) {
    try {
      return "at " + new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" }) + " PT";
    } catch (e) { return "soon"; }
  }
  function ordinal(n) {
    const s = ["th", "st", "nd", "rd"], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  // ─── To-dos ───────────────────────────────────────────────────────────────
  // Things a team actually has to DO. Each has a stable key so the worker can
  // notify once and the app can show it until it's done.
  function todosForTeam(state, teamId) {
    teamId = Number(teamId);
    const out = [];
    const ds = draftStatus(state);
    if (ds.open && ds.next && ds.next.teamId === teamId) {
      out.push({
        kind: "draft-turn",
        teamId,
        key: `turn:${seasonKey(state)}:${ds.openedAt || "d"}:${ds.next.index}`,
        label: pickLabel(ds),
        round: ds.next.round,
        go: "draft"
      });
    }
    // Riders who weren't in the latest main event, with nobody behind them in
    // the standby chain who was. One more no-show and the slot scores zero.
    const last = latestScoredRound(state);
    const totalRounds = Number((state.meta && state.meta.totalRounds) || 0);
    const seasonOver = totalRounds && last && Number(last.round) >= totalRounds;
    // Rounds scored before alerts existed carry no timestamp — treat as history.
    const stale = last && (!last.submittedAt || Date.now() - Number(last.submittedAt) > 30 * DAY);
    if (last && !ds.open && !seasonOver && !stale) {
      const raced = last.positions || {};
      teamSlots(state, teamId).forEach(slot => {
        if (slot.chain.some(rid => raced[rid])) return;
        const outId = slot.chain[slot.chain.length - 1];
        out.push({
          kind: "rider-out",
          teamId,
          riderId: outId,
          originalRiderId: slot.riderId,
          round: Number(last.round),
          key: `out:${seasonKey(state)}:${last.round}:${teamId}:${slot.riderId}:${slot.chain.length}`,
          go: "swap"
        });
      });
    }
    return out;
  }
  // Teams this account still has to answer "in or out?" for. Your own team is
  // asked even if you sat last season out (unless you asked not to be
  // reminded). Jaren's own team isn't asked — he runs the league.
  function rollcallFor(state, acct) {
    const LC = root.LeagueCore;
    if (!acct || !LC || !LC.rollcallOpen(state)) return [];
    const ans = LC.rollcallAnswers(state);
    const inLeague = id => (state.teams || []).some(t => t.id === id);
    const sitting = id => (state.sittingOut || []).some(t => t.id === id);
    return teamsForAccount(acct).filter(id => {
      if (ans[id]) return false;
      if (id === ADMIN_TEAM_ID) return false;
      if (inLeague(id)) return true;
      return sitting(id) && !(acct.muted && !acct.remindNext);
    }).map(id => ({ teamId: id, kid: isKidTeamFor(acct, id), name: teamName(state, id) }));
  }
  function todosForAccount(state, accountId) {
    const acct = accountById(state, accountId);
    if (!acct) return [];
    const list = [];
    const rc = rollcallFor(state, acct);
    if (rc.length) list.push({ kind: "rollcall", teamId: rc[0].teamId, teams: rc, key: `in:${state.rollcall.season}:${acct.id}`, go: "rollcall" });
    if (acct.muted) return list;
    teamsForAccount(acct).forEach(tid => {
      todosForTeam(state, tid).forEach(t => list.push(Object.assign({ kid: isKidTeamFor(acct, tid), teamName: teamName(state, tid) }, t)));
    });
    return list;
  }
  // `push`: vague wording for people who chose No spoilers.
  function describeTodo(state, t, push) {
    const who = t.kid ? t.teamName : "You";
    const whose = t.kid ? `${t.teamName}'s` : "Your";
    if (t.kind === "draft-turn") {
      return {
        title: t.kid ? `🏁 ${t.teamName} is on the clock` : "🏁 You're on the clock!",
        body: `${t.label}. ${t.round === 3 ? "make the Reverse Pick from the drafted riders" : "make your pick"}${t.kid ? ` for ${t.teamName}` : ""}. Everyone's waiting on you. No rush, no timer.`,
        action: "Make pick"
      };
    }
    if (t.kind === "rollcall") {
      const LC = root.LeagueCore;
      const title = LC ? LC.seasonTitle(state) : "next season";
      const first = LC && LC.schedule(state)[0];
      const kids = t.teams.filter(x => x.kid).map(x => x.name);
      const mine = t.teams.some(x => !x.kid);
      return {
        title: `🏁 Are you in for ${title}?`,
        body: `${first ? `${first.name} is the first race. ` : ""}Tap to answer${mine && kids.length ? ` for you and ${kids.join(" & ")}` : kids.length ? ` for ${kids.join(" & ")}` : ""}. I'm in, or no thanks.`,
        action: "Answer"
      };
    }
    if (t.kind === "rider-out" && push) {
      return {
        title: t.kid ? `🤕 ${t.teamName} needs a sub` : "🤕 You need a sub",
        body: `One of ${t.kid ? `${t.teamName}'s` : "your"} riders needs a sub for next week. Tap to pick one (heads up: the app shows the latest results).`,
        action: "Pick a sub"
      };
    }
    if (t.kind === "rider-out") {
      return {
        title: `🤕 ${riderName(state, t.riderId)} missed ${shortRoundName(state, t.round)}`,
        body: `${whose} rider wasn't in the main event (hurt or didn't qualify) and has no sub who was. Tap to pick a sub so ${who === "You" ? "you don't" : `${t.teamName} doesn't`} score zero.`,
        action: "Pick a sub"
      };
    }
    return { title: "Fantasy SMX", body: "Something needs your attention.", action: "Open" };
  }

  // ─── Alerts (what the push worker sends) ──────────────────────────────────
  // Every alert: { accountId, key, kind, title, body, url, tag, repeat? }
  //   repeat: "hours:4"   → re-send while still true, at most every 4 hours
  //   repeat: "daytime:6" → same, every 6 hours, but only 9 AM–9 PM local
  //           "weekend"   → one extra nudge Fri evening + Sat morning (race weekend)
  function computeAlerts(state, now) {
    now = now || Date.now();
    const alerts = [];
    const accounts = accountsList(state);
    const ds = draftStatus(state);
    const last = latestScoredRound(state);
    const sk = seasonKey(state);

    accounts.forEach(acct => {
      const prefs = acct.prefs || {};
      const todos = todosForAccount(state, acct.id);
      const badge = todos.length;
      // Sitting out → notifications are off, except the "are you in?" ask if
      // they wanted to be reminded.
      if (acct.muted) {
        todos.filter(t => t.kind === "rollcall" && acct.remindNext).forEach(t => {
          const d = describeTodo(state, t);
          alerts.push({ accountId: acct.id, key: t.key, kind: t.kind, title: d.title, body: d.body, url: "./?go=rollcall", tag: "rollcall", badge });
        });
        return;
      }

      // Admin just put a kid's team on this account → tell them once (merged
      // into the draft-turn alert if that kid is on the clock right now).
      const added = Object.entries(acct.kidAdded || {}).filter(([tid, at]) => now - Number(at) < 2 * DAY && teamsForAccount(acct).includes(Number(tid)));
      const addedNow = id => added.find(([tid]) => Number(tid) === Number(id));
      added.forEach(([tid, at]) => {
        if (todos.some(t => t.kind === "draft-turn" && t.teamId === Number(tid))) return;
        const nm = teamName(state, tid);
        alerts.push({ accountId: acct.id, key: `kid:${tid}:${at}`, kind: "kid-added", title: `👶 You run ${nm}'s team now`, body: `Jaren added ${nm} to your account. ${nm}'s alerts come to you.`, url: `./?go=team&team=${tid}`, tag: `kid-${tid}`, badge });
      });

      todos.forEach(t => {
        // Spoilers on (the default): name the rider. No spoilers: keep it vague.
        const d = describeTodo(state, t, (acct.prefs || {}).spoilers === "safe");
        // Just handed this kid and they're on the clock: one alert that says both.
        const fresh = t.kind === "draft-turn" && addedNow(t.teamId);
        const nm = fresh && teamName(state, t.teamId);
        const first = fresh ? { firstTitle: `👶 You run ${nm}'s team now`, firstBody: `Jaren added ${nm} to your account, and it's their turn to draft (${t.label}).`, alsoKeys: [`kid:${t.teamId}:${fresh[1]}`] } : {};
        alerts.push({
          accountId: acct.id,
          key: t.key,
          kind: t.kind,
          title: d.title,
          body: d.body,
          url: t.kind === "rider-out" ? `./?go=sub&team=${t.teamId}&rider=${t.riderId}` : t.kind === "draft-turn" ? `./?go=pick&team=${t.teamId}` : `./?go=${t.go}`,
          tag: t.kind === "draft-turn" ? "draft-turn" : t.key,
          repeat: t.kind === "draft-turn" ? "daytime:6" : t.kind === "rider-out" ? "weekend" : t.kind === "rollcall" ? undefined : "hours:24",
          badge,
          ...first
        });
      });

      // Draft just opened → everyone hears about it once.
      if (ds.open && ds.openedAt && now - ds.openedAt < 2 * DAY && ds.next && !teamsForAccount(acct).includes(ds.next.teamId)) {
        alerts.push({
          accountId: acct.id,
          key: `open:${ds.openedAt}`,
          kind: "draft-open",
          title: "🏁 The draft is open!",
          body: `${teamName(state, ds.next.teamId)} is on the clock for ${pickLabel(ds)}. You'll get a buzz when it's your turn.`,
          url: "./?go=draft",
          tag: "draft-open",
          badge
        });
      }

      // League bot updates (auto-picks, new season, draft complete…)
      (state.feed || []).forEach(f => {
        if (!f || !f.notify || f.notify === "none" || now - Number(f.at) > 6 * HOUR) return;
        const mine = teamsForAccount(acct);
        const ok = f.notify === "all" ||
          (f.notify === "admin" && isAdminAccount(acct)) ||
          (f.notify === "results" && prefs.results !== false) ||
          (Array.isArray(f.notify) && f.notify.some(t => mine.includes(Number(t))));
        if (!ok) return;
        const title = f.title ? f.title : f.notify === "admin" ? "Admin: needs a look" : f.kind === "season" ? "📅 New season" : f.kind === "draft-done" ? "✅ Draft complete" : "Fantasy SMX";
        alerts.push({ accountId: acct.id, key: `feed:${f.id}`, kind: `feed-${f.kind || "info"}`, title, body: f.text, url: f.notify === "admin" ? `./?go=admin${f.round ? `&round=${f.round}` : ""}` : f.kind === "main-soon" ? "./?go=results" : f.kind === "scored" ? `./?go=results${f.round ? `&round=${f.round}` : ""}` : "./", tag: f.kind || "feed", badge });
      });

      // A rider they follow has a new story (headline unless they chose No spoilers).
      const follows = (acct.followRiders || []).map(Number);
      (state.newsAlerts || []).forEach(n => {
        if (!follows.includes(Number(n.riderId)) || now - Number(n.at) > DAY) return;
        const r = (state.riders || []).find(x => x.id === Number(n.riderId));
        if (!r) return;
        const full = prefs.spoilers !== "safe" && n.title;
        alerts.push({ accountId: acct.id, key: `news:${n.id}`, kind: "rider-news", title: `📰 ${r.name}`, body: full ? `${n.title}${n.count > 1 ? ` (+${n.count - 1} more)` : ""}` : n.count > 1 ? `${n.count} new stories. Tap to see his card.` : "New story. Tap to see his card.", url: `./?go=rider&rider=${r.id}`, tag: `news-${r.id}`, badge });
      });

      const LC = root.LeagueCore;
      if (LC && state.season && state.season.key) {
        // Race day → reminder a few hours before, with the wildcard.
        const nr = LC.nextRound(state, now);
        if (nr && ds.complete && prefs.results !== false && Number(nr.startsAt) - now < 4 * HOUR && Number(nr.startsAt) > now) {
          const wc = LC.announcedWildcard(state, nr.round);
          alerts.push({
            accountId: acct.id, key: `race:${sk}:${nr.round}`, kind: "race-day",
            title: `🏁 ${nr.name} is today`,
            body: `${wc ? `Wildcard is ${wc}${["th","st","nd","rd"][(wc % 100 > 10 && wc % 100 < 14) || wc % 10 > 3 ? 0 : wc % 10]}. ` : ""}${state.season.series !== "sx" ? "The Race Day tab has qualifying and both motos with live points." : LC.isTripleCrown(state, nr.round) ? "Triple Crown! The Race Day tab has qualifying and all 3 races with live points." : "The Race Day tab has qualifying, heats and the main with live points."}`,
            url: "./?go=results", tag: "race-day", badge
          });
        }
      }

      // A round was just scored → personal results recap.
      const submittedAt = last && Number(last.submittedAt || 0);
      if (last && submittedAt && now - submittedAt < 2 * DAY && prefs.results !== false) {
        alerts.push({
          accountId: acct.id,
          key: `res:${sk}:${last.round}`,
          kind: "results",
          title: `🏁 ${shortRoundName(state, last.round)} is scored`,
          round: Number(last.round),
          // Spoiler-free unless they asked for the details (people watch races later).
          body: prefs.spoilers !== "safe" ? resultsDetail(state, last, teamsForAccount(acct)) : "Results are in. Tap when you're ready to see how everyone did.",
          url: `./?go=results&round=${last.round}`,
          tag: "results",
          badge
        });
      }
    });
    // Categories each person turned off in the bell's notification settings.
    return alerts.filter(a => {
      const acct = accountById(state, a.accountId);
      const p = (acct && acct.prefs) || {};
      const cat = alertCategory(a);
      return !cat || p[cat] !== false;
    });
  }
  function alertCategory(a) {
    const k = String(a.kind || "");
    if (/^draft-|feed-draft/.test(k)) return "draft";
    if (k === "rider-out") return "subs";
    if (k === "results" || k === "feed-scored") return "results";
    if (k === "race-day" || k === "feed-wildcard" || k === "feed-main-soon") return "raceday";
    if (k === "rider-news") return "news";
    if (k === "rollcall" || k === "feed-season" || k === "feed-rollcall") return "season";
    if (k === "feed-admin" || /^Admin/.test(a.title || "")) return "admin";
    return "";
  }
  // "Spoilers OK" recap: their team(s)' points and place, the round winner, overall.
  function resultsDetail(state, rr, mine) {
    const pts = rr.teamPoints || {};
    const order = (state.teams || []).map(t => ({ id: t.id, name: t.name, p: Number(pts[t.id] || 0) })).sort((a, b) => b.p - a.p);
    const table = standingsTable(state);
    const top = order[0];
    const lines = (mine || []).map(id => {
      const i = order.findIndex(x => x.id === id), o = table.find(x => x.teamId === id);
      if (i < 0) return "";
      return `${(mine || []).length > 1 ? teamName(state, id) : "You"}: ${order[i].p} pts (${ordinal(i + 1)})${o ? ` · ${ordinal(o.rank)} overall` : ""}`;
    }).filter(Boolean);
    return `${lines.join(". ")}${lines.length ? ". " : ""}${top ? `Top: ${top.name} ${top.p}.` : ""}`.trim();
  }

  const api = {
    HOUR, DAY, ADMIN_TEAM_ID, isAdminAccount,
    accountsList, accountById, teamsForAccount, ownerOfTeam, managersOfTeam, isKidTeamFor,
    teamName, riderName, shortRoundName, seasonKey,
    draftStatus, pickLabel, standbyChain, teamSlots,
    scoredRounds, latestScoredRound, standingsTable, ordinal,
    todosForTeam, todosForAccount, rollcallFor, describeTodo, computeAlerts, alertCategory, resultsDetail
  };
  root.FSMXCore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
