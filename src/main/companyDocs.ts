/**
 * The company's own documents, in the knowledge graph.
 *
 * The CRM holds rows; a company also runs on prose — its policy, its campaign
 * briefs, its decisions, its notifications, the notes of past meetings. An agent
 * asked "what is our approval policy" should not be guessing from a prompt, and
 * should not be grepping a folder either: it should be answering from the
 * document, with the passage in hand.
 *
 * The app already ships a knowledge graph (ingest + ranked passage search). What
 * was missing is that the company's own folder was never in it. This module
 * keeps it there: it decides WHAT to (re)ingest and when, as a pure function of
 * file mtimes and what was ingested last time, so the expensive part — chunking
 * and indexing — happens only for files that actually changed.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Documents, not data: the CSVs are the CRM's job and are answered from the
 *  report, where the arithmetic is exact. Prose is what this is for. */
export const DOCUMENT_EXTENSIONS = ['.md', '.txt'];

/** Folders under `company/` worth indexing, besides its top level. */
export const DOCUMENT_FOLDERS = ['campaigns', 'policies', 'contracts', 'meetings'];

/** Generated files: indexing them would answer questions with yesterday's
 *  computed figures, which the report already answers exactly and freshly. */
export const SKIP_FILES = new Set(['REPORT.md', 'audit.jsonl', 'mail_log.md']);

export interface DocFile { path: string; rel: string; mtimeMs: number; size: number }
/** rel → the mtime it was ingested at. */
export type IngestState = Record<string, number>;

/** Every document under `company/`, newest first. */
export function listDocuments(companyDir: string): DocFile[] {
  const out: DocFile[] = [];
  const scan = (dir: string, prefix: string): void => {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (prefix === '' && DOCUMENT_FOLDERS.includes(name)) scan(full, `${name}/`);
        continue;
      }
      if (SKIP_FILES.has(name)) continue;
      if (!DOCUMENT_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext))) continue;
      // An empty file carries nothing and would only dilute the index.
      if (st.size === 0) continue;
      out.push({ path: full, rel: `${prefix}${name}`, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
    }
  };
  scan(companyDir, '');
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** What changed since last time: new files, and files edited since ingest. */
export function needsIngest(files: DocFile[], state: IngestState): DocFile[] {
  return files.filter((f) => (state[f.rel] ?? 0) < f.mtimeMs);
}

/** Files that were indexed but have since been deleted. */
export function staleEntries(files: DocFile[], state: IngestState): string[] {
  const live = new Set(files.map((f) => f.rel));
  return Object.keys(state).filter((rel) => !live.has(rel));
}

/** The tag every company document carries, plus one for its folder. */
export function tagsFor(rel: string): string[] {
  const folder = rel.includes('/') ? rel.split('/')[0] : 'company';
  return folder === 'company' ? ['company'] : ['company', folder];
}

/** A readable title: `profile.md` → "profile", `campaigns/north.md` → "campaigns · north". */
export function titleFor(rel: string): string {
  return rel.replace(/\.(md|txt)$/i, '').split('/').join(' · ').replace(/[-_]+/g, ' ');
}

const STATE_FILE = '.kg-state.json';

export function readState(companyDir: string): IngestState {
  try {
    const raw = JSON.parse(readFileSync(join(companyDir, STATE_FILE), 'utf8')) as IngestState;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function writeState(companyDir: string, state: IngestState): void {
  try {
    writeFileSync(join(companyDir, STATE_FILE), JSON.stringify(state, null, 2), 'utf8');
  } catch { /* best-effort: a lost state file only means re-ingesting once */ }
}

export interface SyncDeps {
  ingestFile: (path: string, opts: { title: string; tags: string[] }) => unknown;
  /** Optional: drop a document that no longer exists on disk. */
  removeByTitle?: (title: string) => void;
}

export interface SyncResult { ingested: string[]; removed: string[]; skipped: number }

/**
 * Bring the index in step with the folder.
 *
 * Deliberately NOT a full reindex: re-chunking every document on every poll
 * would burn CPU for nothing and, on a big folder, would make the floor stutter
 * every few minutes. Only what changed is touched.
 */
export function syncCompanyDocs(companyDir: string, deps: SyncDeps): SyncResult {
  if (!existsSync(companyDir)) return { ingested: [], removed: [], skipped: 0 };
  const files = listDocuments(companyDir);
  const state = readState(companyDir);
  const todo = needsIngest(files, state);
  const gone = staleEntries(files, state);

  const ingested: string[] = [];
  for (const file of todo) {
    try {
      deps.ingestFile(file.path, { title: titleFor(file.rel), tags: tagsFor(file.rel) });
      state[file.rel] = file.mtimeMs;
      ingested.push(file.rel);
    } catch (e) {
      console.error('[companyDocs] could not ingest', file.rel, e);
    }
  }
  for (const rel of gone) {
    try { deps.removeByTitle?.(titleFor(rel)); } catch { /* best-effort */ }
    delete state[rel];
  }
  if (ingested.length || gone.length) writeState(companyDir, state);
  return { ingested, removed: gone, skipped: files.length - todo.length };
}
