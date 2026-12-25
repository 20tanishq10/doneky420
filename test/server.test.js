import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scryptSync } from 'node:crypto';

const PORT = 3977, url = `http://localhost:${PORT}`, code = 'test-passcode';
const file = join(mkdtempSync(join(tmpdir(), 'iicm-')), 'state.json');
let proc, token;
before(async () => {
  proc = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PORT, ADMIN_CODE: code, STATE_FILE: file, DATABASE_URL: '', WHATSAPP_TOKEN: '', LEADERBOARD_CSV: `data:text/csv,${encodeURIComponent('Code,RANK,IIT Name,Total,,Quiz Cup,General\n923,1,IIT Roorkee,5,,5,5\n264,2,IIT Delhi,3,,3,3')}` }, stdio: 'inherit' });
  for (let i = 0; i < 50; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
after(() => proc.kill());
const post = async (path, body, auth = token) => { const r = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
const scrypt = (phone, salt) => scryptSync(phone, salt, 32, { N: 8192, r: 8, p: 1 }).toString('hex');
const person = (id, name, phone, events) => ({ id, name, salt: 'ab12cd34', hash: scrypt(phone, 'ab12cd34'), events });
const get = (path, headers = { authorization: `Bearer ${token}` }) => fetch(url + path, { headers });
const start = Date.parse('2026-12-27T14:00:00+05:30'), band = 'band-event-d2-1';

test('admin changes need the passcode', async () => {
  assert.equal((await post('/api/admin', { op: 'slot.save', sessionId: band, start }, 'x.y'))[0], 401);
  assert.equal((await post('/api/login', { code: 'wrong', name: 'A' }))[0], 401);
  const [status, r] = await post('/api/login', { code, name: 'Admin 1' }); assert.equal(status, 200); token = r.token;
});
test('save, delay, conflict and live push', async () => {
  const stream = (await get('/api/stream')).body.getReader(); await stream.read();
  const [s1, a] = await post('/api/admin', { op: 'slot.save', sessionId: band, start, length: 20 }); assert.equal(s1, 200);
  assert.match(new TextDecoder().decode((await stream.read()).value), /our slot is 2:00 pm/); await stream.cancel();
  const [s2, b] = await post('/api/admin', { op: 'slot.delay', id: a.id, rev: 1, delay: 15 }); assert.equal(s2, 200); assert.match(b.message, /delayed by 15 min: now 2:15 pm/);
  assert.equal((await post('/api/admin', { op: 'slot.delay', id: a.id, rev: 1, delay: 30 }))[0], 409);
  assert.equal(JSON.parse(readFileSync(file)).slots[a.id].delay, 15);
});
test('two different changes at once are both kept', async () => {
  const r = await Promise.all([1, 2, 3, 4].map((n) => post('/api/admin', { op: 'slot.save', sessionId: band, start: start + n * 60000, label: `T${n}` })));
  assert.ok(r.every(([s]) => s === 200)); const { slots } = await (await get('/api/state')).json(); assert.equal(Object.values(slots).filter((s) => s.sessionId === band).length, 5);
});
const signIn = (enrollment, phone) => fetch(url + '/api/signin', { method: 'POST', body: JSON.stringify({ enrollment, phone }) });
test('the leaderboard comes from the sheet', async () => {
  const b = await (await get('/api/leaderboard')).json();
  assert.deepEqual(b.iits, [{ name: 'IIT Roorkee', points: [5, 5, 5] }, { name: 'IIT Delhi', points: [3, 3, 3] }]); assert.ok(b.checked > 0);
});
test('nothing is visible without signing in', async () => {
  for (const p of ['/api/state', '/api/schedule', '/api/stream', '/api/leaderboard', '/api/admin/people']) assert.equal((await fetch(url + p)).status, 401, p);
  assert.equal((await fetch(url + '/api/me/events', { method: 'POST', body: '{"events":[]}' })).status, 401);
});
test('a participant signs in, sees only their own details, and saves events', async () => {
  const [s, r] = await post('/api/admin', { op: 'people.import', people: [person('10000001', 'Asha Rao', '9000000001', ['Band', 'Not an event']), person('10000002', 'Vikram Shah', '9000000002', [])] });
  assert.deepEqual([s, r.added], [200, 2]); assert.ok(!JSON.stringify(r).includes('Asha'));
  assert.equal((await signIn('10000001', '9000000002')).status, 401); assert.equal((await signIn('99999999', '9000000001')).status, 401);
  const res = await signIn(' 10000001 ', '+91 90000 00001'); assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: '10000001', name: 'Asha Rao', events: ['Band'], confirmed: false, admin: false });
  const header = res.headers.get('set-cookie'); assert.match(header, /HttpOnly; SameSite=Lax/); const cookie = header.split(';')[0];
  const state = await (await get('/api/state', { cookie })).text(); assert.match(state, /Asha/); assert.ok(!/Vikram|hash|salt|secret|9000000001/.test(state));
  assert.equal((await get('/api/admin/people', { cookie })).status, 401);
  assert.equal((await fetch(url + '/api/admin', { method: 'POST', headers: { cookie }, body: JSON.stringify({ op: 'slot.save', sessionId: band, start }) })).status, 401);
  const saved = await (await fetch(url + '/api/me/events', { method: 'POST', headers: { cookie }, body: JSON.stringify({ events: ['Mime', 'Mime', 'Band', 'nonsense'] }) })).json();
  assert.deepEqual([saved.events, saved.confirmed], [['Mime', 'Band'], true]);
  // Uploading the list again keeps confirmed choices.
  await post('/api/admin', { op: 'people.import', people: [person('10000001', 'Asha Rao', '9000000001', ['JAM'])] });
  assert.deepEqual((await (await get('/api/state', { cookie })).json()).me.events, ['Mime', 'Band']);
  // A changed phone number, or removal, ends old sessions.
  await post('/api/admin', { op: 'person.save', id: '10000001', name: 'Asha Rao', phone: '9000000009' });
  assert.equal((await get('/api/state', { cookie })).status, 401); assert.equal((await signIn('10000001', '9000000009')).status, 200);
  const forged = cookie.replace(/=.*?\./, `=${Buffer.from(JSON.stringify({ admin: true, until: 9e15 })).toString('base64url')}.`);
  assert.equal((await get('/api/state', { cookie: forged })).status, 401);
});
test('admins are chosen by enrollment number', async () => {
  const cookie = (await signIn('10000001', '9000000009')).headers.get('set-cookie').split(';')[0];
  const asPerson = async (body) => { const r = await fetch(url + '/api/admin', { method: 'POST', headers: { cookie }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  const save = { op: 'slot.save', sessionId: 'mime-event-d1-1', start: Date.parse('2026-12-26T23:30:00+05:30') };
  assert.equal((await asPerson({ op: 'person.admin', id: '10000001', admin: true }))[0], 401);
  await post('/api/admin', { op: 'person.admin', id: '10000001', admin: true });
  const [s, r] = await asPerson(save); assert.equal(s, 200); assert.equal(r.state.log[0].by, 'Asha Rao');
  assert.equal((await get('/api/admin/people', { cookie })).status, 200);
  assert.equal((await asPerson({ op: 'person.admin', id: '10000001', admin: false }))[0], 400);
  await post('/api/admin', { op: 'person.admin', id: '10000001', admin: false });
  assert.equal((await asPerson(save))[0], 401);
});
test('repeated wrong phone numbers are stopped, for that person only', async () => {
  for (let i = 0; i < 8; i++) assert.equal((await signIn('10000002', '9111111111')).status, 401);
  assert.equal((await signIn('10000002', '9000000002')).status, 429); assert.equal((await signIn('10000001', '9000000009')).status, 200);
});
test('two people saving at once are both kept', async () => {
  const people = [3, 4, 5, 6].map((n) => person(`1000000${n}`, `Person ${n}`, `900000000${n}`, [])); await post('/api/admin', { op: 'people.import', people });
  const cookies = await Promise.all([3, 4, 5, 6].map(async (n) => (await signIn(`1000000${n}`, `900000000${n}`)).headers.get('set-cookie').split(';')[0]));
  await Promise.all(cookies.map((cookie) => fetch(url + '/api/me/events', { method: 'POST', headers: { cookie }, body: '{"events":["Band"]}' })));
  const all = await (await get('/api/admin/people')).json(); assert.equal(all.filter((p) => p.name.startsWith('Person') && p.confirmed && p.events[0] === 'Band').length, 4);
});
test('notifications need a sign-in and a real push address', async () => {
  assert.equal((await fetch(url + '/api/push')).status, 401); assert.equal((await fetch(url + '/api/push', { method: 'POST', body: '{}' })).status, 401);
  assert.match((await (await get('/api/push')).json()).key, /^[\w-]{87}$/);
  const keys = { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') }, endpoint = 'https://fcm.googleapis.com/fcm/send/test';
  assert.equal((await post('/api/push', { subscription: { endpoint: 'https://localhost/x', keys } }))[0], 400);
  const cookie = (await signIn('10000001', '9000000009')).headers.get('set-cookie').split(';')[0];
  const save = () => fetch(url + '/api/push', { method: 'POST', headers: { cookie }, body: JSON.stringify({ subscription: { endpoint, keys }, all: false }) });
  const devices = () => Object.values(JSON.parse(readFileSync(file)).devices);
  assert.equal((await save()).status, 200); assert.deepEqual(devices().map((d) => [d.person, d.all]), [['10000001', false]]);
  const state = await (await get('/api/state', { cookie })).text(); assert.ok(!/fcm|pushKeys|privateKey|devices/.test(state));
  await fetch(url + '/api/push/off', { method: 'POST', headers: { cookie }, body: JSON.stringify({ endpoint }) }); assert.equal(devices().length, 0);
  await save(); await post('/api/admin', { op: 'person.save', id: '10000001', name: 'Asha Rao', phone: '9000000009' }); assert.equal(devices().length, 0);
});
test('WhatsApp alerts: only admins see or change them, and numbers stay private', async () => {
  const cookie = (await signIn('10000001', '9000000009')).headers.get('set-cookie').split(';')[0], as = { headers: { cookie } };
  assert.equal((await fetch(url + '/api/admin/whatsapp', as)).status, 401); assert.equal((await fetch(url + '/api/admin/whatsapp/test', { ...as, method: 'POST', body: '{"id":"10000001"}' })).status, 401);
  const add = (id, phone) => post('/api/admin', { op: 'person.whatsapp', id, phone });
  assert.equal((await add('10000001', '12345'))[0], 400); assert.equal((await add('99999999', '9000000001'))[0], 400);
  assert.equal((await add('10000001', '+91 90000 00009'))[0], 200);
  const s = await (await get('/api/admin/whatsapp')).json(); assert.deepEqual([s.ready, s.people], [false, [{ id: '10000001', name: 'Asha Rao', ending: '0009', last: null }]]);
  for (const p of ['/api/state', '/api/admin/people', '/api/admin/whatsapp']) assert.ok(!(await (await get(p)).text()).includes('9000000009'), p);
  await post('/api/admin', { op: 'people.import', people: [person('10000001', 'Asha Rao', '9000000009', [])] }); assert.equal((await (await get('/api/admin/whatsapp')).json()).people.length, 1);
  assert.equal((await post('/api/admin/whatsapp/test', { id: '10000001' }))[0], 400);
  const more = await Promise.all([3, 4, 5, 6].map((n) => add(`1000000${n}`, `900000000${n}`))); assert.ok(more.every(([c]) => c === 200));
  assert.equal((await add('10000002', '9000000002'))[0], 400);
  await add('10000001', null); assert.ok(!JSON.stringify(JSON.parse(readFileSync(file)).people['10000001']).includes('9000000009'));
});
test('bad input is refused and private files are not served', async () => {
  assert.equal((await post('/api/admin', { op: 'slot.save', sessionId: band, start: 5 }))[0], 400);
  assert.equal((await post('/api/admin', { op: 'constructor' }))[0], 400);
  assert.equal((await fetch(url + '/..%2f.env')).status, 404); assert.equal((await fetch(url + '/%2e%2e/server.js')).status, 404);
});
