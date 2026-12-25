// Sends the app's alerts to a few people on WhatsApp too, through Meta's WhatsApp Cloud API.

/** Meta's free test number can message this many people. */
export const MAX_PEOPLE = 5;
/** An Indian mobile number as WhatsApp wants it (919876543210), or null. */
export function whatsAppNumber(v) {
  const digits = String(v ?? '').replace(/\D/g, '').replace(/^0+/, ''), local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? `91${local}` : null;
}
/** People to tell about an event, by the same rules as devicesFor in notify.js. */
export function peopleFor(doc, eventName, exceptPerson) {
  const all = new Set(Object.values(doc.devices).filter((d) => d.all).map((d) => d.person));
  return Object.entries(doc.people).filter(([id, p]) => p.whatsapp && id !== exceptPerson && (all.has(id) || !p.events.length || p.events.includes(eventName))).map(([id]) => id);
}
/** WhatsApp refuses line breaks and long runs of spaces inside an approved format's blanks. */
const oneLine = (s, max) => String(s).split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ').slice(0, max);

/**
 * With `template`, messages use that approved format, which has two blanks: the headline and the details.
 * Without it they are plain texts, which WhatsApp delivers only within 24 hours of the person's last message to the number.
 */
export function startWhatsApp({ store, token, phoneId, template, language = 'en', api = 'https://graph.facebook.com/v25.0', get = fetch }) {
  const ready = !!(token && phoneId), last = {};
  async function send(id, { title, body }) {
    const to = store.get().people[id]?.whatsapp;
    if (!ready || !to) return;
    const content = template
      ? { type: 'template', template: { name: template, language: { code: language }, components: [{ type: 'body', parameters: [oneLine(title, 200), oneLine(body, 600)].map((text) => ({ type: 'text', text })) }] } }
      : { type: 'text', text: { body: `*${oneLine(title, 200)}*\n${body}`.slice(0, 1000) } };
    try {
      const r = await get(`${api}/${phoneId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, ...content }), signal: AbortSignal.timeout(15_000) });
      if (!r.ok) { const e = (await r.json().catch(() => ({}))).error; throw new Error(!e ? `WhatsApp answered ${r.status}` : String(e.message).includes(e.code) ? e.message : `${e.message} (${e.code})`); }
      last[id] = { at: Date.now(), error: null };
    } catch (e) {
      last[id] = { at: Date.now(), error: e.message };
      console.error('whatsapp not sent:', e.message);
    }
    return last[id];
  }
  return {
    send,
    tell: (eventName, message, exceptPerson) => Promise.all(peopleFor(store.get(), eventName, exceptPerson).map((id) => send(id, message))),
    /** For the Admin page. Only the end of each number is shown. */
    status: () => ({ ready, template: !!template, max: MAX_PEOPLE, people: Object.entries(store.get().people).filter(([, p]) => p.whatsapp).map(([id, p]) => ({ id, name: p.name, ending: p.whatsapp.slice(-4), last: last[id] ?? null })) }),
  };
}
