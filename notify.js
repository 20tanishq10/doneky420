// Notifications that reach a phone even when the app is closed: reminders before our slots and submission deadlines, and changes made by admins.
import { createHash } from 'node:crypto';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { resultMessage, settling, takeResults } from './results.js';
import { MIN, HOUR, clock, combine, duration } from './public/logic.js';

/** Reminders go out this many minutes before we go on, or before reporting time if one is set. */
const LEADS = [15, 60];
/** And this many minutes before a submission is due. */
const DUE_LEADS = [60, 180];
/** Browsers only ever hand out addresses at these companies' push services. Anything else is refused. */
const SERVICES = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

export const deviceId = (endpoint) => createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 24);
/** The parts of a browser's subscription we keep, or null if it is not a real one. */
export function readSubscription(s) {
  try {
    const { protocol, hostname, port } = new URL(s.endpoint);
    const key = (v, bytes) => typeof v === 'string' && /^[\w-]+=*$/.test(v) && Buffer.from(v, 'base64url').length === bytes;
    if (protocol !== 'https:' || port || !SERVICES.test(hostname) || s.endpoint.length > 1000 || !key(s.keys.p256dh, 65) || !key(s.keys.auth, 16)) return null;
    return { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
  } catch { return null; }
}

/** Devices to tell about an event: people in it, people with no events of their own, and anyone who asked for everything. */
export function devicesFor(doc, eventName, exceptPerson) {
  return Object.values(doc.devices).filter((d) => {
    if (d.person === null) return true;
    const person = doc.people[d.person];
    return person && d.person !== exceptPerson && (d.all || !person.events.length || person.events.includes(eventName));
  });
}

/** Reminders to send now. Marks them in the document, so each goes out once even if the server restarts. */
export function takeReminders(sessions, doc, now) {
  const groups = new Map();
  for (const slot of combine({ sessions }, doc).slots) {
    const at = slot.report ?? slot.start, left = at - now;
    const lead = LEADS.find((m) => left <= m * MIN);
    if (left <= 0 || !lead || slot.status !== 'planned' || slot.session.status !== 'on') continue;
    // Remind again only if the slot has since moved at least half an hour later.
    const before = doc.reminded[`${slot.id}|${lead}`];
    if (before != null && at - before < 30 * MIN) continue;
    for (const m of LEADS) if (m >= lead) doc.reminded[`${slot.id}|${m}`] = at;
    const key = `${slot.session.id}|${at}`;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(slot);
  }
  return [...groups.values()].map((slots) => {
    const [{ session, start, report, venue }] = slots, name = session.kind === 'practice' ? `${session.name} ${session.sub?.toLowerCase() ?? 'practice'}` : session.name;
    const left = duration((report ?? start) - now), labels = slots.map((s) => s.label).filter(Boolean).join('; ');
    return { event: session.name, until: start, message: {
      title: report ? `Report for ${name} in ${left}` : `${name} in ${left}`,
      body: [`${report ? `Report by ${clock(report)}, on stage ` : ''}${clock(start)} · ${venue}`, labels, ...new Set(slots.map((s) => s.note).filter(Boolean))].filter(Boolean).join('\n'),
      tag: `soon-${slots.map((s) => s.id).join('-')}`.slice(0, 200), open: session.id } };
  });
}

/** The same for submissions: one alert at each lead time. Theme releases are not included. */
export function takeDeadlineReminders(deadlines, doc, now) {
  const due = [];
  for (const d of deadlines) {
    const left = d.at - now, lead = DUE_LEADS.find((m) => left <= m * MIN), key = (m) => `due:${d.id}|${m}`;
    if (d.kind !== 'due' || left <= 0 || !lead || doc.reminded[key(lead)] === d.at) continue;
    for (const m of DUE_LEADS) if (m >= lead) doc.reminded[key(m)] = d.at;
    due.push({ event: d.event, until: d.at, message: { title: `${d.event}: ${d.what.toLowerCase()} due in ${duration(left)}`,
      body: `Due by ${d.eod ? 'the end of today' : clock(d.at)}. Ignore this if you have already sent it.`, tag: `due-${d.id}`.slice(0, 200) } });
  }
  return due;
}

export async function startNotifier({ store, sessions, deadlines = [], contact, team, send = sendNotification, settle = 8000, scoresSettle = 3 * MIN, every = 30_000 }) {
  if (!store.get().pushKeys) await store.change((doc) => { doc.pushKeys = generateVAPIDKeys(); });
  const vapidDetails = { subject: contact, ...store.get().pushKeys };
  const deliver = (device, message, seconds) => send({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(message), { vapidDetails, TTL: Math.max(60, Math.round(seconds)), urgency: 'high', timeout: 15_000 });

  async function tell(devices, message, seconds) {
    const gone = [];
    for (let i = 0; i < devices.length; i += 50) await Promise.all(devices.slice(i, i + 50).map((d) => deliver(d, message, seconds).catch((e) => {
      // The person removed the app or turned notifications off in their phone's settings.
      if (e.statusCode === 404 || e.statusCode === 410) gone.push(deviceId(d.endpoint));
      else console.error('notification not delivered:', e.statusCode ?? e.message);
    })));
    if (gone.length) await store.change((doc) => { for (const id of gone) delete doc.devices[id]; });
  }

  async function remind(now = Date.now()) {
    // Work it out on a copy first, so the database is written only when something is due.
    const take = (doc) => [...takeReminders(sessions, doc, now), ...takeDeadlineReminders(deadlines, doc, now)];
    if (!take(structuredClone(store.get())).length) return;
    const due = await store.change(take);
    await Promise.all(due.map((r) => tell(devicesFor(store.get(), r.event), r.message, (r.until - now) / 1000)));
  }

  // Taps such as +5, +5, +5 or a quick Undo settle into one alert with the final time.
  const waiting = new Map();
  function changed(key, sessionId, eventName, text, exceptPerson) {
    clearTimeout(waiting.get(key));
    waiting.set(key, setTimeout(() => {
      waiting.delete(key);
      tell(devicesFor(store.get(), eventName, exceptPerson), { title: 'Schedule change', body: text, tag: `change-${key}`, open: sessionId }, 3 * HOUR / 1000).catch((e) => console.error('notifications:', e.message));
    }, settle));
  }

  // Called with every reading of the score sheet.
  const settled = settling(scoresSettle);
  async function scored(board, now = Date.now()) {
    const ready = settled(board, now), take = (doc) => takeResults(doc, board, team, ready);
    if (!take(structuredClone(store.get())) && store.get().scores) return;
    const news = await store.change(take);
    if (!news) return;
    // One notification per device, covering just the results it should hear about.
    const doc = store.get(), wanted = new Map();
    for (const e of news.events) for (const d of devicesFor(doc, e.event)) (wanted.get(d) ?? wanted.set(d, []).get(d)).push(e);
    const groups = Map.groupBy(wanted, ([, events]) => events.map((e) => e.name).join('|'));
    await Promise.all([...groups.values()].map((g) => tell(g.map(([d]) => d), resultMessage(g[0][1], news.overall), 12 * HOUR / 1000)));
  }

  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return; busy = true;
    try { await remind(); } catch (e) { console.error('reminders:', e.message); }
    busy = false;
  }, every);
  timer.unref();
  return { key: vapidDetails.publicKey, deliver, remind, changed, scored };
}
