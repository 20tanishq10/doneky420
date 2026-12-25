// Works out which events have new scores for us, and words the notification.
import { ordinal, standings } from './public/logic.js';

const tidy = (n) => Math.round(n * 100) / 100;
const points = (n) => `${tidy(n)} ${tidy(n) === 1 ? 'point' : 'points'}`;
const place = (r) => (r.rank ? `${r.tied ? 'joint ' : ''}${ordinal(r.rank)}` : 'no points');
const keep = ({ rank, tied, points }) => ({ rank, tied, points });
const same = (a, b) => a.rank === b.rank && a.tied === b.tied && a.points === b.points;

/** Judges fill the sheet in bit by bit, so an event counts only once all its scores have stayed the same for `settle`. */
export function settling(settle) {
  const seen = new Map();
  return (board, now) => new Set(board.boards.flatMap((b, i) => {
    if (b.kind !== 'event') return [];
    const scores = board.iits.map((x) => `${x.name}=${x.points[i]}`).sort().join();
    if (seen.get(b.name)?.scores !== scores) seen.set(b.name, { scores, since: now });
    return now - seen.get(b.name).since >= settle ? [b.name] : [];
  }));
}

/**
 * New results among the settled events, or null. What was said is kept in the document, so each is announced once,
 * and again only if our own points or place change. The first reading ever is only remembered.
 */
export function takeResults(doc, board, team, settled) {
  const overall = standings(board, 'overall', team), first = !doc.scores;
  if (!overall.ours) return null;
  const scores = doc.scores ?? { events: {}, overall: null };
  const events = [];
  for (const b of board.boards) {
    if (b.kind !== 'event' || !(first || settled.has(b.name))) continue;
    const s = standings(board, b.id, team), was = scores.events[b.name];
    if (s.state !== 'ranked' || (was && same(was, s.ours))) continue;
    events.push({ id: b.id, name: b.name, event: b.name.split(',')[0], ours: keep(s.ours), was: was ?? null, top: s.top, leaders: s.leaders.map((r) => r.name) });
  }
  if (!first && !events.length) return null;
  const news = { events, overall: overall.state === 'ranked' ? { ours: keep(overall.ours), was: scores.overall } : null };
  doc.scores = { events: { ...scores.events, ...Object.fromEntries(events.map((e) => [e.name, e.ours])) }, overall: overall.state === 'ranked' ? keep(overall.ours) : null };
  return first ? null : news;
}

function overallLine({ ours, was }) {
  const moved = was?.rank ? was.rank - ours.rank : 0, more = was ? tidy(ours.points - was.points) : 0;
  return `Overall: ${place(ours)}${moved ? `, ${moved > 0 ? 'up' : 'down'} from ${ordinal(was.rank)}` : was ? ', same as before' : ''} · ${points(ours.points)}${more ? ` (${more > 0 ? '+' : '−'}${Math.abs(more)})` : ''}`;
}
export function resultMessage(events, overall) {
  const end = overall ? [overallLine(overall)] : [];
  if (events.length > 1) return { title: `Scores are in for ${events.length} events`, tag: 'scores', open: 'board:overall',
    body: [...events.slice(0, 6).map((e) => `${e.name}: ${e.ours.rank ? `${place(e.ours)}, ${points(e.ours.points)}` : 'no points'}`), ...(events.length > 6 ? [`And ${events.length - 6} more`] : []), ...end].join('\n') };
  const [{ id, name, ours, was, top, leaders }] = events;
  const lead = ours.points === top ? '' : leaders.length === 1 ? ` · ${leaders[0]} is 1st with ${tidy(top)}` : ` · 1st place has ${tidy(top)}`;
  return { title: `${name}${was ? ' scores changed' : ''}: ${was || !ours.rank ? '' : 'we are '}${place(ours)}`, tag: `score-${name}`.slice(0, 200), open: `board:${id}`,
    body: [`${points(ours.points)}${was ? ` (was ${tidy(was.points)}, ${place(was)})` : ''}${lead}`, ...end].join('\n') };
}
