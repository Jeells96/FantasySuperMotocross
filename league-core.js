/* ═══════════════════════════════════════════════════════════════════════════
   Fantasy SMX — league rules engine
   ---------------------------------------------------------------------------
   Everything about HOW the league works lives here, as plain functions over
   the league state: scoring, the snake draft, standby chains, the season
   timeline, and reading the official schedule/results pages.

   The same file runs in two places:
     • the app (to show standings, the draft board, live points…)
     • the Cloudflare worker (which runs the league by itself every minute:
       sets up seasons, opens the draft, auto-picks, scores races)
   so the app and the automation can never disagree.
   No DOM, no network — state and text in, answers out.
   ═══════════════════════════════════════════════════════════════════════════ */
(function (root) {
  "use strict";

  const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const LEAGUE_TZ = "America/Los_Angeles";

  const DEFAULT_SETTINGS = {
    pointsTable: [0, 12, 11, 10, 9, 8, 7, 6, 5, 4, 4, 3, 3, 2, 2],
    pointsLowerTier: 1,
    reversePointsTable: [0, 0, 1, 2, 2, 3, 4, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
    holeshotBonus: 1,
    wildcardBonus: 12,
    wildcardMin: 10,
    wildcardMax: 18,
    standbyPercent: 75,
    draftLeadDays: 6             // when Jaren gets the "time to start the draft" reminder
  };
  const SERIES_LABEL = { sx: "Supercross", mx: "Pro Motocross", smx: "SMX Playoffs" };

  function settings(state) { return Object.assign({}, DEFAULT_SETTINGS, (state && state.settings) || {}); }
  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }

  // ─── Lookups ──────────────────────────────────────────────────────────────
  function rider(state, id) { return (state.riders || []).find(r => r.id === Number(id)) || null; }
  function team(state, id) { return (state.teams || []).find(t => t.id === Number(id)) || null; }
  function riderName(state, id) { const r = rider(state, id); return r ? r.name : "Unknown rider"; }
  function teamName(state, id) { const t = team(state, id) || (state.sittingOut || []).find(x => x.id === Number(id)); return t ? t.name : `Team ${id}`; }

  // ─── Time zones (no libraries — Intl does the work) ───────────────────────
  const fmtCache = {};
  function zoned(ms, tz) {
    tz = tz || LEAGUE_TZ;
    if (!fmtCache[tz]) {
      fmtCache[tz] = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", weekday: "short"
      });
    }
    const p = {};
    fmtCache[tz].formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
    return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: p.weekday };
  }
  // Wall-clock time in a zone → epoch ms
  function zonedToUtc(y, mo, d, h, mi, tz) {
    let guess = Date.UTC(y, mo - 1, d, h, mi);
    for (let i = 0; i < 3; i++) {
      const z = zoned(guess, tz);
      const asUtc = Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi);
      const diff = asUtc - Date.UTC(y, mo - 1, d, h, mi);
      if (!diff) break;
      guess -= diff;
    }
    return guess;
  }

  // ─── Rider names ──────────────────────────────────────────────────────────
  function normName(n) {
    return String(n || "").toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/\(hs\)/gi, "").replace(/\bhs\b/gi, "")
      .replace(/[^\w\s]/g, "").replace(/\s+/g, " ").trim();
  }
  function resolveRider(state, raw) {
    const n = normName(raw);
    if (!n) return null;
    const alias = (state.riderAliases || []).find(a => normName(a.pdfName) === n);
    if (alias) { const r = rider(state, alias.riderId); if (r) return r; }
    return (state.riders || []).find(r => normName(r.name) === n) || null;
  }
  function titleCaseName(raw) {
    raw = String(raw).trim().replace(/\s+/g, " ");
    // Already mixed case ("Shane McElrath") → keep it exactly as written.
    if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) return raw;
    return raw.split(" ").map(w => {
      if (w.length <= 1) return w.toUpperCase();
      if (/^[A-Z]\.[A-Z]\.?$/i.test(w)) return w.toUpperCase();
      if (/^[A-Z]{2,3}$/.test(w) && w === w.toUpperCase() && /^(RJ|JT|TJ|AJ|CJ|JR|II|III)$/.test(w)) return w;
      const t = w[0].toUpperCase() + w.slice(1).toLowerCase();
      return t.replace(/^(Mc)([a-z])/, (m, a, b) => a + b.toUpperCase()).replace(/^(O')([a-z])/, (m, a, b) => a + b.toUpperCase());
    }).join(" ");
  }
  // Add an unknown finisher from official results to the pool (+ alias for
  // the raw spelling) so every rider who races can score.
  // ─── Keeping riders out of the pool (retired, no ride, or Jaren's call) ───
  function riderInUse(state, id) {
    id = Number(id);
    return (state.draftPicks || []).some(p => Number(p.riderId) === id) || (state.replacements || []).some(r => Number(r.replacementRiderId) === id || Number(r.originalRiderId) === id);
  }
  function keepOut(state, riderId, why, now) {
    const r = (state.riders || []).find(x => Number(x.id) === Number(riderId));
    if (!r) return "Rider not found.";
    if (riderInUse(state, r.id)) return "Already on a team.";
    if (!state.poolOut) state.poolOut = [];
    state.poolOut = state.poolOut.filter(o => normName(o.name) !== normName(r.name));
    state.poolOut.push(Object.assign({}, r, { why: why || "Admin", at: now || Date.now() }));
    state.poolKeep = (state.poolKeep || []).filter(n => normName(n) !== normName(r.name));
    state.riders = state.riders.filter(x => x !== r);
    return "";
  }
  function putBack(state, name) {
    const o = (state.poolOut || []).find(x => normName(x.name) === normName(name));
    state.poolOut = (state.poolOut || []).filter(x => x !== o);
    if (!(state.poolKeep || []).some(n => normName(n) === normName(name))) (state.poolKeep = state.poolKeep || []).push(name);
    if (!o || (state.riders || []).some(r => normName(r.name) === normName(o.name))) return;
    const r = Object.assign({}, o); delete r.why; delete r.at; delete r.noRide;
    if ((state.riders || []).some(x => Number(x.id) === Number(r.id))) r.id = state.riders.reduce((m, x) => Math.max(m, x.id), 0) + 1;
    (state.riders = state.riders || []).push(r);
  }
  function isKeptOut(state, name) { return (state.poolOut || []).some(o => normName(o.name) === normName(name)); }
  function addRider(state, raw, extra) {
    const name = titleCaseName(raw);
    const existing = resolveRider(state, name) || resolveRider(state, raw);
    if (existing) return existing;
    // Raced again → back in the pool.
    if (isKeptOut(state, name)) { putBack(state, name); const back = resolveRider(state, name); if (back) return back; }
    if (!state.riders) state.riders = [];
    const id = state.riders.reduce((m, r) => Math.max(m, r.id), 0) + 1;
    const r = Object.assign({ id, name, realTeam: "" }, extra || {});
    state.riders.push(r);
    if (raw !== name) {
      if (!state.riderAliases) state.riderAliases = [];
      if (!state.riderAliases.some(a => a.pdfName === raw)) state.riderAliases.push({ pdfName: raw, riderId: id });
    }
    return r;
  }

  // ─── Scoring ──────────────────────────────────────────────────────────────
  function pointsForFinish(state, pos) {
    pos = Number(pos);
    const s = settings(state);
    if (pos >= 1 && pos <= 14) return Number(s.pointsTable[pos]) || 0;
    if (pos >= 15 && pos <= 22) return Number(s.pointsLowerTier) || 0;
    return 0;
  }
  function reversePointsForFinish(state, pos) {
    pos = Number(pos);
    if (pos < 1 || pos > 22) return 0;
    const v = Number(settings(state).reversePointsTable[pos]);
    return isNaN(v) ? 0 : v;
  }
  function wildcardPositions(rr) {
    if (!rr) return [];
    const out = [];
    if (rr.wildcardPosition) out.push(Number(rr.wildcardPosition));
    if (rr.wildcardReshuffle && !out.includes(Number(rr.wildcardReshuffle))) out.push(Number(rr.wildcardReshuffle));
    return out;
  }

  // Standby chain: drafted rider first, then each active sub hanging off it.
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
  // A team's two main riders (draft rounds 1–2), each with its standby chain.
  function teamSlots(state, teamId) {
    return (state.draftPicks || [])
      .filter(p => Number(p.teamId) === Number(teamId) && Number(p.round) <= 2)
      .sort((a, b) => a.round - b.round)
      .slice(0, 2)
      .map(p => ({ riderId: Number(p.riderId), round: Number(p.round), chain: standbyChain(state, teamId, p.riderId) }));
  }
  function reversePick(state, teamId) {
    return (state.draftPicks || []).find(p => Number(p.teamId) === Number(teamId) && Number(p.round) === 3) || null;
  }
  // Who actually scores for each slot in a race: the first rider down the
  // chain who raced. Nobody raced → the slot scores zero.
  function effectiveSlots(state, teamId, positions) {
    positions = positions || {};
    return teamSlots(state, teamId).map(slot => {
      for (let i = 0; i < slot.chain.length; i++) {
        if (positions[slot.chain[i]]) {
          return { riderId: slot.chain[i], originalRiderId: slot.riderId, depth: i, usedStandby: i > 0, finish: Number(positions[slot.chain[i]]) };
        }
      }
      return { riderId: slot.riderId, originalRiderId: slot.riderId, depth: 0, usedStandby: false, didNotRace: true, finish: 0 };
    });
  }

  // Score one race for every team. Returns per-team points plus the line items
  // (used by the round breakdown and by live points during a race).
  // Every holeshot of the night: 1 in Supercross, 2 motos outdoors, 3 at a Triple Crown.
  function holeshotIds(rr) { return rr ? [rr.holeshotRiderId, rr.holeshotRiderId2, rr.holeshotRiderId3].map(Number).filter(Boolean) : []; }
  // Triple Crown overall: lowest total of the race finishes; a tie goes to the
  // better finish in the latest race. races: [{riderId: position}] in order.
  function tripleCrownOverall(races) {
    races = (races || []).filter(r => r && Object.keys(r).length);
    const ids = new Set();
    races.forEach(r => Object.keys(r).forEach(id => ids.add(Number(id))));
    const rows = [...ids].map(id => {
      const f = races.map(r => Number(r[id]) || 23);
      return { id, sum: f.reduce((a, b) => a + b, 0), last: f[f.length - 1] };
    }).sort((a, b) => a.sum - b.sum || a.last - b.last);
    const out = {};
    rows.slice(0, 22).forEach((r, i) => { out[r.id] = i + 1; });
    return out;
  }
  // Is this Supercross round a Triple Crown? (announced list, or the results say so)
  function isTripleCrown(state, round) {
    const s = state.season || {};
    if (s.series !== "sx") return false;
    const rr = (state.roundResults || {})[round];
    return (s.tripleCrowns || []).map(Number).includes(Number(round)) || !!(rr && rr.tripleCrown);
  }
  // "Triple Crown Races Round 3 / Angel Stadium – Anaheim, California / January 23 Round 8 / …"
  // → [3, 8, 12]. A round only counts if its date matches our schedule.
  function parseTripleCrowns(text, season) {
    const t = String(text || "");
    if (!season || !season.rounds) return [];
    const MON = ["january","february","march","april","may","june","july","august","september","october","november","december"];
    const out = [];
    const re = /Round\s+(\d{1,2})\s*\/[^\/]{3,80}\/\s*([A-Za-z]+)\.?\s+(\d{1,2})/g;
    // Every "Triple Crown Races/Rounds" heading; the list follows one of them.
    for (const h of t.matchAll(/Triple Crown (?:Races|Rounds)/gi)) {
    const chunk = t.slice(h.index, h.index + 400);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(chunk))) {
      const n = Number(m[1]), mo = MON.findIndex(x => x.startsWith(m[2].toLowerCase().slice(0, 3))) + 1, d = Number(m[3]);
      const r = season.rounds.find(x => Number(x.round) === n);
      if (!r || !mo || !r.date) continue;
      const [, rm, rd] = r.date.split("-").map(Number);
      if (rm === mo && rd === d && !out.includes(n)) out.push(n);
    }
    if (out.length) break;
    }
    return out.sort((a, b) => a - b);
  }
  function scoreRound(state, rr) {
    const s = settings(state);
    const HS = Number(s.holeshotBonus) || 0, WC = Number(s.wildcardBonus) || 0;
    const PCT = (Number(s.standbyPercent) || 75) / 100;
    const positions = (rr && rr.positions) || {};
    const wcs = wildcardPositions(rr);
    const teamPoints = {}, teamFlags = {}, lines = {};
    (state.teams || []).forEach(t => {
      let total = 0, hs = false, wc = false, missing = false;
      const items = effectiveSlots(state, t.id, positions).map(slot => {
        if (!slot.finish) { missing = true; return Object.assign({ pts: 0, base: 0, hs: 0, wc: 0 }, slot); }
        const base = pointsForFinish(state, slot.finish);
        let hsPts = 0;
        holeshotIds(rr).forEach(id => { if (id === slot.riderId) hsPts += HS; });
        const wcPts = wcs.includes(slot.finish) ? WC : 0;
        let pts = base + hsPts + wcPts;
        if (slot.usedStandby) pts = Math.round(pts * PCT);
        if (hsPts) hs = true;
        if (wcPts) wc = true;
        total += pts;
        return Object.assign({ pts, base, hs: hsPts, wc: wcPts }, slot);
      });
      let rev = null;
      const rp = reversePick(state, t.id);
      if (rp) {
        const fin = Number(positions[rp.riderId] || 0);
        rev = { riderId: Number(rp.riderId), finish: fin, pts: fin ? reversePointsForFinish(state, fin) : 0 };
        total += rev.pts;
      }
      teamPoints[t.id] = total;
      teamFlags[t.id] = { hs, wc, missing, rev: rev ? rev.pts : 0 };
      lines[t.id] = { slots: items, reverse: rev, total };
    });
    return { teamPoints, teamFlags, lines };
  }
  function recalcAll(state) {
    Object.keys(state.roundResults || {}).forEach(k => {
      const rr = state.roundResults[k];
      if (!rr || !rr.positions) return;
      const sc = scoreRound(state, rr);
      rr.teamPoints = sc.teamPoints;
      rr.teamFlags = sc.teamFlags;
    });
  }
  // Did the latest wildcard draw land on anyone's scoring rider?
  function wildcardPaid(state, rr) {
    if (!rr || !rr.positions) return false;
    const wcs = wildcardPositions(rr);
    if (!wcs.length) return false;
    const latest = wcs[wcs.length - 1];
    return (state.teams || []).some(t => effectiveSlots(state, t.id, rr.positions).some(s => s.finish === latest));
  }

  function scoredRounds(state) {
    const rr = state.roundResults || {};
    return Object.keys(rr).map(k => rr[k])
      .filter(r => r && r.positions && Object.keys(r.positions).length)
      .sort((a, b) => Number(a.round) - Number(b.round));
  }
  // Season standings, with movement since the previous scored round.
  function standings(state) {
    const rounds = scoredRounds(state);
    const build = (upto) => {
      const rows = (state.teams || []).map(t => {
        let total = 0;
        const byRound = {};
        rounds.forEach(r => {
          if (upto != null && Number(r.round) > upto) return;
          const p = Number((r.teamPoints || {})[t.id] || 0);
          byRound[r.round] = p;
          total += p;
        });
        return { teamId: t.id, name: t.name, total, byRound };
      }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
      let rank = 0, prev = null;
      rows.forEach((r, i) => { if (prev === null || r.total !== prev) rank = i + 1; prev = r.total; r.rank = rank; });
      return rows;
    };
    const now = build(null);
    const last = rounds[rounds.length - 1];
    const before = rounds.length > 1 ? build(Number(rounds[rounds.length - 2].round)) : null;
    now.forEach(r => {
      r.last = last ? Number((last.teamPoints || {})[r.teamId] || 0) : null;
      const b = before && before.find(x => x.teamId === r.teamId);
      r.move = b ? b.rank - r.rank : 0;
    });
    return now;
  }

  // ─── Draft ────────────────────────────────────────────────────────────────
  // Round 1 in draft order, Round 2 snakes back, Round 3 (Reverse Pick) stays
  // reversed so the last pick of round 1 goes first again.
  function draftSequence(state) {
    const order = (state.draftOrder || []).map(Number).filter(id => team(state, id));
    const rev = order.slice().reverse();
    return [...order, ...rev, ...rev].map((teamId, i) => ({
      index: i, teamId, round: Math.floor(i / Math.max(1, order.length)) + 1, pickInRound: (i % Math.max(1, order.length)) + 1
    }));
  }
  function draftStatus(state) {
    const seq = draftSequence(state);
    const picks = state.draftPicks || [];
    const next = seq.find(s => !picks.some(p => Number(p.teamId) === s.teamId && Number(p.round) === s.round)) || null;
    const meta = state.meta || {};
    const seasonUnderway = scoredRounds(state).length > 0;
    return {
      teams: seq.length / 3,
      total: seq.length,
      made: picks.length,
      complete: seq.length > 0 && !next,
      started: picks.length > 0,
      open: seq.length > 0 && !!next && (picks.length > 0 || !!meta.draftOpenedAt),
      openedAt: meta.draftOpenedAt || 0,
      seasonUnderway,
      next,
      sequence: seq
    };
  }
  // When the last pick went in (0 while the draft isn't done). Races that
  // started before this don't count.
  function draftDoneAt(state) {
    if (!draftStatus(state).complete) return 0;
    return (state.draftPicks || []).reduce((m, p) => Math.max(m, Number(p.at) || 0), 0) || 1;
  }
  function pickLabel(next) {
    if (!next) return "";
    return next.round === 3 ? `Reverse Pick ${next.pickInRound}` : `Pick ${next.round}.${String(next.pickInRound).padStart(2, "0")}`;
  }
  // The draft rules:
  //   R1 — each rider can go to only one team ("protected")
  //   R2 — any rider not taken in R1, shared by at most 2 teams, never twice by one team
  //   R3 — Reverse Pick: any rider already drafted (even your own), once per rider
  // Big leagues (13+ teams) share riders more so every draft slot stays about
  // equally likely to win: R1 by 2 teams, R2 by 4, Reverse Pick by 2.
  function shareFactor(state) { return ((state.teams || []).length >= 13) ? 2 : 1; }
  function validatePick(state, teamId, round, riderId) {
    teamId = Number(teamId); round = Number(round); riderId = Number(riderId);
    const picks = state.draftPicks || [];
    if (!rider(state, riderId)) return "Unknown rider.";
    if (picks.some(p => Number(p.teamId) === teamId && Number(p.round) === round)) return `Already picked in round ${round}.`;
    const r1 = picks.filter(p => Number(p.round) === 1).map(p => Number(p.riderId));
    const r2 = picks.filter(p => Number(p.round) === 2).map(p => Number(p.riderId));
    const k = shareFactor(state);
    const count = (arr) => arr.filter(x => x === riderId).length;
    if (round === 1) {
      if (count(r1) >= k || r2.includes(riderId)) return "Already taken.";
    } else if (round === 2) {
      if (r1.includes(riderId)) return "Taken in round 1 — protected.";
      if (picks.some(p => Number(p.teamId) === teamId && Number(p.riderId) === riderId && Number(p.round) <= 2)) return "You already have this rider.";
      if (count(r2) >= 2 * k) return `Already picked by ${2 * k} teams.`;
    } else if (round === 3) {
      if (!r1.includes(riderId) && !r2.includes(riderId)) return "Reverse Picks come from riders already drafted.";
      if (count(picks.filter(p => Number(p.round) === 3).map(p => Number(p.riderId))) >= k) return "Already someone's Reverse Pick.";
    }
    return "";
  }
  // Availability of a rider for display on the board.
  function riderAvailability(state, riderId) {
    riderId = Number(riderId);
    const picks = state.draftPicks || [];
    const r1 = picks.filter(p => Number(p.round) === 1 && Number(p.riderId) === riderId);
    const r2 = picks.filter(p => Number(p.round) === 2 && Number(p.riderId) === riderId);
    const r3 = picks.filter(p => Number(p.round) === 3 && Number(p.riderId) === riderId);
    return {
      r1Teams: r1.map(p => Number(p.teamId)),
      r1Team: r1.length ? Number(r1[0].teamId) : null,
      r2Teams: r2.map(p => Number(p.teamId)),
      reverseTeams: r3.map(p => Number(p.teamId)),
      reverseTeam: r3.length ? Number(r3[0].teamId) : null,
      drafted: r1.length > 0 || r2.length > 0
    };
  }
  // Riders ranked best-first (from last season's points; unranked go last).
  function rankedRiders(state) {
    return (state.riders || []).slice().sort((a, b) =>
      (Number(a.rank) || 9999) - (Number(b.rank) || 9999) || a.name.localeCompare(b.name));
  }
  // What the auto-picker takes for a team: the best available rider (R1/R2),
  // or for the Reverse Pick the drafted rider expected to finish worst.
  function autoPickRider(state, teamId, round) {
    const ranked = rankedRiders(state);
    const list = round === 3 ? ranked.slice().reverse() : ranked;
    const found = list.find(r => !validatePick(state, teamId, round, r.id));
    return found ? found.id : null;
  }

  // Minutes of "daytime" (8am–10pm league time) between two moments — the pick
  // clock only runs while people are awake.
  function daytimeDeadline(startMs, minutes, tz) {
    let t = startMs, left = minutes;
    for (let guard = 0; guard < 20000 && left > 0; guard++) {
      const z = zoned(t, tz);
      const step = 15 - (z.mi % 15);
      if (z.h >= 8 && z.h < 22) left -= step;
      t += step * MIN;
    }
    return t;
  }

  // ─── Standbys (injury subs) ───────────────────────────────────────────────
  // Overall pick numbers for rounds 1–2: riderId → [pick numbers]
  function pickNumbers(state) {
    const map = {};
    draftSequence(state).filter(s => s.round <= 2).forEach((slot, i) => {
      const p = (state.draftPicks || []).find(x => Number(x.teamId) === slot.teamId && Number(x.round) === slot.round);
      if (p) (map[p.riderId] = map[p.riderId] || []).push(i + 1);
    });
    return map;
  }
  // Which drafted slot a rider (or one of its standbys) belongs to.
  function slotFor(state, teamId, riderId) {
    return teamSlots(state, teamId).find(s => s.chain.includes(Number(riderId))) || null;
  }
  // Eligible standbys: undrafted riders, or riders whose every pick came AFTER
  // the slot's own pick — so you can't upgrade an injured late pick to a stud.
  function standbyPool(state, teamId, outRiderId) {
    const slot = slotFor(state, teamId, outRiderId);
    const seq = draftSequence(state).filter(x => x.round <= 2);
    const gov = slot ? seq.findIndex(x => x.teamId === Number(teamId) && x.round === slot.round) + 1 : 0;
    const active = new Set((state.replacements || []).filter(r => r.active !== false).map(r => Number(r.replacementRiderId)));
    const nums = pickNumbers(state);
    const inSlot = new Set(slot ? slot.chain : [Number(outRiderId)]);
    return (state.riders || []).filter(r => {
      if (inSlot.has(r.id) || active.has(r.id)) return false;
      const n = nums[r.id];
      if (!n || !n.length) return true;
      return gov > 0 && n.every(x => x > gov);
    });
  }
  function addStandby(state, teamId, outRiderId, repId) {
    teamId = Number(teamId); outRiderId = Number(outRiderId); repId = Number(repId);
    const slot = slotFor(state, teamId, outRiderId);
    if (!slot) return "That rider isn't on this team.";
    if (slot.chain[slot.chain.length - 1] !== outRiderId) return "That rider already has a standby.";
    if (!standbyPool(state, teamId, outRiderId).some(r => r.id === repId)) return "That rider isn't eligible as a standby here.";
    if (!state.replacements) state.replacements = [];
    state.replacements.push({ teamId, originalRiderId: outRiderId, replacementRiderId: repId, active: true, at: Date.now() });
    return "";
  }
  // Remove a standby (and anything chained below it).
  // Has this sub actually filled in (scored) for the team in any race? Then it's locked.
  function standbyUsed(state, teamId, riderId) {
    riderId = Number(riderId);
    return scoredRounds(state).some(rr => effectiveSlots(state, teamId, rr.positions).some(sl => sl.usedStandby && Number(sl.riderId) === riderId));
  }
  // Removes a sub (and anyone below them in the chain). Returns an error string
  // if any of them has already been used.
  function removeStandby(state, teamId, repRiderId) {
    teamId = Number(teamId);
    for (let c = Number(repRiderId), g = 0; c && g < 20; g++) {
      if (standbyUsed(state, teamId, c)) return `${riderName(state, c)} has already scored as a sub, so they're locked in.`;
      const nx = (state.replacements || []).find(r => Number(r.teamId) === teamId && r.active !== false && Number(r.originalRiderId) === c);
      c = nx ? Number(nx.replacementRiderId) : 0;
    }
    let cur = Number(repRiderId);
    for (let guard = 0; guard < 20; guard++) {
      const link = (state.replacements || []).find(r => Number(r.teamId) === teamId && r.active !== false && Number(r.replacementRiderId) === cur);
      if (link) link.active = false;
      const below = (state.replacements || []).find(r => Number(r.teamId) === teamId && r.active !== false && Number(r.originalRiderId) === cur);
      if (!below) break;
      cur = Number(below.replacementRiderId);
    }
    state.replacements = (state.replacements || []).filter(r => r.active !== false);
    return "";
  }

  // ─── Season timeline ──────────────────────────────────────────────────────
  function schedule(state) { return ((state.season && state.season.rounds) || []).slice().sort((a, b) => a.round - b.round); }
  function roundInfo(state, n) { return schedule(state).find(r => Number(r.round) === Number(n)) || null; }
  function roundName(state, n) {
    const r = roundInfo(state, n);
    if (r && r.name) return r.name;
    const names = (state.autoResults && state.autoResults.roundNames) || {};
    return names[n] || names[String(n)] || `Round ${n}`;
  }
  function totalRounds(state) { return schedule(state).length || Number((state.meta && state.meta.totalRounds) || 0); }
  function firstRaceAt(state) { const s = schedule(state); return s.length ? Number(s[0].startsAt) : 0; }
  function lastRaceAt(state) { const s = schedule(state); return s.length ? Number(s[s.length - 1].startsAt) : 0; }
  function seasonOver(state, now) {
    const total = totalRounds(state);
    if (!total) return false;
    const done = scoredRounds(state).filter(r => Number(r.round) <= total).length;
    if (done >= total) return true;
    const last = lastRaceAt(state);
    return !!last && now > last + 4 * DAY;   // finale passed and results never came
  }
  function autoDraftOpensAt(state) {
    const first = firstRaceAt(state);
    if (!first) return 0;
    const lead = Number(settings(state).draftLeadDays) || 6;
    const z = zoned(first - lead * DAY, LEAGUE_TZ);
    return zonedToUtc(z.y, z.mo, z.d, 18, 0, LEAGUE_TZ);
  }
  // The draft is never scheduled — Jaren starts it by hand. (Kept as a function
  // so older code paths simply see "no date".)
  function draftOpensAt(state) { return 0; }
  // The league's phase drives what every screen shows and what's automatic:
  //   setup   — no season known yet
  //   signup  — season set up, draft not open (joining is open)
  //   draft   — draft live
  //   season  — draft done, races being run
  //   done    — the season is over; the next one gets set up automatically
  function phase(state, now) {
    now = now || Date.now();
    const ds = draftStatus(state);
    const key = state.season && state.season.key;
    let p;
    if (!key || !schedule(state).length) p = "setup";
    else if (seasonOver(state, now)) p = "done";
    else if (ds.complete || ds.seasonUnderway) p = "season";
    else if (ds.open) p = "draft";
    else p = "signup";
    return {
      phase: p,
      joinOpen: p === "setup" || p === "signup" || p === "done",
      draftOpensAt: draftOpensAt(state),
      firstRaceAt: firstRaceAt(state),
      lastRaceAt: lastRaceAt(state),
      turnSince: p === "draft" ? turnSince(state) : 0,
      draft: ds
    };
  }
  // When the team on the clock got its turn (for reminders — there's no timer).
  function turnSince(state) {
    const ds = draftStatus(state);
    if (!ds.open || !ds.next) return 0;
    const lastAt = (state.draftPicks || []).reduce((m, p) => Math.max(m, Number(p.at) || 0), 0);
    return Math.max(Number(ds.openedAt) || 0, lastAt);
  }
  function nextRound(state, now) {
    now = now || Date.now();
    const scored = new Set(scoredRounds(state).map(r => Number(r.round)));
    return schedule(state).find(r => !scored.has(Number(r.round)) && Number(r.startsAt) + 6 * HOUR > now) || null;
  }
  function seriesLabel(series) { return SERIES_LABEL[series] || "Season"; }
  function seasonTitle(state) {
    const s = state.season || {};
    return s.year ? `${s.year} ${seriesLabel(s.series)}` : "";
  }

  // ─── Season changeover ────────────────────────────────────────────────────
  // Archive the season into League History and clear the board for a new draft.
  // A few end-of-season honours (shown in History).
  function seasonAwards(state, rounds) {
    const best = {}, add = (k, teamId, v, extra) => { if (v > 0 && (!best[k] || v > best[k].v)) best[k] = Object.assign({ teamId, v }, extra || {}); };
    const totals = {};
    rounds.forEach(rr => {
      const sc = scoreRound(state, rr);
      Object.entries(sc.lines).forEach(([tid, l]) => {
        tid = Number(tid);
        add("race", tid, l.total, { round: Number(rr.round) });
        const t = totals[tid] || (totals[tid] = { rev: 0, wc: 0, hs: 0, sub: 0 });
        if (l.reverse) t.rev += l.reverse.pts;
        l.slots.forEach(s => { if (s.wc) t.wc++; if (s.hs) t.hs++; if (s.usedStandby) t.sub += s.pts; });
      });
    });
    Object.entries(totals).forEach(([tid, t]) => { tid = Number(tid); add("rev", tid, t.rev); add("wc", tid, t.wc); add("hs", tid, t.hs); add("sub", tid, t.sub); });
    const name = id => teamName(state, id);
    const out = [];
    if (best.race) out.push({ k: "Best night", who: name(best.race.teamId), what: `${best.race.v} pts at ${roundName(state, best.race.round)}` });
    if (best.rev) out.push({ k: "Reverse Pick of the year", who: name(best.rev.teamId), what: `${best.rev.v} pts` });
    if (best.wc) out.push({ k: "Most wildcards", who: name(best.wc.teamId), what: `${best.wc.v}` });
    if (best.hs) out.push({ k: "Most holeshots", who: name(best.hs.teamId), what: `${best.hs.v}` });
    if (best.sub) out.push({ k: "Best sub work", who: name(best.sub.teamId), what: `${best.sub.v} pts` });
    return out;
  }
  function archiveSeason(state, now) {
    recalcAll(state);
    const rounds = scoredRounds(state);
    if (rounds.length) {
      const table = standings(state);
      const s = settings(state);
      const season = state.season || {};
      if (!Array.isArray(state.seasonHistory)) state.seasonHistory = [];
      const awards = seasonAwards(state, rounds);
      state.seasonHistory.push({
        id: `${season.key || (state.meta && state.meta.season)}-${now}`,
        year: season.year || (state.meta && state.meta.season),
        type: season.series === "mx" ? "motocross" : season.series === "smx" ? "smx" : "supercross",
        endedAt: now,
        teams: table.map(r => ({ id: r.teamId, name: r.name, totalPoints: r.total })),
        rosters: (state.teams || []).map(t => ({ id: t.id, picks: (state.draftPicks || []).filter(p => Number(p.teamId) === t.id).map(p => ({ round: p.round, name: riderName(state, p.riderId) })) })),
        roundNames: Object.fromEntries(schedule(state).map(r => [r.round, r.name])),
        rounds: rounds.length,
        awards
      });
      // Older entries from before history was compact.
      state.seasonHistory.forEach(h => { delete h.roundResults; delete h.riderStats; });
      if (state.seasonHistory.length > 90) state.seasonHistory = state.seasonHistory.slice(-90);
    }
    state.meta.seasonEndedAt = now;
    state.draftPicks = [];
    state.replacements = [];
    state.roundResults = {};
    state.preWildcards = {};
    if (!state.meta) state.meta = {};
    state.meta.currentRound = 1;
    delete state.meta.draftOpenedAt;
    delete state.meta.draftOpensAtManual;
    delete state.meta.draftCompletedAt;
    delete state.live;
  }

  // ─── "Are you in?" — asked a couple of days after a season ends ──────────
  // Nobody has to rejoin: everyone stays in unless they say "No thanks", which
  // moves their team to state.sittingOut (name and colour kept for later).
  function rollcallOpen(state, now) {
    const rc = state.rollcall;
    return !!(rc && rc.asked && state.season && rc.season === state.season.key && phase(state, now || Date.now()).phase === "signup");
  }
  function rollcallDue(state, now) {
    const ended = Number(state.meta && state.meta.seasonEndedAt) || 0;
    const first = firstRaceAt(state);
    if (!state.season || !state.season.key) return false;
    if (state.rollcall && state.rollcall.season === state.season.key && state.rollcall.asked) return false;
    if (phase(state, now).phase !== "signup") return false;
    if (!ended) return true;   // first season on this app → ask right away
    return now >= Math.min(ended + 2 * DAY, first ? first - 5 * DAY : Infinity);
  }
  // A team is "in" for the season once someone has said so in the app
  // (Jaren's own team is always in). Only "in" teams make the draft.
  function rollcallAnswers(state) {
    const rc = state.rollcall;
    return rc && state.season && rc.season === state.season.key ? (rc.answers || {}) : {};
  }
  function isIn(state, teamId) { return Number(teamId) === 1 || rollcallAnswers(state)[Number(teamId)] === "in"; }
  function openRollcall(state, now) { state.rollcall = { season: state.season.key, openedAt: now, asked: true, answers: rollcallAnswers(state) }; }
  function setInOut(state, teamId, answer) {
    teamId = Number(teamId);
    const key = state.season && state.season.key;
    if (!state.rollcall || state.rollcall.season !== key) state.rollcall = { season: key, openedAt: Date.now(), answers: {} };
    if (!state.rollcall.answers) state.rollcall.answers = {};
    state.rollcall.answers[teamId] = answer;
    if (!Array.isArray(state.sittingOut)) state.sittingOut = [];
    if (answer === "out") {
      const t = team(state, teamId);
      if (t) { state.teams = state.teams.filter(x => x.id !== teamId); state.sittingOut = state.sittingOut.filter(x => x.id !== teamId).concat([t]); }
      state.draftOrder = (state.draftOrder || []).filter(x => Number(x) !== teamId);
    } else {
      const t = state.sittingOut.find(x => x.id === teamId);
      if (t) { state.sittingOut = state.sittingOut.filter(x => x.id !== teamId); state.teams.push(t); }
      if (!(state.draftOrder || []).map(Number).includes(teamId)) (state.draftOrder = state.draftOrder || []).push(teamId);
    }
  }

  // Set up a new season from its schedule. `pool` (optional) is a ranked rider
  // list [{name, team, score}] built from last year's results.
  function startSeason(state, plan, pool) {
    if (!state.meta) state.meta = {};
    state.season = {
      key: plan.key, series: plan.series, year: plan.year,
      rounds: plan.rounds.map(r => ({ round: r.round, name: r.name, venue: r.venue || "", city: r.city || "", state: r.state || "", date: r.date, startsAt: r.startsAt, tz: r.tz || "" }))
    };
    if (!state.autoResults) state.autoResults = {};
    state.autoResults.seasonKey = plan.key;
    state.autoResults.ingested = {};
    state.autoResults.roundNames = Object.fromEntries(plan.rounds.map(r => [r.round, r.name]));
    state.meta.season = plan.year;
    state.meta.totalRounds = plan.rounds.length;
    state.meta.currentRound = 1;
    delete state.meta.draftOpenedAt;
    delete state.meta.draftOpensAtManual;
    delete state.meta.draftOpensAt;
    delete state.meta.draftReminded;
    delete state.meta.draftLateWarned;
    delete state.meta.draftCompletedAt;
    delete state.meta.entryCheckedAt;
    if (pool && pool.length) applyPool(state, pool);
  }
  // Merge a ranked rider list into the pool. Riders keep their ids (so aliases
  // and history still match); riders who didn't make the list are dropped.
  function applyPool(state, pool) {
    const old = state.riders || [];
    let nextId = old.reduce((m, r) => Math.max(m, r.id), 0) + 1;
    const riders = [];
    pool.forEach((p, i) => {
      const name = titleCaseName(p.name);
      if (isKeptOut(state, name)) return;
      const found = old.find(r => normName(r.name) === normName(name)) || resolveRider(state, p.name);
      if (riders.some(r => normName(r.name) === normName(name))) return;
      const r = { id: found ? found.id : nextId++, name: found ? found.name : name, realTeam: p.team || (found && found.realTeam) || "", rank: i + 1 };
      if (found && found.photo !== undefined) { r.photo = found.photo; r.photoAt = found.photoAt || 0; if (found.photoManual) r.photoManual = true; }
      riders.push(r);
    });
    const keep = new Set(riders.map(r => r.id));
    state.riders = riders;
    state.riderAliases = (state.riderAliases || []).filter(a => keep.has(Number(a.riderId)));
  }

  function shuffle(arr, rng) {
    rng = rng || Math.random;
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  // Open the draft: random order, clock starts.
  function openDraft(state, now, rng) {
    if (!state.meta) state.meta = {};
    // Anyone who never said they're in sits this season out.
    if (state.rollcall && state.season && state.rollcall.season === state.season.key) {
      const out = (state.teams || []).filter(t => !isIn(state, t.id));
      if (out.length) {
        state.sittingOut = (state.sittingOut || []).filter(x => !out.some(o => o.id === x.id)).concat(out);
        state.teams = state.teams.filter(t => isIn(state, t.id));
      }
    }
    const ids = (state.teams || []).map(t => t.id);
    state.draftOrder = shuffle(ids, rng);
    state.meta.draftOpenedAt = now;
    state.meta.draftOrderDrawnAt = now;
  }
  function addPick(state, teamId, round, riderId, now, extra) {
    if (!state.draftPicks) state.draftPicks = [];
    state.draftPicks.push(Object.assign({ teamId: Number(teamId), round: Number(round), riderId: Number(riderId), at: now || Date.now() }, extra || {}));
  }

  // ─── Applying a race's results ────────────────────────────────────────────
  // rows: [{position, name, starts:[moto1Start, moto2Start]}]. Unknown top-22
  // finishers join the pool. Draws the wildcard (or uses the announced one),
  // reshuffles until somebody hits it, and announces next round's wildcard.
  function applyResults(state, round, rows, opts) {
    opts = opts || {};
    const rng = opts.rng || Math.random;
    const now = opts.now || Date.now();
    const s = settings(state);
    const lo = Number(s.wildcardMin) || 10, hi = Number(s.wildcardMax) || 18;
    const draw = () => lo + Math.floor(rng() * (hi - lo + 1));
    if (!state.roundResults) state.roundResults = {};

    const positions = {}, used = new Set(), added = [];
    rows.forEach(row => {
      const pos = Number(row.position);
      if (pos < 1 || pos > 22 || used.has(pos)) return;
      let r = resolveRider(state, row.name);
      if (!r) { r = addRider(state, row.name); added.push(r.name); }
      if (!Object.prototype.hasOwnProperty.call(positions, r.id)) { positions[r.id] = pos; used.add(pos); }
    });
    if (Object.keys(positions).length < 10) return null;

    const hs = [0, 0, 0];
    const races = Math.max(1, (opts.holeshotNames || []).length, ...rows.map(r => (r.starts || []).length));
    for (let m = 0; m < 3; m++) {
      const lead = rows.find(r => r.starts && Number(r.starts[m]) === 1);
      const r = lead ? resolveRider(state, lead.name) : null;
      if (r) hs[m] = r.id;
    }
    (opts.holeshotNames || []).forEach((nm, i) => {
      if (hs[i]) return;
      const r = resolveRider(state, nm);
      if (r) hs[i] = r.id;
    });

    const existing = state.roundResults[round] || {};
    let wildcard = Number(existing.wildcardPosition) || Number((state.preWildcards || {})[round]) || 0;
    const preset = !!wildcard && wildcard >= lo && wildcard <= hi;
    if (!preset) wildcard = draw();

    state.roundResults[round] = {
      submitted: true, round: Number(round), positions,
      holeshotRiderId: hs[0], holeshotRiderId2: hs[1], holeshotRiderId3: hs[2],
      tripleCrown: races === 3,
      wildcardPosition: wildcard, wildcardReshuffle: 0,
      autoSubmitted: !opts.manual, source: opts.source || "", sourceEventName: opts.eventName || "",
      submittedAt: existing.submittedAt || now
    };
    if (state.preWildcards) delete state.preWildcards[round];
    recalcAll(state);

    const rr = state.roundResults[round];
    const trail = [wildcard];
    if (!wildcardPaid(state, rr)) {
      const tried = new Set([wildcard]);
      for (;;) {
        const avail = [];
        for (let p = lo; p <= hi; p++) if (!tried.has(p)) avail.push(p);
        if (!avail.length) break;
        const pick = avail[Math.floor(rng() * avail.length)];
        tried.add(pick);
        rr.wildcardReshuffle = pick;
        trail.push(pick);
        recalcAll(state);
        if (wildcardPaid(state, rr)) break;
      }
      if (!wildcardPaid(state, rr)) { rr.wildcardReshuffle = 0; trail.length = 1; recalcAll(state); }
    }

    // Announce next round's wildcard
    const total = totalRounds(state);
    const next = Number(round) + 1;
    let nextWildcard = 0;
    if (!state.meta) state.meta = {};
    if (Number(round) >= Number(state.meta.currentRound || 1) && Number(round) < total) state.meta.currentRound = next;
    if (next <= total && !(state.roundResults[next] && state.roundResults[next].positions)) {
      nextWildcard = Number((state.roundResults[next] || {}).wildcardPosition) || Number((state.preWildcards || {})[next]) || draw();
      if (!state.preWildcards) state.preWildcards = {};
      state.preWildcards[next] = nextWildcard;
    }
    const winners = (state.teams || []).filter(t => rr.teamFlags && rr.teamFlags[t.id] && rr.teamFlags[t.id].wc).map(t => t.name);
    return { round: Number(round), added, holeshots: hs.filter(Boolean).map(id => riderName(state, id)), trail, winners, nextWildcard, preset };
  }
  // Round 1 has no race before it to announce its wildcard, so it's drawn the
  // moment the draft is complete (not before — nobody drafts around it).
  // Returns the spot if it was drawn just now, else 0.
  function announceFirstWildcard(state, rng) {
    if (!state.season || !state.season.key || !draftStatus(state).complete) return 0;
    if ((state.roundResults || {})[1] || Number((state.preWildcards || {})[1])) return 0;
    const s = settings(state);
    const lo = Number(s.wildcardMin) || 10, hi = Number(s.wildcardMax) || 18;
    const pos = lo + Math.floor((rng || Math.random)() * (hi - lo + 1));
    if (!state.preWildcards) state.preWildcards = {};
    state.preWildcards[1] = pos;
    return pos;
  }
  // The wildcard everyone sees for an upcoming round.
  function announcedWildcard(state, round) {
    const rr = (state.roundResults || {})[round];
    if (rr && rr.wildcardPosition) return Number(rr.wildcardPosition);
    return Number((state.preWildcards || {})[round]) || 0;
  }
  // Live points mid-race: score the running order as if it were final.
  function liveScores(state, board) {
    const live = board || state.live;
    if (!live || !live.positions) return null;
    const rr = {
      positions: live.positions,
      wildcardPosition: announcedWildcard(state, live.round),
      holeshotRiderId: Number(live.holeshotRiderId) || 0
    };
    const sc = scoreRound(state, rr);
    const rows = (state.teams || []).map(t => ({ teamId: t.id, name: t.name, pts: sc.teamPoints[t.id] || 0, lines: sc.lines[t.id] }))
      .sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name));
    return { rows, wildcard: rr.wildcardPosition };
  }

  // ═══ Reading the official pages (plain text parsing — works anywhere) ═════
  const ENT = { "&amp;": "&", "&#038;": "&", "&#38;": "&", "&nbsp;": " ", "&#039;": "'", "&#39;": "'", "&apos;": "'", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&#8211;": "–", "&#8217;": "'" };
  function decode(s) { return String(s || "").replace(/&[#a-z0-9]+;/gi, m => ENT[m.toLowerCase()] || m); }
  function text(html) { return decode(String(html || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim(); }
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const TZ_ABBR = { pt: "America/Los_Angeles", mt: "America/Denver", ct: "America/Chicago", et: "America/New_York" };
  const STATE_TZ = { CA: "America/Los_Angeles", WA: "America/Los_Angeles", OR: "America/Los_Angeles", NV: "America/Los_Angeles", CO: "America/Denver", UT: "America/Denver", AZ: "America/Phoenix", NM: "America/Denver", TX: "America/Chicago", MN: "America/Chicago", MO: "America/Chicago", TN: "America/Chicago", AL: "America/Chicago", OK: "America/Chicago", KS: "America/Chicago", IL: "America/Chicago", WI: "America/Chicago", LA: "America/Chicago" };

  // supermotocross.com/schedule → season plans { key, series, year, rounds[] }.
  // Published months ahead, which is what lets the league set itself up early.
  function parseSmxSchedule(html) {
    const parts = String(html || "").split(/<div class="event-item ([^"]*)">/);
    const items = [];
    let lastYear = 0, lastMo = 0;
    for (let i = 1; i < parts.length; i += 2) {
      const cls = parts[i], b = parts[i + 1].split(/<div class="event-item /)[0];
      const series = /\bsx\b/.test(cls) ? "sx" : /\bmx\b/.test(cls) ? "mx" : /\bsmx\b/.test(cls) ? "smx" : "";
      const g = re => { const m = b.match(re); return m ? decode(m[1]).trim() : ""; };
      const smxRound = Number(g(/class="round">\s*Round\s+(\d+)/i)) || 0;
      const venue = g(/class="venue">([^<]*)/);
      const location = g(/class="location">([^<]*)/);
      const dateTxt = (b.match(/<h3 class="date countdown-date">([^<]+)<\/h3>/) || [])[1] || "";
      const dm = dateTxt.trim().toLowerCase().match(/(\d{1,2})\s+([a-z]{3})/);
      const tm = b.match(/class="time">\s*(\d{1,2}):(\d{2})\s*([ap]m)\s*<span>\s*([a-z]{2})\s*</i);
      // Year: from the season artwork ("sx-meta-2027.jpg") or ticket links — not
      // from upload folders, which carry the year an image was uploaded.
      const ym = b.match(/meta-(20\d\d)/) || b.match(/-[a-z]{3}-\d{1,2}-(20\d\d)\//) || b.match(/promotocross\.com\/(20\d\d)\//) || b.match(/\/(20\d\d)-[a-z]/);
      let year = ym ? Number(ym[1]) : 0;
      const label = g(/class="round">([^<]*)/);
      if (!series || !dm) continue;
      const mo = MONTHS[dm[2]], d = Number(dm[1]);
      if (series === "smx") {
        // Playoffs: venues are often TBA for months and the artwork is reused
        // from last year, so the year comes from the race listed before it.
        if (!lastYear || !/playoff|final/i.test(label)) continue;
        year = mo >= lastMo ? lastYear : lastYear + 1;
      } else {
        if (!smxRound || !year || /TBA/i.test(venue)) continue;
      }
      lastYear = year; lastMo = mo;
      const city = location.split(",")[0].trim();
      const st = (location.split(",")[1] || "").trim().toUpperCase();
      const tz = tm ? (TZ_ABBR[tm[4].toLowerCase()] || "America/New_York") : (STATE_TZ[st] || "America/New_York");
      let h = tm ? (Number(tm[1]) % 12) + (tm[3].toLowerCase() === "pm" ? 12 : 0) : series === "mx" ? 13 : 19;
      const mi = tm ? Number(tm[2]) : 0;
      const startsAt = zonedToUtc(year, mo, d, h, mi, tz);
      items.push({ series, smxRound, label, venue: /TBA/i.test(venue) ? "" : venue, city: /TBA/i.test(city) ? "" : city, state: st, tz, date: `${year}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`, startsAt, year });
    }
    const plans = {};
    items.forEach(it => {
      // A season is named for the year its first race runs in (MX/SX never cross New Year).
      const key = `${it.year}-${it.series}`;
      (plans[key] = plans[key] || { key, series: it.series, year: it.year, rounds: [] }).rounds.push(it);
    });
    return Object.values(plans).map(p => {
      p.rounds.sort((a, b) => a.startsAt - b.startsAt);
      const cityCount = {};
      p.rounds.forEach(r => { cityCount[r.city] = (cityCount[r.city] || 0) + 1; });
      const seen = {};
      p.rounds.forEach((r, i) => {
        r.round = i + 1;
        if (p.series === "smx") {
          r.name = /final/i.test(r.label) ? "SMX Final" : r.label.replace(/^SMX\s*/i, "");
        } else if (p.series === "sx") {
          seen[r.city] = (seen[r.city] || 0) + 1;
          r.name = cityCount[r.city] > 1 ? `${r.city} ${seen[r.city]}` : r.city;
        } else {
          r.name = r.venue.replace(/\s+National$/i, "") || r.city;
        }
      });
      p.first = p.rounds[0].startsAt;
      p.last = p.rounds[p.rounds.length - 1].startsAt;
      return p;
    }).filter(p => p.rounds.length >= (p.series === "smx" ? 2 : 5));
  }

  // results.<series>.com /events/ page → [{id, name, date:"YYYY-MM-DD", ms}]
  function parseResultsEvents(html) {
    const out = [], seen = new Set();
    String(html || "").replace(/<tr[\s\S]*?<\/tr>/gi, row => {
      const links = [...row.matchAll(/view_event&(?:amp;)?id=(\d+)"[^>]*>([\s\S]*?)<\/a>/g)];
      const withName = links.find(l => text(l[2])) || links[0];
      const m = withName && [null, withName[1], text(withName[2])];
      if (!m || seen.has(m[1])) return row;
      const dm = text(row).match(/([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),\s+(\d{4})/);
      if (!dm) return row;
      seen.add(m[1]);
      const mo = MONTHS[dm[1].toLowerCase()];
      const date = `${dm[3]}-${String(mo).padStart(2, "0")}-${String(dm[2]).padStart(2, "0")}`;
      out.push({ id: m[1], name: m[2], date, ms: Date.UTC(+dm[3], mo - 1, +dm[2]) });
      return row;
    });
    return out;
  }
  function parseEventClassIds(html) {
    const ids = [], re = /box_score_report&(?:amp;)?id=\d+&(?:amp;)?class_id=(\d+)(?!\S*export)/g;
    let m;
    while ((m = re.exec(html))) if (!ids.includes(m[1])) ids.push(m[1]);
    return ids;
  }
  function tables(html) { return String(html || "").match(/<table[\s\S]*?<\/table>/gi) || []; }
  function cells(rowHtml, tag) {
    const re = tag === "th" ? /<th\b([^>]*)>([\s\S]*?)<\/th>/gi : /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    const out = [];
    let m;
    while ((m = re.exec(rowHtml))) out.push({ attrs: m[1], text: text(m[2]) });
    return out;
  }
  function rowsOf(tableHtml) { return tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || []; }
  // Nesting-aware split: the first top-level table's rows, and a row's own
  // cells (the motocross points table nests per-moto tables inside cells).
  function splitTop(html, tag, from) {
    const re = new RegExp(`<(/?)(table|${tag})\\b[^>]*>`, "gi");
    re.lastIndex = from || 0;
    const out = [];
    let depth = 0, start = -1, m;
    while ((m = re.exec(html))) {
      const close = m[1] === "/", t = m[2].toLowerCase();
      if (t === "table") { depth += close ? -1 : 1; if (depth < 0) break; continue; }
      if (depth !== 0) continue;
      if (!close && start < 0) start = m.index;
      else if (close && start >= 0) { out.push(html.slice(start, re.lastIndex)); start = -1; }
    }
    return out;
  }
  function topTableRows(html) {
    const i = String(html || "").search(/<table\b/i);
    if (i < 0) return [];
    const inner = html.indexOf(">", i) + 1;
    return splitTop(html, "tr", inner);
  }
  function topCells(rowHtml, tag) {
    const inner = rowHtml.indexOf(">") + 1;
    return splitTop(rowHtml, tag, inner).map(c => ({ text: text(c.replace(/^<[^>]*>/, "")) }));
  }
  // Box score: POS | # | BIKE | RIDER | QUAL | START×N | LAPS LED×N | FINISH×N | POINTS
  function parseBoxScore(html) {
    const ts = tables(html);
    const box = ts.find(t => { const th = cells(t, "th").map(c => c.text.toUpperCase()); return th.includes("QUAL") && th.includes("RIDER"); }) || ts[0];
    const rows = [];
    if (!box) return rows;
    rowsOf(box).forEach(tr => {
      const tds = cells(tr, "td");
      if (tds.length < 9) return;
      const pos = parseInt(tds[0].text, 10);
      if (!pos || pos < 1 || pos > 99) return;
      const nameCell = tds.find(c => /\bw-100\b/.test(c.attrs)) || tds[3];
      const name = nameCell ? nameCell.text : "";
      if (!/[A-Za-z]/.test(name)) return;
      const motos = Math.floor((tds.length - 6) / 3);
      const starts = [];
      for (let i = 0; i < motos; i++) starts.push(parseInt(tds[5 + i].text, 10) || 0);
      rows.push({ position: pos, name, starts });
    });
    return rows;
  }
  // Links to the season points tables on an event page → [{id, label}]
  function parseSeriesLinks(html) {
    const found = [];
    const re = /<a[^>]+href="([^"]*view_series_points[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html))) {
      if (/export/i.test(m[1])) continue;
      const id = (decode(m[1]).match(/[?&]id=(\d+)/) || [])[1];
      if (!id) continue;
      const label = text(m[2]);
      const ex = found.find(f => f.id === id);
      if (ex) { if (!ex.label && label) ex.label = label; continue; }
      found.push({ id, label });
    }
    const rank = f => {
      if (/manufacturer/i.test(f.label)) return 9;
      let s = 4;
      if (/450/.test(f.label)) s -= 2;
      if (/combined|smx|wmx|250|east|west/i.test(f.label)) s += 3;
      return s;
    };
    return found.sort((a, b) => rank(a) - rank(b));
  }
  // Season points table → { byRound: {n: rows}, totals: [{name, points}] }
  function parseSeriesTable(html) {
    const trs = topTableRows(html);
    if (!trs.length) return null;
    const head = trs.find(tr => /<th\b/i.test(tr));
    if (!head) return null;
    const ths = topCells(head, "th").map(c => c.text);
    const riderIdx = ths.findIndex(x => /^rider$/i.test(x));
    const ptsIdx = ths.findIndex(x => /^(points|pts|total)$/i.test(x));
    if (riderIdx < 0) return null;
    const cols = [];
    ths.forEach((x, i) => { const m = x.match(/^(\d+)\s*:\s*(.+)$/); if (m) cols.push({ idx: i, round: Number(m[1]), name: m[2].trim() }); });
    const byRound = {}, totals = [];
    cols.forEach(c => { byRound[c.round] = []; });
    trs.forEach(tr => {
      if (/<th\b/i.test(tr)) return;
      const tds = topCells(tr, "td");
      if (tds.length !== ths.length) return;
      const name = tds[riderIdx].text;
      if (!/[A-Za-z]/.test(name)) return;
      let starts = 0;
      cols.forEach(c => {
        const m = tds[c.idx].text.match(/(\d+)\s*(?:st|nd|rd|th)\b/i);
        if (m) { byRound[c.round].push({ position: Number(m[1]), name, starts: [] }); starts++; }
      });
      const points = ptsIdx >= 0 ? Number((tds[ptsIdx].text.match(/\d+/) || [0])[0]) : 0;
      totals.push({ name, points, starts });
    });
    return { byRound, totals, columns: cols };
  }
  // Season totals only (rider + points) — a single cheap pass, for the rider pool.
  // Official entry list (LiveTime): one table per class. → { "450": [{ num, name }], ... }
  function parseEntryList(html) {
    const out = {};
    const parts = String(html || "").split(/<h2[^>]*>/i).slice(1);
    parts.forEach(p => {
      const head = decode(p.slice(0, p.indexOf("<")).trim());
      const m = head.match(/^(\d{3})\b.*entry list/i);
      if (!m) return;
      const list = out[m[1]] || (out[m[1]] = []);
      for (const row of p.matchAll(/<tr>\s*<td[^>]*>\s*<div class="car_number"[^>]*>([^<]*)<\/div>[\s\S]*?<td class="text-nowrap">([^<]+)<\/td>/g)) {
        list.push({ num: decode(row[1]).trim(), name: decode(row[2]).trim() });
      }
    });
    return out;
  }
  function parseSeriesTotals(html) {
    const out = [];
    const re = /<td class="w-100[^"]*">([^<]+)<\/td>\s*<td[^>]*>\s*(\d+)\s*<\/td>/g;
    let m;
    while ((m = re.exec(html))) out.push({ name: decode(m[1]).trim(), points: Number(m[2]) });
    if (out.length) return out;
    const t = parseSeriesTable(html);
    return t ? t.totals : [];
  }
  // supermotocross.com race page: the rider row carrying the holeshot badge
  // A Triple Crown line-up sheet ("450 Race #2") lists the previous race's
  // finishes in its RESULT column as "[4] 17/13:28.578". → {name: position}
  function parseLineupResults(html) {
    const out = {};
    (String(html || "").match(/<tr[\s\S]*?<\/tr>/gi) || []).forEach(tr => {
      const tds = (tr.match(/<td\b[^>]*>[\s\S]*?<\/td>/gi) || []).map(c => text(c));
      if (tds.length < 6) return;
      const m = tds[5].match(/^\s*\[(\d+)\]/);
      if (m && /[A-Za-z]/.test(tds[3])) out[tds[3]] = Number(m[1]);
    });
    return Object.keys(out).length >= 10 ? out : null;
  }
  function parseHoleshotName(html) {
    const i = String(html || "").indexOf("smx-holeshot-badge");
    if (i < 0) return null;
    const start = html.lastIndexOf("<tr", i), end = html.indexOf("</tr>", i);
    if (start < 0 || end < 0) return null;
    const m = html.slice(start, end).match(/class="[^"]*smx-rider-name[^"]*"[^>]*>([\s\S]*?)</);
    return m ? text(m[1]) : null;
  }
  // Official live timing feed (americansupercrosslive / americanmotocrosslive)
  function parseLiveFeed(json) {
    const d = typeof json === "string" ? JSON.parse(json) : json;
    const rows = (d.B || []).map(b => ({ position: Number(b.A), name: String(b.F || "").trim(), laps: Number(b.L) || 0, status: b.S || "", starts: [] }))
      .filter(r => r.position >= 1 && r.position <= 99 && /[A-Za-z]/.test(r.name));
    return { rows, session: String(d.S || ""), event: String(d.E || ""), track: String(d.T || ""), lapsLeft: d.A, timeLeft: d.TL };
  }
  // ═══ Race Day pages (results.supercrosslive.com / promotocross / supermotocross) ═══
  // Event page → the 450 class's sessions: { key: { label, result, sheet } } and
  // the combined qualifying link. Keys: q1 q2 heat1 heat2 lcq main race1-3 moto1-2.
  function parseRdEvent(html) {
    const out = {};
    const keyOf = lab => {
      const l = lab.replace(/\s+/g, " ").trim();
      if (!/^450\b/.test(l) || /unseeded|group [c-z]\b|free practice|box score|entry list|overall|points/i.test(l)) return null;
      let m;
      if ((m = l.match(/qualifying\s*#?\s*([12])\b/i))) return "q" + m[1] + (/group b\b/i.test(l) ? "b" : "");
      if ((m = l.match(/heat\s*#?\s*(\d)/i))) return "heat" + m[1];
      if (/\blcq\b|last chance|wildcard/i.test(l)) return "lcq";
      if ((m = l.match(/(?:race|main event)\s*#\s*([123])/i))) return "race" + m[1];
      if ((m = l.match(/moto\s*#?\s*([12])\b/i))) return "moto" + m[1];
      if (/main event/i.test(l)) return "main";
      return null;
    };
    for (const m of String(html || "").matchAll(/<a[^>]*href="([^"]*\?p=(view_race_result|view_heat_sheet)[^"]*)"[^>]*>([\s\S]{0,160}?)<\/a>/g)) {
      const lab = decode(m[3].replace(/<[^>]+>/g, " ").replace(/-->/g, " ")).trim();
      const k = keyOf(lab);
      if (!k) continue;
      const o = out[k] || (out[k] = { label: lab.replace(/\s+/g, " ") });
      const url = decode(m[1]);
      if (m[2] === "view_race_result") o.result = o.result || url + "&export=csv"; else o.sheet = o.sheet || url;
    }
    const c = String(html || "").match(/href="([^"]*view_combined_round_ranking[^"]*)"[^>]*>\s*(?:<i[^>]*><\/i>)?\s*450 Combined Qualifying/i);
    if (c && !/export=pdf/.test(c[1])) out.combined = { label: "450 Combined Qualifying", result: decode(c[1]) };
    return out;
  }
  // First table of a result / combined / line-up page → rows (only the top of
  // the page is read: race pages carry a megabyte of lap charts below it).
  function parseRdTable(html) {
    html = String(html || "");
    const i = html.indexOf("<table"), j = i >= 0 ? html.indexOf("</table>", i) : -1;
    if (i < 0 || j < 0) return [];
    const t = html.slice(i, j);
    const cells = tr => [...tr.matchAll(/<t([dh])[^>]*>([\s\S]*?)<\/t[dh]>/g)].map(c => decode(c[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    const trs = [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(m => m[1]);
    const head = trs.find(tr => /<th/i.test(tr));
    if (!head) return [];
    const h = cells(head).map(x => x.toUpperCase());
    const col = re => h.findIndex(x => re.test(x));
    const iPos = col(/^(POS|GRID)$/), iName = col(/^RIDER$/), iBest = col(/^BEST LAP/), iGap = col(/^(GAP|INTERVAL)$/), iRes = col(/^RESULT$/);
    if (iPos < 0 || iName < 0) return [];
    const title = n => n.toLowerCase().replace(/(^|[\s\-'])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\bMc([a-z])/g, (m, b) => "Mc" + b.toUpperCase());
    const rows = [];
    trs.forEach(tr => {
      if (/<th/i.test(tr)) return;
      const c = cells(tr);
      const pos = Number(c[iPos]);
      if (!(pos >= 1) || !/[A-Za-z]/.test(c[iName] || "")) return;
      rows.push({ pos, name: title(c[iName]), best: iBest >= 0 ? (c[iBest] || "").replace(/\s*\(.*$/, "") : "", gap: iGap >= 0 ? (c[iGap] || "").replace(/^-+$/, "") : "", result: iRes >= 0 ? c[iRes] || "" : "" });
    });
    return rows;
  }

  // A session's CSV export (2 KB instead of a 1 MB page) → rows with best lap
  // and gap. Qualifying: gap = best lap behind the fastest. Races: time behind
  // the winner on the same lap, else "N laps".
  function parseRdCsv(text, isQual) {
    const lines = String(text || "").trim().split(/\r?\n/);
    if (lines.length < 2 || !/^Pos,/i.test(lines[0])) return [];
    const split = l => { const out = []; let cur = "", q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === "," && !q) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out.map(x => x.trim()); };
    const head = split(lines[0]).map(x => x.toLowerCase());
    const ix = n => head.indexOf(n);
    const iPos = ix("pos"), iF = ix("first name"), iL = ix("last name"), iLT = ix("laps/time"), iFast = ix("fast lap");
    const secs = t => { const p = String(t || "").split(":").map(Number); return p.some(isNaN) || !t ? NaN : p.reduce((a, b) => a * 60 + b, 0); };
    const title = n => n.toLowerCase().replace(/(^|[\s\-'])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\bMc([a-z])/g, (m, b) => "Mc" + b.toUpperCase());
    const rows = lines.slice(1).map(split).map(c => {
      const lt = String(c[iLT] || "").split("/");
      const fl = Number(c[iFast]), best = fl >= 60 ? `${Math.floor(fl / 60)}:${(fl % 60).toFixed(3).padStart(6, "0")}` : c[iFast] || "";
      return { pos: Number(c[iPos]), name: title(`${c[iF] || ""} ${c[iL] || ""}`.trim()), best, laps: Number(lt[0]) || 0, time: secs(lt[1]) };
    }).filter(r => r.pos >= 1 && /[A-Za-z]/.test(r.name)).sort((a, b) => a.pos - b.pos);
    const lead = rows[0];
    rows.forEach((r, k) => {
      if (!k || !lead) { r.gap = ""; return; }
      if (isQual) { const d = secs(r.best) - secs(lead.best); r.gap = isNaN(d) ? "" : d.toFixed(3); return; }
      const down = lead.laps - r.laps;
      r.gap = down > 0 ? `${down} lap${down === 1 ? "" : "s"}` : isNaN(r.time - lead.time) ? "" : (r.time - lead.time).toFixed(3);
    });
    return rows.map(r => ({ pos: r.pos, name: r.name, best: r.best, gap: r.gap }));
  }

  // Qualifying groups (A, B) → one list by best lap; gap = behind the fastest.
  function mergeQualifying(...lists) {
    const secs = t => { const p = String(t || "").split(":").map(Number); return !t || p.some(isNaN) ? Infinity : p.reduce((a, b) => a * 60 + b, 0); };
    const best = {};
    lists.flat().forEach(r => { if (!best[r.name] || secs(r.best) < secs(best[r.name].best)) best[r.name] = r; });
    const all = Object.values(best).sort((a, b) => secs(a.best) - secs(b.best));
    const t0 = all.length ? secs(all[0].best) : 0;
    return all.map((r, i) => Object.assign({}, r, { pos: i + 1, gap: i && isFinite(secs(r.best)) ? (secs(r.best) - t0).toFixed(3) : "" }));
  }

  // Race night: is the 450 main (or Moto 1 / the Triple Crown races) about to
  // start? Read off the live timing feed at round r. → { title, body } or null.
  //   SX: the 450 LCQ is done (or the 250 main / 450 main is on)
  //   Triple Crown: the 450 LCQ is done (or Race 1 is on)
  //   MX / SMX: the 250 Moto 1 (or 450 Moto 1) is on
  function mainSoon(state, r, feed) {
    if (!feed || !r || !feed.session) return null;
    const hay = normName(`${feed.event} ${feed.track}`);
    const ours = [r.city, r.venue, r.name].some(x => { const n = normName(x).split(" ")[0]; return n && n.length > 2 && hay.includes(n); });
    if (!ours) return null;
    const s = feed.session, series = (state.season || {}).series;
    const lcqDone = /450/.test(s) && /\blcq\b|last chance/i.test(s) && Number(feed.lapsLeft) === 0;
    const starting = /450/.test(s) && Number(feed.lapsLeft) > 0 && feed.rows && feed.rows.every(x => !x.laps || x.laps <= 1);
    if (series === "sx" && isTripleCrown(state, r.round)) {
      const race1 = /race\s*#?\s*1\b|main\s*event\s*#?\s*1\b/i.test(s) && /250|450/.test(s);
      if (lcqDone || race1) return { title: "👑 Triple Crown races are next", body: "The line-up is set. Open the Race Day tab for live timing, your riders and the leaderboard through all 3 races." };
    } else if (series === "sx") {
      if (lcqDone || (/250/.test(s) && /main\s*event/i.test(s))) return { title: "🏁 450 main event is next", body: "The line-up is set. Open the Race Day tab for live timing, your riders and the leaderboard." };
      if (/450/.test(s) && /main\s*event/i.test(s)) return { title: starting ? "🏁 450 main event is starting" : "🏁 450 main event is on", body: "Open the Race Day tab for live timing, your riders and the leaderboard." };
    } else {
      if (/250/.test(s) && /moto\s*#?\s*1\b/i.test(s)) return { title: "🏁 450 Moto 1 is next", body: "Open the Race Day tab for live timing, your riders and the leaderboard through both motos." };
      if (/450/.test(s) && /moto\s*#?\s*1\b/i.test(s)) return { title: starting ? "🏁 450 Moto 1 is starting" : "🏁 450 Moto 1 is on", body: "Open the Race Day tab for live timing, your riders and the leaderboard through both motos." };
    }
    return null;
  }
  // A live timing feed → the league's live board for round r, or null when the
  // feed is showing some other race / class / session.
  function liveBoard(state, r, feed) {
    if (!feed || !feed.rows.length || !r) return null;
    const hay = normName(`${feed.event} ${feed.track}`);
    const ours = [r.city, r.venue, r.name].some(x => { const n = normName(x).split(" ")[0]; return n && n.length > 2 && hay.includes(n); });
    const series = (state.season || {}).series;
    const sessionOk = /450/.test(feed.session) && (series === "sx" ? /main\s*event|\brace\b/i.test(feed.session) : /moto/i.test(feed.session));
    const tcm = series === "sx" ? feed.session.match(/(?:#|\brace\s*|main\s*event\s*)([123])\b/i) : null;
    if (!ours || !sessionOk) return null;
    const positions = {};
    feed.rows.forEach(row => {
      if (row.position > 22) return;
      const rd = resolveRider(state, row.name);
      if (rd && !positions[rd.id]) positions[rd.id] = row.position;
    });
    if (Object.keys(positions).length < 5) return null;
    const board = { round: r.round, session: feed.session.replace(/\s*\(.*\)$/, ""), at: Date.now(), positions, lapsLeft: feed.lapsLeft == null ? null : Number(feed.lapsLeft) };
    if (tcm) board.tc = Number(tcm[1]);
    return board;
  }
  // Does an official page's rider list look like ours? (picks the right class)
  function matchCount(state, rows) { return rows.filter(r => r.position <= 22 && resolveRider(state, r.name)).length; }
  function looksComplete(state, rows) {
    return rows && rows.length >= 15 && matchCount(state, rows) >= 6 && [1, 2, 3, 4, 5].every(p => rows.some(r => Number(r.position) === p));
  }

  const api = {
    MIN, HOUR, DAY, LEAGUE_TZ, DEFAULT_SETTINGS, SERIES_LABEL,
    settings, clone, rider, team, riderName, teamName, zoned, zonedToUtc,
    normName, resolveRider, titleCaseName, addRider, keepOut, putBack, isKeptOut, riderInUse, parseEntryList,
    pointsForFinish, reversePointsForFinish, wildcardPositions, standbyChain, teamSlots, reversePick,
    effectiveSlots, scoreRound, recalcAll, holeshotIds, isTripleCrown, parseTripleCrowns, tripleCrownOverall, parseLineupResults, wildcardPaid, scoredRounds, standings,
    pickNumbers, slotFor, standbyPool, addStandby, removeStandby, standbyUsed,
    announceFirstWildcard, draftSequence, draftStatus, pickLabel, draftDoneAt, validatePick, shareFactor, riderAvailability, rankedRiders, autoPickRider,
    daytimeDeadline, schedule, roundInfo, roundName, totalRounds, firstRaceAt, lastRaceAt, seasonOver,
    rollcallOpen, rollcallDue, rollcallAnswers, isIn, openRollcall, setInOut,
    autoDraftOpensAt, draftOpensAt, turnSince, phase, nextRound, seriesLabel, seasonTitle,
    archiveSeason, startSeason, applyPool, shuffle, openDraft, addPick,
    applyResults, announcedWildcard, liveScores,
    decode, text, parseSmxSchedule, parseResultsEvents, parseEventClassIds, parseBoxScore,
    parseSeriesLinks, parseSeriesTable, parseSeriesTotals, liveBoard, parseHoleshotName, parseLiveFeed, mainSoon, parseRdEvent, parseRdTable, parseRdCsv, mergeQualifying, matchCount, looksComplete
  };
  root.LeagueCore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
