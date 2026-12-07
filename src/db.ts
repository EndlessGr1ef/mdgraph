import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import type { Database as DatabaseHandle } from "better-sqlite3";
import { resolveDbPath, resolveStoreDir } from "./paths.js";
import type {
  AmbiguousLink,
  GraphEdge,
  GraphNode,
  GraphOptions,
  GraphResult,
  GraphSummary,
  MarkdownHeading,
  NoteGraph,
  ParsedNote,
  ResolveCandidate,
  ResolvedLinkTarget,
  SearchOptions,
  SearchResult,
} from "./types.js";

export const CURRENT_SCHEMA_VERSION = 4;

/**
 * The file name of a vault-relative path: everything after the last "/".
 * Indexed by idx_notes_basename so stem lookups are a seek, not a table scan.
 */
export const NOTE_BASENAME_EXPR = "substr(path, length(rtrim(path, replace(path, '/', ''))) + 1)";

export interface MdGraphDb {
  db: DatabaseHandle;
  close: () => void;
}

interface NoteRow {
  id: string;
  path: string;
  title: string;
  type: string;
  status: string;
  created: string | null;
  updated: string | null;
  frontmatter_json: string;
  body: string;
  headings_json: string;
  indexed_at: string;
}

export function openDb(vaultRoot: string): MdGraphDb {
  fs.mkdirSync(resolveStoreDir(vaultRoot), { recursive: true });
  const dbPath = resolveDbPath(vaultRoot);
  let db = openDatabase(dbPath);
  if (shouldRebuildDatabase(db)) {
    db.close();
    removeDatabaseFiles(dbPath);
    db = openDatabase(dbPath);
  }
  migrate(db);
  return { db, close: () => db.close() };
}

function openDatabase(dbPath: string): DatabaseHandle {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Multiple mdgraph processes can hold the same WAL database. Wait briefly
  // (instead of failing immediately) while another process holds the write
  // lock, and let write transactions retry on top of that window.
  db.pragma("busy_timeout = 5000");
  return db;
}

const MAX_WRITE_ATTEMPTS = 5;

/**
 * Run a write transaction body, retrying while SQLite reports a busy/locked
 * database (another process is mid-write). This turns transient contention
 * into a short bounded wait instead of immediately surfacing
 * "database is locked".
 */
export function withWriteRetry<T>(fn: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
      if (code === "SQLITE_BUSY" && attempt < MAX_WRITE_ATTEMPTS - 1) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function shouldRebuildDatabase(db: DatabaseHandle): boolean {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version === CURRENT_SCHEMA_VERSION || version === 0) {
    return hasApplicationSchema(db) && !hasCurrentSchema(db);
  }
  return true;
}

function hasApplicationSchema(db: DatabaseHandle): boolean {
  const row = db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('files', 'notes', 'tags', 'aliases', 'links', 'notes_fts')
    LIMIT 1
  `).get();
  return row !== undefined;
}

function hasCurrentSchema(db: DatabaseHandle): boolean {
  const requiredColumns: Record<string, string[]> = {
    files: ["id", "path", "hash", "mtime_ms", "size", "deleted", "indexed_at"],
    notes: [
      "id",
      "file_id",
      "path",
      "title",
      "type",
      "status",
      "created",
      "updated",
      "frontmatter_json",
      "body",
      "headings_json",
      "body_hash",
      "indexed_at",
    ],
    tags: ["note_id", "tag"],
    aliases: ["note_id", "alias"],
    links: ["source_note_id", "target", "target_note_id", "target_status"],
  };

  for (const [table, columns] of Object.entries(requiredColumns)) {
    const existing = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (columns.some((column) => !existing.has(column))) return false;
  }

  const fts = db.prepare(`
    SELECT sql
    FROM sqlite_master
    WHERE type = 'table' AND name = 'notes_fts'
    LIMIT 1
  `).get() as { sql: string } | undefined;
  // The FTS table must exist AND use the trigram tokenizer; an older or
  // hand-created unicode61 table silently breaks short CJK queries.
  return fts !== undefined && fts.sql.toLowerCase().includes("trigram");
}

function removeDatabaseFiles(dbPath: string): void {
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    fs.rmSync(filePath, { force: true });
  }
}

function migrate(db: DatabaseHandle): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      hash TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      indexed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      path TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      created TEXT,
      updated TEXT,
      frontmatter_json TEXT NOT NULL,
      body TEXT NOT NULL,
      headings_json TEXT NOT NULL DEFAULT '[]',
      body_hash TEXT NOT NULL,
      indexed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (note_id, tag)
    );

    CREATE TABLE IF NOT EXISTS aliases (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      alias TEXT NOT NULL,
      PRIMARY KEY (note_id, alias)
    );

    CREATE TABLE IF NOT EXISTS links (
      source_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target TEXT NOT NULL,
      -- Resolved target, filled by resolveAllEdges: an index seek replaces a
      -- full link scan for every "who links to me" query.
      target_note_id TEXT,
      target_status TEXT NOT NULL DEFAULT 'unresolved',
      PRIMARY KEY (source_note_id, target)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      note_id UNINDEXED,
      title,
      path,
      body,
      tags,
      aliases,
      tokenize = 'trigram'
    );

    CREATE INDEX IF NOT EXISTS idx_notes_status ON notes(status);
    CREATE INDEX IF NOT EXISTS idx_notes_type ON notes(type);
    CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);
    CREATE INDEX IF NOT EXISTS idx_links_target ON links(target);
    -- Stem lookups match by basename at any depth; a plain LIKE '%/x.md' cannot
    -- use an index, so index the basename expression and let SQLite seek it.
    CREATE INDEX IF NOT EXISTS idx_notes_basename ON notes(lower(${NOTE_BASENAME_EXPR}));
    CREATE INDEX IF NOT EXISTS idx_links_target_note ON links(target_note_id);

    PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};
  `);
}

export function sha256(text: string | Buffer): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function upsertNote(db: DatabaseHandle, note: ParsedNote, fileStat: fs.Stats, raw: string): void {
  const fileHash = sha256(raw);
  const bodyHash = sha256(note.body);

  const tx = db.transaction(() => {
    const duplicate = db.prepare(`
      SELECT path FROM notes WHERE id = ? AND path != ? AND status != 'deleted'
    `).get(note.id, note.path) as { path: string } | undefined;
    if (duplicate) {
      throw new Error(`Duplicate note id "${note.id}" in ${note.path}; already used by ${duplicate.path}`);
    }

    const existingAtPath = db.prepare("SELECT id FROM notes WHERE path = ?").get(note.path) as { id: string } | undefined;
    if (existingAtPath && existingAtPath.id !== note.id) {
      db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(existingAtPath.id);
      db.prepare("DELETE FROM notes WHERE id = ?").run(existingAtPath.id);
    }

    db.prepare(`
      INSERT INTO files (path, hash, mtime_ms, size, deleted, indexed_at)
      VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP)
      ON CONFLICT(path) DO UPDATE SET
        hash = excluded.hash,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        deleted = 0,
        indexed_at = CURRENT_TIMESTAMP
    `).run(note.path, fileHash, Math.trunc(fileStat.mtimeMs), fileStat.size);

    const file = db.prepare("SELECT id FROM files WHERE path = ?").get(note.path) as { id: number };

    db.prepare(`
      INSERT INTO notes (
        id, file_id, path, title, type, status, created, updated,
        frontmatter_json, body, headings_json, body_hash, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        file_id = excluded.file_id,
        path = excluded.path,
        title = excluded.title,
        type = excluded.type,
        status = excluded.status,
        created = excluded.created,
        updated = excluded.updated,
        frontmatter_json = excluded.frontmatter_json,
        body = excluded.body,
        headings_json = excluded.headings_json,
        body_hash = excluded.body_hash,
        indexed_at = CURRENT_TIMESTAMP
    `).run(
      note.id,
      file.id,
      note.path,
      note.title,
      note.type,
      note.status,
      note.created,
      note.updated,
      JSON.stringify(note.frontmatter),
      note.body,
      JSON.stringify(note.headings),
      bodyHash,
    );

    db.prepare("DELETE FROM tags WHERE note_id = ?").run(note.id);
    db.prepare("DELETE FROM aliases WHERE note_id = ?").run(note.id);
    db.prepare("DELETE FROM links WHERE source_note_id = ?").run(note.id);
    db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(note.id);

    const insertTag = db.prepare("INSERT OR IGNORE INTO tags (note_id, tag) VALUES (?, ?)");
    const insertAlias = db.prepare("INSERT OR IGNORE INTO aliases (note_id, alias) VALUES (?, ?)");
    const insertLink = db.prepare("INSERT OR IGNORE INTO links (source_note_id, target) VALUES (?, ?)");

    for (const tag of note.tags) insertTag.run(note.id, tag);
    for (const alias of note.aliases) insertAlias.run(note.id, alias);
    for (const link of note.links) insertLink.run(note.id, link);

    db.prepare(`
      INSERT INTO notes_fts (note_id, title, path, body, tags, aliases)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(note.id, note.title, note.path, note.body, note.tags.join(" "), note.aliases.join(" "));
  });

  withWriteRetry(() => tx());
}

export function markDeleted(db: DatabaseHandle, relativePath: string): void {
  const tx = db.transaction(() => {
    const note = db.prepare("SELECT id FROM notes WHERE path = ?").get(relativePath) as { id: string } | undefined;
    if (note) {
      db.prepare("UPDATE notes SET status = 'deleted', indexed_at = CURRENT_TIMESTAMP WHERE id = ?").run(note.id);
      db.prepare("DELETE FROM tags WHERE note_id = ?").run(note.id);
      db.prepare("DELETE FROM aliases WHERE note_id = ?").run(note.id);
      db.prepare("DELETE FROM links WHERE source_note_id = ?").run(note.id);
      db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(note.id);
    }
    db.prepare("UPDATE files SET deleted = 1, indexed_at = CURRENT_TIMESTAMP WHERE path = ?").run(relativePath);
  });
  withWriteRetry(() => tx());
}

function escapeFtsQuery(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

const CJK_RUN_RE = /\p{Script=Han}+/gu;
const FTS_BOOLEAN_OPS = new Set(["AND", "OR", "NOT"]);

/**
 * The FTS5 trigram tokenizer cannot match any run shorter than 3 characters
 * (e.g. "AI", "Go", "检索"). Route queries containing a short CJK run or a
 * short whitespace-delimited token through LIKE substring search instead,
 * while leaving infix FTS5 boolean operators (AND/OR/NOT) intact.
 */
function needsSubstringFallback(query: string): boolean {
  for (const match of query.matchAll(CJK_RUN_RE)) {
    if ([...match[0]].length < 3) return true;
  }
  const tokens = query.split(/\s+/).filter(Boolean);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const isInfixOp = index > 0 && index < tokens.length - 1 && FTS_BOOLEAN_OPS.has(token);
    if (isInfixOp) continue;
    const stripped = token.replace(/^["'(]+|["')]+$/g, "");
    if (stripped.length > 0 && [...stripped].length < 3) return true;
  }
  return false;
}

function normalizeQuery(query: string): string {
  return query.normalize("NFKC").trim();
}

const HAN_CHAR_RE = /\p{Script=Han}/u;
const QUERY_SEGMENT_RE = /\p{Script=Han}+|[^\p{Script=Han}]+/gu;
const EDGE_PUNCT_RE = /^[()[\]{}（）【】「」『』,，。;；:：!！?？"'、]+|[()[\]{}（）【】「」『』,，。;；:：!！?？"'、]+$/gu;
/** Common Chinese question/function words split out before bigram expansion so filler terms do not drown out keywords. */
const CJK_STOPWORD_RE =
  /(?:为什么|怎么样|怎么|如何|为何|怎样|有哪些|有什么|是什么|是不是|能不能|可以吗|会出现|出现|或者|还是|以及|关于|进行|一个|一些|哪些|什么|这个|那个|这里|那里|吗|呢|的|了|是|和|与|及|或)/gu;
/** Common English question/function words dropped in "any" mode so short stopwords do not force LIKE fallback or drown out keywords. */
const EN_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "by", "from",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "have", "has", "had",
  "can", "could", "will", "would", "shall", "should", "may", "might", "must",
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "this", "that", "these", "those", "between", "among", "about", "into", "through",
  "during", "before", "after", "then", "there", "here", "all", "any", "both", "each",
  "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than", "too", "very",
]);
/** Upper bound on expanded OR terms, so a pasted paragraph cannot blow up the query. */
const MAX_ANY_TERMS = 24;

function stripEdgePunct(token: string): string {
  return token.replace(EDGE_PUNCT_RE, "");
}

function expandHanSegment(segment: string): string[] {
  const pieces = segment.split(CJK_STOPWORD_RE).filter(Boolean);
  const effective = pieces.length > 0 ? pieces : [segment];
  const multiChar = effective.filter((piece) => [...piece].length >= 2);
  const chosen = multiChar.length > 0 ? multiChar : effective;
  const terms: string[] = [];
  for (const piece of chosen) {
    const chars = [...piece];
    if (chars.length <= 2) {
      terms.push(piece);
      continue;
    }
    for (let index = 0; index + 1 < chars.length; index += 1) {
      terms.push(chars[index] + chars[index + 1]);
    }
  }
  return terms;
}

/**
 * Expand query terms for OR matching. A Chinese question arrives as one long
 * Han run with no spaces, so filler words are split out and the remaining Han
 * runs are broken into bigrams. Non-CJK segments strip edge punctuation and
 * skip English stopwords.
 */
export function expandAnyTerms(tokens: string[]): string[] {
  const out: string[] = [];
  const fallback: string[] = [];
  for (const token of tokens) {
    for (const [segment] of token.matchAll(QUERY_SEGMENT_RE)) {
      // Punctuation carries no meaning here and would match almost every note.
      if (!/[\p{L}\p{N}]/u.test(segment)) continue;
      if (!HAN_CHAR_RE.test(segment)) {
        const cleaned = stripEdgePunct(segment);
        if (!cleaned) continue;
        fallback.push(cleaned);
        if (EN_STOPWORDS.has(cleaned.toLowerCase())) continue;
        out.push(cleaned);
        continue;
      }
      fallback.push(segment);
      // Skip standalone filler Han tokens (e.g. "和", "的", "吗") when splitting.
      const pieces = segment.split(CJK_STOPWORD_RE).filter(Boolean);
      if (pieces.length === 0) continue;
      out.push(...expandHanSegment(segment));
    }
  }
  const source = out.length > 0 ? out : fallback;
  const deduped = [...new Set(source)];
  // Drop stray 1-char Han fragments when multi-char terms are available.
  const hasLonger = deduped.some((term) => !HAN_CHAR_RE.test(term) || [...term].length >= 2);
  const filtered = hasLonger ? deduped.filter((term) => !HAN_CHAR_RE.test(term) || [...term].length >= 2) : deduped;
  return filtered.slice(0, MAX_ANY_TERMS);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function makeSnippet(body: string, tokens: string[]): string {
  const lowered = body.toLowerCase();
  const first = tokens.find((token) => lowered.includes(token.toLowerCase()));
  if (!first) return body.slice(0, 80);
  const index = lowered.indexOf(first.toLowerCase());
  const start = Math.max(0, index - 20);
  const end = Math.min(body.length, index + first.length + 40);
  return `${start > 0 ? "… " : ""}${body.slice(start, index)}[${body.slice(index, index + first.length)}]${body.slice(index + first.length, end)}${end < body.length ? " …" : ""}`;
}

function safeParseHeadings(value: string): MarkdownHeading[] {
  try {
    const parsed = JSON.parse(value) as MarkdownHeading[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface SearchRow {
  id: string;
  path: string;
  title: string;
  type: string;
  status: string;
  headings_json: string;
  tags: string;
  snippet: string;
  rank: number;
}

export function searchNotes(db: DatabaseHandle, query: string, options: SearchOptions = {}): SearchResult[] {
  const normalized = normalizeQuery(query);
  const requestedLimit = Number.isFinite(options.limit) ? Math.trunc(options.limit as number) : 10;
  const limit = Math.max(1, Math.min(requestedLimit, 50));

  // Shared filters over the notes table (used by both query paths)
  const filters: string[] = [];
  const params: unknown[] = [];
  if (options.status) {
    filters.push("n.status = ?");
    params.push(options.status);
  } else {
    filters.push("n.status != 'deleted'");
  }
  if (options.type) {
    filters.push("n.type = ?");
    params.push(options.type);
  }
  if (options.tag) {
    filters.push("EXISTS (SELECT 1 FROM tags t WHERE t.note_id = n.id AND t.tag = ?)");
    params.push(options.tag);
  }
  const baseFilters = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";

  const toResults = (rows: SearchRow[]) =>
    rows.map(({ headings_json, ...row }) => ({
      ...row,
      tags: row.tags ? row.tags.split(",").filter(Boolean) : [],
      outline: safeParseHeadings(headings_json),
      // On by default: backlinks are one index seek per row since resolveAllEdges
      // keeps links.target_note_id current. Opt out with includeGraph: false.
      ...(options.includeGraph === false ? {} : { graph: getGraphSummary(db, row.id) }),
    }));

  // "any" ORs the terms and ranks by how many matched; "all" keeps the precise
  // AND semantics `mdgraph_search` promises.
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const terms = options.match === "any" ? expandAnyTerms(tokens) : tokens.map(stripEdgePunct).filter(Boolean);
  const anyMatch = options.match === "any" && terms.length > 1;
  const probe = anyMatch ? terms.join(" ") : normalized;

  // The trigram tokenizer cannot match tokens shorter than 3 chars (CJK or
  // ASCII like "AI"/"Go"). Route those queries through LIKE substring search
  // across title, path, body, tags, and aliases.
  if (needsSubstringFallback(probe)) {
    if (terms.length === 0) return [];

    const conditions = terms.map(
      () =>
        `(n.title LIKE ? ESCAPE '\\' OR n.path LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM tags t WHERE t.note_id = n.id AND t.tag LIKE ? ESCAPE '\\') OR EXISTS (SELECT 1 FROM aliases a WHERE a.note_id = n.id AND a.alias LIKE ? ESCAPE '\\'))`,
    );
    const tokenConditions = conditions.join(anyMatch ? " OR " : " AND ");
    const likeParams = terms.flatMap((token) => Array<string>(5).fill(`%${escapeLike(token)}%`));
    const firstLike = `%${escapeLike(terms[0])}%`;
    // OR matching ranks by how many query terms a note hit, so one that covers
    // four terms outranks one that merely mentions a common word. Title hits
    // count double: the note named after the question is usually the answer.
    const titleConditions = terms.map(() => `(n.title LIKE ? ESCAPE '\\')`);
    const spreadOrder = anyMatch
      ? `(${conditions.join(" + ")}) + 2 * (${titleConditions.join(" + ")}) DESC,`
      : "";
    const spreadParams = anyMatch
      ? [...likeParams, ...terms.map((term) => `%${escapeLike(term)}%`)]
      : [];

    const rows = db.prepare(`
      SELECT
        n.id,
        n.path,
        n.title,
        n.type,
        n.status,
        n.headings_json,
        n.body,
        COALESCE((SELECT group_concat(t.tag, ',') FROM tags t WHERE t.note_id = n.id), '') AS tags
      FROM notes n
      WHERE ${tokenConditions}${baseFilters}
      ORDER BY
        ${spreadOrder}
        (n.title LIKE ? ESCAPE '\\') DESC,
        (n.path LIKE ? ESCAPE '\\') DESC,
        EXISTS (SELECT 1 FROM aliases a WHERE a.note_id = n.id AND a.alias LIKE ? ESCAPE '\\') DESC,
        EXISTS (SELECT 1 FROM tags t WHERE t.note_id = n.id AND t.tag LIKE ? ESCAPE '\\') DESC,
        length(n.body),
        n.title
      LIMIT ?
    `).all(...likeParams, ...params, ...spreadParams, firstLike, firstLike, firstLike, firstLike, limit) as Array<SearchRow & { body: string }>;

    return toResults(
      rows.map(({ body, ...row }) => ({ ...row, rank: 0, snippet: makeSnippet(body, terms) })),
    );
  }

  // Column weights align with notes_fts: note_id (UNINDEXED), title, path, body, tags, aliases.
  const sql = `
    SELECT
      n.id,
      n.path,
      n.title,
      n.type,
      n.status,
      n.headings_json,
      COALESCE((SELECT group_concat(t.tag, ',') FROM tags t WHERE t.note_id = n.id), '') AS tags,
      snippet(notes_fts, 3, '[', ']', ' … ', 24) AS snippet,
      bm25(notes_fts, 0.0, 10.0, 8.0, 1.0, 4.0, 6.0) AS rank
    FROM notes_fts
    JOIN notes n ON n.id = notes_fts.note_id
    WHERE notes_fts MATCH ?${baseFilters}
    ORDER BY rank
    LIMIT ?
  `;

  const run = (ftsQuery: string) => db.prepare(sql).all(ftsQuery, ...params, limit) as SearchRow[];

  // Quote individual non-operator terms in "all" mode so hyphens (e.g.
  // "select-ai") are matched literally instead of parsed as FTS5 NOT.
  const buildAllFtsQuery = (raw: string): string => {
    if (raw.includes('"') || raw.includes("(") || raw.includes(")")) return raw;
    const parts = raw.split(/\s+/).filter(Boolean);
    return parts
      .map((part, index) => {
        const isInfixOp = index > 0 && index < parts.length - 1 && FTS_BOOLEAN_OPS.has(part);
        return isInfixOp ? part : escapeFtsQuery(part);
      })
      .join(" ");
  };

  // FTS5 ANDs space-separated terms implicitly, so a long question matches
  // nothing. "any" ORs the escaped terms and lets bm25 reward multi-term hits.
  const ftsQuery = anyMatch ? terms.map(escapeFtsQuery).join(" OR ") : buildAllFtsQuery(normalized);

  let rows;
  try {
    rows = run(ftsQuery);
  } catch {
    rows = anyMatch ? [] : run(escapeFtsQuery(normalized));
  }

  return toResults(rows);
}

export function getNote(db: DatabaseHandle, id: string, options?: { graphLimit?: number }) {
  const row = db.prepare(`
    SELECT id, path, title, type, status, created, updated, frontmatter_json, body, headings_json, indexed_at
    FROM notes
    WHERE id = ?
  `).get(id) as NoteRow | undefined;
  if (!row) return undefined;

  const { frontmatter_json, headings_json, ...note } = row;
  return {
    ...note,
    frontmatter: JSON.parse(frontmatter_json) as Record<string, unknown>,
    outline: safeParseHeadings(headings_json),
    graph: getGraphContext(db, id, { limit: options?.graphLimit }),
  };
}

// ---------------------------------------------------------------------------
// Graph query helpers
// ---------------------------------------------------------------------------

export function resolveLinkTarget(
  db: DatabaseHandle,
  rawTarget: string,
  sourcePath?: string,
): { status: "resolved"; id: string; path: string; title: string } | { status: "ambiguous"; candidates: ResolveCandidate[] } | { status: "broken" } {
  // Normalize relative file paths against the source note directory
  // DB paths are always POSIX (vault-relative with /), so use path.posix
  // A leading "/" is vault-root-relative, which is how HTML pages are served.
  const hasFileExtension = /\.[a-z\d]{1,5}$/i.test(rawTarget);
  if (rawTarget.startsWith("/")) {
    rawTarget = path.posix.normalize(rawTarget.slice(1));
  } else if (sourcePath && (rawTarget.startsWith("./") || rawTarget.startsWith("../") || hasFileExtension)) {
    const dir = path.posix.dirname(sourcePath);
    rawTarget = path.posix.normalize(path.posix.join(dir, rawTarget));
  }

  // 1. Exact id match
  const byId = db.prepare("SELECT id, path, title FROM notes WHERE id = ? AND status != 'deleted'").all(rawTarget) as ResolveCandidate[];
  if (byId.length === 1) return { status: "resolved", ...byId[0] };
  if (byId.length > 1) return { status: "ambiguous", candidates: byId };

  // 2. Exact path match
  const byPath = db.prepare("SELECT id, path, title FROM notes WHERE path = ? AND status != 'deleted'").all(rawTarget) as ResolveCandidate[];
  if (byPath.length === 1) return { status: "resolved", ...byPath[0] };
  if (byPath.length > 1) return { status: "ambiguous", candidates: byPath };

  // 3. Stem match: an extensionless target may name a Markdown note or an HTML
  // page, so both suffixes are tried before giving up. The basename index
  // narrows candidates first; the LIKE then confirms the suffix exactly, which
  // keeps the "%/stem" (any depth) rule identical to a plain table scan.
  const stems = [rawTarget + ".md", rawTarget + ".html", rawTarget + ".htm"];
  const byStem = db.prepare(
    `SELECT id, path, title FROM notes
     WHERE status != 'deleted' AND (
       path IN (?, ?, ?) OR (lower(${NOTE_BASENAME_EXPR}) IN (?, ?, ?)
         AND (path LIKE ? OR path LIKE ? OR path LIKE ?))
     )`,
  ).all(
    ...stems,
    ...stems.map((stem) => path.posix.basename(stem).toLowerCase()),
    ...stems.map((stem) => "%/" + stem),
  ) as ResolveCandidate[];
  if (byStem.length === 1) return { status: "resolved", ...byStem[0] };
  if (byStem.length > 1) return { status: "ambiguous", candidates: byStem };

  // 4. Title match
  const byTitle = db.prepare("SELECT id, path, title FROM notes WHERE title = ? AND status != 'deleted'").all(rawTarget) as ResolveCandidate[];
  if (byTitle.length === 1) return { status: "resolved", ...byTitle[0] };
  if (byTitle.length > 1) return { status: "ambiguous", candidates: byTitle };

  // 5. Alias match
  const byAlias = db.prepare(`
    SELECT n.id, n.path, n.title FROM notes n
    JOIN aliases a ON a.note_id = n.id
    WHERE a.alias = ? AND n.status != 'deleted'
  `).all(rawTarget) as ResolveCandidate[];
  if (byAlias.length === 1) return { status: "resolved", ...byAlias[0] };
  if (byAlias.length > 1) return { status: "ambiguous", candidates: byAlias };

  return { status: "broken" };
}

/**
 * Resolve every stored link and record the outcome on the link row.
 *
 * Backlink queries then become an index seek on target_note_id instead of a
 * full scan that re-resolves each link. Runs once per write batch; the cost is
 * paid at write time so every read is O(backlinks) instead of O(all links).
 */
export function resolveAllEdges(db: DatabaseHandle): void {
  const rows = db.prepare(`
    SELECT l.source_note_id, l.target, n.path AS source_path
    FROM links l
    JOIN notes n ON n.id = l.source_note_id
  `).all() as Array<{ source_note_id: string; target: string; source_path: string }>;

  const update = db.prepare(
    "UPDATE links SET target_note_id = ?, target_status = ? WHERE source_note_id = ? AND target = ?",
  );

  const tx = db.transaction(() => {
    for (const row of rows) {
      const result = resolveLinkTarget(db, row.target, row.source_path);
      if (result.status === "resolved") {
        update.run(result.id, "resolved", row.source_note_id, row.target);
      } else if (result.status === "ambiguous") {
        update.run(null, "ambiguous", row.source_note_id, row.target);
      } else {
        update.run(null, "broken", row.source_note_id, row.target);
      }
    }
  });

  withWriteRetry(() => tx());
}

/**
 * Backlinks for one note: an index seek on the resolved edge table. Ambiguous
 * targets keep their candidate list live because they are rare (a handful per
 * vault) and the stored row cannot carry every candidate.
 */
function resolveBacklinks(
  db: DatabaseHandle,
  noteId: string,
  options?: { limit?: number },
): { backlinks: ResolvedLinkTarget[]; totalBacklinks: number; totalAmbiguous: number; ambiguousLinks: AmbiguousLink[] } {
  const limit = options?.limit ?? 25;

  const linkRows = db.prepare(`
    SELECT l.source_note_id, l.target, n.path AS source_path, n.title AS source_title
    FROM links l
    JOIN notes n ON n.id = l.source_note_id
    WHERE l.target_note_id = ?
      AND n.status != 'deleted'
      AND l.source_note_id != ?
    ORDER BY n.path
  `).all(noteId, noteId) as Array<{
    source_note_id: string;
    target: string;
    source_path: string;
    source_title: string;
  }>;

  const backlinks: ResolvedLinkTarget[] = [];
  const seen = new Set<string>();
  for (const row of linkRows) {
    // One backlink per source note, even when it links here more than once.
    if (seen.has(row.source_note_id)) continue;
    seen.add(row.source_note_id);
    if (backlinks.length < limit) {
      backlinks.push({
        rawTarget: row.target,
        resolvedId: row.source_note_id,
        resolvedPath: row.source_path,
        resolvedTitle: row.source_title,
      });
    }
  }

  // Ambiguous rows are rare; resolve just those to recover the candidates.
  const ambRows = db.prepare(`
    SELECT l.source_note_id, l.target, n.path AS source_path
    FROM links l
    JOIN notes n ON n.id = l.source_note_id
    WHERE l.target_status = 'ambiguous'
      AND n.status != 'deleted'
      AND l.source_note_id != ?
  `).all(noteId) as Array<{ source_note_id: string; target: string; source_path: string }>;

  const ambiguousLinks: AmbiguousLink[] = [];
  let totalAmbiguous = 0;
  for (const row of ambRows) {
    const result = resolveLinkTarget(db, row.target, row.source_path);
    if (result.status !== "ambiguous") continue;
    if (!result.candidates.some((candidate) => candidate.id === noteId)) continue;
    totalAmbiguous++;
    if (ambiguousLinks.length < limit) {
      ambiguousLinks.push({ rawTarget: row.target, candidates: result.candidates });
    }
  }

  return { backlinks, totalBacklinks: seen.size, totalAmbiguous, ambiguousLinks };
}

export function getBacklinks(
  db: DatabaseHandle,
  noteId: string,
  options?: { limit?: number },
): ResolvedLinkTarget[] {
  return resolveBacklinks(db, noteId, options).backlinks;
}

export function getGraphContext(
  db: DatabaseHandle,
  id: string,
  options?: { limit?: number },
): NoteGraph | undefined {
  const note = db.prepare("SELECT id, path FROM notes WHERE id = ?").get(id) as
    | { id: string; path: string }
    | undefined;
  if (!note) return undefined;

  const limit = options?.limit ?? 20;

  // -----------------------------------------------------------------------
  // Resolve outlinks (source = current note)
  // -----------------------------------------------------------------------
  const linkRows = db.prepare("SELECT target FROM links WHERE source_note_id = ?").all(id) as { target: string }[];

  const outlinks: ResolvedLinkTarget[] = [];
  const brokenLinks: string[] = [];
  const ambiguousLinks: AmbiguousLink[] = [];
  let totalOutlinks = 0;
  let totalBroken = 0;
  let totalAmbiguous = 0;

  for (const { target } of linkRows) {
    const result = resolveLinkTarget(db, target, note.path);
    if (result.status === "resolved") {
      totalOutlinks++;
      if (outlinks.length < limit) {
        outlinks.push({
          rawTarget: target,
          resolvedId: result.id,
          resolvedPath: result.path,
          resolvedTitle: result.title,
        });
      }
    } else if (result.status === "ambiguous") {
      totalAmbiguous++;
      if (ambiguousLinks.length < limit) {
        ambiguousLinks.push({ rawTarget: target, candidates: result.candidates });
      }
    } else {
      totalBroken++;
      if (brokenLinks.length < limit) {
        brokenLinks.push(target);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Resolve backlinks (other notes that link to this note)
  // -----------------------------------------------------------------------
  const blResult = resolveBacklinks(db, id, { limit });

  totalAmbiguous += blResult.totalAmbiguous;
  for (const al of blResult.ambiguousLinks) {
    if (ambiguousLinks.length < limit) {
      ambiguousLinks.push(al);
    }
  }

  return {
    outlinks,
    backlinks: blResult.backlinks,
    brokenLinks,
    ambiguousLinks,
    totalOutlinks,
    totalBacklinks: blResult.totalBacklinks,
    totalBroken,
    totalAmbiguous,
  };
}

export function getGraphSummary(
  db: DatabaseHandle,
  id: string,
  options?: { backlinkLimit?: number },
): GraphSummary | undefined {
  const note = db.prepare("SELECT id, path FROM notes WHERE id = ? AND status != 'deleted'").get(id) as
    | { id: string; path: string }
    | undefined;
  if (!note) return undefined;

  const linkRows = db.prepare(`
    SELECT l.target, l.target_note_id, l.target_status, n.title AS target_title
    FROM links l
    LEFT JOIN notes n ON n.id = l.target_note_id AND n.status != 'deleted'
    WHERE l.source_note_id = ?
  `).all(id) as Array<{
    target: string;
    target_note_id: string | null;
    target_status: string;
    target_title: string | null;
  }>;

  let outlinksCount = 0;
  let brokenCount = 0;
  const outlinksPreview: { id: string; title: string }[] = [];

  for (const row of linkRows) {
    outlinksCount++;
    if (row.target_status === "resolved" && row.target_note_id && row.target_title) {
      if (outlinksPreview.length < 3) {
        outlinksPreview.push({ id: row.target_note_id, title: row.target_title });
      }
    } else if (row.target_status === "broken") {
      brokenCount++;
    } else if (row.target_status === "unresolved") {
      // Fallback if links were inserted without a following resolveAllEdges pass.
      const result = resolveLinkTarget(db, row.target, note.path);
      if (result.status === "resolved" && outlinksPreview.length < 3) {
        outlinksPreview.push({ id: result.id, title: result.title });
      } else if (result.status === "broken") {
        brokenCount++;
      }
    }
    // ambiguous links count as outlinks but don't appear in preview
  }

  const blResult = resolveBacklinks(db, id, { limit: options?.backlinkLimit ?? 25 });
  const backlinksPreview = blResult.backlinks.slice(0, 3).map((bl) => ({
    id: bl.resolvedId!,
    title: bl.resolvedTitle!,
  }));

  return {
    outlinks: outlinksCount,
    backlinks: blResult.totalBacklinks,
    broken: brokenCount,
    outlinks_preview: outlinksPreview,
    backlinks_preview: backlinksPreview,
  };
}

export function getGraph(
  db: DatabaseHandle,
  id: string,
  options: GraphOptions = {},
): GraphResult | undefined {
  const root = db.prepare("SELECT id, path, title FROM notes WHERE id = ? AND status != 'deleted'").get(id) as
    | GraphNode
    | undefined;
  if (!root) return undefined;

  const depth = options.depth ?? 1;
  const direction = options.direction ?? "both";
  const maxNodes = options.maxNodes ?? 100;

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeSet = new Set<string>();

  nodes.set(root.id, root);
  const visited = new Set<string>([root.id]);

  const queue: Array<{ id: string; currentDepth: number }> = [{ id: root.id, currentDepth: 0 }];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head++];
    if (current.currentDepth >= depth) continue;

    // Follow outlinks (source → target)
    if (direction === "out" || direction === "both") {
      const currentPath = nodes.get(current.id)?.path;
      const linkRows = db.prepare("SELECT target FROM links WHERE source_note_id = ?").all(current.id) as {
        target: string;
      }[];

      for (const { target } of linkRows) {
        if (nodes.size >= maxNodes) break;
        const result = resolveLinkTarget(db, target, currentPath);
        if (result.status !== "resolved") continue;

        const edgeKey = `${current.id}::${result.id}`;
        if (!edgeSet.has(edgeKey)) {
          edgeSet.add(edgeKey);
          edges.push({ source: current.id, target: result.id });
        }

        if (!visited.has(result.id)) {
          visited.add(result.id);
          nodes.set(result.id, { id: result.id, path: result.path, title: result.title });
          queue.push({ id: result.id, currentDepth: current.currentDepth + 1 });
        }
      }
    }

    // Follow backlinks (source → current)
    if (direction === "back" || direction === "both") {
      const backlinkNotes = getBacklinks(db, current.id);
      for (const bl of backlinkNotes) {
        if (nodes.size >= maxNodes) break;
        if (!bl.resolvedId) continue;

        const edgeKey = `${bl.resolvedId}::${current.id}`;
        if (!edgeSet.has(edgeKey)) {
          edgeSet.add(edgeKey);
          edges.push({ source: bl.resolvedId, target: current.id });
        }

        if (!visited.has(bl.resolvedId)) {
          visited.add(bl.resolvedId);
          nodes.set(bl.resolvedId, {
            id: bl.resolvedId,
            path: bl.resolvedPath!,
            title: bl.resolvedTitle!,
          });
          queue.push({ id: bl.resolvedId, currentDepth: current.currentDepth + 1 });
        }
      }
    }

    if (nodes.size >= maxNodes) break;
  }

  return { root, nodes: [...nodes.values()], edges };
}

export function getStatus(db: DatabaseHandle) {
  const total = db.prepare("SELECT count(*) AS count FROM notes WHERE status != 'deleted'").get() as { count: number };
  const deleted = db.prepare("SELECT count(*) AS count FROM notes WHERE status = 'deleted'").get() as { count: number };
  const tags = db.prepare(`
    SELECT t.tag, count(*) AS count
    FROM tags t
    JOIN notes n ON n.id = t.note_id
    WHERE n.status != 'deleted'
    GROUP BY t.tag
    ORDER BY count DESC, t.tag
    LIMIT 20
  `).all();
  const types = db.prepare("SELECT type, count(*) AS count FROM notes WHERE status != 'deleted' GROUP BY type ORDER BY count DESC, type").all();
  return { total_notes: total.count, deleted_notes: deleted.count, top_tags: tags, types };
}
