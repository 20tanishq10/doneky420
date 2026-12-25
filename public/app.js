import { MIN, HOUR, clock, date, weekday, hhmm, dayOf, duration, combine, phase, isOver, upcoming, clashes, slotsFor, timeInWindow, ordinal, standings } from './logic.js';

const $ = (id) => document.getElementById(id);
const main = $('main'), sheet = $('sheet'), toasts = $('toasts');
// An open sheet covers and disables the page behind it, so messages move inside it.
const seatToasts = () => (sheet.open ? sheet : document.body).append(toasts);

/** Small element builder. Text is always set as text, never as markup. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(3).filter((c) => c != null && c !== false));
  return el;
}
const keep = {
  read(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  write(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage is full or blocked */ } },
};

// ---------- state ----------
let schedule, live, view, offset = 0, online = false, lastSync = 0;
let mine = new Set(), me = null, admin = keep.read('admin', null);
/** Admins are participants marked as admin, or anyone who signed in with the passcode. */
const isAdmin = () => !!(admin || me?.admin);
const adminName = () => (me?.admin ? me.name : admin?.name);
let signedOut = false, picks = null, pickQuery = '';
let tab = 'now', scope = 'all', openId = null, editing = null;
const filter = { day: null, q: '', mine: false, practice: true };
let roster = null, rosterNote = '', rosterQuery = '', askedAt = '';

// On this computer only, ?now=2026-12-26T17:00 shows the app as it will look at that time (IST).
const pretend = ['localhost', '127.0.0.1'].includes(location.hostname) ? new URLSearchParams(location.search).get('now') : null;
const pretendOffset = pretend ? Date.parse(pretend + ':00+05:30') - Date.now() : null;
const now = () => Date.now() + (pretendOffset ?? offset);

const mySlots = () => slotsFor(view.slots, mine);
const myClashes = () => clashes(mySlots());

function setMe(person) {
  const first = !me && person;
  me = person; mine = new Set(person?.events ?? []);
  if (first || !mine.size) scope = mine.size ? 'mine' : 'all';
  // Nobody reaches the rest of the app until they have checked their events once.
  if (person && !person.confirmed) picks ??= new Set(person.events);
}
function accept(state) {
  if (live && state.now < live.now) return; // an older reply that arrived late
  // Live pushes carry the timings only; who you are comes with a full load.
  if ('me' in state) setMe(state.me); else state.me = me;
  const before = live?.version ?? null, lastSeen = keep.read('seen', 0);
  if (state.now) offset = state.now - Date.now();
  live = state; view = combine(schedule, live); lastSync = Date.now();
  keep.write('state', state);
  const news = live.log.filter((l) => l.at > lastSeen && l.by !== adminName());
  keep.write('seen', Math.max(lastSeen, state.now ?? 0));
  // A first visit has nothing to compare with, so it shows no alerts.
  if (lastSeen && before !== state.version) announce(news);
  render();
  if (sheet.open && !busyTyping(sheet)) drawSheet();
}
function announce(news) {
  const relevant = news.filter((l) => !mine.size || mine.has(view.byId.get(l.sessionId)?.name));
  for (const l of relevant.slice(0, 2).reverse()) toast(l.text, { open: l.sessionId, stay: true });
  if (relevant.length > 2) toast(`${relevant.length - 2} more changes. See Now.`, {});
  if (relevant.length && navigator.userActivation?.hasBeenActive) navigator.vibrate?.([120, 60, 120]);
}

// ---------- connection ----------
let source;
function connect() {
  source?.close();
  source = new EventSource('/api/stream');
  source.onmessage = (e) => { online = true; accept(JSON.parse(e.data)); drawLink(); };
  source.onerror = () => { online = false; drawLink(); };
}
async function refresh() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store', headers: admin ? { authorization: `Bearer ${admin.token}` } : {} });
    if (r.status === 401) return showSignIn();
    if (!r.ok) throw 0;
    signedOut = false; online = true; accept(await r.json());
  }
  catch { online = false; }
  drawLink();
  if (source?.readyState === 2) connect();
}
function drawLink() {
  const el = $('link-state');
  el.className = online ? '' : 'off';
  const age = lastSync || keep.read('synced', 0);
  if (lastSync) keep.write('synced', lastSync);
  el.textContent = pretend ? `Preview: ${date(now())}, ${clock(now())}` : online ? 'Live' : `Offline. ${age ? `Times from ${clock(age)}` : 'Reconnecting'}`;
}
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(admin && { authorization: `Bearer ${admin.token}` }) }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('No connection, so nothing was changed. Try again.'); });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path === '/api/me/events') showSignIn();
  if (r.status === 401 && path === '/api/admin') { if (!admin) refresh(); admin = null; keep.write('admin', null); render(); drawSheet(); }
  if (r.status === 409) await refresh();
  if (!r.ok) throw new Error(data.error ?? 'That did not work. Nothing was changed.');
  return data;
}
/** Sends an admin change, then offers to undo it or pass it on. */
async function change(op, body, undo) {
  try {
    const r = await post('/api/admin', { op, ...body });
    accept(r.state);
    if (sheet.open) drawSheet();
    if (r.message) toast(r.message, { undo: undo && (() => undo(r)), share: r.message });
    return r;
  } catch (e) { toast(e.message, { bad: true }); if (sheet.open) drawSheet(); }
}

// ---------- notifications ----------
const canNotify = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const onApple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let alerts = keep.read('alerts', { on: false, all: false, later: false }), alertsBusy = false, alertsNote = '';
const setAlerts = (next) => { alerts = { ...alerts, ...next }; keep.write('alerts', alerts); };
const alertsOn = () => canNotify && alerts.on && Notification.permission === 'granted';
async function subscribeDevice(fresh) {
  const worker = await navigator.serviceWorker.ready;
  const old = await worker.pushManager.getSubscription();
  if (old && !fresh) return old;
  await old?.unsubscribe();
  const r = await fetch('/api/push', { headers: admin ? { authorization: `Bearer ${admin.token}` } : {} });
  if (!r.ok) throw new Error('Could not reach the server. Try again.');
  const key = atob((await r.json()).key.replace(/-/g, '+').replace(/_/g, '/'));
  return worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(key, (c) => c.charCodeAt(0)) });
}
async function alertsStep(work) {
  if (alertsBusy) return;
  alertsBusy = true; alertsNote = '';
  // Asking for permission has to happen straight from the tap, so nothing may be awaited before it.
  const running = work(); render();
  try { await running; } catch (e) { alertsNote = e.message; }
  alertsBusy = false; render();
}
const turnOnAlerts = () => alertsStep(async () => {
  if (pretend) throw new Error('Notifications are off while previewing another time.');
  const answer = await Notification.requestPermission();
  if (answer !== 'granted') throw new Error(answer === 'denied' ? 'Notifications are blocked for this app. Allow them in your phone or browser settings, then try again.' : 'Your phone did not get permission to show notifications. Try again and choose Allow.');
  const all = !mine.size;
  await post('/api/push', { subscription: await subscribeDevice(true), all, first: true });
  setAlerts({ on: true, all });
});
const turnOffAlerts = async () => {
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (sub) { await post('/api/push/off', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
  setAlerts({ on: false, later: true });
};
const alertsFor = (all) => alertsStep(async () => { await post('/api/push', { subscription: await subscribeDevice(), all }); setAlerts({ all }); });
/** Keeps the server's record right after a sign-in, or if the browser replaced its subscription. */
async function syncAlerts() {
  if (!alertsOn() || pretend) return;
  try { await post('/api/push', { subscription: await subscribeDevice(), all: alerts.all }); } catch { /* tried again next time the app opens */ }
}
function alertsCard(top) {
  const on = alertsOn();
  if (top === (on || alerts.later)) return null;
  const card = (...kids) => h('section', { class: top ? 'alerts' : '' }, h('h2', {}, on ? 'Notifications are on' : 'Get notified on this device'), kids, h('p', { class: 'err', role: 'alert' }, alertsNote));
  const later = top && h('button', { class: 'btn plain', onclick: () => { setAlerts({ later: true }); render(); } }, 'Not now');
  const what = 'An alert 1 hour and 15 minutes before each slot, 3 hours and 1 hour before each submission deadline, and whenever a time changes, even when the app is closed.';
  if (!canNotify) return card(h('p', { class: 'muted' }, onApple ? `${what} On an iPhone or iPad, first add this app to your Home Screen: tap Share, then Add to Home Screen. Open it from there and come back to this page.` : 'This browser cannot show notifications. Open the app in Chrome, Edge, Firefox or Safari.'), later && h('div', { class: 'btns' }, later));
  if (!on) return card(h('p', { class: 'muted' }, what), h('div', { class: 'btns' }, h('button', { class: 'btn main', disabled: alertsBusy, onclick: turnOnAlerts }, alertsBusy ? 'Turning on…' : 'Turn on notifications'), later));
  return card(h('p', { class: 'muted' }, mine.size && !alerts.all ? 'For the events you are in.' : 'For the whole contingent.'),
    h('div', { class: 'btns' }, mine.size ? [toggle('My events', !alerts.all, () => alertsFor(false)), toggle('Whole contingent', alerts.all, () => alertsFor(true))] : null,
      h('button', { class: 'btn plain', disabled: alertsBusy, onclick: () => alertsStep(turnOffAlerts) }, 'Turn off')));
}
/** Opens the event a notification was about. */
let wantOpen = new URLSearchParams(location.search).get('open');
function openWanted() {
  if (!wantOpen || !view || signedOut || picks) return;
  const id = wantOpen; wantOpen = null;
  const rest = new URLSearchParams(location.search); rest.delete('open');
  history.replaceState(null, '', `${location.pathname}${rest.size ? `?${rest}` : ''}${location.hash}`);
  show(id);
}
if (canNotify) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.open) { wantOpen = e.data.open; openWanted(); } });

// ---------- pieces ----------
function toast(message, { undo, share, open, stay } = {}) {
  const el = h('div', { class: 'toast' }, h('span', {}, message), h('div', {},
    undo && h('button', { onclick: () => { el.remove(); undo(); } }, 'Undo'),
    share && h('a', { href: `https://wa.me/?text=${encodeURIComponent(share)}`, target: '_blank', rel: 'noopener' }, 'WhatsApp'),
    open && h('button', { onclick: () => { el.remove(); show(open); } }, 'View'),
    h('button', { 'aria-label': 'Dismiss', onclick: () => el.remove() }, '✕')));
  if (toasts.parentNode !== (sheet.open ? sheet : document.body)) seatToasts();
  toasts.append(el);
  while (toasts.children.length > 3) toasts.firstChild.remove();
  setTimeout(() => el.remove(), stay ? 20_000 : 8_000);
}
const title = (s) => s.kind === 'practice' ? `${s.name} ${s.sub?.toLowerCase() ?? 'practice'}` : s.name;
const slotName = (slot) => title(slot.session) + (slot.label ? `, ${slot.label}` : '');
const span = (a, b) => `${clock(a)} to ${clock(b)}`;
const delayText = (n) => n > 0 ? `${n} min late` : n < 0 ? `${-n} min early` : '';
function countdown(ms) {
  if (ms >= 24 * HOUR) { const d = Math.floor(ms / 24 / HOUR), hr = Math.floor((ms % (24 * HOUR)) / HOUR); return `${d}d ${hr}h`; }
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h ${Math.floor((ms % HOUR) / MIN)}m`;
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}
const ticking = (target) => h('span', { 'data-until': target }, countdown(target - now()));
function status(slot) {
  const p = phase(slot, now());
  if (p === 'live') return h('span', { class: 'livetext' }, 'On stage');
  if (p === 'done') return h('span', { class: 'muted' }, 'Done');
  if (p === 'cancelled') return h('span', { class: 'late' }, 'Cancelled');
  if (p === 'past') return h('span', { class: 'muted' }, 'Time passed');
  if (p === 'due') return h('span', { class: 'late' }, 'Due now');
  return ticking(slot.start);
}
function slotRow(slot) {
  const late = slot.status === 'planned' && slot.totalDelay;
  return h('li', {}, h('button', { class: `row${isOver(slot, now()) ? ' over' : ''}`, onclick: () => show(slot.session.id) },
    h('span', { class: `time${late ? ' late' : ''}` }, clock(slot.start)),
    h('span', { class: 'what' }, slotName(slot)),
    h('span', { class: 'left' }, status(slot)),
    h('span', { class: 'where small muted' }, slot.venue, late ? [' · ', h('span', { class: 'late' }, delayText(slot.totalDelay)), ' (was ', clock(slot.planned), ')'] : null,
      slot.report && !isOver(slot, now()) ? ` · report by ${clock(slot.report)}` : null)));
}
const toggle = (label, on, act) => h('button', { class: 'btn', 'aria-pressed': String(on), onclick: act }, label);

// ---------- Now ----------
/** Submissions and theme releases still ahead, for my events or for everyone. */
function deadlines(t) {
  const ahead = schedule.deadlines.filter((d) => d.at >= t).sort((a, b) => a.at - b.at);
  const list = ahead.filter((d) => scope === 'all' || mine.has(d.event));
  const music = view.sessions.some((s) => s.group === 'Music' && s.kind === 'event' && s.end > t && (scope === 'all' || mine.has(s.name)));
  if (!ahead.length && !music) return null;
  return h('section', {}, h('h2', {}, 'Deadlines'), list.length ? h('ul', { class: 'list' }, list.map((d) => h('li', {}, h('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } },
    h('span', { class: 'what' }, d.event), h('span', { class: `left${d.kind === 'due' && d.at - t < 24 * HOUR ? ' late' : ''}` }, ticking(d.at)),
    h('span', { class: 'small muted', style: { gridColumn: '1 / -1' } }, `${d.what} · ${weekday(d.at)}, ${date(d.at)}, ${d.eod ? 'end of day' : clock(d.at)}${dayOf(d.at) !== dayOf(d.at + 4 * HOUR) ? ` (${weekday(d.at - 4 * HOUR)} night)` : ''}`)))))
    : h('p', { class: 'empty' }, !ahead.length ? 'All submission deadlines have passed.' : `None left for your events. Choose Whole contingent to see all ${ahead.length}.`),
    music ? h('p', { class: 'small', style: { marginTop: '10px' } }, 'Every music event: send the setlist, and a lyrics sheet if you have one, at least 1 hour before the event.') : null);
}
function drawNow() {
  const t = now();
  const pool = scope === 'mine' ? mySlots() : view.slots;
  const next = upcoming(pool, t);
  const out = [hero(next[0], t)];
  if (mine.size) out.push(h('div', { class: 'filters', role: 'group', 'aria-label': 'Whose performances' },
    toggle('My events', scope === 'mine', () => { scope = 'mine'; render(); }), toggle('Whole contingent', scope === 'all', () => { scope = 'all'; render(); })));
  out.push(alertsCard(true));
  const found = myClashes();
  if (found.length) out.push(h('section', {}, found.map(clashNote)));
  const change = () => h('button', { class: 'btn', onclick: () => { picks = new Set(mine); render(); scrollTo(0, 0); } }, mine.size ? 'Change my events' : 'Choose my events');
  if (me && !mine.size) out.push(h('section', {}, h('p', { class: 'muted', style: { marginBottom: '10px' } }, 'You have no events. Choose them to see your own times and clash warnings here.'), change()));
  const rest = next.slice(1);
  const today = rest.filter((s) => dayOf(s.start) === dayOf(t));
  if (today.length) out.push(h('section', {}, h('h2', {}, 'After that, today'), h('ul', { class: 'list' }, today.map(slotRow))));
  out.push(deadlines(t));
  for (const list of Map.groupBy(rest.filter((s) => !today.includes(s)), (s) => dayOf(s.start)).values()) out.push(h('section', {}, h('h2', {}, `${weekday(list[0].start)}, ${date(list[0].start)}`), h('ul', { class: 'list' }, list.map(slotRow))));
  const open = view.sessions.filter((s) => s.start <= t && s.end > t && s.status === 'on' && (scope === 'all' || mine.has(s.name)));
  const soon = view.sessions.filter((s) => s.start > t && s.status === 'on' && s.kind !== 'practice' && (scope === 'all' || mine.has(s.name))).slice(0, 5);
  if (open.length) out.push(h('section', {}, h('h2', {}, 'Events running now'), sessionList(open, (s) => `till ${clock(s.end)}`)));
  if (soon.length && !open.length) out.push(h('section', {}, h('h2', {}, 'Next events to open'), sessionList(soon, (s) => dayOf(s.start) === dayOf(t) ? clock(s.start) : `${date(s.start)}, ${clock(s.start)}`)));
  if (me && mine.size) out.push(h('section', {}, h('h2', {}, 'You are in'), h('p', { style: { marginBottom: '12px' } }, [...mine].join(', ')), change()));
  if (live.log.length) out.push(h('section', {}, h('h2', {}, 'Latest changes'), h('ul', { class: 'list' }, live.log.slice(0, 12).map((l) => h('li', {},
    h('button', { class: 'row', onclick: () => show(l.sessionId) }, h('span', { class: 'time muted small' }, dayOf(l.at) === dayOf(Date.now()) ? clock(l.at) : date(l.at)), h('span', { style: { gridColumn: '2 / -1' } }, l.text)))))));
  out.push(alertsCard(false));
  out.push(h('section', { class: 'account' }, me ? h('p', { class: 'small muted' }, `Signed in as ${me.name}. `, h('button', { class: 'btn plain', onclick: signOut }, 'Sign out')) : null,
    me?.admin && !admin ? null : admin ? h('p', { class: 'small muted' }, `Passcode admin: ${admin.name}. `, h('button', { class: 'btn plain', onclick: () => { admin = null; roster = null; keep.write('admin', null); if (tab === 'admin' && !isAdmin()) tab = 'now'; me ? render() : signOut(); } }, 'Leave admin'))
      : null));
  return out;
}
const sessionList = (list, right) => h('ul', { class: 'list' }, list.map((s) => h('li', {}, h('button', { class: 'row', style: { gridTemplateColumns: '1fr auto' }, onclick: () => show(s.id) },
  h('span', { class: 'what' }, title(s)), h('span', { class: 'small muted' }, right(s)), h('span', { class: 'small muted', style: { gridColumn: '1 / -1' } }, venues(s))))));
const venues = (s) => s.venues.length > 3 ? `${s.venues.slice(0, 2).join(', ')} and ${s.venues.length - 2} more rooms` : s.venues.join(', ');

function hero(slot, t) {
  if (!slot) {
    const first = view.sessions.find((s) => s.kind === 'event');
    const none = !view.slots.length;
    return h('div', { class: 'hero quiet' }, h('p', { class: 'muted' }, scope === 'mine' ? 'My events' : live.team),
      h('p', { class: 'name' }, none ? 'Performance times are not in yet' : 'Nothing left on the list'),
      h('p', { class: 'muted', style: { marginTop: '6px', maxWidth: '46ch' } }, none ? 'The countdown to our next performance will appear here as soon as an admin adds the times.' : scope === 'mine' ? 'No performance times are set for your remaining events.' : 'Every performance with a time has finished.'),
      none && t < first.start ? h('p', { style: { marginTop: '10px' } }, 'First event opens in ', h('strong', {}, ticking(first.start))) : null);
  }
  const p = phase(slot, t);
  const big = p === 'live' ? ['On stage'] : p === 'due' ? ['Due now'] : [ticking(slot.start)];
  return h('button', { class: 'hero', onclick: () => show(slot.session.id) },
    h('p', {}, p === 'live' ? `${live.team} performing now` : p === 'report' ? 'Report to the venue now. On stage in' : p === 'due' ? 'Waiting to go on' : scope === 'mine' ? 'Your next performance in' : `${live.team}'s next performance in`),
    h('p', { class: `big${p === 'live' || p === 'due' ? ' words' : ''}` }, big),
    h('p', { class: 'name' }, slotName(slot)),
    h('p', {}, slot.totalDelay && slot.status === 'planned' ? [h('s', {}, clock(slot.planned)), ' '] : null, h('strong', {}, clock(slot.start)), dayOf(slot.start) !== dayOf(t) ? `, ${weekday(slot.start)} ${date(slot.start)}` : '', ` · ${slot.venue}`),
    slot.report && p !== 'live' ? h('p', {}, `Report by ${clock(slot.report)}`) : null,
    slot.totalDelay && slot.status === 'planned' ? h('p', { class: 'delay' }, delayText(slot.totalDelay)) : null);
}

// ---------- Schedule ----------
function drawSchedule() {
  const t = now();
  filter.day ??= Math.min(4, Math.max(0, dayOf(t)));
  const inDay = view.sessions.filter((s) => s.day === filter.day);
  const from = Math.min(...inDay.map((s) => s.start)), to = Math.max(...inDay.map((s) => Math.min(s.end, s.plannedStart + 24 * HOUR)));
  const at = (x) => Math.min(100, Math.max(0, ((x - from) / (to - from)) * 100));
  const q = filter.q.trim().toLowerCase();
  const list = inDay.filter((s) => (!filter.mine || mine.has(s.name)) && (filter.practice || s.kind !== 'practice')
    && (!q || `${title(s)} ${s.group} ${s.venues.join(' ')}`.toLowerCase().includes(q)));
  const ticks = []; for (let x = from; x < to - HOUR; x += 4 * HOUR) ticks.push(x);
  return [
    h('div', { class: 'days' }, h('div', { class: 'picks' }, [0, 1, 2, 3, 4].map((d) => h('button', { 'aria-pressed': String(d === filter.day), onclick: () => { filter.day = d; render(); scrollTo(0, 0); } }, h('b', {}, `${25 + d} Dec`), `Day ${d}`))),
      h('div', { class: 'axis', 'aria-hidden': 'true' }, ticks.map((x) => h('span', { style: { left: `${at(x)}%` } }, clock(x).replace(':00', ''))))),
    h('div', { class: 'filters' }, h('input', { id: 'search', type: 'search', placeholder: 'Search event or venue', 'aria-label': 'Search event or venue', value: filter.q, oninput: (e) => { filter.q = e.target.value; render(); } }),
      h('label', { class: 'check' }, h('input', { id: 'f-mine', type: 'checkbox', checked: filter.mine, onchange: (e) => { filter.mine = e.target.checked; render(); } }), 'Only my events'),
      h('label', { class: 'check' }, h('input', { id: 'f-prac', type: 'checkbox', checked: filter.practice, onchange: (e) => { filter.practice = e.target.checked; render(); } }), 'Show practices')),
    h('p', { class: 'key' }, h('span', {}, 'Event'), h('span', { class: 'k-prac' }, 'Practice'), h('span', { class: 'k-us' }, 'Our slot'), t > from && t < to ? h('span', { class: 'k-now' }, 'Now') : null),
    list.length ? h('div', {}, list.map((s) => eventRow(s, at, t, from, to))) : h('p', { class: 'empty' }, filter.mine && !mine.size ? 'You have not chosen any events yet. Choose them on the Now page.' : 'No events match. Clear the search or filters to see the full day.'),
  ];
}
function ourSlotLabel(s) {
  if (s.status === 'cancelled') return h('span', { class: 'late small' }, 'Event cancelled');
  if (s.status === 'skip') return h('span', { class: 'us' }, 'Not taking part');
  if (s.slots.length) return h('span', { class: `us set${s.slots.every((x) => x.status === 'cancelled') ? ' struck' : ''}` }, `Us ${clock(s.slots[0].start)}${s.slots.length > 1 ? ` +${s.slots.length - 1}` : ''}`);
  if (!['event', 'practice'].includes(s.kind)) return null;
  const other = view.slots.find((x) => x.session.name === s.name && x.session.kind === s.kind);
  return h('span', { class: 'us' }, other ? `Us on ${date(other.start)}` : 'Our time not set');
}
function eventRow(s, at, t, from, to) {
  return h('button', { class: `event${s.status === 'cancelled' ? ' off' : s.status === 'skip' ? ' skip' : ''}`, onclick: () => show(s.id) },
    h('div', { class: 'head' }, h('span', { class: 'title' }, mine.has(s.name) ? '★ ' : '', title(s)), ourSlotLabel(s)),
    h('p', { class: 'small muted' }, span(s.start, s.end), s.delay ? [' · ', h('span', { class: 'late' }, delayText(s.delay))] : null, ' · ', venues(s)),
    h('div', { class: `track${s.kind === 'practice' ? ' is-practice' : ''}`, 'aria-hidden': 'true' }, h('i', { style: { left: `${at(s.start)}%`, width: `${at(s.end) - at(s.start)}%` } }),
      s.slots.map((x) => h('em', { style: { left: `${at(x.start)}%`, width: `${at(x.end) - at(x.start)}%` } })), t > from && t < to ? h('u', { style: { left: `${at(t)}%` } }) : null));
}

// ---------- My events ----------
function clashNote({ a, b, gap, kind }) {
  return h('div', { class: `warn ${kind}` }, h('strong', {}, kind === 'clash' ? 'Clash: ' : `Only ${gap} min between: `), `${slotName(a)} and ${slotName(b)}`,
    h('p', { class: 'small' }, `${date(a.start)}. ${slotName(a)} ${span(a.start, a.end)} at ${a.venue}; ${slotName(b)} ${b.report ? `reporting ${clock(b.report)}, ` : ''}starts ${clock(b.start)} at ${b.venue}.`));
}
function eventGroups() {
  const groups = new Map();
  for (const s of schedule.sessions) if (['event', 'practice'].includes(s.kind) && !/Screening/.test(s.name)) (groups.get(s.group) ?? groups.set(s.group, new Set()).get(s.group)).add(s.name);
  const placed = new Set([...groups.values()].flatMap((g) => [...g]));
  groups.set('Online and submission events', new Set(schedule.deadlines.map((d) => d.event).filter((n) => !placed.has(n))));
  return groups;
}
function whenText(name) {
  const days = [...new Set(schedule.sessions.filter((s) => s.name === name && s.kind === 'event').map((s) => `${25 + s.day}`))];
  if (days.length) return `${days.join(', ')} Dec`;
  const due = schedule.deadlines.filter((d) => d.event === name && d.kind === 'due').at(-1);
  return due ? `Due ${date(due.at)}` : '';
}
/** Saves the person's events to their account, then shows the result everywhere. */
async function saveEvents(events) {
  const person = await post('/api/me/events', { events: [...events] });
  setMe(person); live.me = person; keep.write('state', live);
  scope = mine.size ? 'mine' : 'all';
}
let savingPicks = false;
function drawPicker() {
  const q = pickQuery.trim().toLowerCase(), first = !me.confirmed;
  const groups = [...eventGroups()].map(([g, set]) => [g, [...set].filter((n) => !q || `${n} ${g}`.toLowerCase().includes(q))]).filter(([, l]) => l.length);
  const save = async () => {
    savingPicks = true; render();
    try { await saveEvents(picks); picks = null; pickQuery = ''; tab = 'now'; toast(mine.size ? `Saved. You are in ${mine.size} ${mine.size === 1 ? 'event' : 'events'}.` : 'Saved. You have no events.'); scrollTo(0, 0); }
    catch (e) { toast(e.message); }
    savingPicks = false; render();
  };
  return [h('section', {}, h('h1', {}, first ? `Hi ${me.name.split(' ')[0]}, which events are you in?` : 'Change my events'),
      h('p', { class: 'muted', style: { margin: '6px 0 14px', maxWidth: '52ch' } }, first && me.events.length ? 'We ticked the ones on the contingent list. Tick any that are missing, untick any that are wrong, then save.' : 'Tick every event you are taking part in, then save. You can change this later.'),
      h('input', { id: 'pick-search', type: 'search', placeholder: 'Search events', 'aria-label': 'Search events', value: pickQuery, oninput: (e) => { pickQuery = e.target.value; render(); } })),
    groups.length ? groups.map(([g, list]) => h('section', {}, h('h2', {}, g), h('ul', { class: 'list picks-list' }, list.map((n) => h('li', {}, h('label', { class: 'pick' },
      h('input', { id: `pick-${n}`, type: 'checkbox', checked: picks.has(n), onchange: (e) => { e.target.checked ? picks.add(n) : picks.delete(n); render(); } }), h('span', {}, n), h('span', { class: 'small muted' }, whenText(n)))))))) : h('p', { class: 'empty' }, 'No event has that name.'),
    h('div', { class: 'savebar' }, h('p', {}, h('strong', {}, picks.size ? `${picks.size} selected` : 'None selected'), picks.size ? h('span', { class: 'small muted' }, [...picks].join(', ')) : h('span', { class: 'small muted' }, 'Fine if you are not performing')),
      first ? null : h('button', { class: 'btn', onclick: () => { picks = null; pickQuery = ''; render(); scrollTo(0, 0); } }, 'Cancel'), h('button', { class: 'btn main', disabled: savingPicks, onclick: save }, savingPicks ? 'Saving…' : 'Save'))];
}
// ---------- sign-in ----------
function signInForm() {
  const id = h('input', { id: 'enrollment', name: 'enrollment', required: true, inputmode: 'numeric', autocomplete: 'username', maxlength: 12 });
  const phone = h('input', { id: 'phone', name: 'phone', type: 'tel', required: true, autocomplete: 'tel-national', maxlength: 16 });
  const err = h('p', { class: 'err', role: 'alert' }), go = h('button', { class: 'btn main' }, 'Sign in');
  return h('form', { class: 'signin', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = ''; go.disabled = true;
    try { await post('/api/signin', { enrollment: id.value, phone: phone.value }); id.blur(); phone.blur(); await start(); scrollTo(0, 0); }
    catch (ex) { err.textContent = ex.message; go.disabled = false; }
  } }, h('label', { class: 'field' }, 'Enrollment number', id), h('label', { class: 'field' }, 'Phone number', phone), err, go);
}
function showSignIn() {
  if (signedOut) return;
  signedOut = true; source?.close(); source = null; me = null; mine = new Set(); picks = null; live = null; view = null;
  keep.write('state', null); if (sheet.open) sheet.close();
  $('tabs').replaceChildren(); $('link-state').textContent = '';
  main.replaceChildren(h('section', { class: 'door' }, h('h1', {}, 'Sign in to see the schedule'), h('p', { class: 'muted' }, 'Use the enrollment number and phone number you gave for the contingent list.'), signInForm(),
    h('p', { style: { marginTop: '28px' } }, h('button', { class: 'btn plain small', onclick: signIn }, 'Use admin passcode'))));
}
async function signOut() {
  try { if (alertsOn()) await turnOffAlerts(); await post('/api/signout', {}); } catch (e) { return toast(e.message); }
  if (admin) { me = null; await refresh(); } else showSignIn();
}

// ---------- Leaderboard ----------
let board = keep.read('board', null), boardId = 'overall', boardFailed = false;
async function loadBoard() {
  try {
    const r = await fetch('/api/leaderboard', { cache: 'no-store', headers: admin ? { authorization: `Bearer ${admin.token}` } : {} });
    if (r.status === 401) return refresh();
    const next = r.ok ? await r.json() : null;
    boardFailed = !next?.boards;
    if (!boardFailed) { board = next; keep.write('board', board); }
  } catch { boardFailed = true; }
  if (tab === 'board') render();
}
const pts = (n) => { const x = Math.round(n * 100) / 100; return `${x} ${x === 1 ? 'point' : 'points'}`; };
const place = (r) => (r.rank ? `${r.tied ? 'Joint ' : ''}${ordinal(r.rank)}` : 'No points');
const others = (list) => (list.length === 1 ? list[0].name : `${list.length} IITs`);
const pickBoard = (id) => { boardId = id; render(); scrollTo(0, 0); };
function boardHero({ board: b, state, ours, top, next, leaders, rows }) {
  const title = h('p', {}, b.kind === 'overall' ? `${live.team}, overall` : `${live.team} in ${b.name}`);
  if (!ours || state === 'none') return h('div', { class: 'hero quiet' }, title, h('p', { class: 'name' }, state === 'none' ? 'No results yet' : 'Not on this leaderboard'));
  if (state === 'level') return h('div', { class: 'hero' }, title, h('p', { class: 'big words' }, 'All level'), h('p', {}, `All ${rows.length} IITs have ${pts(top)}, so nobody is ahead yet.`));
  const gap = ours.points === top ? (leaders.length > 1 ? `Level with ${others(leaders.filter((r) => !r.ours))}` : `Ahead by ${pts(top - next)}`) : `${pts(top - ours.points)} behind ${others(leaders)} in 1st`;
  return h('div', { class: 'hero' }, title, h('p', { class: `big${ours.tied || !ours.rank ? ' words' : ''}` }, place(ours)), h('p', { class: 'name' }, ours.rank ? pts(ours.points) : null), h('p', {}, `${gap} · ${rows.length} IITs`));
}
function drawBoard() {
  if (!board) return [h('p', { class: 'empty' }, boardFailed ? 'The leaderboard could not be loaded. It will try again in a minute.' : 'Loading the leaderboard…')];
  const all = board.boards.map((b) => standings(board, b.id, live.team));
  const current = all.find((x) => x.board.id === boardId) ?? all[0], b = current.board;
  const option = (x) => h('option', { value: x.board.id, selected: x === current }, `${x.board.name}${x.board.kind === 'cup' ? ' (total)' : ''}${x.state === 'none' ? ', no results yet' : ''}`);
  const picker = h('select', { id: 'board-pick', onchange: (e) => { const id = e.target.value; e.target.blur(); pickBoard(id); } }, option(all[0]),
    [...Map.groupBy(all.slice(1), (x) => x.board.cup)].map(([cup, list]) => h('optgroup', { label: cup }, list.map(option))));
  const done = all.filter((x) => x.board.kind === 'event' && x.state !== 'none' && (b.kind === 'overall' || (b.kind === 'cup' && x.board.cup === b.cup)));
  const old = now() - board.checked > 10 * MIN && !new URLSearchParams(location.search).has('now');
  return [boardHero(current),
    h('section', {}, h('label', { class: 'field' }, 'Event or cup', picker)),
    current.state === 'none' ? h('section', {}, h('p', { class: 'muted' }, 'Points show here as soon as the judges enter them.')) :
      h('section', {}, h('h2', {}, b.name), b.worth ? h('p', { class: 'small muted', style: { margin: '-4px 0 8px' } }, `1st place is worth ${b.worth} points.`) : null, h('ol', { class: 'list ranks' }, current.rows.map((r) => h('li', { class: r.ours ? 'ours' : '' },
        h('span', { class: 'rank' }, current.state === 'level' ? '–' : r.rank ? `${r.rank}${r.tied ? '=' : ''}` : '–'), h('span', { class: 'what' }, r.name), h('span', { class: 'left' }, Math.round(r.points * 100) / 100))))),
    done.length ? h('section', {}, h('h2', {}, 'Our place in each event'), h('ul', { class: 'list' }, done.map((x) => h('li', {}, h('button', { class: 'row', style: { gridTemplateColumns: '1fr auto' }, onclick: () => pickBoard(x.board.id) },
      h('span', { class: 'what' }, x.board.name), h('span', { class: 'left' }, x.state === 'level' ? 'All level' : x.ours ? place(x.ours) : '–'), h('span', { class: 'small muted', style: { gridColumn: '1 / -1' } }, x.ours ? `${pts(x.ours.points)}${x.board.worth ? ` · event worth ${x.board.worth}` : ''}` : 'Not listed')))))) : null,
    h('section', {}, h('p', { class: `small ${old ? 'late' : 'muted'}` }, old ? `The score sheet cannot be reached. These standings are from ${clock(board.checked)}, ${date(board.checked)}.` : `From the judges' score sheet, checked at ${clock(board.checked)}. Updates every minute.`))];
}

// ---------- Admin ----------
function drawAdmin() {
  const t = now(), next = upcoming(view.slots, t).slice(0, 6);
  return [
    h('section', {}, h('h2', {}, 'Up next'), next.length ? h('ul', { class: 'list' }, next.map((s) => h('li', { style: { padding: '12px var(--pad)' } },
      h('div', { class: 'event', style: { padding: 0, border: 0 } }, h('div', { class: 'head' }, h('span', { class: 'title' }, slotName(s)), h('strong', { class: s.totalDelay ? 'late' : '' }, dayOf(s.start) !== dayOf(t) ? `${date(s.start)}, ` : '', clock(s.start))), h('p', { class: 'small muted' }, s.venue, s.totalDelay ? ` · ${delayText(s.totalDelay)}` : '')), quick(s, h('button', { class: 'btn plain small', onclick: () => show(s.session.id) }, 'More')))))
      : h('p', { class: 'empty' }, 'Our times are not loaded yet. Once they are, the next performances will show here with one-tap delay buttons.')),
    drawWhatsApp(),
    drawRoster(),
  ];
}
function quick(s, more) {
  if (s.status === 'live') return h('div', { class: 'btns' }, h('button', { class: 'btn main', onclick: () => setStatus(s, 'done') }, 'Finished'), h('button', { class: 'btn', onclick: () => setStatus(s, 'planned') }, 'Not on stage yet'), more);
  return h('div', { class: 'btns' }, [5, 10, 15, 30].map((n) => h('button', { class: 'btn', 'aria-label': `Delay ${slotName(s)} by ${n} more minutes`, onclick: () => setDelay(s, (s.delay ?? 0) + n) }, `+${n}`)),
    s.delay ? h('button', { class: 'btn', onclick: () => setDelay(s, 0) }, 'Clear delay') : null, h('button', { class: 'btn main', onclick: () => setStatus(s, 'live') }, 'On stage now'), more);
}
const latest = (id) => live.slots[id];
const setDelay = (s, delay) => { const was = s.delay ?? 0; return change('slot.delay', { id: s.id, rev: s.rev, delay }, () => change('slot.delay', { id: s.id, rev: latest(s.id)?.rev, delay: was })); };
const setStatus = (s, status) => { const was = s.status; return change('slot.status', { id: s.id, rev: s.rev, status }, was === 'planned' ? () => change('slot.status', { id: s.id, rev: latest(s.id)?.rev, status: was }) : null); };

// ---------- WhatsApp alerts for a few people ----------
let wa = null, loadingWa = false;
async function loadWhatsApp() {
  if (loadingWa || !isAdmin()) return; loadingWa = true;
  try { const r = await fetch('/api/admin/whatsapp', { headers: admin ? { authorization: `Bearer ${admin.token}` } : {} }); if (r.ok) wa = await r.json(); }
  catch { /* retried on the next redraw */ }
  loadingWa = false; if (wa) render();
}
function drawWhatsApp() {
  if (!wa) { loadWhatsApp(); return h('section', {}, h('h2', {}, 'WhatsApp alerts'), h('p', { class: 'muted' }, 'Loading…')); }
  const id = h('input', { required: true, inputmode: 'numeric', pattern: '[0-9]{8}', title: '8 digits', maxlength: 8 }), phone = h('input', { type: 'tel', required: true, maxlength: 16 });
  const reload = () => { document.activeElement?.blur(); wa = null; render(); };
  const add = async (e) => { e.preventDefault(); const r = await change('person.whatsapp', { id: id.value, phone: phone.value }); if (r) { toast(`${r.name} was added to WhatsApp alerts.`); reload(); } };
  const test = async (p) => { try { wa = await post('/api/admin/whatsapp/test', { id: p.id }); toast(`WhatsApp accepted a test alert for ${p.name}. Check that it arrives.`); render(); } catch (e) { toast(e.message, { bad: true }); reload(); } };
  const remove = async (p) => { if (confirm(`Stop WhatsApp alerts for ${p.name}? Their number will be deleted from the app.`) && await change('person.whatsapp', { id: p.id, phone: null })) { toast(`${p.name} was removed from WhatsApp alerts.`); reload(); } };
  return h('section', {}, h('h2', {}, `WhatsApp alerts (${wa.people.length} of ${wa.max})`),
    h('p', { class: 'muted' }, !wa.ready ? 'Not connected yet: the access key has not been added on Render.' : wa.template ? 'These people get the same alerts as the app, for their own events.' : 'Each person must send any message to the WhatsApp test number once a day, or alerts will not reach them.'),
    wa.people.length ? h('ul', { class: 'list', style: { marginTop: '10px' } }, wa.people.map((p) => h('li', {}, h('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } }, h('span', { class: 'what' }, p.name),
      h('span', { class: 'rowbtns' }, wa.ready ? h('button', { class: 'btn plain small', onclick: () => test(p) }, 'Send test') : null, h('button', { class: 'btn plain small danger', onclick: () => remove(p) }, 'Remove')),
      h('span', { class: `small ${p.last?.error ? 'late' : 'muted'}`, style: { gridColumn: '1 / -1' } }, `Number ending ${p.ending}`, p.last ? ` · ${p.last.error ? `Failed at ${clock(p.last.at)}: ${p.last.error}` : `Last sent ${clock(p.last.at)}`}` : ''))))) : null,
    wa.people.length < wa.max ? h('div', { class: 'admin', style: { marginTop: '20px' } }, h('h3', {}, 'Add a person'), h('form', { onsubmit: add },
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Enrollment number', id), h('label', { class: 'field' }, 'WhatsApp number', phone)), h('p', { class: 'small muted', style: { marginTop: '6px' } }, 'Ask them first. Their number must also be on the recipient list on Meta\'s page.'), h('div', { class: 'btns' }, h('button', { class: 'btn main' }, 'Add to WhatsApp alerts')))) : null);
}

function drawRoster() {
  if (!roster) { loadRoster(); return h('section', {}, h('h2', {}, 'Participants'), h('p', { class: 'muted' }, 'Loading the list…')); }
  const pairs = new Map();
  for (const p of roster) for (const c of clashes(slotsFor(view.slots, p.events))) { const k = `${c.a.id}|${c.b.id}`; (pairs.get(k) ?? pairs.set(k, { ...c, who: [] }).get(k)).who.push(p.name); }
  const sorted = [...pairs.values()].sort((a, b) => (a.kind === 'tight') - (b.kind === 'tight') || a.a.start - b.a.start);
  let busy = null;
  if (askedAt) { const t = Date.parse(askedAt + ':00+05:30'); busy = roster.map((p) => [p.name, slotsFor(view.slots, p.events).find((s) => s.status !== 'cancelled' && (s.report ?? s.start) <= t && s.end > t)]).filter(([, s]) => s); }
  const q = rosterQuery.trim().toLowerCase(), done = roster.filter((p) => p.confirmed).length;
  const hits = q.length < 2 ? [] : roster.filter((p) => `${p.name} ${p.id} ${p.events.join(' ')}`.toLowerCase().includes(q));
  const file = h('input', { type: 'file', id: 'people-file', accept: '.json,application/json', onchange: importPeople });
  const add = { name: h('input', { required: true, maxlength: 80 }), id: h('input', { required: true, inputmode: 'numeric', pattern: '[0-9]{8}', title: '8 digits', maxlength: 8 }), phone: h('input', { type: 'tel', required: true, maxlength: 16 }) };
  return h('section', {}, h('h2', {}, 'Participants'),
    roster.length ? [h('p', {}, `${done} of ${roster.length} people have signed in and confirmed their events.`), h('p', { class: 'muted' }, roster.some((p) => p.admin) ? `Admins: ${roster.filter((p) => p.admin).map((p) => p.name).join(', ')}.` : 'No participant is an admin yet. Find a person below and choose Make admin.'),
      h('h3', { style: { marginTop: '16px' } }, sorted.length ? `People in two places (${sorted.length})` : 'No clashes between the times set so far'),
      sorted.map((c) => [clashNote(c), h('p', { class: 'small' }, `${c.who.length} ${c.who.length === 1 ? 'person' : 'people'}: ${c.who.join(', ')}`)]),
      h('label', { class: 'field', style: { marginTop: '16px' } }, 'Who is performing at', h('input', { id: 'asked', type: 'datetime-local', min: '2026-12-25T00:00', max: '2026-12-30T04:00', value: askedAt, onchange: (e) => { askedAt = e.target.value; render(); } })),
      busy && h('p', { style: { marginTop: '8px' } }, busy.length ? `${busy.map(([n, s]) => `${n} (${s.session.name})`).join(', ')}. Nobody else has a slot then.` : `Nobody has a slot then. All ${roster.length} are free.`),
      h('label', { class: 'field', style: { marginTop: '16px' } }, 'Find a person or event', h('input', { id: 'roster-q', type: 'search', value: rosterQuery, oninput: (e) => { rosterQuery = e.target.value; render(); } })),
      q.length < 2 ? null : hits.length ? h('ul', { class: 'list', style: { marginTop: '10px' } }, hits.slice(0, 60).map((p) => h('li', {}, h('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } }, h('span', { class: 'what' }, p.name), p.id === me?.id ? h('span', { class: 'small muted' }, 'You') : h('span', { class: 'rowbtns' }, h('button', { class: 'btn plain small', onclick: () => setAdmin(p, !p.admin) }, p.admin ? 'Remove admin' : 'Make admin'), h('button', { class: 'btn plain small danger', onclick: () => removePerson(p) }, 'Remove')),
        h('span', { class: 'small muted', style: { gridColumn: '1 / -1' } }, `${p.admin ? 'Admin · ' : ''}${p.id} · ${p.events.join(', ') || 'No events'} · ${p.confirmed ? 'Confirmed' : 'Not confirmed yet'}`))))) : h('p', { class: 'empty' }, 'Nobody matches.')] : h('p', { class: 'muted' }, 'Nobody can sign in until the participant list is uploaded.'),
    h('div', { class: 'admin', style: { marginTop: '20px' } }, h('h3', {}, 'Add one person, or fix a phone number'), h('form', { onsubmit: async (e) => { e.preventDefault(); if (await change('person.save', { name: add.name.value, id: add.id.value, phone: add.phone.value })) { document.activeElement?.blur(); toast(`Saved. ${add.name.value} can sign in now.`); roster = null; render(); } } },
      h('div', { class: 'grid2' }, h('label', { class: 'field wide' }, 'Name', add.name), h('label', { class: 'field' }, 'Enrollment number', add.id), h('label', { class: 'field' }, 'Phone number', add.phone)), h('div', { class: 'btns' }, h('button', { class: 'btn main' }, 'Save person')))),
    h('div', { class: 'admin', style: { marginTop: '20px' } }, h('label', { class: 'field' }, 'Upload the participant list (participants.json)', file), h('p', { class: 'small muted', style: { marginTop: '6px' } }, 'Adds new people and updates existing ones. Events people have already confirmed are kept.'), h('p', { role: 'status' }, rosterNote)));
}
async function importPeople(e) {
  let list; try { list = JSON.parse(await e.target.files[0].text()); } catch { rosterNote = 'That file could not be read.'; e.target.blur(); return render(); }
  e.target.blur();
  const r = await change('people.import', { people: list });
  if (r) { rosterNote = `Added ${r.added} and updated ${r.updated} people.`; roster = null; }
  render();
}
async function setAdmin(p, on) {
  if (!confirm(on ? `Let ${p.name} change timings and see everyone on the list?` : `Remove admin access from ${p.name}?`)) return;
  if (await change('person.admin', { id: p.id, admin: on })) { toast(on ? `${p.name} is now an admin.` : `${p.name} is no longer an admin.`); roster = null; render(); }
}
async function removePerson(p) {
  if (!confirm(`Remove ${p.name}? They will be signed out and their events will be deleted.`)) return;
  if (await change('person.remove', { id: p.id })) { toast(`${p.name} was removed.`); roster = null; render(); }
}
let loadingRoster = false;
async function loadRoster() {
  if (loadingRoster || !isAdmin()) return; loadingRoster = true;
  try { const r = await fetch('/api/admin/people', { headers: admin ? { authorization: `Bearer ${admin.token}` } : {} }); if (r.status === 401) { admin = null; keep.write('admin', null); tab = 'now'; refresh(); } else if (r.ok) roster = await r.json(); }
  catch { /* retried on the next redraw */ }
  loadingRoster = false; if (roster || !isAdmin()) render();
}

// ---------- event details ----------
function show(id) { if (!view.byId.has(id)) return; openId = id; editing = null; drawSheet(); if (!sheet.open) sheet.showModal(); sheet.scrollTop = 0; }
const headRow = (text) => h('div', { class: 'sheet-head' }, h('h2', { id: 'sheet-title' }, text), h('button', { class: 'btn', onclick: () => sheet.close() }, 'Close'));
function drawSheet() {
  const s = view.byId.get(openId); if (!s) return;
  const t = now();
  const others = view.sessions.filter((x) => x.name === s.name && x.id !== s.id);
  const dues = schedule.deadlines.filter((d) => d.event === s.name && d.at > t);
  sheet.replaceChildren(headRow(title(s)), h('div', { class: 'sheet-body' },
    h('div', {}, h('p', {}, h('strong', {}, `${weekday(s.start)}, ${date(s.start)}, ${span(s.start, s.end)}`), s.delay ? [' ', h('span', { class: 'late' }, delayText(s.delay))] : null), h('p', { class: 'muted' }, s.venues.join(', ')),
      s.check ? h('p', { class: 'small muted' }, `${s.check} Confirm the hours with the organisers.`) : null, s.status === 'cancelled' ? h('p', { class: 'late' }, 'This event is cancelled.') : null, s.note ? h('p', { style: { marginTop: '8px' } }, s.note) : null),
    s.slots.map((x) => h('div', { class: 'slot' }, editing === x.id ? slotForm(s, x) : [
      h('p', { class: 'small' }, x.label || (s.kind === 'practice' ? 'Our practice' : 'Our performance')),
      h('p', { class: 'when' }, x.totalDelay && x.status === 'planned' ? [h('s', {}, clock(x.planned)), ' '] : null, clock(x.start), x.hasLength ? ` to ${clock(x.end)}` : ''),
      h('p', {}, status(x), x.totalDelay && x.status === 'planned' ? [' · ', h('span', { class: 'late' }, delayText(x.totalDelay))] : null), h('p', { class: 'muted' }, x.venue, x.report ? ` · report by ${clock(x.report)}` : ''), x.note ? h('p', {}, x.note) : null,
      isAdmin() ? slotControls(x) : null])),
    !s.slots.length && ['event', 'practice'].includes(s.kind) && s.status === 'on' ? h('p', { class: 'muted' }, 'Our time in this session is not set yet.') : null,
    others.length ? h('div', {}, h('h3', {}, 'Other sessions'), others.map((o) => h('button', { class: 'btn plain', style: { display: 'block', textAlign: 'left' }, onclick: () => show(o.id) }, `${o.kind === 'practice' ? 'Practice: ' : ''}${date(o.start)}, ${span(o.start, o.end)}${o.slots.length ? `. Us at ${clock(o.slots[0].start)}` : ''}`))) : null,
    dues.length ? h('div', {}, h('h3', {}, 'Deadlines'), dues.map((d) => h('p', {}, `${d.what}: ${date(d.at)}, ${d.eod ? 'end of day' : clock(d.at)}`))) : null,
    isAdmin() ? adminPanel(s) : null));
  seatToasts();
}
function slotControls(x) {
  const time = h('input', { type: 'time', 'aria-label': 'New start time', value: hhmm(x.start) });
  return h('div', {}, quick(x), x.status === 'planned' ? h('div', { class: 'btns' }, h('div', { style: { width: '130px' } }, time), h('button', { class: 'btn', onclick: () => { if (time.value) setDelay(x, Math.round((timeInWindow(time.value, x.start - 12 * HOUR, x.start + 12 * HOUR) - x.planned) / MIN) - x.session.delay); } }, 'Move to this time')) : null,
    h('div', { class: 'btns' }, h('button', { class: 'btn', onclick: () => { editing = x.id; drawSheet(); } }, 'Edit slot'),
      ['cancelled', 'done'].includes(x.status) ? h('button', { class: 'btn', onclick: () => setStatus(x, 'planned') }, 'Back to waiting') : h('button', { class: 'btn danger', onclick: () => setStatus(x, 'cancelled') }, 'Cancel slot'),
      h('button', { class: 'btn danger', onclick: () => confirm(`Remove our ${slotName(x)} slot at ${clock(x.start)}? You cannot add it back from the app. To keep it but mark it off, use Cancel slot.`) && change('slot.delete', { id: x.id, rev: x.rev }) }, 'Remove')));
}
function adminPanel(s) {
  const act = (body, was) => change('session.update', { sessionId: s.id, rev: s.rev, ...body }, () => change('session.update', { sessionId: s.id, rev: live.sessions[s.id]?.rev ?? 0, ...was }));
  const note = h('input', { value: s.note, maxlength: 200, placeholder: 'For example: entry from the back gate' });
  const inIt = roster?.filter((p) => p.events.includes(s.name));
  return [
    inIt ? h('div', { class: 'admin' }, h('h3', {}, `Our people in ${s.name} (${inIt.length})`), h('p', { class: 'small' }, inIt.map((p) => p.name).join(', ') || 'Nobody has chosen this event.')) : null,
    h('div', { class: 'admin' }, h('h3', {}, 'Whole event running late'), h('p', { class: 'small muted' }, `This also moves our slot${s.slots.length > 1 ? 's' : ''} in it. Now: ${delayText(s.delay) || 'on time'}.`),
      h('div', { class: 'btns' }, [10, 15, 30, 60].map((n) => h('button', { class: 'btn', onclick: () => act({ delay: s.delay + n }, { delay: s.delay }) }, `+${n}`)), s.delay ? h('button', { class: 'btn', onclick: () => act({ delay: 0 }, { delay: s.delay }) }, 'Clear delay') : null)),
    h('div', { class: 'admin' }, h('label', { class: 'field' }, 'Note for everyone', note), h('div', { class: 'btns' }, h('button', { class: 'btn', onclick: () => act({ note: note.value }, { note: s.note }) }, 'Save note'),
      s.status === 'on' ? [h('button', { class: 'btn', onclick: () => act({ status: 'skip' }, { status: 'on' }) }, 'We are not in this'), h('button', { class: 'btn danger', onclick: () => act({ status: 'cancelled' }, { status: 'on' }) }, 'Event cancelled')] : h('button', { class: 'btn', onclick: () => act({ status: 'on' }, { status: s.status }) }, 'Back to normal')))];
}
function slotForm(s, x) {
  const f = (label, el, wide) => h('label', { class: `field${wide ? ' wide' : ''}` }, label, el);
  const i = { time: h('input', { type: 'time', required: true, value: hhmm(x.planned) }), length: h('input', { type: 'number', min: 1, max: 1440, inputmode: 'numeric', value: x.length ?? '' }),
    report: h('input', { type: 'number', min: 1, max: 600, inputmode: 'numeric', value: raw(x).report ?? '' }), label: h('input', { maxlength: 40, placeholder: 'Team A, Round 1', value: x.label ?? '' }),
    venue: h('input', { maxlength: 80, placeholder: s.venues.join(', '), value: raw(x).venue ?? '' }), note: h('input', { maxlength: 200, value: x.note ?? '' }) };
  const err = h('p', { class: 'err' });
  return h('form', { onsubmit: async (e) => {
    e.preventDefault(); const start = timeInWindow(i.time.value, s.plannedStart, s.plannedEnd);
    if ((start < s.plannedStart || start >= s.plannedEnd) && !confirm(`${clock(start)} is outside this event's hours (${span(s.plannedStart, s.plannedEnd)}). Save anyway?`)) return;
    try { const r = await post('/api/admin', { op: 'slot.save', id: x.id, rev: x.rev, sessionId: s.id, start, length: i.length.value, report: i.report.value, label: i.label.value, venue: i.venue.value, note: i.note.value }); editing = null; accept(r.state); drawSheet(); toast(r.message, { share: r.message }); }
    catch (ex) { err.textContent = ex.message; }
  } }, h('div', { class: 'grid2' }, f('Planned start', i.time), f('Length in minutes (optional)', i.length), f('Report how many minutes before (optional)', i.report), f('Team or round (optional)', i.label), f('Room, if different (optional)', i.venue, true), f('Note (optional)', i.note, true)), err,
    h('div', { class: 'btns' }, h('button', { class: 'btn main' }, 'Save slot'), h('button', { type: 'button', class: 'btn', onclick: () => { editing = null; drawSheet(); } }, 'Back')));
}
const raw = (x) => live.slots[x.id];
function signIn() {
  openId = null;
  const name = h('input', { required: true, maxlength: 40, autocomplete: 'name' }), code = h('input', { type: 'password', required: true, autocomplete: 'current-password' }), err = h('p', { class: 'err', role: 'alert' });
  sheet.replaceChildren(headRow('Admin passcode'), h('form', { class: 'sheet-body', onsubmit: async (e) => { e.preventDefault(); try { admin = await post('/api/login', { name: name.value, code: code.value }); keep.write('admin', admin); document.activeElement?.blur(); sheet.close(); tab = 'admin'; await start(); scrollTo(0, 0); } catch (ex) { err.textContent = ex.message; } } },
    h('label', { class: 'field' }, 'Your name (shown to the other admin)', name), h('label', { class: 'field' }, 'Admin passcode', code), err, h('button', { class: 'btn main' }, 'Sign in')));
  sheet.showModal();
  seatToasts();
}

// ---------- drawing ----------
const TABS = { now: ['Now', drawNow], schedule: ['Schedule', drawSchedule], board: ['Leaderboard', drawBoard], admin: ['Admin', drawAdmin] };
const busyTyping = (root) => { const a = document.activeElement; return root.contains(a) && (a.matches('input:not([type=search]):not([type=checkbox]):not([type=file]), textarea, select')) || (root === sheet && !!editing); };
let waiting = false;
function render() {
  if (!view || signedOut) return;
  if (busyTyping(main)) { waiting = true; return; }
  waiting = false;
  const active = document.activeElement?.id, pos = document.activeElement?.selectionStart;
  $('team').textContent = `${live.team} at IICM 9.0`;
  const picking = me && picks;
  $('tabs').replaceChildren(...Object.entries(picking ? {} : TABS).filter(([k]) => k !== 'admin' || isAdmin()).map(([k, [label]]) => h('button', { 'aria-current': k === tab && 'page', onclick: () => { document.activeElement?.blur(); tab = k; history.replaceState(null, '', `${location.search}#${k}`); render(); scrollTo(0, 0); if (k === 'board') loadBoard(); } }, label)));
  main.replaceChildren(...(picking ? drawPicker() : TABS[tab][1]()).flat(3).filter(Boolean));
  if (active && document.activeElement?.id !== active) { const el = $(active); if (el && main.contains(el)) { el.focus({ preventScroll: true }); try { if (pos != null) el.setSelectionRange(pos, pos); } catch { /* not a text field */ } } }
}
// Redraw once typing stops, leaving time for a tap on Save to register first.
main.addEventListener('focusout', () => setTimeout(() => waiting && render(), 400));
sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
sheet.addEventListener('close', () => { editing = null; openId = null; seatToasts(); render(); });
let minute = 0;
setInterval(() => {
  if (!view) return;
  const t = now();
  for (const el of document.querySelectorAll('[data-until]')) { const text = countdown(el.dataset.until - t); if (el.textContent !== text) el.textContent = text; }
  const m = Math.floor(t / MIN); if (m !== minute) { minute = m; render(); drawLink(); }
}, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !signedOut) { refresh(); if (tab === 'board') loadBoard(); } });
setInterval(() => { if (tab === 'board' && !document.hidden && !signedOut) loadBoard(); }, 60_000);
addEventListener('online', () => { if (!signedOut) refresh(); });

async function start() {
  try {
    const wanted = location.hash.slice(1); if (TABS[wanted] && (wanted !== 'admin' || isAdmin() || keep.read('state', null)?.me?.admin)) tab = wanted;
    const saved = keep.read('state', null);
    // Who is signed in decides what is served, so ask that first; offline, use what this phone kept.
    signedOut = false;
    const headers = admin ? { authorization: `Bearer ${admin.token}` } : {};
    const r = await fetch('/api/schedule', { headers });
    if (r.status === 401) { if (admin) { admin = null; keep.write('admin', null); return start(); } return showSignIn(); }
    if (!r.ok) throw 0;
    schedule = await r.json();
    if (saved && !view) { live = saved; view = combine(schedule, live); setMe(saved.me ?? null); render(); }
    await refresh();
    if (signedOut) return;
    if (!view) throw 0;
    if (!source || source.readyState === 2) connect();
    openWanted(); syncAlerts();
    if (tab === 'board') loadBoard();
  } catch (e) { if (e) console.error(e); main.replaceChildren(h('p', { class: 'empty' }, 'The schedule could not be loaded. Check your connection. '), h('button', { class: 'btn', style: { marginLeft: '16px' }, onclick: () => location.reload() }, 'Try again')); }
}
if (!pretend && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
start();
