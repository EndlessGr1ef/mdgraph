import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import type { Database as DatabaseHandle } from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getGraph, getNote, getStatus, openDb, resolveAllEdges, searchNotes } from "./db.js";
import { exploreNotes, ServedNotesStore } from "./explore.js";
import { ensureNoteFresh, indexFile, syncVault, type SyncResult } from "./indexer.js";
import { MCP_INSTRUCTIONS } from "./instructions.js";
import { isHtmlPath } from "./html.js";
import { assertInsideVault, resolveVaultRoot, toRelativePath } from "./paths.js";
import { deriveTags, normalizeTags } from "./tags.js";
import { watchVault } from "./watcher.js";
import { VERSION } from "./version.js";

const STALE_WARNING =
  "Index is stale: the note changed on disk but could not be re-indexed; run mdgraph_sync to refresh.";

function jsonResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}

export interface UpdateNoteInput {
  id: string;
  title?: string;
  content?: string;
  type?: string;
  status?: string;
  tags?: string[];
  aliases?: string[];
  /** Canonical "kind:value" references; replaces the note's refs block. */
  refs?: string[];
}

export interface CreateNoteInput {
  path: string;
  title: string;
  content?: string;
  type?: string;
  status?: string;
  tags?: string[];
  /** Canonical "kind:value" references, written as a grouped refs block. */
  refs?: string[];
}

/** "kind:value" list to the grouped mapping the indexer accepts. */
function groupRefs(raw: string[]): Record<string, string[]> {
  const grouped: Record<string, string[]> = {};
  for (const entry of raw) {
    const split = entry.indexOf(":");
    if (split <= 0) continue;
    const kind = entry.slice(0, split).trim().toLowerCase();
    const value = entry.slice(split + 1).trim();
    if (!kind || !value) continue;
    (grouped[kind] ??= []).push(value);
  }
  return grouped;
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const nonce = Math.random().toString(16).slice(2);
  const tempPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${nonce}.tmp`);
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function updateNote(db: DatabaseHandle, vaultRoot: string, input: UpdateNoteInput) {
  const note = getNote(db, input.id);
  if (!note) {
    throw new Error(`Note not found: ${input.id}`);
  }

  // HTML pages are indexed read-only: rewriting one through matter.stringify
  // would replace the whole page (template, CSS, scripts) with Markdown.
  if (isHtmlPath(note.path)) {
    throw new Error(
      `Cannot update ${note.path}: HTML pages are indexed read-only. Edit the file directly, then run mdgraph_sync.`,
    );
  }

  const targetPath = assertInsideVault(vaultRoot, note.path);
  let raw: string;
  try {
    raw = await fs.readFile(targetPath, "utf8");
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") {
      throw new Error(`Note file not found on disk: ${note.path}`);
    }
    throw error;
  }
  const parsed = matter(raw);
  const frontmatter: Record<string, unknown> = {
    ...parsed.data,
    id: note.id,
    updated: new Date().toISOString().slice(0, 10),
  };

  if (input.title !== undefined) frontmatter.title = input.title;
  if (input.type !== undefined) frontmatter.type = input.type;
  if (input.status !== undefined) frontmatter.status = input.status;
  if (input.tags !== undefined) frontmatter.tags = normalizeTags(input.tags);
  if (input.aliases !== undefined) frontmatter.aliases = input.aliases;
  if (input.refs !== undefined) frontmatter.refs = groupRefs(input.refs);

  const markdown = matter.stringify(input.content ?? parsed.content, frontmatter);
  await writeFileAtomic(targetPath, markdown);
  await indexFile(db, vaultRoot, targetPath);
  resolveAllEdges(db);

  return { success: true, id: note.id, path: toRelativePath(vaultRoot, targetPath) };
}

/**
 * Register the `mdgraph_explore_notes` tool on a server against a per-session
 * served-store. Extracted so the registration and its input schema can be
 * tested without driving a stdio transport.
 */
export function registerExploreNotesTool(
  server: McpServer,
  db: DatabaseHandle,
  servedNotes: ServedNotesStore,
  vaultRoot: string,
): void {
  server.tool(
    "mdgraph_explore_notes",
    "Explore the vault for a question: returns the top few matching notes in full as 'answer notes' plus one-line pointers (id, title, path, tags) to related or weaker matches. Bodies are capped by an output budget; a truncated note lists the sections left out. A note already served unchanged earlier in this conversation is returned as a pointer line instead of its full body (session-level dedup). Use this for open-ended, question-oriented exploration across many notes; for a single known id prefer mdgraph_get_note.",
    {
      query: z.string().min(1),
      maxNotes: z.number().int().min(2).max(5).optional(),
    },
    async ({ query, maxNotes }) => {
      let result = exploreNotes(db, query, { maxNotes, served: servedNotes });
      let freshness = await collectFreshness(db, vaultRoot, result.answerNotes);
      if ([...freshness.values()].some((entry) => entry.reindexed)) {
        // Forget pass-1 hashes for discarded bodies so the single re-run re-sends them.
        for (const answer of result.answerNotes) {
          if (!answer.deduped) servedNotes.delete(answer.id);
        }
        result = exploreNotes(db, query, { maxNotes, served: servedNotes });
        freshness = await collectFreshness(db, vaultRoot, result.answerNotes);
      }
      const answerNotes = result.answerNotes.map((answer) =>
        freshness.get(answer.id)?.stale ? { ...answer, stale: true } : answer,
      );
      const stale = answerNotes.some((answer) => "stale" in answer);
      return jsonResult(stale ? { ...result, answerNotes, warning: STALE_WARNING } : { ...result, answerNotes });
    },
  );
}

/** Freshness of every answer note, keyed by note id. */
async function collectFreshness(
  db: DatabaseHandle,
  vaultRoot: string,
  notes: Array<{ id: string }>,
): Promise<Map<string, { fresh: boolean; reindexed: boolean; stale: boolean }>> {
  const freshness = new Map<string, { fresh: boolean; reindexed: boolean; stale: boolean }>();
  for (const note of notes) {
    freshness.set(note.id, await ensureNoteFresh(db, vaultRoot, note.id));
  }
  return freshness;
}

/** Fresh read for mdgraph_get_note: reindex first, then annotate stale results. */
export async function getNoteWithFreshness(
  db: DatabaseHandle,
  vaultRoot: string,
  id: string,
  graphLimit?: number,
) {
  const freshness = await ensureNoteFresh(db, vaultRoot, id);
  const note = getNote(db, id, { graphLimit });
  const payload = note ?? { error: `Note not found: ${id}` };
  return freshness.stale ? { ...payload, stale: true, warning: STALE_WARNING } : payload;
}

export async function createNote(
  db: DatabaseHandle,
  vaultRoot: string,
  input: CreateNoteInput,
): Promise<{ success: boolean; id: string; path: string; tags: string[]; derived_tags: string[] }> {
  if (isHtmlPath(input.path)) {
    throw new Error(`Cannot create ${input.path}: HTML pages are indexed read-only. Write the file directly, then run mdgraph_sync.`);
  }
  const targetPath = assertInsideVault(vaultRoot, input.path.endsWith(".md") ? input.path : `${input.path}.md`);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const now = new Date().toISOString().slice(0, 10);
  const relPath = toRelativePath(vaultRoot, targetPath);
  const id = input.path
    .replace(/\.md$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const explicitTags = normalizeTags(input.tags ?? []);
  const derivedTags = explicitTags.length > 0 ? [] : deriveTags(db, relPath, input.title, input.content ?? "");
  const finalTags = explicitTags.length > 0 ? explicitTags : derivedTags;
  const refs = groupRefs(input.refs ?? []);
  const markdown = matter.stringify(input.content ?? "", {
    id,
    title: input.title,
    type: input.type ?? "note",
    status: input.status ?? "active",
    tags: finalTags,
    ...(Object.keys(refs).length > 0 ? { refs } : {}),
    created: now,
    updated: now,
  });
  await fs.writeFile(targetPath, markdown, { encoding: "utf8", flag: "wx" });
  await indexFile(db, vaultRoot, targetPath);
  resolveAllEdges(db);
  return { success: true, id, path: relPath, tags: finalTags, derived_tags: derivedTags };
}

/** Build the MCP server with the documented initialize instructions. */
export function createMcpServer(): McpServer {
  return new McpServer({ name: "mdgraph", version: VERSION }, { instructions: MCP_INSTRUCTIONS });
}

export async function startMcpServer(vault?: string): Promise<void> {
  const vaultRoot = resolveVaultRoot(vault);
  const store = openDb(vaultRoot);
  const server = createMcpServer();
  // Per-session, bounded record of notes served in full (used by
  // mdgraph_explore_notes dedup). In process memory only; never persisted.
  const servedNotes = new ServedNotesStore();
  let syncInProgress: Promise<SyncResult> | undefined;
  let lastSync:
    | {
        at: string;
        result?: SyncResult;
        error?: string;
      }
    | undefined;

  async function runSync(): Promise<SyncResult> {
    if (syncInProgress) return syncInProgress;
    syncInProgress = syncVault(store.db, vaultRoot)
      .then((result) => {
        lastSync = { at: new Date().toISOString(), result };
        return result;
      })
      .catch((error) => {
        lastSync = { at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
        throw error;
      })
      .finally(() => {
        syncInProgress = undefined;
      });
    return syncInProgress;
  }

  await runSync();
  watchVault(store.db, vaultRoot);

  server.tool("mdgraph_status", "Show MDGraph index status", {}, async () => {
    return jsonResult({ vault: vaultRoot, watch_enabled: true, last_sync: lastSync, ...getStatus(store.db) });
  });

  server.tool(
    "mdgraph_search",
    "Search indexed Markdown notes with SQLite FTS5 (matches title, path/filename, body, tags, and aliases). Each result carries a compact link summary (backlink and outlink counts plus previews); pass include_graph=false to omit it. Pass ref to filter by a canonical external id such as \"pr:mkt_ifd_common#520\", \"jira:TRAR-9986\" or \"cwe:798\"; with ref alone and an empty query it lists every note about that id.",
    {
      query: z.string(),
      limit: z.number().int().min(1).max(50).default(10),
      status: z.string().optional(),
      type: z.string().optional(),
      tag: z.string().optional(),
      ref: z.string().optional(),
      include_graph: z.boolean().optional(),
    },
    async ({ query, limit, status, type, tag, ref, include_graph }) => {
      return jsonResult(
        searchNotes(store.db, query, { limit, status, type, tag, ref, includeGraph: include_graph !== false }),
      );
    },
  );

  server.tool(
    "mdgraph_get_note",
    "Get a note by id, including its Markdown body, metadata, and 1-hop graph context (outlinks, backlinks, broken links, ambiguous links). Graph arrays are bounded by graphLimit (default 20); use total* fields for real counts.",
    {
      id: z.string().min(1),
      graphLimit: z.number().int().min(1).max(100).default(20),
    },
    async ({ id, graphLimit }) => {
      return jsonResult(await getNoteWithFreshness(store.db, vaultRoot, id, graphLimit));
    },
  );

  server.tool(
    "mdgraph_get_graph",
    "Get a configurable graph of linked notes around a root note. Supports depth, direction (out/back/both), and maxNodes.",
    {
      id: z.string().min(1),
      depth: z.number().int().min(1).max(10).default(1),
      direction: z.enum(["out", "back", "both"]).default("both"),
      maxNodes: z.number().int().min(1).max(500).default(100),
    },
    async ({ id, depth, direction, maxNodes }) => {
      return jsonResult(getGraph(store.db, id, { depth, direction, maxNodes }) ?? { error: `Note not found: ${id}` });
    },
  );

  server.tool("mdgraph_sync", "Rescan the Markdown vault and update the index", {}, async () => {
    const result = await runSync();
    return jsonResult(result);
  });

  registerExploreNotesTool(server, store.db, servedNotes, vaultRoot);

  server.tool(
    "mdgraph_suggest_tags",
    "Suggest tags for a note deterministically: inline #tags in the content, the deepest folder name in the path, and existing vault tags that appear in the title, content, or path. Use this before creating or updating a note so it stays discoverable.",
    {
      path: z.string().min(1),
      title: z.string().default(""),
      content: z.string().default(""),
    },
    async (input) => {
      return jsonResult({ suggested_tags: deriveTags(store.db, input.path, input.title, input.content) });
    },
  );

  server.tool(
    "mdgraph_create_note",
    "Create a Markdown note under the vault and index it. If tags are omitted or empty, the server derives them deterministically from inline #tags, the note's folder, and the existing tag vocabulary; the final tags and derived tags are returned in the response. Pass refs as \"kind:value\" strings (kind ∈ jira|cwe|pr|branch|repo) to make the note findable by external id.",
    {
      path: z.string().min(1),
      title: z.string().min(1),
      content: z.string().default(""),
      type: z.string().default("note"),
      status: z.string().default("active"),
      tags: z.array(z.string()).default([]),
      refs: z.array(z.string()).optional(),
    },
    async (input) => {
      return jsonResult(await createNote(store.db, vaultRoot, input));
    },
  );

  server.tool(
    "mdgraph_update_note",
    "Update an existing Markdown note by id and reindex it. Tags are normalized (trimmed, lowercased, deduplicated) when provided.",
    {
      id: z.string().min(1),
      title: z.string().min(1).optional(),
      content: z.string().optional(),
      type: z.string().min(1).optional(),
      status: z.string().min(1).optional(),
      tags: z.array(z.string()).optional(),
      aliases: z.array(z.string()).optional(),
      refs: z.array(z.string()).optional(),
    },
    async (input) => {
      return jsonResult(await updateNote(store.db, vaultRoot, input));
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
