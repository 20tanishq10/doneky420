import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MIN, HOUR, clock, combine, phase, clashes, upcoming, timeInWindow, dayOf, slotsFor } from '../public/logic.js';

const schedule = JSON.parse(readFileSync(new URL('../data/schedule.json', import.meta.url)));
const t = (text) => Date.parse(text + ':00+05:30');
const band = 'band-event-d2-1', duet = 'just-duet-practice-d2-1', mime = 'mime-event-d1-1';
const slot = (id, sessionId, at, extra = {}) => ({ id, sessionId, start: t(at), length: 20, delay: 0, status: 'planned', rev: 1, ...extra });
const exact = (v) => v.slots.filter((s) => !s.whole);
const live = (slots, sessions = {}) => ({ slots: Object.fromEntries(slots.map((s) => [s.id, s])), sessions });

test('sheet import: known events have the right hours and place', () => {
  const s = schedule.sessions.find((x) => x.id === band);
  assert.deepEqual([s.start, s.end, s.venues], [t('2026-12-27T11:00'), t('2026-12-27T19:00'), ['Stage (Mind Tree)']]);
  const m = schedule.sessions.find((x) => x.id === mime);
  assert.deepEqual([m.start, m.end, m.day], [t('2026-12-26T23:00'), t('2026-12-27T03:00'), 1]);
  assert.equal(new Set(schedule.sessions.map((x) => x.id)).size, schedule.sessions.length);
});
test('event delay and slot delay add up', () => {
  const v = combine(schedule, live([slot('a', band, '2026-12-27T14:00', { delay: 10 })], { [band]: { delay: 30 } }));
  assert.equal(exact(v)[0].start, t('2026-12-27T14:40')); assert.equal(exact(v)[0].totalDelay, 40);
});
test('a delay can create a clash and clearing it removes the clash', () => {
  const make = (delay) => clashes(slotsFor(combine(schedule, live([slot('a', band, '2026-12-27T14:00', { delay }), slot('b', duet, '2026-12-27T15:00')])).slots, ['Band', 'Just Duet']));
  assert.equal(make(0).length, 0); assert.equal(make(50)[0].kind, 'clash'); assert.equal(make(30)[0].kind, 'tight');
});
test('reporting time counts towards a clash', () => {
  const v = combine(schedule, live([slot('a', band, '2026-12-27T14:00'), slot('b', duet, '2026-12-27T15:00', { report: 45 })]));
  assert.equal(clashes(exact(v))[0].kind, 'clash');
});
test('phases follow the clock and the admin', () => {
  const at = (extra, now) => phase(exact(combine(schedule, live([slot('a', band, '2026-12-27T14:00', extra)])))[0], t(now));
  assert.equal(at({}, '2026-12-27T10:00'), 'later'); assert.equal(at({}, '2026-12-27T13:30'), 'soon');
  assert.equal(at({ report: 30 }, '2026-12-27T13:31'), 'report'); assert.equal(at({}, '2026-12-27T14:01'), 'due');
  assert.equal(at({}, '2026-12-27T15:00'), 'past'); assert.equal(at({ delay: 60 }, '2026-12-27T14:01'), 'soon');
  assert.equal(at({ status: 'live', startedAt: t('2026-12-27T14:10') }, '2026-12-27T14:12'), 'live');
});
test('an event with no slot of ours counts for its full time, in every session', () => {
  const full = (v) => v.slots.filter((s) => s.whole), names = (v) => new Set(full(v).map((s) => s.session.name)), v = combine(schedule, live([slot('a', mime, '2026-12-26T23:30')]));
  const bands = v.slots.filter((s) => s.session.name === 'Band' && s.session.kind === 'event'); assert.deepEqual(bands.map((s) => [s.start, s.end]), [[t('2026-12-27T11:00'), t('2026-12-27T19:00')], [t('2026-12-28T11:00'), t('2026-12-28T19:00')]]);
  assert.ok(!names(v).has('Mime')); assert.ok(names(combine(schedule, live([]))).has('Mime')); for (const n of ['Pronite', 'Closing Ceremony']) assert.ok(!names(v).has(n));
  assert.ok(!names(combine(schedule, live([slot('a', band, '2026-12-27T14:00')]))).has('Band'), 'one exact slot replaces them all');
  const late = combine(schedule, live([], { [band]: { delay: 30 } })).byId.get(band).slots[0]; assert.deepEqual([late.start, late.end, late.totalDelay], [t('2026-12-27T11:30'), t('2026-12-27T19:30'), 30]);
  for (const status of ['skip', 'cancelled']) assert.equal(combine(schedule, live([], { [band]: { status } })).byId.get(band).slots.length, 0);
  assert.deepEqual(['10:59', '11:00', '18:59', '19:00'].map((x) => phase(bands[0], t(`2026-12-27T${x}`))), ['soon', 'open', 'open', 'past']);
});
test('a cancelled event cancels our slot', () => {
  const v = combine(schedule, live([slot('a', band, '2026-12-27T14:00')], { [band]: { status: 'cancelled' } }));
  assert.equal(exact(v)[0].status, 'cancelled'); assert.equal(upcoming(slotsFor(v.slots, ['Band']), t('2026-12-27T10:00')).filter((s) => s.session.id === band).length, 0);
});
test('typed times land on the right date, including after midnight', () => {
  const w = [t('2026-12-26T23:00'), t('2026-12-27T03:00')];
  assert.equal(timeInWindow('01:30', ...w), t('2026-12-27T01:30')); assert.equal(timeInWindow('23:15', ...w), t('2026-12-26T23:15'));
  assert.equal(timeInWindow('00:00', ...w), t('2026-12-27T00:00'));
});
test('days run 4 am to 4 am', () => { assert.equal(dayOf(t('2026-12-25T08:00')), 0); assert.equal(dayOf(t('2026-12-27T02:00')), 1); assert.equal(dayOf(t('2026-12-27T04:00')), 2); });
test('clock text', () => { assert.equal(clock(t('2026-12-25T00:05')), '12:05 am'); assert.equal(clock(t('2026-12-25T12:00')), '12:00 pm'); assert.equal(clock(t('2026-12-25T17:30')), '5:30 pm'); });
test('every style block is closed, so no rule is trapped inside a phone-only one', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0; for (const c of css) { if (c === '{') depth++; else if (c === '}') depth--; assert.ok(depth >= 0); }
  assert.equal(depth, 0);
});
