import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, readBoard, startLeaderboard } from '../leaderboard.js';
import { ordinal, standings } from '../public/logic.js';

const team = 'IIT Roorkee';
// The same layout as the real tab: a code column, a blank column between cups, and each cup's total first.
const sheet = (rows) => ['Overall Leaderboard,,,,,,,,,', 'Event Points,,,,,,30,30,,,100', 'Code,RANK,IIT Name,Total,,Quiz Cup,General,SBT,,Dance Arts,Group Dance',
  ...rows.map(([name, ...p], i) => [900 + i, 1, name, p.reduce((a, b) => a + b, 0), '', p[0] + p[1], p[0], p[1], '', p[2], p[2]].join(','))].join('\r\n');
const board = readBoard(sheet([['IIT Delhi', 30, 3, 0], ['IIT Roorkee', 18, 3, 0], ['IIT Goa', 18, 3, 0], ['"IIT Dhanbad, ISM"', 0, 3, 0]]));
const see = (id) => standings(board, id, team);

test('the sheet becomes overall, cups and events, without the judging codes', () => {
  assert.deepEqual(board.boards.map((b) => [b.kind, b.name]), [['overall', 'Overall'], ['cup', 'Quiz Cup'], ['event', 'General Quiz'], ['event', 'SBT Quiz'], ['cup', 'Dance Arts Cup'], ['event', 'Group Dance']]);
  assert.equal(board.boards[2].worth, 30); assert.equal(board.iits[3].name, 'IIT Dhanbad, ISM');
  assert.ok(!JSON.stringify(board).includes('901'));
});
test('places, ties, and events with nothing to rank yet', () => {
  const g = see('Quiz Cup/General');
  assert.equal(g.state, 'ranked'); assert.deepEqual([g.ours.rank, g.ours.tied, g.ours.points, g.top], [2, true, 18, 30]);
  assert.deepEqual(g.rows.map((r) => r.rank), [1, 2, 2, null]); assert.equal(g.rows[1].name, team);
  assert.equal(see('Quiz Cup/SBT').state, 'level'); assert.equal(see('Dance Arts Cup/Group Dance').state, 'none');
  assert.equal(see('overall').rows.at(-1).rank, 4); assert.equal(see('no such event').board.id, 'overall');
  assert.equal(standings(board, 'overall', 'IIT Nowhere').ours, null);
});
test('ordinals', () => assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd']));
test('quoted cells', () => assert.deepEqual(parseCsv('a,"b ""c"", d"\n"1\n2",3'), [['a', 'b "c", d'], ['1\n2', '3']]));
test('a login page, a changed layout or no connection keeps the last good standings', async () => {
  const page = (body, type = 'text/csv', status = 200) => new Response(body, { status, headers: { 'content-type': type } });
  let reply = () => page(sheet([['IIT Roorkee', 1, 0, 0], ['IIT Goa', 0, 0, 0]]));
  const said = [], old = console.error; console.error = (...a) => said.push(a.join(' '));
  try {
    const l = startLeaderboard({ get: async () => reply() }), before = await l.read(); assert.equal(before.iits.length, 2);
    for (const bad of [() => page('<html>Sign in</html>', 'text/html'), () => page('something,else'), () => page('', 'text/csv', 500), () => { throw new Error('offline'); }]) { reply = bad; await l.check(); assert.deepEqual(await l.read(), before); }
    assert.equal(said.length, 1);
    reply = () => page(sheet([['IIT Roorkee', 1, 0, 0], ['IIT Goa', 9, 0, 0]])); await l.check(); assert.equal((await l.read()).iits[1].points[0], 9);
  } finally { console.error = old; }
  assert.equal((await startLeaderboard({ get: async () => page('', 'text/csv', 404) }).read()).boards, undefined);
});
