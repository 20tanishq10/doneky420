// Keeps one JSON document of live changes: in Postgres when DATABASE_URL is set, otherwise in a local file.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const EMPTY = { version: 0, sessions: {}, slots: {}, loaded: {}, devices: {}, reminded: {}, people: {}, log: [], secret: '' };

export async function openStore({ databaseUrl, file }) {
  const backend = databaseUrl ? await postgres(databaseUrl) : localFile(file);
  let doc = { ...EMPTY, ...(await backend.load()) };
  let queue = Promise.resolve();
  return {
    get: () => doc,
    /** Runs one change at a time; the change is visible only once it has been saved. */
    change(fn) {
      const run = queue.then(async () => {
        const next = structuredClone(doc);
        const result = fn(next);
        next.version = doc.version + 1;
        await backend.save(next);
        doc = next;
        return result;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

function localFile(file) {
  return {
    async load() {
      try { return JSON.parse(await readFile(file, 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async save(doc) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file + '.tmp', JSON.stringify(doc));
      await rename(file + '.tmp', file);
    },
  };
}

async function postgres(url) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  pool.on('error', (e) => console.error('database connection:', e.message));
  await pool.query('create table if not exists iicm_state (id int primary key, doc jsonb not null)');
  return {
    load: async () => (await pool.query('select doc from iicm_state where id = 1')).rows[0]?.doc,
    save: (doc) => pool.query('insert into iicm_state values (1, $1) on conflict (id) do update set doc = $1', [doc]),
  };
}
