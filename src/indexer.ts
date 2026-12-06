import fs from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import type { Database as DatabaseHandle } from "better-sqlite3";
import { parseMarkdownNote } from "./parser.js";
import { isHtmlPath, parseHtmlPage } from "./html.js";
import { markDeleted, resolveAllEdges, sha256, upsertNote } from "./db.js";
import { toRelativePath } from "./paths.js";
import { createIgnoreChecker, getIgnorePatterns } from "./ignore.js";

const VAULT_GLOBS = ["**/*.md", "**/*.mdx", "**/*.html", "**/*.htm"];

export async function listVaultFiles(vaultRoot: string): Promise<string[]> {
  const isIgnored = createIgnoreChecker(vaultRoot);
  const files = await fg(VAULT_GLOBS, {
    cwd: vaultRoot,
    absolute: true,
    dot: true,
    ignore: getIgnorePatterns(vaultRoot),
  });
  return files.filter((file) => !isIgnored(toRelativePath(vaultRoot, file)));
}

/** Dispatch on extension so HTML pages reach the HTML parser, not the frontmatter one. */
export function parseVaultFile(relativePath: string, raw: string) {
  return isHtmlPath(relativePath) ? parseHtmlPage(relativePath, raw) : parseMarkdownNote(relativePath, raw);
}

export async function indexFile(db: DatabaseHandle, vaultRoot: string, filePath: string): Promise<void> {
  const relativePath = toRelativePath(vaultRoot, filePath);
  const raw = await fs.readFile(filePath, "utf8");
  const stat = await fs.stat(filePath);
  const note = parseVaultFile(relativePath, raw);
  upsertNote(db, note, stat, raw);
}

/**
 * Recorded (size, mtime) for a path that is currently indexed, if any.
 * The files row is set by upsertNote on every index, so this is the cheap
 * unchanged-file pre-filter source.
 */
function getRecordedFile(db: DatabaseHandle, relativePath: string): { hash: string; size: number; mtime_ms: number } | undefined {
  return db.prepare("SELECT hash, size, mtime_ms FROM files WHERE path = ? AND deleted = 0").get(relativePath) as
    | { hash: string; size: number; mtime_ms: number }
    | undefined;
}

/**
 * Index a single file unless it is demonstrably unchanged: skip when the
 * on-disk (size, mtime) matches the recorded values, and defensively confirm
 * with a content hash when only the timestamps shifted (a touch / metadata
 * write). Re-raising stat/read errors lets callers decide whether they are
 * fatal or per-file.
 */
async function indexFileIfChanged(db: DatabaseHandle, vaultRoot: string, filePath: string): Promise<void> {
  const relativePath = toRelativePath(vaultRoot, filePath);
  const recorded = getRecordedFile(db, relativePath);
  if (!recorded) {
    await indexFile(db, vaultRoot, filePath);
    return;
  }

  const stat = await fs.stat(filePath);
  if (stat.size === recorded.size && Math.trunc(stat.mtimeMs) === recorded.mtime_ms) {
    return; // unchanged by cheap stat
  }

  // Stat moved but the content may be identical (touch/metadata write): hash to confirm.
  const raw = await fs.readFile(filePath, "utf8");
  if (sha256(raw) === recorded.hash) return; // content unchanged

  const note = parseVaultFile(relativePath, raw);
  upsertNote(db, note, stat, raw);
}

/**
 * Read-time freshness: skip on matching (size, mtime), confirm with the content
 * hash, and re-index inline on a real change. Failures are reported as stale.
 */
export async function ensureNoteFresh(
  db: DatabaseHandle,
  vaultRoot: string,
  noteId: string,
): Promise<{ fresh: boolean; reindexed: boolean; stale: boolean }> {
  const note = db.prepare("SELECT path FROM notes WHERE id = ?").get(noteId) as { path: string } | undefined;
  if (!note) return { fresh: true, reindexed: false, stale: false };
  const recorded = getRecordedFile(db, note.path);
  if (!recorded) return { fresh: true, reindexed: false, stale: false };

  const absolutePath = path.join(vaultRoot, note.path);
  try {
    const stat = await fs.stat(absolutePath);
    if (stat.size === recorded.size && Math.trunc(stat.mtimeMs) === recorded.mtime_ms) {
      return { fresh: true, reindexed: false, stale: false };
    }
    const raw = await fs.readFile(absolutePath, "utf8");
    if (sha256(raw) === recorded.hash) return { fresh: true, reindexed: false, stale: false };
    await indexFile(db, vaultRoot, absolutePath);
    if (db.open) resolveAllEdges(db);
    return { fresh: false, reindexed: true, stale: false };
  } catch {
    return { fresh: false, reindexed: false, stale: true };
  }
}

/**
 * Scoped near-realtime sync for a precise list of changed paths (from the
 * watcher). Each path is reconciled against the filesystem: removed or
 * non-indexable paths are dropped from the index, surviving files are
 * re-indexed only if they changed. Paths ignored by ignore rules or outside
 * the vault are skipped. The orphans in this set are covered because their
 * missing files are removed here; a full orphan sweep piggybacks on syncVault.
 */
export async function syncChangedFiles(
  db: DatabaseHandle,
  vaultRoot: string,
  paths: string[],
): Promise<SyncResult> {
  const isIgnored = createIgnoreChecker(vaultRoot);
  let indexed = 0;
  let removed = 0;
  const errors: SyncError[] = [];

  for (const filePath of [...new Set(paths)]) {
    const relative = toRelativePath(vaultRoot, filePath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue; // escaped vault
    if (isIgnored(relative)) continue;

    const absolute = path.isAbsolute(filePath) ? filePath : path.join(vaultRoot, filePath);
    try {
      let stat;
      try {
        stat = await fs.stat(absolute);
      } catch {
        stat = undefined;
      }
      if (!stat || !isVaultDocumentPath(absolute)) {
        await removeFile(db, vaultRoot, absolute);
        removed += 1;
        continue;
      }
      await indexFileIfChanged(db, vaultRoot, absolute);
      indexed += 1;
    } catch (error) {
      errors.push({ path: relative, error: errorMessage(error) });
    }
  }

  if (db.open && (indexed > 0 || removed > 0)) resolveAllEdges(db);

  return { indexed, removed, errors };
}

export async function removeFile(db: DatabaseHandle, vaultRoot: string, filePath: string): Promise<void> {
  markDeleted(db, toRelativePath(vaultRoot, filePath));
}

export interface SyncError {
  path: string;
  error: string;
}

export interface SyncResult {
  indexed: number;
  removed: number;
  errors: SyncError[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function syncVault(db: DatabaseHandle, vaultRoot: string): Promise<SyncResult> {
  const files = await listVaultFiles(vaultRoot);
  const seen = new Set(files.map((file) => toRelativePath(vaultRoot, file)));
  const existing = db.prepare("SELECT path FROM files WHERE deleted = 0").all() as Array<{ path: string }>;
  let removed = 0;

  for (const row of existing) {
    if (!seen.has(row.path)) {
      markDeleted(db, row.path);
      removed += 1;
    }
  }

  let indexed = 0;
  const errors: SyncError[] = [];

  for (const file of files) {
    try {
      await indexFileIfChanged(db, vaultRoot, file);
      indexed += 1;
    } catch (error) {
      errors.push({ path: toRelativePath(vaultRoot, file), error: errorMessage(error) });
    }
  }

  // One edge pass per batch keeps every "who links to me" query an index seek.
  // A watcher flush can outlive its connection during teardown; there is then
  // nothing left to reconcile, so skip instead of rejecting the sync.
  if (db.open) resolveAllEdges(db);

  return { indexed, removed, errors };
}

export function isMarkdownPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".md" || ext === ".mdx";
}

/** Every extension MDGraph indexes: Markdown notes plus HTML pages. */
export function isVaultDocumentPath(filePath: string): boolean {
  return isMarkdownPath(filePath) || isHtmlPath(filePath);
}
