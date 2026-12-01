# MDGraph

Local-first Markdown knowledge graph for AI agents.

MDGraph treats Markdown files as the source of truth and keeps a disposable SQLite/FTS5 index under `.mdgraph/` for fast search, metadata lookup, graph extraction, watch mode, and MCP access.

## Features

- Index Markdown, MDX and HTML files from a vault directory
- Parse frontmatter, tags, aliases, dates, and wiki/Markdown links
- Search notes with SQLite FTS5 trigram search (matches title, path/filename, body, tags, and aliases)
- Extract Markdown heading outlines (or HTML `<h1>`-`<h6>`) and include them in read/search results
- Index HTML pages read-only: the search body excludes script/style/svg/nav/footer and JS-rendered diagram sources
- Watch vault changes and keep the index fresh (batched events, adaptive debounce, precise-path scoped sync)
- Skip re-parsing unchanged files via (size, mtime) pre-filter with content-hash confirmation
- Ignore templates and user-configured paths with `.mdgraphignore`
- Expose notes through an MCP server for AI agents
- Explore notes question-first: full answer notes, pointer lists for related material, session-level dedup
- Create and update notes while preserving Markdown as the truth source
- Rebuild incompatible SQLite indexes automatically from Markdown

## Install

```bash
pnpm install
pnpm build
```

Node.js `>=20` is required.

### Wire it into an MCP client

MDGraph is a stdio MCP server. Point the client at the built CLI and name the vault:

```json
{
  "mcpServers": {
    "mdgraph": {
      "command": "node",
      "args": [
        "/absolute/path/to/mdgraph/dist/cli.js",
        "--vault",
        "/absolute/path/to/your-vault",
        "mcp"
      ]
    }
  }
}
```

`--vault` is required here because the client does not start the server inside the vault. On startup the server runs one full sync, then watches the vault, so the first call already sees current content.

Restart the client after upgrading MDGraph or changing `.mdgraphignore`; both are loaded at startup.

## CLI

Run from a Markdown vault, or pass `--vault <path>`.

```bash
pnpm dev -- init
pnpm dev -- sync
pnpm dev -- status
pnpm dev -- search "query" --limit 10 --tag project
pnpm dev -- search "query" --no-graph        # skip the per-result graph summary
pnpm dev -- get <note-id>
pnpm dev -- watch
pnpm dev -- mcp
```

After building, the CLI entry is `dist/cli.js` and the binary name is `mdgraph`.

## MCP tools

The MCP server exposes:

- `mdgraph_status`
- `mdgraph_search`
- `mdgraph_get_note`
- `mdgraph_get_graph`
- `mdgraph_sync`
- `mdgraph_suggest_tags`
- `mdgraph_create_note`
- `mdgraph_update_note`
- `mdgraph_explore_notes`

`mdgraph_search` returns metadata, a highlighted snippet, the note `outline` extracted from Markdown headings, and a compact graph summary with link counts and previews. The summary is on by default; pass `include_graph: false` to skip it (cheaper, smaller payload).

Search parameters:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `query` | required | FTS5 query. Queries with a 1-2 character Han run fall back to LIKE substring search. |
| `limit` | `10` | Max results, 1-50. |
| `status` | active notes only | Filter by `notes.status`. |
| `type` | — | Filter by `notes.type`. |
| `tag` | — | Filter by an indexed tag. |
| `include_graph` | `true` | Add a per-result graph summary. | `mdgraph_get_note` returns the full cached body, the same `outline`, and bounded 1-hop graph context: outlinks, backlinks, broken links, ambiguous links, and total counts.

`mdgraph_get_graph` returns a configurable linked-note graph around a root note. It supports `depth`, `direction` (`out`, `back`, or `both`), and `maxNodes`.

`mdgraph_create_note` refuses to overwrite existing files. `mdgraph_update_note` updates the Markdown file first, then refreshes the SQLite index.

`mdgraph_explore_notes` builds question-oriented context: the top `maxNotes` (default 3, clamped 2-5) matches are served in full, the next 10 as one-line pointers, and weak matches get a low-confidence footnote. Within a session, notes already served byte-identical are replaced by pointers (edited notes are re-served in full); the dedup store is bounded, in-memory only, and never persisted.

## HTML pages

HTML files (`.html`, `.htm`) are indexed as **read-only** pages with `type: "page"`:

- `title` comes from `<title>`, falling back to the first `<h1>`, then the filename.
- The search body is visible text only: `<script>`, `<style>`, `<svg>`, `<nav>`, `<footer>` and elements classed `mermaid` are dropped, so diagram DSL and CSS never pollute FTS.
- `outline` is built from `<h1>`-`<h6>`; each heading's slug reuses its `id` attribute when present.
- Only vault-local `<a href>` targets become graph edges (absolute URLs, `mailto:`, `//` and bare `#fragment` are skipped).
- `mdgraph_create_note` and `mdgraph_update_note` refuse HTML paths. Rewriting a page through `matter.stringify` would replace the whole document with Markdown; edit the file directly and run `mdgraph_sync` instead.

## Data model

Markdown is authoritative. SQLite is a cache.

- Markdown files live in the vault.
- The local index lives in `.mdgraph/mdgraph.db`.
- If the SQLite schema is incompatible, MDGraph can discard and rebuild the index from Markdown.
- Do not put irreplaceable user data only in SQLite unless a real migration path exists.

Current schema version: **4**.

Tables: `files`, `notes`, `tags`, `aliases`, `links`, `notes_fts` (FTS5, trigram tokenizer).

`links` stores one row per extracted link:

| Column | Meaning |
| --- | --- |
| `source_note_id` | Note that contains the link. |
| `target` | Raw link text exactly as written (`[[x]]`, `../a.md`, `note-id`). |
| `target_note_id` | Resolved note id, or `NULL` when broken or ambiguous. |
| `target_status` | `resolved`, `ambiguous`, or `broken`. |

`target_note_id` and `target_status` are derived. `resolveAllEdges` rewrites them once per write batch, which is what makes a backlink an index seek rather than a scan. Never treat them as authoritative between a write and the batch's edge pass.

Link resolution order is id, path, stem (`x.md`/`x.html`/`x.htm` at any depth), title, then alias. Multiple matches are reported as `ambiguous` rather than guessed.

Two indexes carry the read path: `idx_links_target_note` on `links(target_note_id)` for backlinks, and `idx_notes_basename` on a `notes.path` basename expression so stem lookups seek instead of scanning with `LIKE '%/x'`.

## Frontmatter example

```markdown
---
id: project_alpha
title: Project Alpha
type: project
status: active
tags: [work, research]
aliases: [Alpha]
created: 2026-05-31
updated: 2026-05-31
---

Body text with a [[Wiki Link]] and [Markdown link](other.md).
```

If `id` is missing, MDGraph derives one from the relative file path.

## Ignore rules

MDGraph ignores these paths by default:

- `**/.git/**`
- `**/.mdgraph/**`
- `**/node_modules/**`
- `**/dist/**`
- `**/_template.md`

Add custom vault-local ignore rules in `.mdgraphignore`:

```gitignore
# One glob per line. Empty lines and comments are skipped.
drafts/**
private/**
*.generated.md
```

`sync` applies the latest `.mdgraphignore` rules and marks previously indexed ignored files as deleted. `watch` and the MCP server load ignore rules when they start; restart the watcher/MCP server after changing `.mdgraphignore`.

## Development

```bash
pnpm test
pnpm check
pnpm build
```

Core source files:

- `src/cli.ts` — CLI commands
- `src/db.ts` — SQLite schema, version checks, queries, link resolution (`resolveLinkTarget`), and the batch edge pass (`resolveAllEdges`)
- `src/indexer.ts` — vault scan, per-file indexing, scoped sync with unchanged-file skipping; ends each sync batch with `resolveAllEdges`
- `src/ignore.ts` — built-in and `.mdgraphignore` rules
- `src/parser.ts` — Markdown/frontmatter/link parsing
- `src/html.ts` — HTML page parsing (title, headings, links, visible body)
- `src/watcher.ts` — chokidar integration with batched, adaptive-debounce syncing
- `src/explore.ts` — question-oriented exploration with session dedup
- `src/mcp.ts` — MCP tools
- `src/__tests__/` — vitest suites (core, sync-scoped, sync-hardening, explore, html)

## Git ignore notes

The generated SQLite index and local report output are ignored:

- `.mdgraph/`
- `html/`
