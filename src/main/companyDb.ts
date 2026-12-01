/**
 * The company's SQLite store — the queryable half of the CRM.
 *
 * WHY BOTH FILES AND A DATABASE. The agents' interface stays the CSV/markdown
 * files: an agent can read them, append one row, and re-read to verify its own
 * work, which is the check that keeps a model honest. Those files are the
 * append-only source of truth. This module mirrors them into
 * `<hive>/company/company.db` so the app can ASK questions of the data — totals
 * by region, stock cover, pipeline by stage — instead of re-parsing every file
 * per render, and so dashboards and future multi-user features have a real
 * store to read.
 *
 * The mirror is rebuilt only when a source file's size or mtime moves, so an
 * idle floor does no work. It is derived data: deleting company.db costs
 * nothing, and the next sync recreates it.
 *
 * Runs in the Electron main process (better-sqlite3 is built for Electron's ABI).
 */
import Database from 'better-sqlite3';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANY_DIR } from './demoCompany';

type Row = Record<string, string>;

/** Source file → the table it feeds. */
const SOURCES: { file: string; table: string; columns: string[] }[] = [
  {
    file: 'sales_weekly.csv',
    table: 'sales_weekly',
    columns: ['week_start', 'region', 'product', 'units', 'revenue_usd']
  },
  {
    file: 'inventory.csv',
    table: 'inventory',
    columns: ['product', 'sku', 'on_hand_units', 'reorder_point_units', 'supplier',
      'lead_time_days', 'unit_cost_usd', 'suggested_order_units']
  },
  {
    file: 'suppliers.csv',
    table: 'suppliers',
    columns: ['supplier', 'country', 'contact', 'rating', 'payment_terms']
  },
  {
    file: 'crm_deals.csv',
    table: 'deals',
    columns: ['deal_id', 'customer', 'region', 'product', 'stage', 'value_usd', 'owner', 'expected_close']
  },
  {
    file: 'support_tickets.csv',
    table: 'tickets',
    columns: ['ticket_id', 'customer', 'product', 'priority', 'status', 'subject']
  },
  {
    file: 'purchase_orders.csv',
    table: 'purchase_orders',
    columns: ['po_id', 'date', 'product', 'sku', 'supplier', 'units', 'unit_cost_usd',
      'total_usd', 'status', 'approved_by', 'notes']
  }
];

/** Columns stored as numbers, so SUM/AVG work in SQL instead of on strings. */
const NUMERIC = new Set([
  'units', 'revenue_usd', 'on_hand_units', 'reorder_point_units', 'lead_time_days',
  'unit_cost_usd', 'suggested_order_units', 'value_usd', 'total_usd', 'rating'
]);

function parseCsv(text: string): Row[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const head = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row: Row = {};
    head.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
}

/** A cheap fingerprint of the source files — size+mtime, no hashing. */
function stamp(dir: string): string {
  return SOURCES.map(({ file }) => {
    try {
      const s = statSync(join(dir, file));
      return `${file}:${s.size}:${Math.floor(s.mtimeMs)}`;
    } catch {
      return `${file}:-`;
    }
  }).join('|');
}

export class CompanyDb {
  private db: Database.Database | null = null;
  private lastStamp = '';
  private root: string | null = null;

  /** Open (or reopen) the store for this hive. Safe to call repeatedly. */
  private open(hiveRoot: string): Database.Database | null {
    if (this.db && this.root === hiveRoot) return this.db;
    const dir = join(hiveRoot, COMPANY_DIR);
    if (!existsSync(dir)) return null;
    try { this.db?.close(); } catch { /* already closed */ }
    this.db = new Database(join(dir, 'company.db'));
    this.db.pragma('journal_mode = WAL');
    this.root = hiveRoot;
    this.lastStamp = '';
    for (const { table, columns } of SOURCES) {
      const cols = columns.map((c) => `"${c}" ${NUMERIC.has(c) ? 'REAL' : 'TEXT'}`).join(', ');
      this.db.exec(`CREATE TABLE IF NOT EXISTS "${table}" (${cols})`);
    }
    return this.db;
  }

  /** Rebuild the mirror if any source file changed. Returns true when it did. */
  sync(hiveRoot: string): boolean {
    const db = this.open(hiveRoot);
    if (!db) return false;
    const dir = join(hiveRoot, COMPANY_DIR);
    const now = stamp(dir);
    if (now === this.lastStamp) return false;

    const load = db.transaction(() => {
      for (const { file, table, columns } of SOURCES) {
        let text = '';
        try { text = readFileSync(join(dir, file), 'utf8'); } catch { continue; }
        const rows = parseCsv(text);
        // Full replace, not an upsert: the files are the source of truth and an
        // agent may correct a row in place, which an append-only merge would keep
        // alongside the stale one.
        db.prepare(`DELETE FROM "${table}"`).run();
        const insert = db.prepare(
          `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) `
          + `VALUES (${columns.map(() => '?').join(', ')})`
        );
        for (const row of rows) {
          insert.run(columns.map((c) => (NUMERIC.has(c) ? Number(row[c] ?? 0) || 0 : row[c] ?? '')));
        }
      }
    });
    try {
      load();
      this.lastStamp = now;
      return true;
    } catch (e) {
      console.error('[companyDb] sync failed:', e);
      return false;
    }
  }

  /** Named, parameterised queries. The renderer never sends SQL. */
  query(hiveRoot: string, name: string): unknown {
    this.sync(hiveRoot);
    const db = this.db;
    if (!db) return null;
    const weeks = db.prepare('SELECT DISTINCT week_start FROM sales_weekly ORDER BY week_start').all() as { week_start: string }[];
    const latest = weeks[weeks.length - 1]?.week_start ?? '';
    const prior = weeks[weeks.length - 2]?.week_start ?? '';
    switch (name) {
      case 'weeks':
        return weeks.map((w) => w.week_start);
      case 'salesByRegion':
        return db.prepare(
          `SELECT region,
                  SUM(CASE WHEN week_start = ? THEN revenue_usd ELSE 0 END) AS revenue,
                  SUM(CASE WHEN week_start = ? THEN revenue_usd ELSE 0 END) AS previousRevenue
             FROM sales_weekly GROUP BY region ORDER BY revenue DESC`
        ).all(latest, prior);
      case 'salesByProduct':
        return db.prepare(
          `SELECT product, SUM(units) AS units, SUM(revenue_usd) AS revenue
             FROM sales_weekly WHERE week_start = ? GROUP BY product ORDER BY revenue DESC`
        ).all(latest);
      case 'salesByWeek':
        return db.prepare(
          'SELECT week_start AS week, SUM(revenue_usd) AS revenue FROM sales_weekly GROUP BY week_start ORDER BY week_start'
        ).all();
      case 'inventory':
        return db.prepare('SELECT * FROM inventory ORDER BY product').all();
      case 'pipelineByStage':
        return db.prepare(
          'SELECT stage, COUNT(*) AS deals, SUM(value_usd) AS value FROM deals GROUP BY stage ORDER BY value DESC'
        ).all();
      case 'openDeals':
        return db.prepare(
          "SELECT * FROM deals WHERE LOWER(stage) NOT IN ('won','lost') ORDER BY value_usd DESC"
        ).all();
      case 'openTickets':
        return db.prepare("SELECT * FROM tickets WHERE LOWER(status) = 'open'").all();
      case 'purchaseOrders':
        return db.prepare('SELECT * FROM purchase_orders ORDER BY date DESC, po_id DESC').all();
      default:
        return null;
    }
  }

  close(): void {
    try { this.db?.close(); } catch { /* already closed */ }
    this.db = null;
    this.root = null;
  }
}
