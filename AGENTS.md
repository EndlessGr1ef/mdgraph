# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project principles

- Markdown files are the source of truth.
- SQLite is a disposable, rebuildable index/cache.
- Prefer simple, direct code over speculative abstractions.
- Keep changes tightly scoped to the requested behavior.
- Code and comments should be in English.

## Validation

Run these before committing code changes:

```bash
pnpm test
pnpm check
pnpm build
```

## Architecture map

- `src/cli.ts` wires CLI commands to the core modules.
- `src/db.ts` owns SQLite schema, schema version checks, upserts, search, and status queries. Link resolution runs through `resolveLinkTarget` (id, path, stem, title, alias). `resolveAllEdges` writes the resolved outcome onto each `links` row so both backlink and outlink queries are an index seek on `target_note_id`; it runs once per write batch, never per query. Only ambiguous links still get resolved at read time, and `targetCouldMatchNote` first narrows those to targets that could name the requested note — without that guard every graph call re-resolves the whole vault's ambiguous links.
- `src/indexer.ts` scans Markdown files, indexes/removes individual files, and reconciles precise changed-path sets (`syncChangedFiles`), skipping unchanged files via (size, mtime) pre-filter with content-hash confirmation. Both sync paths end with `resolveAllEdges` so a whole batch converges in one edge pass; the pass is skipped when the connection is already closed during teardown.
- `src/parser.ts` parses frontmatter, body text, tags, aliases, dates, links, and canonical note refs (`refs:` → `note_refs`, see below).
- `note_refs` holds external identifiers (`jira|cwe|pr|branch|repo`) as canonical `kind`/`value` pairs so "which note is about PR X" is an `idx_refs_kind_value` seek, not a full-text scan. Values are canonicalized on write (`#520` → `repo#520`); a bare PR or branch with no single `repo` ref in the same note is dropped with a warning rather than guessed.
- `src/html.ts` parses HTML pages (read-only `page` notes): `<title>`/first `<h1>` for the title, `<h1>`-`<h6>` for the outline, vault-local `<a href>` for links, and visible text only for the body (script/style/svg/nav/footer and `mermaid` diagram sources are dropped). `indexer.parseVaultFile` dispatches on extension.
- `src/watcher.ts` batches vault change events with an adaptive debounce window and flushes precise paths to scoped sync; directory events and overflows fall back to a full sync.
- `src/explore.ts` builds question-oriented exploration results with session-level dedup and pointer output.
- `src/mcp.ts` exposes MCP tools for search, read, graph, sync, suggest_tags, create, update, and explore.
- `src/paths.ts` centralizes vault-relative path handling and path escape checks.

## Data safety rules

- Do not treat SQLite rows as authoritative user data.
- For note creation and updates, write Markdown first and refresh the index second.
- Never allow writes outside the vault root.
- Do not overwrite existing Markdown files unless the operation is explicitly an update of that note.
- If a schema is incompatible, rebuilding the SQLite index is acceptable because Markdown can recreate it.
- `links.target_note_id` / `target_status` are derived data. Never read them as authoritative: they are only correct after the batch's `resolveAllEdges` pass.

## Testing expectations

When changing indexing, DB, MCP write behavior, or watcher behavior, add or update tests in `src/__tests__/`.

Important behaviors already covered:

- Frontmatter `id` changes clean up stale index rows.
- Duplicate note IDs are reported instead of silently overwritten.
- Deleted notes do not pollute search or top-tag statistics.
- Bad Markdown/frontmatter does not block the whole vault sync.
- MCP create refuses overwrites.
- MCP update rewrites Markdown and refreshes the index.
- HTML pages are indexed and searchable, their outline and links feed the graph, and `create_note`/`update_note` refuse them (a page is never rewritten as Markdown).
- Watch mode works even when the current working directory is outside the vault.
- Compatible pre-version DBs are stamped; incompatible DBs are rebuilt.
- Notes are searchable by filename even when a frontmatter title is set (path is indexed in FTS).
- Short CJK queries (1–2 chars) fall back to LIKE substring search, and full-width query characters are normalized.
- Inline `#tags` in the body are merged into indexed tags (code blocks ignored); note creation derives tags deterministically when none are provided.
- Watch mode batches events and syncs only the changed paths; directory events and >500 pending paths fall back to a full sync.
- Unchanged files are not re-parsed (stat pre-filter + content-hash confirmation); orphan rows for deleted paths are removed in scoped sync.
- Scoped sync rejects paths outside the vault root and paths matched by ignore rules.
- An unmet full-scan demand survives an in-flight flush (scheduling decisions are pure functions under test).
- `mdgraph_explore_notes` pointerizes only byte-identical already-served notes, re-serves edited ones, and its session store is bounded.
- Backlinks are recorded by resolved id, not by raw link text.
- Changing a note's frontmatter `id` breaks links that addressed the old id, and deleting a note turns its incoming links into broken links.
- A bare stem resolves at any depth without a table scan (the basename expression index is used).
- Search returns a graph summary by default and omits it for `includeGraph: false`.
- An ambiguous link is attributed to every candidate it names and to no unrelated note, including when the stem only matches case-insensitively (`troubleshooting` → `TROUBLESHOOTING.md`).
- Outlinks are read from the resolved edge table and match a fresh resolution; an edge whose target note is gone is reported as broken rather than surfaced.
- A `refs` filter is an exact `(kind, value)` match; with an empty query it lists every note about that id. A malformed or unknown kind is an error, never a silent empty result.
- Refs are replaced on reindex, not accumulated, so removing a ref from frontmatter removes it from search.

## Git hygiene

- Commit messages should use Conventional Commits.
- Do not commit `.mdgraph/*.db`, WAL/SHM files, generated `dist/`, or files under `html/`.
- Do not include AI signatures in commits.
- To persist conversation summaries, prefer calling mdgraph MCP to write to the corresponding Markdown node.
