import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { openStore } from './store.js';
import { clock, date } from './public/logic.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const { PORT = 3000, ADMIN_CODE, DATABASE_URL, STATE_FILE = join(root, 'data/state.json'), TEAM_NAME = 'IIT Roorkee' } = process.env;
if (!ADMIN_CODE || ADMIN_CODE.length < 8) {
  console.error('Set ADMIN_CODE (8 or more characters) in .env or the host\'s environment settings.');
  process.exit(1);
}
const schedule = JSON.parse(await readFile(join(root, 'data/schedule.json'), 'utf8'));
const sessions = new Map(schedule.sessions.map((s) => [s.id, s]));
const store = await openStore({ databaseUrl: DATABASE_URL, file: STATE_FILE });

class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---------- admin sign-in ----------
const WEEK = 7 * 24 * 3600_000;
const sign = (text) => createHmac('sha256', `iicm:${ADMIN_CODE}`).update(text).digest('base64url');
const same = (a, b) => { const x = Buffer.from(sign(a)), y = Buffer.from(sign(b)); return timingSafeEqual(x, y); };
const makeToken = (name) => { const body = Buffer.from(JSON.stringify({ name, until: Date.now() + WEEK })).toString('base64url'); return `${body}.${sign(body)}`; };
function adminFrom(req) {
  const [body, mac] = (req.headers.authorization ?? '').replace(/^Bearer /, '').split('.');
  if (!body || !mac || !same(mac, sign(body))) throw new Refused(401, 'Please sign in as admin again.');
  const { name, until } = JSON.parse(Buffer.from(body, 'base64url'));
  if (until < Date.now()) throw new Refused(401, 'Please sign in as admin again.');
  return name;
}
const attempts = new Map();
function login(req, { code, name }) {
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim();
  const recent = (attempts.get(ip) ?? []).filter((t) => t > Date.now() - 10 * 60_000);
  if (recent.length >= 10) throw new Refused(429, 'Too many attempts. Try again in 10 minutes.');
  const who = text(name, 40);
  if (!who) throw new Refused(400, 'Enter your name, so others can see who made a change.');
  if (!same(String(code ?? ''), ADMIN_CODE)) {
    attempts.set(ip, [...recent, Date.now()]);
    throw new Refused(401, 'That passcode is not right.');
  }
  return { token: makeToken(who), name: who };
}

// ---------- changes admins can make ----------
const text = (v, max) => String(v ?? '').trim().slice(0, max);
function whole(v, min, max, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Refused(400, `${label} is out of range.`);
  return Math.round(n);
}
const signed = (n) => (n === 0 ? 'back on time' : n > 0 ? `delayed by ${n} min` : `moved ${-n} min earlier`);
const fresh = (current, rev) => {
  if ((current?.rev ?? 0) !== rev) throw new Refused(409, 'Another admin just changed this. The latest details are now shown; please check and try again.');
};
const slotTitle = (slot) => `${sessions.get(slot.sessionId).name}${sessions.get(slot.sessionId).kind === 'practice' ? ' practice' : ''}${slot.label ? ` (${slot.label})` : ''}`;
const effective = (doc, slot) => slot.start + ((slot.delay ?? 0) + (doc.sessions[slot.sessionId]?.delay ?? 0)) * 60_000;

const operations = {
  'slot.save'(doc, b) {
    const session = sessions.get(b.sessionId);
    if (!session) throw new Refused(400, 'That event is not in the schedule.');
    const old = b.id ? doc.slots[b.id] : null;
    if (b.id && !old) throw new Refused(409, 'Another admin removed this slot.');
    if (old) fresh(old, b.rev);
    const id = old ? b.id : randomUUID().slice(0, 8);
    const DAY = 24 * 3600_000;
    const slot = { ...old, id, sessionId: session.id,
      start: whole(b.start, session.start - DAY, session.end + DAY, 'Start time'),
      length: b.length ? whole(b.length, 1, 1440, 'Length') : null,
      report: b.report ? whole(b.report, 1, 600, 'Reporting time') : null,
      label: text(b.label, 40), venue: text(b.venue, 80), note: text(b.note, 200),
      delay: old?.delay ?? 0, status: old?.status ?? 'planned', rev: (old?.rev ?? 0) + 1 };
    // A new planned time replaces any delay counted from the old one.
    if (old && old.start !== slot.start) slot.delay = 0;
    doc.slots[id] = slot;
    const when = effective(doc, slot);
    return { id, sessionId: session.id, message: `${slotTitle(slot)}: our slot is ${clock(when)}, ${date(when)}` };
  },
  'slot.delay'(doc, b) {
    const slot = doc.slots[b.id]; if (!slot) throw new Refused(409, 'Another admin removed this slot.');
    fresh(slot, b.rev);
    slot.delay = whole(b.delay, -1440, 1440, 'Delay'); slot.rev++;
    return { id: b.id, sessionId: slot.sessionId, message: `${slotTitle(slot)} ${signed(slot.delay)}: now ${clock(effective(doc, slot))}` };
  },
  'slot.status'(doc, b) {
    const slot = doc.slots[b.id]; if (!slot) throw new Refused(409, 'Another admin removed this slot.');
    fresh(slot, b.rev);
    const words = { planned: 'is back to waiting', live: 'is on stage now', done: 'has finished', cancelled: 'is cancelled' };
    if (!words[b.status]) throw new Refused(400, 'Unknown status.');
    if (b.status === 'live') { slot.startedAt = Date.now(); delete slot.endedAt; }
    else if (b.status === 'done') slot.endedAt = Date.now();
    else { delete slot.startedAt; delete slot.endedAt; }
    slot.status = b.status; slot.rev++;
    return { id: b.id, sessionId: slot.sessionId, message: `${slotTitle(slot)} ${words[b.status]}` };
  },
  'slot.delete'(doc, b) {
    const slot = doc.slots[b.id]; if (!slot) throw new Refused(409, 'Another admin already removed this slot.');
    fresh(slot, b.rev);
    delete doc.slots[b.id];
    return { sessionId: slot.sessionId, message: `${slotTitle(slot)}: our slot was removed` };
  },
  'session.update'(doc, b) {
    const session = sessions.get(b.sessionId); if (!session) throw new Refused(400, 'That event is not in the schedule.');
    const old = doc.sessions[b.sessionId]; fresh(old, b.rev);
    const next = { delay: old?.delay ?? 0, note: old?.note ?? '', status: old?.status ?? 'on' };
    const said = [];
    if (b.delay !== undefined) { next.delay = whole(b.delay, -1440, 1440, 'Delay'); if (next.delay !== (old?.delay ?? 0)) said.push(`whole event ${signed(next.delay)}`); }
    if (b.note !== undefined) { next.note = text(b.note, 200); if (next.note && next.note !== old?.note) said.push(next.note); }
    if (b.status !== undefined) {
      if (!['on', 'skip', 'cancelled'].includes(b.status)) throw new Refused(400, 'Unknown status.');
      if (b.status !== next.status) said.push({ on: 'back on', skip: 'we are not taking part', cancelled: 'event cancelled' }[b.status]);
      next.status = b.status;
    }
    doc.sessions[b.sessionId] = { ...next, rev: (old?.rev ?? 0) + 1 };
    return { sessionId: b.sessionId, message: `${session.name}: ${said.join('; ') || 'details updated'}` };
  },
  'roster.replace'(doc, b) {
    if (!Array.isArray(b.people) || b.people.length > 1000) throw new Refused(400, 'That list could not be read.');
    doc.roster = b.people.map((p) => ({ name: text(p.name, 80), events: (Array.isArray(p.events) ? p.events : []).slice(0, 60).map((e) => text(e, 80)) })).filter((p) => p.name);
    return { message: null };
  },
};

// ---------- live updates ----------
const publicState = () => {
  const { roster, ...doc } = store.get();
  return { ...doc, team: TEAM_NAME, now: Date.now(), hasRoster: roster.length > 0, log: doc.log.slice(0, 40) };
};
const listeners = new Set();
const send = (res, state) => res.write(`data: ${state}\n\n`);
const broadcast = () => { const s = JSON.stringify(publicState()); for (const res of listeners) send(res, s); };
setInterval(() => { for (const res of listeners) res.write(': still here\n\n'); }, 25_000).unref();

// ---------- web server ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const json = (req, res, status, value) => {
  let body = Buffer.from(JSON.stringify(value));
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (body.length > 1500 && /gzip/.test(req.headers['accept-encoding'] ?? '')) { body = gzipSync(body); headers['content-encoding'] = 'gzip'; }
  res.writeHead(status, headers).end(body);
};
async function readBody(req) {
  let size = 0; const parts = [];
  for await (const c of req) { size += c.length; if (size > 500_000) throw new Refused(413, 'Too much data.'); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch { throw new Refused(400, 'Could not read that request.'); }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/state') return json(req, res, 200, publicState());
  if (route === 'GET /api/schedule') return json(req, res, 200, schedule);
  if (route === 'GET /api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    send(res, JSON.stringify(publicState()));
    listeners.add(res);
    req.on('close', () => listeners.delete(res));
    return;
  }
  if (route === 'GET /api/people') {
    // Names are only given in answer to a search, so the public link does not list the contingent.
    const q = text(url.searchParams.get('q'), 60).toLowerCase();
    const hits = q.length < 3 ? [] : store.get().roster.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 8);
    return json(req, res, 200, hits);
  }
  if (route === 'POST /api/login') return json(req, res, 200, login(req, await readBody(req)));
  if (route === 'GET /api/admin/roster') { adminFrom(req); return json(req, res, 200, store.get().roster); }
  if (route === 'POST /api/admin') {
    const by = adminFrom(req);
    const body = await readBody(req);
    const op = Object.hasOwn(operations, body.op) ? operations[body.op] : null;
    if (!op) throw new Refused(400, 'Unknown change.');
    const result = await store.change((doc) => {
      const r = op(doc, body);
      if (r.message) doc.log = [{ at: Date.now(), by, sessionId: r.sessionId, slotId: r.id, text: r.message }, ...doc.log].slice(0, 200);
      return r;
    });
    broadcast();
    return json(req, res, 200, { ...result, state: publicState() });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new Refused(404, 'Not found.');
  const name = normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, '') || 'index.html';
  if (name.includes('..')) throw new Refused(404, 'Not found.');
  try {
    const body = await readFile(join(root, 'public', name));
    res.writeHead(200, { 'content-type': TYPES[extname(name)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff',
      'cache-control': name.endsWith('.woff2') ? 'public, max-age=2592000' : 'no-cache' }).end(body);
  } catch { throw new Refused(404, 'Not found.'); }
}

createServer((req, res) => handle(req, res).catch((e) => {
  if (!e.status) console.error(e);
  if (!res.headersSent) json(req, res, e.status ?? 500, { error: e.status ? e.message : 'Something went wrong on the server. Nothing was changed.' });
  else res.end();
})).listen(PORT, () => console.log(`Schedule app on http://localhost:${PORT} (${DATABASE_URL ? 'Postgres' : 'local file'})`));
