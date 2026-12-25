// Reads the LEADERBOARD tab of the judges' score sheet, which anyone with its link can view, and keeps the last good copy.
const SHEET = 'https://docs.google.com/spreadsheets/d/11iBSyRs8tKBFhxkfVHpSiHywKwk7FeDuwJfxzTWU3i4/export?format=csv&gid=1784939502';

/** The sheet's short column names, written the way the app names events. Unknown ones are shown as they are. */
const NAMES = { General: 'General Quiz', Sports: 'Sports Quiz', SBT: 'SBT Quiz', HELM: 'HELM Quiz', TLC: 'TLC Quiz', MELA: 'MELA Quiz', India: 'India Quiz',
  'Hindi Story': 'Hindi Story Writing', 'English Story': 'English Story Writing', 'Hindi Poetry': 'Hindi Poetry Writing', 'English Poetry': 'English Poetry Writing', 'Cryptic Xword': 'Cryptic Crossword',
  'Hindi Slam': 'Hindi Poetry Slam', 'English Slam': 'English Poetry Slam', 'APD deb': 'APD, teams', 'APD adj': 'APD, adjudicators', Standup: 'Stand-up', 'Mono Acting': 'Mono Act', 'Pair On Stage': 'Pair on Stage',
  'Classical Vocal': 'Classical Solo', OSFM: 'Online Short Filmmaking', '51Hr': '51hr Short Film', Charcoal: 'Charcoal Art', Costume: 'Costume Design', 'Live Sketch': 'Live Sketching', Canvas: 'Canvas Painting',
  'Ps Battle': 'Photoshop Battle', '3D Sculpt': '3D Sculpting Battle', OGD: 'Online Graphic Design', O3D: '3D Animation', 'Des Marathon': 'Design Marathon',
  Street: 'Street Photo', Photostory: 'Online Photostory', Themed: 'Photography Competition', Show: 'Fashion Show', Modelling: 'Online Modelling' };

export function parseCsv(text) {
  const rows = [[]]; let cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows.map((r) => r.map((x) => x.trim()));
}

/** Turns the tab into boards (overall, each cup, each event) and every IIT's points in them. Throws if the layout is not the one we know. */
export function readBoard(csv) {
  const rows = parseCsv(csv), top = rows.findIndex((r) => r.includes('IIT Name') && r.includes('Total'));
  if (top < 0) throw new Error('the header row was not found');
  const head = rows[top], who = head.indexOf('IIT Name'), total = head.indexOf('Total');
  const worth = rows.slice(0, top).find((r) => r[0] === 'Event Points') ?? [];
  const boards = [{ id: 'overall', name: 'Overall', kind: 'overall', col: total }];
  let cup = null;
  for (let col = total + 1; col < head.length; col++) {
    // An empty column ends a cup. The first column after it is the next cup's total.
    if (!head[col]) { cup = null; continue; }
    if (!cup) { cup = /cup$/i.test(head[col]) ? head[col] : `${head[col]} Cup`; boards.push({ id: cup, name: cup, kind: 'cup', cup, col }); }
    else boards.push({ id: `${cup}/${head[col]}`, name: NAMES[head[col]] ?? head[col], kind: 'event', cup, worth: Number(worth[col]) || null, col });
  }
  const number = (x) => { const n = Number((x ?? '').replaceAll(',', '')); return Number.isFinite(n) ? n : 0; };
  const iits = rows.slice(top + 1).filter((r) => r[who]).map((r) => ({ name: r[who], points: boards.map((b) => number(r[b.col])) }));
  if (iits.length < 2 || boards.length < 2) throw new Error('no IITs or events were found');
  return { boards: boards.map(({ col, ...b }) => b), iits };
}

export function startLeaderboard({ url = SHEET, every = 60_000, get = fetch, onRead } = {}) {
  let board = null, checked = null, failing = false;
  async function check() {
    try {
      const r = await get(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok || !/text\/csv/.test(r.headers.get('content-type') ?? '')) throw new Error(`the sheet did not open (${r.status}). Is it still shared with anyone who has the link?`);
      board = readBoard(await r.text()); checked = Date.now(); failing = false;
    } catch (e) { if (!failing) console.error('leaderboard:', e.message); failing = true; return; }
    try { await onRead?.(board); } catch (e) { console.error('results:', e.message); }
  }
  const first = check();
  let busy = false;
  setInterval(async () => { if (busy) return; busy = true; await check(); busy = false; }, every).unref();
  return { check, read: async () => { await first; return { ...board, checked }; } };
}
