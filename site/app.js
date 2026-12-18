/* Israel Rail + Light Rail departures dashboard. No dependencies, no build step. */
'use strict';
(() => {
  // ───────────────────────── configuration ─────────────────────────
  const CONFIG = {
    refreshMs: 10_000,         // data refresh cycle
    windowMin: 60,             // show departures in the next N minutes
    rail: {
      base: 'https://rail-api.rail.co.il',
      // Public subscription key shipped in rail.co.il's own website bundle. Unofficial; it can rotate.
      // Override without redeploying: open the app once with ?railKey=NEWKEY (saved on the device).
      key: '5e64d66cf03f4547bcac5de2de06b566',
      // Optional CORS relay prefix, e.g. 'https://my-relay.example/?url='. Empty = call the API directly.
      // Override with ?railProxy=... (saved on the device). Use ?railProxy= (empty) to clear.
      proxy: '',
      timeoutMs: 15_000,
      staleMs: 45_000,
      // The live API is blocked by CORS for browser origins other than rail.co.il. After such a refusal the app
      // shows the official timetable and only re-probes the live API every few minutes (or uses ?railProxy=).
      blockedRetryMs: 5 * 60_000,
    },
    stride: {
      base: 'https://open-bus-stride-api.hasadna.org.il',
      refetchMs: 120_000,      // scheduled (GTFS) data — no need to re-download every 10 s
      aheadMin: 240,
      timeoutMs: 15_000,
      staleMs: 6 * 60_000,
      retryMs: 20_000,         // after a failure (the community server is sometimes overloaded)
    },
    rateLimitBackoffMs: 60_000,
  };

  const KA = 'קרית אריה'; // GTFS spelling (normalised, see norm())
  const GROUPS = [
    // from/to: Israel Railways station IDs (live API). gFrom/gTo: the same stations' GTFS stop codes (timetable).
    { id: 'g1', kind: 'rail', from: 4100, to: 8800, gFrom: 17040, gTo: 17094, a: 'בני ברק', b: 'ראש העין צפון' },
    { id: 'g2', kind: 'rail', from: 8800, to: 4170, gFrom: 17094, gTo: 17042, a: 'ראש העין צפון', b: 'קריית אריה' },
    { id: 'g3', kind: 'rail', from: 4170, to: 8800, gFrom: 17042, gTo: 17094, a: 'קריית אריה', b: 'ראש העין צפון' },
    // Red Line stops (GTFS stop codes): Kiryat Arye 36307 (R2/R3 terminus), Ben Gurion (Bnei Brak) 20717.
    // Direction is taken from the route's long name "ORIGIN<->DESTINATION-dir".
    { id: 'g4', kind: 'lrt', stop: 36307, a: 'קריית אריה', b: 'בן גוריון',
      want: (r) => routeEnd(r, 0).startsWith(KA) && r.pickup_type !== 1 },
    { id: 'g5', kind: 'lrt', stop: 20717, a: 'בן גוריון', b: 'קריית אריה',
      want: (r) => routeEnd(r, 1).startsWith(KA) && r.pickup_type !== 1 },
  ];

  // Device-level overrides (?railKey= / ?railProxy=), persisted in localStorage.
  try {
    const p = new URLSearchParams(location.search);
    const ov = JSON.parse(localStorage.getItem('dash:cfg') || '{}');
    let changed = false;
    if (p.has('railKey')) { ov.key = p.get('railKey'); changed = true; }
    if (p.has('railProxy')) { ov.proxy = p.get('railProxy'); changed = true; }
    if (changed) {
      localStorage.setItem('dash:cfg', JSON.stringify(ov));
      history.replaceState(null, '', location.pathname);
    }
    if (ov.key) CONFIG.rail.key = ov.key;
    if (typeof ov.proxy === 'string') CONFIG.rail.proxy = ov.proxy;
  } catch (_) { /* storage unavailable */ }

  // ───────────────────────── time helpers (Asia/Jerusalem) ─────────────────────────
  const TZ = 'Asia/Jerusalem';
  const partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const hmFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const hmsFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function tzParts(ms) {
    const o = {};
    for (const p of partsFmt.formatToParts(ms)) o[p.type] = p.value;
    return o;
  }
  function tzOffset(ms) {
    const p = tzParts(ms);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
  }
  /** Naive Israel wall-clock string → epoch ms. Accepts "YYYY-MM-DDTHH:mm[:ss]" and "DD/MM/YYYY HH:mm[:ss]". */
  function israelEpoch(s) {
    if (typeof s !== 'string') return NaN;
    let m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
    let y, mo, d, h, mi, se;
    if (m) [, y, mo, d, h, mi, se] = m;
    else if ((m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})(?::(\d{2}))?/.exec(s))) [, d, mo, y, h, mi, se] = m;
    else return NaN;
    const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(se || 0));
    const first = guess - tzOffset(guess);
    return guess - tzOffset(first);
  }
  const israelDate = (ms) => { const p = tzParts(ms); return `${p.year}-${p.month}-${p.day}`; };
  const israelHM = (ms) => { const p = tzParts(ms); return `${p.hour}:${p.minute}`; };
  const fmtHM = (ms) => hmFmt.format(ms);
  const fmtHMS = (ms) => hmsFmt.format(ms);

  // ───────────────────────── errors ─────────────────────────
  class FetchError extends Error {
    constructor(kind, status) { super(kind); this.kind = kind; this.status = status; }
  }
  const ERR_TEXT = {
    offline: 'אין חיבור לרשת',
    blocked: 'אין גישה לשרת מהדפדפן (CORS / רשת)',
    timeout: 'השרת לא הגיב בזמן',
    rate: 'הגבלת קצב מהשרת — ממתין דקה',
    waf: 'חומת האש של השרת חסמה את הבקשה',
    invalid: 'התקבלה תשובה לא תקינה',
    mismatch: 'התחנות בתשובה לא תואמות',
    http: 'שגיאת שרת',
  };
  const errText = (e) => (ERR_TEXT[e.kind] || ERR_TEXT.http) + (e.kind === 'http' && e.status ? ` (${e.status})` : '');

  async function getJSON(url, init, timeoutMs) {
    if (!navigator.onLine) throw new FetchError('offline');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
    } catch (e) {
      throw new FetchError(e && e.name === 'AbortError' ? 'timeout' : (navigator.onLine ? 'blocked' : 'offline'));
    } finally { clearTimeout(timer); }
    if (res.status === 429) throw new FetchError('rate', 429);
    const text = await res.text();
    if (!res.ok) throw new FetchError(text.trimStart().startsWith('<') ? 'waf' : 'http', res.status);
    if (text.trimStart().startsWith('<')) throw new FetchError('waf', res.status);
    try { return JSON.parse(text); } catch (_) { throw new FetchError('invalid', res.status); }
  }

  // ───────────────────────── Israel Railways ─────────────────────────
  let railMode = 'post'; // 'post' = searchTrainForMobile (current), 'get' = legacy searchTrainLuzForDateTime
  function railUrl(path) {
    const full = CONFIG.rail.base + path;
    return CONFIG.rail.proxy ? CONFIG.rail.proxy + encodeURIComponent(full) : full;
  }
  function railHeaders(json) {
    const h = { Accept: 'application/json', 'Ocp-Apim-Subscription-Key': CONFIG.rail.key };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  async function railSearch(from, to, date, hour) {
    if (railMode === 'post') {
      try {
        return await getJSON(railUrl('/rjpa/api/v1/timetable/searchTrainForMobile'), {
          method: 'POST', headers: railHeaders(true),
          body: JSON.stringify({ methodName: 'searchTrainLuzForDateTime', fromStation: from, toStation: to,
            date, hour, systemType: '1', scheduleType: 'ByDeparture', languageId: 'Hebrew' }),
        }, CONFIG.rail.timeoutMs);
      } catch (e) {
        if (!(e.kind === 'http' && (e.status === 404 || e.status === 405))) throw e;
        railMode = 'get';
      }
    }
    const q = new URLSearchParams({ fromStation: from, toStation: to, date, hour,
      scheduleType: '1', systemType: '2', languageId: 'Hebrew' });
    return getJSON(railUrl('/rjpa/api/v1/timetable/searchTrainLuzForDateTime?' + q),
      { method: 'GET', headers: railHeaders(false) }, CONFIG.rail.timeoutMs);
  }
  /** Live delay (minutes) at the boarding station, or null when the API gives none (= schedule only). */
  function delayAtOrigin(train) {
    const pos = train.trainPosition && train.trainPosition.calcDiffMinutes;
    if (typeof pos === 'number' && isFinite(pos)) return Math.round(pos);
    const eta = train.etaDiffTimes;
    if (!Array.isArray(eta) || !eta.length) return null;
    const run = (train.routeStations || []).map((s) => +s.stationId);
    const at = run.indexOf(+train.orignStation);
    const order = [+train.orignStation, ...run.slice(0, Math.max(at, 0)).reverse(), ...run.slice(at + 1)];
    for (const id of order) {
      const hit = eta.find((x) => x && +x.stationId === id);
      if (hit && typeof hit.difMin === 'number' && isFinite(hit.difMin)) return Math.round(hit.difMin);
    }
    return null;
  }
  function stopCancelled(train, stationId) {
    const lists = [train.stopStations, train.routeStations];
    return lists.some((l) => Array.isArray(l) && l.some((s) => +s.stationId === stationId && s.cancelled === true));
  }
  function normRail(json, g) {
    const travels = json && json.result && json.result.travels;
    if (!Array.isArray(travels)) throw new FetchError('invalid');
    const out = [];
    let mismatch = 0;
    for (const t of travels) {
      const legs = t && Array.isArray(t.trains) ? t.trains : [];
      if (!legs.length) continue;
      const f = legs[0], l = legs[legs.length - 1];
      if (+f.orignStation !== g.from || +l.destinationStation !== g.to) { mismatch++; continue; }
      const sched = israelEpoch(f.departureTime || t.departureTime);
      if (!isFinite(sched)) continue;
      out.push({
        k: `${f.trainNumber}|${sched}`, t: sched, d: delayAtOrigin(f),
        p: f.originPlatform || null, n: f.trainNumber || null, x: legs.length - 1,
        c: f.isCancelled === true || stopCancelled(f, g.from),
      });
    }
    if (travels.length && !out.length && mismatch) throw new FetchError('mismatch');
    return out;
  }
  function railHour(date, now) {
    if (date !== israelDate(now)) return '00:00';
    const hm = israelHM(now);
    // The API returns the whole service day; it caches answers per coarse hour, and "12:00" is the commonly
    // cached one. Before 04:00 the hour matters (it includes the previous service day), so send it as is.
    return hm < '04:00' ? hm : '12:00';
  }
  async function fetchRail(g, now) {
    const dates = [israelDate(now)];
    const end = israelDate(now + (CONFIG.windowMin + 1) * 60_000);
    if (end !== dates[0]) dates.push(end);
    const seen = new Map();
    for (const date of dates) {
      for (const it of normRail(await railSearch(g.from, g.to, date, railHour(date, now)), g)) seen.set(it.k, it);
    }
    return { items: [...seen.values()].sort((a, b) => a.t - b.t), live: true };
  }

  // ───────────────────────── Timetable (GTFS via Open Bus Stride) ─────────────────────────
  const norm = (s) => String(s || '').replace(/קריית/g, 'קרית').trim();
  function routeEnd(r, i) { return norm(String(r.gtfs_route__route_long_name || '').split('<->')[i]); }
  // Terminus city: "באר שבע מרכז-באר שבע" → "באר שבע" (short enough for a chip).
  const endStation = (r) => { const x = routeEnd(r, 1); const i = x.lastIndexOf('-'); return i >= 0 ? x.slice(i + 1) : x; };
  const rowTime = (r) => Date.parse(r.departure_time || r.arrival_time);

  /** All scheduled calls at one stop between now-3 min and now+aheadMin. */
  async function strideStop(code, now) {
    const q = new URLSearchParams({
      limit: '200', gtfs_stop__code: String(code),
      arrival_time_from: new Date(now - 3 * 60_000).toISOString(),
      arrival_time_to: new Date(now + CONFIG.stride.aheadMin * 60_000).toISOString(),
      order_by: 'arrival_time asc',
    });
    const rows = await getJSON(`${CONFIG.stride.base}/gtfs_ride_stops/list?${q}`, { method: 'GET' }, CONFIG.stride.timeoutMs);
    if (!Array.isArray(rows)) throw new FetchError('invalid');
    return rows.filter((r) => r && +r.gtfs_stop__code === code);
  }

  function lrtItems(g, rows) {
    const out = [];
    for (const r of rows) {
      if (!g.want(r)) continue;
      const t = rowTime(r);
      if (!isFinite(t)) continue;
      const short = String(r.gtfs_route__route_short_name || '').replace(/^R/i, '');
      out.push({ k: `${r.gtfs_ride_id}`, t, d: null, ln: short ? `R${short}` : '' });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /** Rail timetable: rides that call at the origin (boarding allowed) and later at the destination (alighting allowed). */
  function railSchedItems(g, fromRows, toRows) {
    const dest = new Map();
    for (const r of toRows) if (r.drop_off_type !== 1) dest.set(r.gtfs_ride_id, r);
    const out = [];
    for (const r of fromRows) {
      const d = dest.get(r.gtfs_ride_id);
      if (!d || r.pickup_type === 1 || !(+r.stop_sequence < +d.stop_sequence)) continue;
      const t = rowTime(r);
      if (!isFinite(t)) continue;
      out.push({ k: `s${r.gtfs_ride_id}`, t, d: null, p: null, n: null, x: 0, c: false, to: endStation(r) });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  // ───────────────────────── state & persistence ─────────────────────────
  // Each group has up to two sources: `live` (rail API, rail only) and `sched` (GTFS timetable, always).
  const newSrc = () => ({ items: [], at: 0, err: null });
  const S = {};
  for (const g of GROUPS) S[g.id] = { live: newSrc(), sched: newSrc(), sig: '' };
  let liveNextTry = 0, liveBackoffMs = 0;
  let strideNextTry = 0;
  let started = false;
  let lastOkAt = 0;

  function persist() {
    try {
      const now = Date.now(), groups = {};
      const keep = (src) => ({ at: src.at,
        items: src.items.filter((it) => it.t + (it.d || 0) * 60_000 > now - 60_000).slice(0, 80) });
      for (const g of GROUPS) groups[g.id] = { live: keep(S[g.id].live), sched: keep(S[g.id].sched) };
      localStorage.setItem('dash:data:v2', JSON.stringify({ lastOkAt, groups }));
    } catch (_) { /* quota / private mode */ }
  }
  function restore() {
    try {
      localStorage.removeItem('dash:data:v1');
      const saved = JSON.parse(localStorage.getItem('dash:data:v2') || 'null');
      if (!saved || !saved.groups) return;
      lastOkAt = saved.lastOkAt || 0;
      for (const g of GROUPS) {
        const v = saved.groups[g.id] || {};
        for (const k of ['live', 'sched']) {
          if (v[k] && Array.isArray(v[k].items)) Object.assign(S[g.id][k], { items: v[k].items, at: v[k].at || 0 });
        }
      }
    } catch (_) { /* ignore corrupt cache */ }
  }

  // ───────────────────────── fetching cycle ─────────────────────────
  const asFetchError = (e) => (e instanceof FetchError ? e : new FetchError('invalid'));
  let busy = false;

  async function runLive(now) {
    const rail = GROUPS.filter((g) => g.kind === 'rail');
    const res = await Promise.all(rail.map(async (g) => {
      try {
        const r = await fetchRail(g, now);
        Object.assign(S[g.id].live, { items: r.items, at: Date.now(), err: null });
        return null;
      } catch (e) { S[g.id].live.err = asFetchError(e); return S[g.id].live.err; }
    }));
    const errs = res.filter(Boolean);
    if (!errs.length) { liveBackoffMs = 0; liveNextTry = 0; return; }
    const kinds = new Set(errs.map((e) => e.kind));
    liveBackoffMs = (kinds.has('blocked') || kinds.has('waf')) ? CONFIG.rail.blockedRetryMs
      : kinds.has('rate') ? CONFIG.rateLimitBackoffMs : Math.min(Math.max(liveBackoffMs * 2, 20_000), 120_000);
    liveNextTry = Date.now() + liveBackoffMs;
  }

  async function runStride(now) {
    const codes = new Set();
    for (const g of GROUPS) {
      if (g.kind === 'rail') { codes.add(g.gFrom); codes.add(g.gTo); } else codes.add(g.stop);
    }
    const rows = {}, errs = {};
    await Promise.all([...codes].map(async (c) => {
      try { rows[c] = await strideStop(c, now); } catch (e) { errs[c] = asFetchError(e); }
    }));
    let anyErr = null;
    for (const g of GROUPS) {
      const src = S[g.id].sched;
      const need = g.kind === 'rail' ? [g.gFrom, g.gTo] : [g.stop];
      const err = need.map((c) => errs[c]).find(Boolean);
      if (err) { src.err = err; anyErr = err; continue; }
      src.items = g.kind === 'rail' ? railSchedItems(g, rows[g.gFrom], rows[g.gTo]) : lrtItems(g, rows[g.stop]);
      src.at = Date.now(); src.err = null;
    }
    strideNextTry = Date.now() + (anyErr
      ? (anyErr.kind === 'rate' ? CONFIG.rateLimitBackoffMs : CONFIG.stride.retryMs)
      : CONFIG.stride.refetchMs);
  }

  async function cycle(force) {
    if (busy || (document.hidden && !force)) return;
    busy = true;
    const now = Date.now();
    const jobs = [];
    if (now >= liveNextTry) jobs.push(runLive(now));
    if ((force && now - strideNextTry > -CONFIG.stride.refetchMs + 30_000) || now >= strideNextTry) jobs.push(runStride(now));
    try {
      if (jobs.length) {
        await Promise.all(jobs);
        started = true;
        if (GROUPS.some((g) => S[g.id].live.at >= now || S[g.id].sched.at >= now)) lastOkAt = Date.now();
        persist();
      }
    } finally {
      busy = false;
      render();
    }
  }

  /** What a section shows: fresh live data when we have it, otherwise the timetable, otherwise whatever is saved. */
  function view(g, now) {
    const { live, sched } = S[g.id];
    const liveFresh = live.at > 0 && !live.err && now - live.at < CONFIG.rail.staleMs;
    if (liveFresh) return { items: live.items, at: live.at, live: true, stale: false, err: null };
    if (sched.at > 0) {
      const stale = !!sched.err || now - sched.at > CONFIG.stride.staleMs;
      return { items: sched.items, at: sched.at, live: false, stale, err: sched.err };
    }
    if (live.at > 0) return { items: live.items, at: live.at, live: true, stale: true, err: live.err || sched.err };
    return { items: [], at: 0, live: false, stale: false, err: sched.err || (sched.at ? null : null) };
  }

  // ───────────────────────── rendering ─────────────────────────
  const $board = document.getElementById('board');
  const $clock = document.getElementById('clock');
  const $status = document.getElementById('status');
  const els = {};

  function buildBoard() {
    const frag = document.createDocumentFragment();
    for (const g of GROUPS) {
      const sec = document.createElement('section');
      sec.className = `sec ${g.kind}`;
      sec.setAttribute('aria-label', `${g.a} אל ${g.b}`);
      sec.innerHTML =
        `<div class="hd"><span class="mode">${g.kind === 'rail' ? 'רכבת' : 'רכבת קלה'}</span>` +
        `<span class="route">${g.a}<span class="arr">←</span>${g.b}</span>` +
        `<span class="tag"><span class="dot"></span><span class="tt">טוען…</span></span></div>` +
        `<div class="deps"></div>`;
      frag.appendChild(sec);
      els[g.id] = { sec, deps: sec.querySelector('.deps'), tag: sec.querySelector('.tag'), tt: sec.querySelector('.tt'), chips: [] };
    }
    $board.appendChild(frag);
  }

  const expectedAt = (it) => it.t + (it.c ? 0 : (it.d || 0) * 60_000);
  function cdText(ms) {
    const s = Math.round(ms / 1000);
    if (s <= 30) return 'עכשיו';
    if (s < 600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    return `${Math.floor(s / 60)}<span class="u">דק׳</span>`;
  }
  function ageText(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s} שנ׳`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} דק׳` : `${Math.round(m / 60)} שע׳`;
  }
  function gridCols(el) {
    const v = getComputedStyle(el).gridTemplateColumns;
    return v && v !== 'none' ? v.split(' ').length : 4;
  }

  function chipHtml(g, it, now) {
    const exp = expectedAt(it);
    let cls = 'dep', tm = fmtHM(exp), extra = '';
    if (it.c) {
      cls += ' cancel';
      return `<div class="${cls}" data-t="${exp}" data-c="1"><div class="cd">בוטל</div><div class="tm">${fmtHM(it.t)}</div>` +
        (g.kind === 'rail' ? `<div class="meta">${it.n ? `<span>${it.n}</span>` : ''}</div>` : '') + '</div>';
    }
    if (typeof it.d === 'number' && it.d !== 0) {
      cls += it.d > 0 ? ' late' : '';
      extra = ` <span class="dl${it.d < 0 ? ' early' : ''}">${it.d > 0 ? '+' : '−'}${Math.abs(it.d)}</span>`;
    }
    if (exp - now < 5 * 60_000) cls += ' soon';
    const cd = `<div class="cd">${cdText(exp - now)}</div>`;
    if (g.kind === 'rail') {
      const meta = [];
      if (it.p) meta.push(`<b>רציף ${it.p}</b>`);
      if (it.x > 0) meta.push('<span>החלפה</span>');
      else if (it.n) meta.push(`<span>${it.n}</span>`);
      if (!meta.length && it.to) meta.push(`<span>אל ${it.to}</span>`);
      return `<div class="${cls}" data-t="${exp}">${cd}<div class="tm">${tm}${extra}</div><div class="meta">${meta.join('')}</div></div>`;
    }
    return `<div class="${cls}" data-t="${exp}">${cd}<div class="tm">${tm}</div><div class="ln">${it.ln}</div></div>`;
  }

  function renderGroup(g, now) {
    const s = S[g.id], e = els[g.id], v = view(g, now);
    const horizon = now + CONFIG.windowMin * 60_000;
    const vis = v.items.filter((it) => { const x = expectedAt(it); return x >= now - 20_000 && x <= horizon; });
    const later = v.items.find((it) => !it.c && expectedAt(it) > horizon);
    const hasData = v.at > 0;
    const age = now - v.at;
    const stale = hasData && v.stale;
    // Error text only when there is nothing to show yet (otherwise the "saved" tag says enough).
    const shownErr = !hasData ? (v.err || (started && g.kind === 'rail' ? S[g.id].live.err : null)) : null;

    // header tag
    let tagCls = 'tag', tagTxt;
    if (!hasData) { tagCls += shownErr ? ' err' : ''; tagTxt = shownErr ? 'שגיאה' : 'טוען…'; }
    else if (stale) { tagCls += ' stale'; tagTxt = `שמור · לפני ${ageText(age)}`; }
    else if (v.live && vis.some((it) => typeof it.d === 'number')) { tagCls += ' live'; tagTxt = 'זמן אמת'; }
    else tagTxt = 'לפי לוח זמנים';
    if (e.tag.className !== tagCls) e.tag.className = tagCls;
    if (e.tt.textContent !== tagTxt) e.tt.textContent = tagTxt;
    e.sec.classList.toggle('isstale', stale);

    const cols = gridCols(e.deps);
    const sig = [vis.map((it) => `${it.k}:${it.d}:${it.p}:${it.c ? 1 : 0}`).join(','), hasData, shownErr && shownErr.kind,
      later && later.k, cols, Math.floor((now) / 60_000) * (vis.length ? 0 : 1)].join('|');
    if (sig === s.sig) return;
    s.sig = sig;

    let html = '', rows = 1;
    if (!hasData) {
      html = shownErr
        ? `<div class="empty err">${errText(shownErr)}<small>מנסה שוב אוטומטית</small></div>`
        : '<div class="empty"><small>טוען נתונים…</small></div>';
    } else if (!vis.length) {
      const nxt = later ? `הבאה: ${fmtHM(expectedAt(later))}` :
        (g.kind === 'rail' && v.live ? 'אין רכבות נוספות היום' : 'אין נסיעות מתוכננות ב-4 השעות הקרובות');
      html = `<div class="empty">אין יציאות בשעה הקרובה<small>${nxt}</small></div>`;
    } else {
      // Fit everything in: one row normally; more rows (denser) when needed. Never silently drop.
      let list = vis;
      const maxRows = g.kind === 'rail' ? 2 : 3;
      const cap = cols * maxRows;
      let more = 0;
      if (list.length > cap) { more = list.length - (cap - 1); list = list.slice(0, cap - 1); }
      html = list.map((it) => chipHtml(g, it, now)).join('') + (more ? `<div class="dep more">+${more}</div>` : '');
      rows = Math.ceil((list.length + (more ? 1 : 0)) / cols);
    }
    // Every chip row on the screen gets the same height: sections grow in proportion to their rows.
    e.deps.style.gridTemplateRows = `repeat(${rows}, minmax(0,1fr))`;
    e.sec.style.setProperty('--rows', String(rows));
    e.sec.classList.toggle('dense', rows > 1);
    e.deps.innerHTML = html;
    e.chips = [...e.deps.querySelectorAll('.dep[data-t]:not([data-c])')].map((el) => ({
      el, cd: el.firstElementChild, t: +el.dataset.t, last: '',
    }));
  }

  const $foot = document.getElementById('foot');
  function renderStatus(now) {
    let cls = 'dot', txt;
    const views = GROUPS.map((g) => view(g, now));
    const bad = views.filter((v) => !v.at || v.stale).length;
    if (!navigator.onLine) { cls += ' bad'; txt = lastOkAt ? `לא מקוון · ${fmtHMS(lastOkAt)}` : 'לא מקוון'; }
    else if (!started && !lastOkAt) { txt = 'מתחבר…'; }
    else if (!bad) { cls += ' ok'; txt = `עודכן ${fmtHMS(lastOkAt)}`; }
    else if (bad < GROUPS.length) { cls += ' warn'; txt = `חלקי · ${fmtHMS(lastOkAt)}`; }
    else { cls += ' bad'; txt = lastOkAt ? `שגיאה · ${fmtHMS(lastOkAt)}` : 'שגיאת חיבור'; }
    const html = `<span class="${cls}"></span><span>${txt}</span>`;
    if ($status.innerHTML !== html) $status.innerHTML = html;

    const railLive = GROUPS.some((g, i) => g.kind === 'rail' && views[i].live && !views[i].stale);
    const foot = railLive
      ? 'רכבת ישראל: זמן אמת · רכבת קלה: לפי לוח זמנים (GTFS)'
      : 'זמן אמת של רכבת ישראל לא זמין מהדפדפן · מוצג לוח הזמנים הרשמי (GTFS)';
    if ($foot && $foot.textContent !== foot) $foot.textContent = foot;
  }

  function render() {
    const now = Date.now();
    for (const g of GROUPS) renderGroup(g, now);
    renderStatus(now);
  }

  function tick() {
    const now = Date.now();
    const p = tzParts(now);
    const clock = `${p.hour}:${p.minute}<small>:${p.second}</small>`;
    if ($clock.innerHTML !== clock) $clock.innerHTML = clock;
    for (const g of GROUPS) {
      renderGroup(g, now); // cheap: rebuilds only when the visible set changes
      for (const c of els[g.id].chips) {
        const txt = cdText(c.t - now);
        if (txt !== c.last) {
          c.cd.innerHTML = txt; c.last = txt;
          c.el.classList.toggle('soon', c.t - now < 5 * 60_000);
        }
      }
    }
    renderStatus(now);
  }

  // ───────────────────────── boot ─────────────────────────
  buildBoard();
  restore();
  tick();
  cycle(true);
  setInterval(() => cycle(false), CONFIG.refreshMs);
  // Align the 1 s ticker to wall-clock seconds so countdowns change together with the clock.
  setTimeout(() => { tick(); setInterval(tick, 1000); }, 1000 - (Date.now() % 1000) + 5);

  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); cycle(true); } });
  window.addEventListener('online', () => cycle(true));
  window.addEventListener('offline', () => render());
  window.addEventListener('pageshow', (e) => { if (e.persisted) { tick(); cycle(true); } });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
  }
})();
