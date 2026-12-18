// Run: node --test worker/test/
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const ORIGIN = 'https://eithan1710.github.io';
const ENV = { RAIL_API_KEY: 'secret-key', ALLOWED_ORIGINS: ORIGIN, CACHE_SECONDS: '15', STALE_SECONDS: '300' };
const OK_BODY = JSON.stringify({ result: { travels: [{ trains: [{ trainNumber: 521, orignStation: 4100, destinationStation: 8800 }] }] } });

// Minimal stand-ins for the Workers runtime.
let store, upstreamCalls, upstream, pending;
beforeEach(() => {
  store = new Map();
  upstreamCalls = [];
  pending = [];
  upstream = async () => new Response(OK_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
  globalThis.caches = {
    default: {
      match: async (req) => { const v = store.get(req.url); return v ? new Response(v.body, { headers: v.headers }) : undefined; },
      put: async (req, res) => { store.set(req.url, { body: await res.text(), headers: Object.fromEntries(res.headers) }); },
    },
  };
  globalThis.fetch = async (url, init) => { upstreamCalls.push({ url, init }); return upstream(url, init); };
});
const ctx = { waitUntil: (p) => pending.push(p) };
const settle = () => Promise.all(pending);
const req = (path, { origin = ORIGIN, method = 'GET' } = {}) =>
  new Request(`https://rail-proxy.example.workers.dev${path}`, { method, headers: origin ? { Origin: origin } : {} });
const SEARCH = '/rail/search?from=4100&to=8800&date=2026-12-18&hour=12:00';

test('preflight from the site origin is allowed', async () => {
  const r = await worker.fetch(req(SEARCH, { method: 'OPTIONS' }), ENV, ctx);
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('other origins are refused and get no CORS header', async () => {
  const r = await worker.fetch(req(SEARCH, { origin: 'https://evil.example' }), ENV, ctx);
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(upstreamCalls.length, 0);
});

test('bad parameters are rejected without calling upstream', async () => {
  for (const p of ['/rail/search?from=abc&to=8800&date=2026-12-18&hour=12:00',
    '/rail/search?from=4100&to=8800&date=18-12-2026&hour=12:00',
    '/rail/search?from=4100&to=8800&date=2026-12-18&hour=25:00']) {
    const r = await worker.fetch(req(p), ENV, ctx);
    assert.equal(r.status, 400, p);
  }
  assert.equal(upstreamCalls.length, 0);
});

test('search forwards the right request and never leaks the key', async () => {
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(await r.text(), OK_BODY);
  const { url, init } = upstreamCalls[0];
  assert.equal(url, 'https://rail-api.rail.co.il/rjpa/api/v1/timetable/searchTrainForMobile');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'secret-key');
  assert.ok(init.headers['User-Agent']);
  const body = JSON.parse(init.body);
  assert.deepEqual([body.fromStation, body.toStation, body.date, body.hour], [4100, 8800, '2026-12-18', '12:00']);
  for (const [, v] of r.headers) assert.ok(!v.includes('secret-key'));
});

test('second request within the cache window does not hit upstream', async () => {
  await worker.fetch(req(SEARCH), ENV, ctx); await settle();
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.headers.get('X-Cache'), 'HIT');
  assert.equal(upstreamCalls.length, 1);
});

test('WAF/HTML answer becomes a 502, not garbage', async () => {
  upstream = async () => new Response('<html>challenge</html>', { status: 403 });
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.status, 502);
  assert.equal((await r.json()).reason, 'waf');
});

test('upstream 429 is passed on as 429', async () => {
  upstream = async () => new Response('{}', { status: 429 });
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.status, 429);
});

test('upstream failure serves the last good answer, marked STALE', async () => {
  await worker.fetch(req(SEARCH), ENV, ctx); await settle();
  // Expire the fresh entry, keep the stale one.
  for (const k of [...store.keys()]) if (!k.includes('stale=1')) store.delete(k);
  upstream = async () => { throw new TypeError('network down'); };
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-Cache'), 'STALE');
  assert.equal(r.headers.get('X-Upstream-Error'), 'network');
  assert.equal(await r.text(), OK_BODY);
});

test('malformed JSON from upstream is rejected', async () => {
  upstream = async () => new Response('{"result":{}}', { status: 200 });
  const r = await worker.fetch(req(SEARCH), ENV, ctx);
  assert.equal(r.status, 502);
  assert.equal((await r.json()).reason, 'invalid');
});

test('missing key is a clear configuration error', async () => {
  const r = await worker.fetch(req(SEARCH), { ...ENV, RAIL_API_KEY: '' }, ctx);
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, 'not_configured');
});
