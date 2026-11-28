// Applies db/NNN_*.sql in order, once each. Contract migrations live in
// db/contract/ and are never applied here: only the pilot applies them, after a
// human approves.
//
//   npm run migrate            apply everything pending
//   npm run migrate -- 002     apply up to and including 002

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db');
const upTo = process.argv[2];

await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));

for (const file of readdirSync(DIR).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort()) {
  if (upTo && file.slice(0, 3) > upTo) break;
  if (done.has(file)) continue;
  const started = Date.now();
  await pool.query('BEGIN');
  try {
    await pool.query(readFileSync(join(DIR, file), 'utf8'));
    await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    await pool.query('COMMIT');
  } catch (err) {
    await pool.query('ROLLBACK');
    throw err;
  }
  console.log(`applied ${file} in ${Date.now() - started} ms`);
}
await pool.end();
