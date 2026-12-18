/**
 * rail-proxy — a tiny Cloudflare Worker between the dashboard (GitHub Pages) and the Israel Railways API.
 *
 * Why: rail-api.rail.co.il refuses cross-origin browser calls (CORS), so the static site cannot reach it.
 * The Worker calls it server-side, keeps the subscription key out of the frontend, adds CORS for the site's
 * origin only, and edge-caches answers so many 10-second refreshes cost few upstream calls.
 *
 * Endpoints
 *   GET /health
 *   GET /rail/search?from=4100&to=8800&date=2026-12-18&hour=12:00
 *       → the upstream JSON ({ result: { travels: [...] } }) unchanged.
 *
 * Configuration (wrangler.toml [vars] / secrets)
 *   RAIL_API_KEY     secret  — Ocp-Apim-Subscription-Key for rail-api.rail.co.il
 *   ALLOWED_ORIGINS  var     — comma-separated origins allowed to call (CORS), e.g. https://eithan1710.github.io
 *   CACHE_SECONDS    var     — fresh edge-cache lifetime (default 15)
 *   STALE_SECONDS    var     — how long a last-good answer may be served if the upstream fails (default 300)
 */

const UPSTREAM = 'https://rail-api.rail.co.il/rjpa/api/v1/timetable/searchTrainForMobile';
// rail.co.il sits behind a WAF that rejects requests without a User-Agent.
const USER_AGENT = 'rail-dashboard-proxy/1.0 (+https://github.com/Eithan1710/RailDashboard)';
const UPSTREAM_TIMEOUT_MS = 14_000;

const RE = {
  station: /^\d{1,5}$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  hour: /^([01]\d|2[0-3]):[0-5]\d$/,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const originOk = !origin || allowed.includes(origin);
    const cors = corsHeaders(originOk ? origin : null);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    }
    if (!originOk) return json({ error: 'origin_not_allowed' }, 403, cors);
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, cors);
    if (url.pathname === '/health') return json({ ok: true }, 200, cors);
    if (url.pathname !== '/rail/search') return json({ error: 'not_found' }, 404, cors);

    const q = {
      from: url.searchParams.get('from') || '',
      to: url.searchParams.get('to') || '',
      date: url.searchParams.get('date') || '',
      hour: url.searchParams.get('hour') || '',
    };
    if (!RE.station.test(q.from) || !RE.station.test(q.to) || !RE.date.test(q.date) || !RE.hour.test(q.hour)) {
      return json({ error: 'bad_request', expected: 'from=<id>&to=<id>&date=YYYY-MM-DD&hour=HH:MM' }, 400, cors);
    }
    if (!env.RAIL_API_KEY) return json({ error: 'not_configured' }, 500, cors);

    const freshS = Number(env.CACHE_SECONDS) || 15;
    const staleS = Number(env.STALE_SECONDS) || 300;
    const cache = caches.default;
    const base = `https://rail-proxy.cache/search?from=${q.from}&to=${q.to}&date=${q.date}&hour=${q.hour}`;
    const freshKey = new Request(base);
    const staleKey = new Request(`${base}&stale=1`);

    const hit = await cache.match(freshKey);
    if (hit) return withHeaders(hit, cors, { 'X-Cache': 'HIT' });

    let body, failure;
    try {
      body = await callUpstream(q, env.RAIL_API_KEY);
    } catch (e) {
      failure = e;
    }

    if (body) {
      const stored = (s) => new Response(body, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, s-maxage=${s}` },
      });
      ctx.waitUntil(Promise.all([cache.put(freshKey, stored(freshS)), cache.put(staleKey, stored(staleS))]));
      return new Response(body, {
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Cache': 'MISS' },
      });
    }

    // Upstream failed: serve the last good answer (marked) rather than nothing.
    const stale = await cache.match(staleKey);
    if (stale) return withHeaders(stale, cors, { 'X-Cache': 'STALE', 'X-Upstream-Error': failure.code });
    return json({ error: 'upstream', reason: failure.code, status: failure.status || null }, failure.code === 'rate' ? 429 : 502, cors);
  },
};

class UpstreamError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}

async function callUpstream(q, key) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(UPSTREAM, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'Ocp-Apim-Subscription-Key': key,
      },
      body: JSON.stringify({
        methodName: 'searchTrainLuzForDateTime',
        fromStation: Number(q.from), toStation: Number(q.to),
        date: q.date, hour: q.hour,
        systemType: '1', scheduleType: 'ByDeparture', languageId: 'Hebrew',
      }),
    });
  } catch (e) {
    throw new UpstreamError(e && e.name === 'AbortError' ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (res.status === 429) throw new UpstreamError('rate', 429);
  if (text.trimStart().startsWith('<')) throw new UpstreamError('waf', res.status);
  if (!res.ok) throw new UpstreamError('http', res.status);
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { throw new UpstreamError('invalid', res.status); }
  if (!parsed || !parsed.result || !Array.isArray(parsed.result.travels)) throw new UpstreamError('invalid', res.status);
  return text;
}

function corsHeaders(origin) {
  const h = { Vary: 'Origin' };
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    h['Access-Control-Max-Age'] = '86400';
    h['Access-Control-Expose-Headers'] = 'X-Cache, X-Upstream-Error';
  }
  return h;
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function withHeaders(res, cors, extra) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...cors, ...extra })) h.set(k, v);
  h.set('Cache-Control', 'no-store');
  return new Response(res.body, { status: 200, headers: h });
}
