// Timing rules shared by the browser and the tests. All times are epoch milliseconds.
export const MIN = 60_000;
export const HOUR = 60 * MIN;
const IST = 5.5 * HOUR;
/** Length assumed for a slot when no length was entered. */
export const DEFAULT_LENGTH = 15;
/** Less than this between two of a person's slots is flagged as tight. */
export const TIGHT = 20;

/** Festival day number. A day runs 4 am to 4 am, as in the organisers' sheet. */
export const dayOf = (t) => Math.floor((t + IST - 4 * HOUR) / (24 * HOUR)) - DAY0;
const DAY0 = Math.floor((Date.UTC(2026, 11, 25) ) / (24 * HOUR));

const part = (t, o) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', ...o }).format(t);
export const clock = (t) => part(t, { hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s?([ap])\.?m\.?/i, (_, a) => ` ${a.toLowerCase()}m`).replace(/^0:/, '12:');
export const date = (t) => part(t, { day: 'numeric', month: 'short' });
export const weekday = (t) => part(t, { weekday: 'short' });
/** "14:05" for time inputs. */
export const hhmm = (t) => new Date(t + IST).toISOString().slice(11, 16);

/** Turn "14:05" into a moment, choosing the date that falls inside (or nearest to) the window. */
export function timeInWindow(text, start, end) {
  const [h, m] = text.split(':').map(Number);
  const midnight = Math.floor((start + IST) / (24 * HOUR)) * 24 * HOUR - IST;
  const options = [-1, 0, 1, 2].map((d) => midnight + d * 24 * HOUR + h * HOUR + m * MIN);
  const distance = (t) => (t < start ? start - t : t >= end ? t - end + 1 : 0);
  return options.reduce((best, t) => (distance(t) < distance(best) ? t : best));
}

export function duration(ms) {
  const mins = Math.max(0, Math.round(ms / MIN));
  const h = Math.floor(mins / 60), m = mins % 60;
  if (!h) return `${m} min`;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/** Join the fixed schedule with the live changes made by admins. */
export function combine(schedule, live) {
  const sessions = schedule.sessions.map((s) => {
    const o = live.sessions?.[s.id] ?? {};
    const delay = o.delay ?? 0;
    return { ...s, delay, note: o.note ?? '', status: o.status ?? 'on', rev: o.rev ?? 0,
      plannedStart: s.start, plannedEnd: s.end, start: s.start + delay * MIN, end: s.end + delay * MIN, slots: [] };
  });
  const byId = new Map(sessions.map((s) => [s.id, s]));
  for (const raw of Object.values(live.slots ?? {})) {
    const session = byId.get(raw.sessionId);
    if (!session) continue;
    const slot = resolveSlot(raw, session);
    session.slots.push(slot);
  }
  for (const s of sessions) s.slots.sort((a, b) => a.start - b.start);
  return { sessions, byId, slots: sessions.flatMap((s) => s.slots).sort((a, b) => a.start - b.start) };
}

function resolveSlot(raw, session) {
  const length = (raw.length || DEFAULT_LENGTH) * MIN;
  const shift = ((raw.delay ?? 0) + session.delay) * MIN;
  const start = raw.startedAt ?? raw.start + shift;
  const end = raw.endedAt ?? start + length;
  const status = session.status === 'cancelled' ? 'cancelled' : raw.status ?? 'planned';
  return { ...raw, session, planned: raw.start, start, end, status, totalDelay: Math.round(shift / MIN),
    report: raw.report ? start - raw.report * MIN : null,
    venue: raw.venue || session.venues.join(', '), hasLength: !!raw.length };
}

/** What a slot should say right now. */
export function phase(slot, now) {
  if (slot.status === 'cancelled') return 'cancelled';
  if (slot.status === 'done') return 'done';
  if (slot.status === 'live') return 'live';
  if (now >= slot.end + 30 * MIN) return 'past';
  if (now >= slot.start) return 'due';
  if (slot.report && now >= slot.report) return 'report';
  if (slot.start - now <= HOUR) return 'soon';
  return 'later';
}
export const isOver = (slot, now) => ['done', 'cancelled', 'past'].includes(phase(slot, now));

/** Slots still to come, soonest first; anything on stage now leads. */
export const upcoming = (slots, now) => slots.filter((s) => !isOver(s, now))
  .sort((a, b) => (phase(b, now) === 'live') - (phase(a, now) === 'live') || a.start - b.start);

/** Pairs of slots one person cannot do both of, plus pairs with very little time between. */
export function clashes(slots) {
  const active = slots.filter((s) => s.status !== 'cancelled' && s.status !== 'done')
    .sort((a, b) => a.start - b.start);
  const found = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i], b = active[j];
      const gap = Math.round(((b.report ?? b.start) - a.end) / MIN);
      if (gap >= TIGHT) continue;
      // Two teams in the same session: we cannot tell which team this person is in.
      if (a.session.id === b.session.id) continue;
      found.push({ a, b, gap, kind: gap < 0 ? 'clash' : 'tight' });
    }
  }
  return found;
}

/** Slots belonging to a set of event names. */
export const slotsFor = (all, names) => { const set = new Set(names); return all.filter((s) => set.has(s.session.name)); };

/** Read pasted roster rows: a name, then that person's events, split by tabs, commas or semicolons. */
export function parseRoster(text, knownNames) {
  const key = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const known = new Map(knownNames.map((n) => [key(n), n]));
  const people = new Map(), unknown = new Map();
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split(/[\t,;:|]/).map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean);
    if (cells.length < 2) continue;
    const [name, ...events] = cells;
    if (/^(name|participant|student)s?( name)?$/i.test(name)) continue;
    const list = people.get(name) ?? new Set();
    for (const e of events) {
      const match = known.get(key(e));
      if (match) list.add(match); else unknown.set(e, (unknown.get(e) ?? 0) + 1);
    }
    people.set(name, list);
  }
  return { people: [...people].map(([name, set]) => ({ name, events: [...set] })), unknown: [...unknown.keys()] };
}
