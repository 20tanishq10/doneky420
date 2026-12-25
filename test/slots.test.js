import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadSlots, mergeSessions } from '../slots.js';
import { combine, dayOf } from '../public/logic.js';

const read = (name) => JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url)));
const ours = read('slots'), sessions = mergeSessions(read('schedule').sessions, ours.sessions);
const t = (text) => Date.parse(text + ':00+05:30');
const empty = () => ({ slots: {}, loaded: {} });
const sample = { id: 'a', sessionId: 'band-event-d2-1', start: t('2026-12-27T14:00'), length: 20, label: '', venue: '', note: '' };

test('every slot from the sheet sits inside its session, on the right day', () => {
  const doc = empty(); assert.equal(loadSlots(doc, ours.slots), ours.slots.length);
  const v = combine({ sessions }, doc); const exact = v.slots.filter((s) => !s.whole); assert.equal(exact.length, ours.slots.length);
  for (const s of exact) assert.ok(s.start >= s.session.start && s.end <= s.session.end && dayOf(s.start) === s.session.day, s.id);
  assert.equal(new Set(sessions.map((s) => s.id)).size, sessions.length);
});
test('sheet import: known slots have the right time', () => {
  const at = (id) => { const s = ours.slots.find((x) => x.id === id); return [s.start, s.length]; };
  assert.deepEqual(at('stage-play-event-d2-1-a'), [t('2026-12-27T10:40'), 75]);
  assert.deepEqual(at('mime-event-d1-1-a'), [t('2026-12-27T00:00'), 12]);
  assert.deepEqual(at('just-duet-event-d2-1-b'), [t('2026-12-27T11:30'), 8]);
  assert.deepEqual(at('mushaira-event-d1-1-a'), [t('2026-12-26T11:10'), 8]);
});
test('a restart keeps delays and removals', () => {
  const doc = empty(); loadSlots(doc, [sample]);
  doc.slots.a.delay = 15; assert.equal(loadSlots(doc, [sample]), 0); assert.equal(doc.slots.a.delay, 15);
  delete doc.slots.a; assert.equal(loadSlots(doc, [sample]), 0); assert.equal(doc.slots.a, undefined);
});
test('a revised sheet moves, adds and drops only its own slots', () => {
  const doc = empty(); doc.slots.byhand = { id: 'byhand' }; loadSlots(doc, [sample, { ...sample, id: 'b' }]); doc.slots.a.delay = 15;
  assert.equal(loadSlots(doc, [{ ...sample, start: sample.start + 60_000 }]), 2);
  assert.deepEqual([doc.slots.a.delay, doc.slots.a.rev, doc.slots.b, doc.slots.byhand.id], [0, 2, undefined, 'byhand']);
});
