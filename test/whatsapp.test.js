import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startNotifier } from '../notify.js';
import { peopleFor, startWhatsApp, whatsAppNumber } from '../whatsapp.js';

const { sessions } = JSON.parse(readFileSync(new URL('../data/schedule.json', import.meta.url)));
const people = { asha: { name: 'Asha', events: ['Band'], whatsapp: '919000000001' }, vik: { name: 'Vik', events: ['Mime'], whatsapp: '919000000002' }, lead: { name: 'Lead', events: [], whatsapp: '919000000003' }, none: { name: 'None', events: ['Band'] } };
const makeStore = () => { let doc = { people, devices: {}, slots: {}, sessions: {}, reminded: {} }; return { get: () => doc, change: async (fn) => { const next = structuredClone(doc), r = fn(next); doc = next; return r; } }; };
const fake = (calls, status = 200, body = {}) => async (url, o) => { calls.push({ url, auth: o.headers.authorization, ...JSON.parse(o.body) }); return new Response(JSON.stringify(body), { status }); };

test('numbers are read in the ways people write them', () => {
  for (const v of ['9000000001', '+91 90000 00001', '09000000001', '919000000001']) assert.equal(whatsAppNumber(v), '919000000001');
  for (const v of ['', null, '12345', '1234567890', '+1 555 653 4969']) assert.equal(whatsAppNumber(v), null);
});
test('people hear about their own events; those with none, or who chose everything, hear about all', () => {
  const doc = { people, devices: { x: { person: 'vik', all: true } } };
  assert.deepEqual(peopleFor({ people, devices: {} }, 'Band'), ['asha', 'lead']); assert.deepEqual(peopleFor(doc, 'Band'), ['asha', 'vik', 'lead']); assert.deepEqual(peopleFor(doc, 'Band', 'asha'), ['vik', 'lead']);
});
test('an approved format gets two one-line blanks; without one it is a plain text', async () => {
  const calls = [], base = { store: makeStore(), token: 'k', phoneId: '55', api: 'https://x', get: fake(calls) }, m = { title: 'Band in 15 min', body: '2:00 pm · Main   Stage\nBring ID' };
  await startWhatsApp({ ...base, template: 'alert' }).send('asha', m); await startWhatsApp(base).send('asha', m);
  assert.deepEqual([calls[0].url, calls[0].auth, calls[0].to, calls[0].template.name, calls[0].template.components[0].parameters.map((p) => p.text)], ['https://x/55/messages', 'Bearer k', '919000000001', 'alert', ['Band in 15 min', '2:00 pm · Main Stage · Bring ID']]);
  assert.equal(calls[1].text.body, '*Band in 15 min*\n2:00 pm · Main   Stage\nBring ID');
});
test('a refusal is reported and never throws; nothing is sent until it is connected', async () => {
  const calls = [], w = startWhatsApp({ store: makeStore(), token: 'k', phoneId: '55', get: fake(calls, 400, { error: { message: 'Recipient not allowed', code: 131030 } }) });
  await w.tell('Band', { title: 'a', body: 'b' }); assert.equal(calls.length, 2); assert.equal(w.status().people[0].last.error, 'Recipient not allowed (131030)');
  assert.ok(!JSON.stringify(w.status()).includes('9000000001'));
  const off = startWhatsApp({ store: makeStore(), get: fake(calls) }); assert.equal(await off.send('asha', { title: 'a', body: 'b' }), undefined); assert.equal(calls.length, 2);
});
test('reminders and settled changes go to WhatsApp once each', async () => {
  const calls = [], store = makeStore(), at = Date.parse('2026-12-27T14:00:00+05:30');
  store.get().slots.a = { id: 'a', sessionId: 'band-event-d2-1', start: at, length: 20, delay: 0, status: 'planned', rev: 1 };
  const whatsapp = startWhatsApp({ store, token: 'k', phoneId: '55', get: fake(calls) });
  const n = await startNotifier({ store, whatsapp, sessions, contact: 'https://example.com', send: async () => {}, settle: 20 });
  await n.remind(at - 15 * 60_000); await n.remind(at - 14 * 60_000); assert.deepEqual(calls.map((c) => c.to), ['919000000001', '919000000003']); assert.match(calls[0].text.body, /^\*Band in 15 min\*/);
  calls.length = 0; n.changed('k', 'band', 'Band', 'first', 'asha'); n.changed('k', 'band', 'Band', 'final', 'asha'); await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(calls.map((c) => [c.to, c.text.body]), [['919000000003', '*Schedule change*\nfinal']]);
});
