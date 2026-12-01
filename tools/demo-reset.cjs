#!/usr/bin/env node
/**
 * `npm run demo:reset` — put the company back to its opening state.
 *
 * A rehearsal leaves real work behind: a purchase order, a logistics
 * notification, a decision-log entry, spoken replies. The next demo then opens
 * with "that is already ordered" instead of the question the demo is built
 * around. This clears exactly what a run produces and leaves everything the
 * company IS (sales, inventory, deals, tickets, suppliers, profile) untouched.
 *
 * The app rewrites the cleared files from its seed on the next start, and
 * company.db is derived, so removing it costs nothing.
 *
 * Usage: npm run demo:reset [-- /path/to/hive]
 */
const { existsSync, readFileSync, rmSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');

/** Files a demo run WRITES — cleared. Everything else in company/ is kept. */
const RESET_FILES = [
  'purchase_orders.csv',
  'notifications.md',
  'decisions.md',
  'REPORT.md',
  'company.db',
  'company.db-wal',
  'company.db-shm'
];
/** Folders a demo run fills — emptied. */
const RESET_DIRS = ['voice_replies', 'campaigns'];

function hiveFromConfig() {
  const cfg = join(homedir(), '.config', 'aegis-ai', 'config.json');
  try {
    const home = JSON.parse(readFileSync(cfg, 'utf8')).harnessHome;
    return home ? join(home, 'hive') : null;
  } catch {
    return null;
  }
}

const hive = process.argv[2] || hiveFromConfig();
if (!hive) {
  console.error('Could not find the hive. Open AegisAI once, or pass the path: npm run demo:reset -- /path/to/hive');
  process.exit(1);
}
const dir = join(hive, 'company');
if (!existsSync(dir)) {
  console.error(`No company folder at ${dir}. Is that the right hive?`);
  process.exit(1);
}

let removed = 0;
for (const name of RESET_FILES) {
  const p = join(dir, name);
  if (!existsSync(p)) continue;
  rmSync(p, { force: true });
  console.log(`  cleared ${name}`);
  removed++;
}
for (const name of RESET_DIRS) {
  const p = join(dir, name);
  if (!existsSync(p)) continue;
  for (const f of readdirSync(p)) {
    rmSync(join(p, f), { recursive: true, force: true });
    removed++;
  }
  console.log(`  emptied ${name}/`);
}

console.log(removed
  ? `\nDemo reset: ${removed} item(s) cleared in ${dir}.\nRestart AegisAI — the cleared files are written fresh on start.`
  : `\nNothing to clear — ${dir} is already at its opening state.`);
