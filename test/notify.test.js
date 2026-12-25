import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deviceId, devicesFor, readSubscription, startNotifier, takeDeadlineReminders, takeReminders } from '../notify.js';

const { sessions, deadlines } = JSON.parse(readFileSync(new URL('../data/schedule.json', import.meta.url)));
const t = (text) => Date.parse(text + ':00+05:30');
const keys = { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') };
const device = (name, person, all = false) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys, person, all });
const slot = (id, sessionId, at, extra = {}) => ({ id, sessionId, start: t(at), length: 20, delay: 0, status: 'planned', rev: 1, label: '', note: '', venue: '', ...extra });
const makeDoc = (slots, devices = []) => ({ slots: Object.fromEntries(slots.map((s) => [s.id, s])), sessions: {}, reminded: {},
  devices: Object.fromEntries(devices.map((d) => [deviceId(d.endpoint), d])),
  people: { asha: { events: ['Band'] }, vik: { events: ['Mime'] }, lead: { events: [] } } });
const band = 'band-event-d2-1', at = '2026-12-27T14:00';
const titles = (doc, time) => takeReminders(sessions.filter((s) => s.id === band), doc, t(time)).map((r) => r.message.title);

test('each reminder goes out once, 1 hour and 15 minutes before', () => {
  const doc = makeDoc([slot('a', band, at)]);
  assert.deepEqual(titles(doc, '2026-12-27T12:59'), []);
  assert.deepEqual(titles(doc, '2026-12-27T13:00'), ['Band in 1 hr']); assert.deepEqual(titles(doc, '2026-12-27T13:01'), []);
  assert.deepEqual(titles(doc, '2026-12-27T13:45'), ['Band in 15 min']); assert.deepEqual(titles(doc, '2026-12-27T13:46'), []);
  assert.deepEqual(titles(doc, '2026-12-27T14:00'), []);
});
test('a small delay does not repeat a reminder, a long one does', () => {
  const doc = makeDoc([slot('a', band, at)]); titles(doc, '2026-12-27T13:45');
  doc.slots.a.delay = 10; assert.deepEqual(titles(doc, '2026-12-27T13:56'), []);
  doc.slots.a.delay = 90; assert.deepEqual(titles(doc, '2026-12-27T14:30'), ['Band in 1 hr']);
});
test('a late start still reminds with the real time left', () => {
  const doc = makeDoc([slot('a', band, at)]); assert.deepEqual(titles(doc, '2026-12-27T13:52'), ['Band in 8 min']); assert.deepEqual(titles(doc, '2026-12-27T13:53'), []);
});
test('cancelled, finished and skipped slots stay quiet', () => {
  for (const status of ['cancelled', 'done', 'live']) assert.deepEqual(titles(makeDoc([slot('a', band, at, { status })]), '2026-12-27T13:45'), []);
  for (const status of ['skip', 'cancelled']) { const doc = makeDoc([slot('a', band, at)]); doc.sessions[band] = { status }; assert.deepEqual(titles(doc, '2026-12-27T13:45'), []); }
});
test('an event with no slot of ours reminds before it opens, with its full time', () => {
  const doc = makeDoc([]), quiz = sessions.filter((s) => s.name === 'General Quiz'), take = (time) => takeReminders(quiz, doc, t(time)).map((r) => [r.event, r.message.title, r.message.body.split(' · ')[0]]);
  assert.deepEqual(take('2026-12-26T07:59'), []); assert.deepEqual(take('2026-12-26T08:00'), [['General Quiz', 'General Quiz in 1 hr', '9:00 am to 3:00 pm']]);
  assert.deepEqual(take('2026-12-26T08:45').map((r) => r[1]), ['General Quiz in 15 min']); assert.deepEqual(take('2026-12-26T09:01'), []);
  doc.sessions[quiz[0].id] = { status: 'skip' }; doc.reminded = {}; assert.deepEqual(take('2026-12-26T08:45'), []);
});
test('reporting time leads, and two teams at once make one alert', () => {
  const [r] = takeReminders(sessions, makeDoc([slot('a', band, at, { report: 30 })]), t('2026-12-27T13:15'));
  assert.equal(r.message.title, 'Report for Band in 15 min'); assert.match(r.message.body, /^Report by 1:30 pm, on stage 2:00 pm · Stage/);
  const both = takeReminders(sessions.filter((s) => s.id === band), makeDoc([slot('a', band, at, { label: 'Team A' }), slot('b', band, at, { label: 'Team B' })]), t('2026-12-27T13:00'));
  assert.equal(both.length, 1); assert.match(both[0].message.body, /Team A; Team B/);
});
test('alerts reach the right people', () => {
  const doc = makeDoc([], [device('asha', 'asha'), device('vik', 'vik'), device('vikall', 'vik', true), device('lead', 'lead'), device('code', null), device('gone', 'removed')]);
  const names = (...a) => devicesFor(doc, ...a).map((d) => d.endpoint.split('/').at(-1));
  assert.deepEqual(names('Band'), ['asha', 'vikall', 'lead', 'code']); assert.deepEqual(names('Band', 'asha'), ['vikall', 'lead', 'code']);
});
test('only real push services are accepted', () => {
  const ok = (endpoint, k = keys) => !!readSubscription({ endpoint, keys: k });
  for (const e of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://sg2p.notify.windows.com/w/?token=x']) assert.ok(ok(e), e);
  for (const e of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://localhost/x', 'https://evilpush.apple.com/x', 'https://fcm.googleapis.com.evil.com/x', 'nonsense']) assert.ok(!ok(e), e);
  assert.ok(!ok('https://fcm.googleapis.com/x', { p256dh: 'short', auth: 'short' })); assert.equal(readSubscription(null), null);
});
test('sending: reminders, settled changes, and forgetting devices that are gone', async () => {
  let doc = makeDoc([slot('a', band, at)], [device('asha', 'asha'), device('old', 'asha')]);
  const store = { get: () => doc, change: async (fn) => { const next = structuredClone(doc), r = fn(next); doc = next; return r; } };
  const sent = [];
  const send = async (sub, body, options) => { sent.push([sub.endpoint.split('/').at(-1), JSON.parse(body).title, JSON.parse(body).body, options.TTL]); if (sub.endpoint.endsWith('old')) throw Object.assign(new Error('gone'), { statusCode: 410 }); };
  const n = await startNotifier({ store, sessions, contact: 'https://example.com', send, settle: 20 });
  assert.equal(doc.pushKeys.publicKey, n.key);
  await n.remind(t('2026-12-27T13:45')); assert.deepEqual(sent.map((s) => [s[0], s[1], s[3]]), [['asha', 'Band in 15 min', 900], ['old', 'Band in 15 min', 900]]);
  assert.deepEqual(Object.values(doc.devices).map((d) => d.endpoint.split('/').at(-1)), ['asha']);
  sent.length = 0; for (const m of [5, 10, 15]) n.changed('a-slot', band, 'Band', `delayed by ${m} min`);
  await new Promise((r) => setTimeout(r, 80)); assert.deepEqual(sent.map((s) => s[2]), ['delayed by 15 min']);
});
test('each submission is announced once, 3 hours and 1 hour before', () => {
  const doc = makeDoc([]), take = (time) => takeDeadlineReminders(deadlines, doc, t(time)).map((r) => r.message.title);
  assert.deepEqual(take('2026-12-25T14:59'), []);
  assert.deepEqual(take('2026-12-25T15:00'), ['Online Short Filmmaking: submission due in 3 hr']); assert.deepEqual(take('2026-12-25T15:01'), []);
  assert.deepEqual(take('2026-12-25T17:00'), ['Online Short Filmmaking: submission due in 1 hr']); assert.deepEqual(take('2026-12-25T17:01'), []);
  assert.deepEqual(take('2026-12-25T18:00'), []);
  assert.match(takeDeadlineReminders(deadlines, makeDoc([]), t('2026-12-25T21:00'))[0].message.body, /end of today/);
});
test('a server that starts late sends one deadline alert, not two', () => {
  const doc = makeDoc([]), take = (time) => takeDeadlineReminders(deadlines, doc, t(time)).map((r) => r.message.title);
  assert.deepEqual(take('2026-12-25T17:30'), ['Online Short Filmmaking: submission due in 30 min']); assert.deepEqual(take('2026-12-25T17:31'), []);
});
test('over the whole festival every remaining submission gets exactly two alerts, and only to its own people', async () => {
  let doc = makeDoc([], [device('photo', 'photo'), device('mime', 'vik'), device('lead', 'lead')]); doc.people.photo = { events: ['Street Photo'] };
  const store = { get: () => doc, change: async (fn) => { const next = structuredClone(doc), r = fn(next); doc = next; return r; } };
  const sent = [], send = async (sub, body) => { sent.push([sub.endpoint.split('/').at(-1), JSON.parse(body).title]); };
  const n = await startNotifier({ store, sessions, deadlines, contact: 'https://example.com', send });
  const from = t('2026-12-25T12:00'); for (let at = from; at < t('2026-12-29T23:59'); at += 5 * 60_000) await n.remind(at);
  const to = (who) => sent.filter((s) => s[0] === who && / due in /.test(s[1])).map((s) => s[1]);
  assert.equal(to('lead').length, 2 * deadlines.filter((d) => d.kind === 'due' && d.at > from).length);
  assert.equal(to('photo').length, 2); assert.ok(to('photo').every((x) => x.startsWith('Street Photo'))); assert.deepEqual(to('mime'), []);
});
