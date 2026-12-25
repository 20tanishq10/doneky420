import { createServer } from 'node:http';
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { openStore } from './store.js';
import { startLeaderboard } from './leaderboard.js';
import { deviceId, readSubscription, startNotifier } from './notify.js';
import { MAX_PEOPLE, startWhatsApp, whatsAppNumber } from './whatsapp.js';
import { loadSlots, mergeSessions } from './slots.js';
import { clock, date } from './public/logic.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const { PORT = 3000, ADMIN_CODE, DATABASE_URL, STATE_FILE = join(root, 'data/state.json'), TEAM_NAME = 'IIT Roorkee', RENDER_EXTERNAL_URL } = process.env;
if (!ADMIN_CODE || ADMIN_CODE.length < 8) {
  console.error('Set ADMIN_CODE (8 or more characters) in .env or the host\'s environment settings.');
  process.exit(1);
}
const schedule = JSON.parse(await readFile(join(root, 'data/schedule.json'), 'utf8'));
const ourSlots = JSON.parse(await readFile(join(root, 'data/slots.json'), 'utf8'));
schedule.sessions = mergeSessions(schedule.sessions, ourSlots.sessions);
const sessions = new Map(schedule.sessions.map((s) => [s.id, s]));
const eventNames = new Set([...schedule.sessions.map((s) => s.name), ...schedule.deadlines.map((d) => d.event)]);
const store = await openStore({ databaseUrl: DATABASE_URL, file: STATE_FILE });
if (!store.get().secret) await store.change((doc) => { doc.secret = randomBytes(32).toString('hex'); });
if (loadSlots(structuredClone(store.get()), ourSlots.slots)) await store.change((doc) => { loadSlots(doc, ourSlots.slots); });
const { WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_TEMPLATE, WHATSAPP_LANGUAGE, WHATSAPP_API } = process.env;
const whatsapp = startWhatsApp({ store, token: WHATSAPP_TOKEN?.trim(), phoneId: WHATSAPP_PHONE_ID?.trim(), template: WHATSAPP_TEMPLATE?.trim(), language: WHATSAPP_LANGUAGE?.trim() || undefined, api: WHATSAPP_API || undefined });
const notifier = await startNotifier({ store, whatsapp, sessions: schedule.sessions, deadlines: schedule.deadlines, contact: RENDER_EXTERNAL_URL ?? 'https://iicm-schedule.onrender.com' });
const leaderboard = startLeaderboard({ url: process.env.LEADERBOARD_CSV });
// A free Render server sleeps after 15 quiet minutes and would miss reminders, so it visits itself until the festival ends.
if (RENDER_EXTERNAL_URL) {
  const over = Math.max(...schedule.sessions.map((s) => s.end));
  setInterval(() => { if (Date.now() < over) fetch(`${RENDER_EXTERNAL_URL}/health`).catch(() => {}); }, 10 * 60_000).unref();
}

class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---------- admin sign-in ----------
const WEEK = 7 * 24 * 3600_000;
const sign = (text) => createHmac('sha256', `iicm:${ADMIN_CODE}`).update(text).digest('base64url');
const same = (a, b) => { const x = Buffer.from(sign(a)), y = Buffer.from(sign(b)); return timingSafeEqual(x, y); };
const makeToken = (name) => { const body = Buffer.from(JSON.stringify({ name, until: Date.now() + WEEK })).toString('base64url'); return `${body}.${sign(body)}`; };
/** The name of the admin making this request: a participant marked as admin, or someone who used the passcode. */
function adminFrom(req) {
  const person = personFrom(req)?.person;
  if (person?.admin) return person.name;
  const [body, mac] = (req.headers.authorization ?? '').replace(/^Bearer /, '').split('.');
  if (!body || !mac || !same(mac, sign(body))) throw new Refused(401, 'Please sign in as admin again.');
  const { name, until } = JSON.parse(Buffer.from(body, 'base64url'));
  if (until < Date.now()) throw new Refused(401, 'Please sign in as admin again.');
  return name;
}
/** Counts wrong guesses per key and refuses more once there are too many in 10 minutes. */
const failures = new Map();
function guard(key, max) {
  const recent = (failures.get(key) ?? []).filter((t) => t > Date.now() - 10 * 60_000);
  if (recent.length >= max) throw new Refused(429, 'Too many wrong attempts. Try again in 10 minutes.');
  return () => { if (failures.size > 5000) failures.clear(); failures.set(key, [...recent, Date.now()]); };
}
const addressOf = (req) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim();
function login(req, { code, name }) {
  const failed = guard(`admin ${addressOf(req)}`, 20);
  const who = text(name, 40);
  if (!who) throw new Refused(400, 'Enter your name, so others can see who made a change.');
  if (!same(String(code ?? ''), ADMIN_CODE)) {
    failed();
    throw new Refused(401, 'That passcode is not right.');
  }
  return { token: makeToken(who), name: who };
}

// ---------- participant sign-in: enrollment number and phone number ----------
const MONTH = 30 * 24 * 3600_000;
const stretch = promisify(scrypt);
const phoneDigits = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);
const hashPhone = async (phone, salt) => (await stretch(phone, salt, 32, { N: 8192, r: 8, p: 1 })).toString('hex');
const seal = (text) => createHmac('sha256', store.get().secret).update(text).digest('base64url');
const personById = (id) => (Object.hasOwn(store.get().people, id) ? store.get().people[id] : null);
function startSession(req, res, data) {
  const body = Buffer.from(JSON.stringify({ ...data, until: Date.now() + MONTH })).toString('base64url');
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('set-cookie', `iicm=${body}.${seal(body)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MONTH / 1000}${secure}`);
}
function sessionFrom(req) {
  const [body, mac] = (/(?:^|;\s*)iicm=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '').split('.');
  if (!body || !mac || !same(mac, seal(body))) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url'));
  return s.until > Date.now() ? s : null;
}
function personFrom(req) {
  const s = sessionFrom(req), person = s?.id && personById(s.id);
  return person && person.hash.startsWith(s.key) ? { id: s.id, person } : null;
}
/** Who is looking: a participant, or someone who used the admin passcode. */
function viewerOf(req, res) {
  const known = personFrom(req) ?? (sessionFrom(req)?.admin ? { admin: true } : null);
  if (known) return known;
  if (!req.headers.authorization) throw new Refused(401, 'Please sign in.');
  adminFrom(req);
  startSession(req, res, { admin: true });
  return { admin: true };
}
async function signIn(req, res, { enrollment, phone }) {
  const id = text(enrollment, 20).replace(/\s/g, '');
  // Many people share one address on event Wi-Fi, so the strict limit is per enrollment number.
  const failed = [guard(`person ${id}`, 8), guard(`people ${addressOf(req)}`, 200)];
  const person = personById(id);
  const hash = await hashPhone(phoneDigits(phone), person?.salt ?? 'nobody');
  if (!person || !same(hash, person.hash)) {
    failed.forEach((f) => f());
    throw new Refused(401, 'That enrollment number and phone number do not match the contingent list. Check both, or ask your admin.');
  }
  startSession(req, res, { id, key: person.hash.slice(0, 16) });
  return describe({ id, person });
}
const describe = ({ id, person }) => (person ? { id, name: person.name, events: person.events, confirmed: !!person.confirmedAt, admin: !!person.admin } : null);
const cleanEvents = (list) => [...new Set(Array.isArray(list) ? list : [])].filter((e) => eventNames.has(e));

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
/** A changed phone number or a removal signs the person out, so their devices stop getting notifications too. */
const forgetDevices = (doc, person) => { for (const [id, d] of Object.entries(doc.devices)) if (d.person === person) delete doc.devices[id]; };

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
  // Adds and updates people. Nobody is removed, and choices people have confirmed are kept.
  'people.import'(doc, b) {
    if (!Array.isArray(b.people) || !b.people.length || b.people.length > 1000) throw new Refused(400, 'That file is not a participant list.');
    let added = 0;
    for (const p of b.people) {
      if (!/^\d{8}$/.test(p?.id) || !text(p.name, 80) || !/^[0-9a-f]{64}$/.test(p.hash) || !/^[0-9a-f]{8,64}$/.test(p.salt)) throw new Refused(400, 'That file is not a participant list. Nothing was changed.');
      const old = doc.people[p.id];
      if (!old) added++;
      doc.people[p.id] = { name: text(p.name, 80), salt: p.salt, hash: p.hash, events: old?.confirmedAt ? old.events : cleanEvents(p.events), confirmedAt: old?.confirmedAt ?? null, admin: old?.admin ?? false, ...(old?.whatsapp && { whatsapp: old.whatsapp }) };
    }
    return { message: null, added, updated: b.people.length - added };
  },
  'person.save'(doc, b) {
    const name = text(b.name, 80);
    if (!name || !/^\d{8}$/.test(b.id)) throw new Refused(400, 'Enter a name and an 8-digit enrollment number.');
    const old = doc.people[b.id];
    forgetDevices(doc, b.id);
    doc.people[b.id] = { events: [], confirmedAt: null, ...old, name, salt: b.salt, hash: b.hash };
    return { message: null, updated: old ? 1 : 0 };
  },
  'person.admin'(doc, b) {
    if (!Object.hasOwn(doc.people, String(b.id))) throw new Refused(409, 'That person is no longer on the list.');
    doc.people[b.id].admin = b.admin === true;
    return { message: null };
  },
  // The one place a readable phone number is kept: for the few people an admin adds to WhatsApp alerts.
  'person.whatsapp'(doc, b) {
    const person = Object.hasOwn(doc.people, String(b.id)) ? doc.people[b.id] : null;
    if (!person) throw new Refused(400, 'Nobody on the list has that enrollment number.');
    if (b.phone === null) { delete person.whatsapp; return { message: null }; }
    const number = whatsAppNumber(b.phone);
    if (!number) throw new Refused(400, 'Enter a 10-digit Indian mobile number.');
    if (!person.whatsapp && Object.values(doc.people).filter((p) => p.whatsapp).length >= MAX_PEOPLE) throw new Refused(400, `WhatsApp alerts are limited to ${MAX_PEOPLE} people. Remove someone first.`);
    person.whatsapp = number;
    return { message: null, name: person.name };
  },
  'person.remove'(doc, b) {
    if (!Object.hasOwn(doc.people, String(b.id))) throw new Refused(409, 'That person is no longer on the list.');
    delete doc.people[b.id];
    forgetDevices(doc, b.id);
    return { message: null };
  },
};

// ---------- live updates ----------
const publicState = () => {
  const { version, sessions, slots, log } = store.get();
  return { version, sessions, slots, team: TEAM_NAME, now: Date.now(), log: log.slice(0, 40) };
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
  if (route === 'GET /health') return json(req, res, 200, { ok: true });
  if (route === 'POST /api/signin') return json(req, res, 200, await signIn(req, res, await readBody(req)));
  if (route === 'POST /api/signout') { res.setHeader('set-cookie', 'iicm=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); return json(req, res, 200, {}); }
  if (route === 'POST /api/login') { const r = login(req, await readBody(req)); if (!/(?:^|;\s*)iicm=./.test(req.headers.cookie ?? '')) startSession(req, res, { admin: true }); return json(req, res, 200, r); }
  // Everything else under /api needs a signed-in participant or admin.
  const viewer = url.pathname.startsWith('/api/') ? viewerOf(req, res) : null;
  if (route === 'GET /api/state') return json(req, res, 200, { ...publicState(), me: describe(viewer) });
  if (route === 'POST /api/me/events') {
    if (!viewer.person) throw new Refused(403, 'Sign in with your enrollment number to save your events.');
    const events = cleanEvents((await readBody(req)).events);
    await store.change((doc) => { const p = doc.people[viewer.id]; if (!p) throw new Refused(401, 'Please sign in.'); p.events = events; p.confirmedAt = Date.now(); });
    return json(req, res, 200, describe({ id: viewer.id, person: personById(viewer.id) }));
  }
  if (route === 'GET /api/push') return json(req, res, 200, { key: notifier.key });
  if (route === 'POST /api/push') {
    const b = await readBody(req), device = readSubscription(b.subscription);
    if (!device) throw new Refused(400, 'This browser cannot receive notifications from the app.');
    const id = deviceId(device.endpoint), person = viewer.person ? viewer.id : null;
    if (b.first) {
      try { await notifier.deliver(device, { title: 'Notifications are on', body: 'You will hear from us 1 hour and 15 minutes before each slot, and when a time changes.', tag: 'welcome' }, 600); }
      catch (e) { console.error('first notification:', e.statusCode ?? e.message); throw new Refused(502, 'Your phone\'s notification service did not accept this. Please try again.'); }
    }
    const next = { ...device, person, all: b.all === true }, old = store.get().devices[id];
    if (!old || old.person !== next.person || old.all !== next.all) await store.change((doc) => {
      if (!doc.devices[id] && Object.values(doc.devices).filter((d) => d.person === person).length >= 20) throw new Refused(400, 'Notifications are already on for too many devices.');
      doc.devices[id] = next;
    });
    return json(req, res, 200, {});
  }
  if (route === 'POST /api/push/off') {
    const id = deviceId((await readBody(req)).endpoint);
    if (Object.hasOwn(store.get().devices, id)) await store.change((doc) => { delete doc.devices[id]; });
    return json(req, res, 200, {});
  }
  if (route === 'GET /api/schedule') return json(req, res, 200, schedule);
  if (route === 'GET /api/leaderboard') return json(req, res, 200, await leaderboard.read());
  if (route === 'GET /api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    send(res, JSON.stringify(publicState()));
    listeners.add(res);
    req.on('close', () => listeners.delete(res));
    return;
  }
  if (route === 'GET /api/admin/people') {
    adminFrom(req);
    return json(req, res, 200, Object.entries(store.get().people).map(([id, person]) => describe({ id, person })).sort((a, b) => a.name.localeCompare(b.name)));
  }
  if (route === 'GET /api/admin/whatsapp') { adminFrom(req); return json(req, res, 200, whatsapp.status()); }
  if (route === 'POST /api/admin/whatsapp/test') {
    adminFrom(req);
    const sent = await whatsapp.send(text((await readBody(req)).id, 20), { title: 'Test alert', body: 'WhatsApp alerts from the schedule app are working.' });
    if (!sent) throw new Refused(400, 'WhatsApp is not connected yet, or this person has been removed.');
    if (sent.error) throw new Refused(502, `WhatsApp did not accept it: ${sent.error}`);
    return json(req, res, 200, whatsapp.status());
  }
  if (route === 'POST /api/admin') {
    const by = adminFrom(req);
    const body = await readBody(req);
    if (['person.admin', 'person.remove'].includes(body.op) && body.id === personFrom(req)?.id) throw new Refused(400, 'You cannot remove your own access. Ask the other admin.');
    const op = Object.hasOwn(operations, body.op) ? operations[body.op] : null;
    if (!op) throw new Refused(400, 'Unknown change.');
    if (body.op === 'person.save') {
      const phone = phoneDigits(body.phone);
      if (phone.length !== 10) throw new Refused(400, 'Enter a 10-digit phone number.');
      body.salt = randomBytes(12).toString('hex'); body.hash = await hashPhone(phone, body.salt);
    }
    const result = await store.change((doc) => {
      const r = op(doc, body);
      if (r.message) doc.log = [{ at: Date.now(), by, sessionId: r.sessionId, slotId: r.id, text: r.message }, ...doc.log].slice(0, 200);
      return r;
    });
    if (result.message) broadcast();
    // Going on stage and finishing show live in the app, but are not worth buzzing everyone's phone.
    if (result.message && !(body.op === 'slot.status' && ['live', 'done'].includes(body.status))) {
      const part = body.op === 'session.update' ? ['delay', 'note', 'status'].filter((k) => body[k] !== undefined).join('-') : 'slot';
      notifier.changed(`${result.id ?? result.sessionId}-${part}`, result.sessionId, sessions.get(result.sessionId).name, result.message, personFrom(req)?.id);
    }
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
