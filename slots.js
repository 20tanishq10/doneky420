// Our times from the organisers' slotting sheet (data/slots.json), combined with what admins have changed in the app.

/** The main schedule with the sessions the slotting sheet corrects or adds, in time order. */
export function mergeSessions(sessions, corrected) {
  const byId = new Map([...sessions, ...corrected].map((s) => [s.id, s]));
  return [...byId.values()].sort((a, b) => a.start - b.start);
}

/**
 * Puts the sheet's slots into the live document and returns how many changed. Each version of a slot is loaded once,
 * so restarting the server keeps delays, edits and removals. A slot dropped from the sheet is dropped here too.
 */
export function loadSlots(doc, slots) {
  let changed = 0;
  const wanted = new Set(slots.map((s) => s.id));
  for (const id of Object.keys(doc.loaded)) if (!wanted.has(id)) { delete doc.slots[id]; delete doc.loaded[id]; changed++; }
  for (const slot of slots) {
    const version = JSON.stringify(slot);
    if (doc.loaded[slot.id] === version) continue;
    const old = doc.slots[slot.id];
    // As when an admin edits a slot: a new planned time replaces any delay counted from the old one.
    doc.slots[slot.id] = { report: null, status: 'planned', ...old, ...slot, delay: old?.start === slot.start ? old.delay : 0, rev: (old?.rev ?? 0) + 1 };
    doc.loaded[slot.id] = version;
    changed++;
  }
  return changed;
}
