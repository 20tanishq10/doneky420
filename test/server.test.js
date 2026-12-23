import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 3977, url = `http://localhost:${PORT}`, code = 'test-passcode';
const file = join(mkdtempSync(join(tmpdir(), 'iicm-')), 'state.json');
let proc, token;
before(async () => {
  proc = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PORT, ADMIN_CODE: code, STATE_FILE: file, DATABASE_URL: '' }, stdio: 'inherit' });
  for (let i = 0; i < 50; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
after(() => proc.kill());
const post = async (path, body, auth = token) => { const r = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
const start = Date.parse('2026-12-27T14:00:00+05:30'), band = 'band-event-d2-1';

test('admin changes need the passcode', async () => {
  assert.equal((await post('/api/admin', { op: 'slot.save', sessionId: band, start }, 'x.y'))[0], 401);
  assert.equal((await post('/api/login', { code: 'wrong', name: 'A' }))[0], 401);
  const [status, r] = await post('/api/login', { code, name: 'Admin 1' }); assert.equal(status, 200); token = r.token;
});
test('save, delay, conflict and live push', async () => {
  const stream = (await fetch(url + '/api/stream')).body.getReader(); await stream.read();
  const [s1, a] = await post('/api/admin', { op: 'slot.save', sessionId: band, start, length: 20 }); assert.equal(s1, 200);
  assert.match(new TextDecoder().decode((await stream.read()).value), /our slot is 2:00 pm/); await stream.cancel();
  const [s2, b] = await post('/api/admin', { op: 'slot.delay', id: a.id, rev: 1, delay: 15 }); assert.equal(s2, 200); assert.match(b.message, /delayed by 15 min: now 2:15 pm/);
  assert.equal((await post('/api/admin', { op: 'slot.delay', id: a.id, rev: 1, delay: 30 }))[0], 409);
  assert.equal(JSON.parse(readFileSync(file)).slots[a.id].delay, 15);
});
test('two different changes at once are both kept', async () => {
  const r = await Promise.all([1, 2, 3, 4].map((n) => post('/api/admin', { op: 'slot.save', sessionId: band, start: start + n * 60000, label: `T${n}` })));
  assert.ok(r.every(([s]) => s === 200)); assert.equal(Object.keys((await (await fetch(url + '/api/state')).json()).slots).length, 5);
});
test('names are not listed publicly', async () => {
  await post('/api/admin', { op: 'roster.replace', people: [{ name: 'Asha Rao', events: ['Band'] }] });
  assert.ok(!(await (await fetch(url + '/api/state')).text()).includes('Asha')); assert.equal((await (await fetch(url + '/api/people?q=as')).json()).length, 0);
  assert.equal((await (await fetch(url + '/api/people?q=asha')).json()).length, 1); assert.equal((await fetch(url + '/api/admin/roster')).status, 401);
});
test('bad input is refused and private files are not served', async () => {
  assert.equal((await post('/api/admin', { op: 'slot.save', sessionId: band, start: 5 }))[0], 400);
  assert.equal((await post('/api/admin', { op: 'constructor' }))[0], 400);
  assert.equal((await fetch(url + '/..%2f.env')).status, 404); assert.equal((await fetch(url + '/%2e%2e/server.js')).status, 404);
});
