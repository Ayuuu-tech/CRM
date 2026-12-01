/**
 * The audit trail — why the system did what it did.
 *
 * An autonomous floor that cannot explain itself is one nobody is allowed to
 * trust with anything that matters. The hive already records WHAT happened in
 * `log.jsonl`; this records the part that is missing: the EVIDENCE an action
 * rested on, who authorised it, and what rule let it through.
 *
 * Three properties the format exists for:
 *  - every entry stands alone, so an answer to "why did it order six thousand
 *    units" does not require replaying the whole log;
 *  - the figures are copied in, not referenced, because the CSV they came from
 *    will have changed by the time anyone asks;
 *  - append-only JSONL, one entry per line, so a crash truncates at most the
 *    entry being written and never corrupts the ones before it.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type AuditActor = 'ceo-human' | 'ceo-agent' | 'agent' | 'watchers' | 'schedule' | 'system';

export interface AuditEntry {
  /** Epoch ms. */
  ts: number;
  /** What happened, in a few words: "purchase order placed". */
  action: string;
  /** Who decided it. 'ceo-human' means a person clicked or said yes. */
  actor: AuditActor;
  /** The agent or component that carried it out. */
  by?: string;
  /** What it acted on: a PO id, an email address, a task id. */
  subject?: string;
  /** The figures the decision rested on, copied at the time. */
  evidence?: Record<string, string | number | boolean | null>;
  /** The rule that permitted it: 'ceo approval', 'under policy threshold', … */
  rule?: string;
  /** Free text: the one sentence a human would say. */
  reason?: string;
  /** False when the action was refused — refusals are the most valuable rows. */
  allowed?: boolean;
}

const FILE = 'audit.jsonl';
/** Hard cap on one entry, so a runaway field cannot make the file unreadable. */
const MAX_ENTRY_BYTES = 8192;

/** Trim anything unbounded before it reaches the file. */
export function sanitize(entry: AuditEntry): AuditEntry {
  const clip = (v: unknown, n: number): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const evidence: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(entry.evidence ?? {}).slice(0, 20)) {
    evidence[clip(k, 40)] = typeof v === 'number' || typeof v === 'boolean' || v === null ? v : clip(v, 200);
  }
  return {
    ts: Number.isFinite(entry.ts) ? entry.ts : Date.now(),
    action: clip(entry.action, 80) || 'unknown action',
    actor: entry.actor,
    by: entry.by ? clip(entry.by, 60) : undefined,
    subject: entry.subject ? clip(entry.subject, 120) : undefined,
    evidence: Object.keys(evidence).length ? evidence : undefined,
    rule: entry.rule ? clip(entry.rule, 80) : undefined,
    reason: entry.reason ? clip(entry.reason, 400) : undefined,
    allowed: entry.allowed
  };
}

/** One line a person can read: what, who, why. */
export function explain(entry: AuditEntry): string {
  const who = {
    'ceo-human': 'the CEO', 'ceo-agent': 'the CEO Agent', agent: entry.by || 'an agent',
    watchers: 'the watchers', schedule: 'the schedule', system: 'the system'
  }[entry.actor];
  const when = new Date(entry.ts).toISOString().replace('T', ' ').slice(0, 16);
  const head = entry.allowed === false
    ? `${when} — ${entry.action} was REFUSED`
    : `${when} — ${entry.action}`;
  const parts = [head];
  if (entry.subject) parts.push(`(${entry.subject})`);
  parts.push(`· decided by ${who}`);
  if (entry.rule) parts.push(`· rule: ${entry.rule}`);
  if (entry.reason) parts.push(`· ${entry.reason}`);
  if (entry.evidence && Object.keys(entry.evidence).length) {
    parts.push(`· based on ${Object.entries(entry.evidence).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  return parts.join(' ');
}

export class AuditLog {
  constructor(private root: () => string | null) {}

  private path(): string | null {
    const root = this.root();
    if (!root) return null;
    const dir = join(root, 'company');
    try { mkdirSync(dir, { recursive: true }); } catch { return null; }
    return join(dir, FILE);
  }

  /** Append one decision. Never throws into the caller's path. */
  record(entry: AuditEntry): void {
    const path = this.path();
    if (!path) return;
    try {
      const line = JSON.stringify(sanitize(entry));
      if (line.length > MAX_ENTRY_BYTES) return;
      appendFileSync(path, line + '\n', 'utf8');
    } catch (e) {
      console.error('[audit] could not record:', e);
    }
  }

  /** The most recent entries, newest first. Skips any line that is not an entry. */
  recent(limit = 100): AuditEntry[] {
    const path = this.path();
    if (!path || !existsSync(path)) return [];
    try {
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      const out: AuditEntry[] = [];
      // Walk backwards: the answer to "what just happened" is at the end.
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const parsed = JSON.parse(lines[i]) as AuditEntry;
          if (parsed && typeof parsed.action === 'string') out.push(parsed);
        } catch { /* a half-written final line, or something else entirely */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Everything recorded about one subject — a PO, a task, an address. */
  about(subject: string, limit = 50): AuditEntry[] {
    const needle = subject.toLowerCase();
    return this.recent(1000)
      .filter((e) => (e.subject ?? '').toLowerCase().includes(needle)
        || (e.reason ?? '').toLowerCase().includes(needle))
      .slice(0, limit);
  }
}
