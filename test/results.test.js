import test from 'node:test';
import assert from 'node:assert/strict';
import { startLeaderboard } from '../leaderboard.js';
import { startNotifier } from '../notify.js';
import { resultMessage } from '../results.js';

const team = 'IIT Roorkee', MIN = 60_000, others = ['IIT Delhi', 'IIT Bombay', 'IIT Goa'];
/** points: { Band: [ours, Delhi, Bombay, Goa], ... } */
const board = (points) => {
  const names = ['Band', 'Mime', 'APD, teams'], cols = names.map((n) => points[n] ?? [0, 0, 0, 0]);
  return { boards: [{ id: 'overall', name: 'Overall', kind: 'overall' }, ...names.map((name) => ({ id: `Cup/${name}`, name, kind: 'event', cup: 'Cup' }))],
    iits: [team, ...others].map((name, i) => ({ name, points: [cols.reduce((a, c) => a + c[i], 0), ...cols.map((c) => c[i])] })) };
};
async function setup(scores) {
  const device = (person, all = false) => ({ endpoint: `https://fcm.googleapis.com/${person}${all}`, keys: {}, person, all });
  let doc = { people: { band: { events: ['Band'] }, mime: { events: ['Mime'] }, apd: { events: ['APD'] }, lead: { events: [] } }, devices: { a: device('band'), b: device('mime'), c: device('lead'), d: device('mime', true), e: device('apd') }, slots: {}, sessions: {}, reminded: {}, ...(scores && { scores }) }, saves = 0;
  const store = { get: () => doc, change: async (fn) => { const next = structuredClone(doc), r = fn(next); doc = next; saves++; return r; } };
  const sent = [], send = async (sub, body, o) => { const m = JSON.parse(body); sent.push({ to: sub.endpoint.split('/').at(-1), ...m, ttl: o.TTL }); };
  const start = () => startNotifier({ store, sessions: [], team, contact: 'https://example.com', send });
  return { n: await start(), start, sent, saves: () => saves, take: () => sent.splice(0) };
}
const early = { Mime: [10, 30, 20, 0] }, band = { ...early, Band: [24, 5, 18, 0] };

test('scores are announced once they settle, to the right people, with the overall change', async () => {
  const s = await setup(), t = 1e9;
  await s.n.scored(board(early), t); await s.n.scored(board(early), t + 10 * MIN); assert.deepEqual(s.sent, [], 'what is already there is only remembered');
  await s.n.scored(board({ ...early, Band: [24, 0, 0, 0] }), t + 11 * MIN); await s.n.scored(board(band), t + 12 * MIN); await s.n.scored(board(band), t + 14 * MIN); assert.deepEqual(s.sent, [], 'still being filled in');
  await s.n.scored(board(band), t + 15 * MIN);
  const got = s.take(); assert.deepEqual(got.map((m) => m.to).sort(), ['bandfalse', 'leadfalse', 'mimetrue']);
  assert.deepEqual([got[0].title, got[0].body, got[0].open, got[0].ttl], ['Band: we are 1st', '24 points\nOverall: 3rd, same as before · 34 points (+24)', 'board:Cup/Band', 43200]);
  const saves = s.saves(); for (let i = 16; i < 40; i++) await s.n.scored(board(band), t + i * MIN); assert.deepEqual(s.sent, []); assert.equal(s.saves(), saves, 'nothing is written while nothing changes');
  const again = await s.start(); await again.scored(board(band), t + 41 * MIN); await again.scored(board(band), t + 50 * MIN); assert.deepEqual(s.sent, [], 'a restart repeats nothing');
});
test('a correction is announced only if it changes our own result', async () => {
  const s = await setup(), t = 1e9; await s.n.scored(board(band), t);
  const other = { ...band, Band: [24, 6, 18, 0] }; await s.n.scored(board(other), t + MIN); await s.n.scored(board(other), t + 9 * MIN); assert.deepEqual(s.sent, []);
  const ours = { ...band, Band: [12, 6, 18, 0] }; await s.n.scored(board(ours), t + 10 * MIN); await s.n.scored(board(ours), t + 13 * MIN);
  assert.equal(s.sent[0].title, 'Band scores changed: 2nd'); assert.match(s.sent[0].body, /^12 points \(was 24, 1st\) · IIT Bombay is 1st with 18\n/);
});
test('a wiped or level column says nothing, and putting it back repeats nothing', async () => {
  const s = await setup(), t = 1e9; await s.n.scored(board(band), t);
  for (const [i, b] of [[1, early], [9, early], [10, { ...early, Band: [3, 3, 3, 3] }], [19, { ...early, Band: [3, 3, 3, 3] }], [20, band], [29, band]]) await s.n.scored(board(b), t + i * MIN);
  assert.deepEqual(s.sent, []);
});
test('several results at once make one notification for each device', async () => {
  const s = await setup(), t = 1e9; await s.n.scored(board({}), t);
  const all = { ...band, 'APD, teams': [0, 9, 9, 9] }; await s.n.scored(board(all), t + MIN); await s.n.scored(board(all), t + 4 * MIN);
  const to = Object.fromEntries(s.sent.map((m) => [m.to, m])); assert.equal(s.sent.length, 5);
  assert.equal(to.apdfalse.title, 'APD, teams: no points'); assert.equal(to.mimefalse.title, 'Mime: we are 3rd');
  assert.equal(to.leadfalse.title, 'Scores are in for 3 events'); assert.equal(to.leadfalse.open, 'board:overall');
  assert.equal(to.leadfalse.body, 'Band: 1st, 24 points\nMime: 3rd, 10 points\nAPD, teams: no points\nOverall: 3rd · 34 points');
});
test('overall moves up and down, ties and part points read well', () => {
  const e = { id: 'x', name: 'Band', ours: { rank: 2, tied: true, points: 16.8 }, was: null, top: 43.8, leaders: ['IIT Goa'] }, r = (rank, points, tied = false) => ({ rank, points, tied });
  assert.deepEqual(resultMessage([e], { ours: r(9, 33.8), was: r(12, 17, true) }), { title: 'Band: we are joint 2nd', tag: 'score-Band', open: 'board:x', body: '16.8 points · IIT Goa is 1st with 43.8\nOverall: 9th, up from 12th · 33.8 points (+16.8)' });
  assert.match(resultMessage([e], { ours: r(14, 17), was: r(12, 17) }).body, /Overall: 14th, down from 12th · 17 points$/);
});
test('the sheet reader passes on each good reading, and survives a failure in what follows', async () => {
  const seen = [], csv = 'Code,RANK,IIT Name,Total,,Quiz Cup,General\n923,1,IIT Roorkee,5,,5,5\n264,2,IIT Delhi,3,,3,3', old = console.error; console.error = () => {};
  try { const l = startLeaderboard({ get: async () => new Response(csv, { headers: { 'content-type': 'text/csv' } }), onRead: (b) => { seen.push(b.iits.length); throw new Error('x'); } }); assert.equal((await l.read()).iits.length, 2); } finally { console.error = old; }
  assert.deepEqual(seen, [2]);
});
