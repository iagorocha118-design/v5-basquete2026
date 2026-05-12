const API_KEY = process.env.ODDS_API_KEY || "1662ffb73cce1a2a60e6e0aa2c087bba771bdda119e8ca2ec191ba7805227a97";
const BASE = "https://api.odds-api.io/v3";

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(body));
}

async function getJson(url) {
  const r = await fetch(url);
  const txt = await r.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
  if (!r.ok) {
    throw new Error(data.message || data.error || data.raw || `HTTP ${r.status}`);
  }
  return data;
}

function asArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.events)) return payload.events;
  if (Array.isArray(payload?.results)) return payload.results;
  return [];
}

function n(v) {
  const x = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(x) ? x : null;
}

function getBookmakersList(bookmakersParam) {
  return String(bookmakersParam || "Superbet,Bet365,Unibet")
    .split(",").map(x => x.trim()).filter(Boolean);
}

function findScore(event) {
  const candidates = [event.score, event.scores, event.periodScores, event.period_scores, event.stats, event.result];
  let homeScore = event.homeScore ?? event.home_score ?? null;
  let awayScore = event.awayScore ?? event.away_score ?? null;
  let homeQ1 = event.homeQ1 ?? event.home_q1 ?? null;

  for (const c of candidates) {
    if (!c) continue;
    if (Array.isArray(c)) {
      const q1 = c.find(x => String(x.period || x.name || x.quarter || "").toLowerCase().includes("1"));
      if (q1) {
        homeQ1 = homeQ1 ?? q1.home ?? q1.homeScore ?? q1.home_score ?? null;
      }
    } else if (typeof c === "object") {
      homeScore = homeScore ?? c.home ?? c.homeScore ?? c.home_score ?? null;
      awayScore = awayScore ?? c.away ?? c.awayScore ?? c.away_score ?? null;
      const q1 = c.q1 || c.Q1 || c.firstQuarter || c.first_quarter;
      if (q1) homeQ1 = homeQ1 ?? q1.home ?? q1.homeScore ?? q1.home_score ?? null;
    }
  }
  return { homeScore: n(homeScore), awayScore: n(awayScore), homeQ1: n(homeQ1), hasDetailedScore: homeQ1 != null || homeScore != null };
}

function parseOdds(event, oddsPayload, preferredBookmakers) {
  let best = { odd: null, line: null, market: null, bookmaker: null };
  const oddsObj = oddsPayload || event;
  const bookmakers = oddsObj.bookmakers || event.bookmakers || {};

  if (Array.isArray(bookmakers)) {
    for (const book of bookmakers) {
      const name = book.name || book.bookmaker || book.key || "Bookmaker";
      scanMarkets(name, book.markets || book.odds || [], preferredBookmakers);
    }
  } else if (bookmakers && typeof bookmakers === "object") {
    for (const [name, markets] of Object.entries(bookmakers)) scanMarkets(name, markets, preferredBookmakers);
  }

  function wantedBook(name) {
    if (!preferredBookmakers.length) return true;
    return preferredBookmakers.some(b => String(name).toLowerCase().includes(b.toLowerCase()));
  }

  function scanMarkets(bookmaker, markets) {
    if (!wantedBook(bookmaker)) return;
    if (!Array.isArray(markets)) return;
    for (const m of markets) {
      const mname = String(m.name || m.market || m.key || "").toLowerCase();
      const isGoodMarket = mname.includes("over") || mname.includes("under") || mname.includes("total") || mname.includes("points") || mname.includes("team");
      if (!isGoodMarket && mname && !mname.includes("ml")) continue;
      const oddsRows = Array.isArray(m.odds) ? m.odds : Array.isArray(m.outcomes) ? m.outcomes : [m];
      for (const row of oddsRows) {
        const over = n(row.over ?? row.Over ?? row.home ?? row.price ?? row.odd);
        const line = n(row.max ?? row.line ?? row.point ?? row.total ?? row.hdp);
        if (over && (!best.odd || over > best.odd)) {
          best = { odd: over, line, market: m.name || m.market || m.key || "Odds", bookmaker };
        }
      }
    }
  }

  return best;
}

async function fetchOddsForEvent(eventId, bookmakers) {
  const params = new URLSearchParams({
    apiKey: API_KEY,
    eventId: String(eventId),
    bookmakers: bookmakers.join(",")
  });
  return await getJson(`${BASE}/odds?${params.toString()}`);
}

function normalizeEvent(ev, odds, preferredBookmakers) {
  const score = findScore(ev);
  const parsed = parseOdds(ev, odds, preferredBookmakers);
  return {
    id: ev.id || ev.eventId || ev.event_id,
    league: ev.league || ev.leagueName || ev.competition || ev.sport || "Basketball",
    home: ev.home || ev.homeTeam || ev.home_team || ev.participants?.home || "Casa",
    away: ev.away || ev.awayTeam || ev.away_team || ev.participants?.away || "Fora",
    status: ev.status || ev.state || ev.liveStatus || "Evento",
    clock: ev.date || ev.startTime || ev.commence_time || ev.time || "",
    homeQ1: score.homeQ1,
    homeScore: score.homeScore,
    awayScore: score.awayScore,
    hasDetailedScore: score.hasDetailedScore,
    teamTotalLine: parsed.line,
    teamTotalOdd: parsed.odd,
    market: parsed.market,
    bookmaker: parsed.bookmaker
  };
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return send(res, 200, { ok: true });

  try {
    const sport = req.query.sport || "basketball";
    const limit = Math.min(Number(req.query.limit || 20), 30);
    const preferredBookmakers = getBookmakersList(req.query.bookmakers);

    const eventsParams = new URLSearchParams({
      apiKey: API_KEY,
      sport,
      limit: String(limit)
    });

    let eventsPayload = await getJson(`${BASE}/events?${eventsParams.toString()}`);
    let events = asArray(eventsPayload);

    // Fallback: tenta sports aberto se basketball não vier.
    let debug = { endpoint: "/v3/events", sport, eventsFound: events.length };
    if (!events.length && sport !== "esports") {
      const esportsParams = new URLSearchParams({ apiKey: API_KEY, sport: "esports", limit: String(limit) });
      try {
        eventsPayload = await getJson(`${BASE}/events?${esportsParams.toString()}`);
        events = asArray(eventsPayload);
        debug.fallbackSport = "esports";
        debug.eventsFound = events.length;
      } catch (e) {
        debug.fallbackError = e.message;
      }
    }

    const selectedEvents = events.slice(0, 10);
    let games = [];
    let errors = [];

    for (const ev of selectedEvents) {
      const id = ev.id || ev.eventId || ev.event_id;
      let odds = null;
      if (id) {
        try {
          odds = await fetchOddsForEvent(id, preferredBookmakers);
        } catch (e) {
          errors.push(`odds ${id}: ${e.message}`);
        }
      }
      games.push(normalizeEvent(ev, odds, preferredBookmakers));
    }

    return send(res, 200, {
      connected: true,
      provider: "odds-api.io",
      games,
      warning: games.length ? undefined : "Odds-API.io conectada, mas não retornou eventos compatíveis agora.",
      debug,
      errors
    });
  } catch (e) {
    return send(res, 500, {
      connected: false,
      provider: "odds-api.io",
      games: [],
      error: e.message
    });
  }
};
