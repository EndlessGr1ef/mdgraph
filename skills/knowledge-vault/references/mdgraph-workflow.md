# MDGraph Workflow

## CLI Commands

```bash
pnpm dev --vault "<path-to-vault>" sync
pnpm dev --vault "<path-to-vault>" status
pnpm dev --vault "<path-to-vault>" search mdgraph
pnpm dev --vault "<path-to-vault>" get mdgraph
pnpm dev --vault "<path-to-vault>" watch
```

### This machine (verified)

MDGraph has no global binary. The repo is checked out at `~/Documents/GitHub/mdgraph` with a built `dist/`, so call it directly with the vault flag — no `pnpm dev` needed:

```bash
cd ~/Documents/GitHub/mdgraph
node dist/cli.js --vault ~/Documents/KnowledgeVault sync
node dist/cli.js --vault ~/Documents/KnowledgeVault get <note-id>
node dist/cli.js --vault ~/Documents/KnowledgeVault search "<query>"
```

`sync` returns `{"indexed": N, "removed": N, "errors": []}` — always read `errors`; a non-empty list means duplicate/conflicting ids that silently drop notes from search.

## Source Images

When a note derives from a chat image, copy it into a per-note asset dir next to the note (e.g. `30_knowledge/projects/images/<note-id>-<what>.jpg`) and link it relatively. Hermes cache copies under `~/.hermes/cache/images/` are pruned, so never leave them as the only reference.

## MCP Tools

Agent hosts launch MDGraph as an MCP server (OpenCode, DSH, Claude Desktop, …). Available tools:

```
mdgraph_status         — index health, tag distribution
mdgraph_search         — full-text search (query, limit, tag?, type?, status?, include_graph?)
mdgraph_get_note       — get full note body + outline + 1-hop graph
mdgraph_get_graph      — configurable graph around a root note
mdgraph_sync           — force re-index after bulk changes
mdgraph_suggest_tags   — deterministic tag suggestions for a note
mdgraph_create_note    — create Markdown and index (won't overwrite)
mdgraph_update_note    — update Markdown and reindex
mdgraph_explore_notes  — question-oriented context: full answer notes + pointers + session dedup
```

Tool choice: use `mdgraph_explore_notes` when starting from a question/topic (it returns ready-to-use context and won't repeat content already served in the session); use `mdgraph_search` for precise lookups by title/tag/id or when you need raw ranked results.

Search results carry a graph summary (backlink/outlink counts plus previews) by default. Pass `include_graph: false` when you only need the ranked list — the payload shrinks and the call costs about 0.4 ms less per result.

If a note was just created outside the agent and search results look stale, call `mdgraph_sync` once (normally unnecessary — the watcher syncs changed files within a second via precise-path scoped sync).

## .mdgraphignore

Vault root ignore file at `<vault>/.mdgraphignore`:

```gitignore
# One glob per line. Empty lines and comments are skipped.
**/_template.md
.obsidian/**
.trash/**
```

`sync` applies the latest ignore rules and marks previously indexed ignored files as deleted. `watch` and MCP server load ignore rules at startup; restart OpenCode/MCP after changing `.mdgraphignore` if watcher behavior needs to change immediately.

## Creating Notes Safely

1. Choose the correct folder from folder-rules.
2. Apply the naming rule for that folder.
3. Check whether a similar note already exists via `mdgraph_search` when possible.
4. Use stable frontmatter with a stable `id`.
5. Write Markdown first; let MDGraph index it afterward (`mdgraph_create_note` or direct file write + `mdgraph_sync`).

For date-prefixed names, use the current local date:

```
yyyymmdd_short-kebab-name.md
```

If that name already exists (same date and same slug), append `-2`, `-3`, … to the slug; the earliest note keeps the bare name. Never overwrite an existing file.

## Updating Notes Safely

- Keep the existing `id` unless the user explicitly requests an ID migration.
- Update the `updated` date.
- Preserve all existing sections unless the user asks to remove or restructure them; append new material under the most relevant existing heading.
- Avoid broad reorganizations unless requested.
- If the update comes from a coding session, append one dated bullet containing: decision/change, evidence link, and current status.

## Resolving Duplicate IDs

A duplicate `id` (the same note id indexed from two paths) is reported in `mdgraph_status` and in sync results; the file that hits the conflict is NOT indexed. Resolve duplicates before further writes:

1. After bulk moves, renames, or folder restructures, run `mdgraph_status` (or `sync`) and read the reported `errors`.
2. For each duplicate-id error, choose the canonical file: delete or rename the stale one, or migrate one file's `id` (update all wikilinks that reference it).
3. Re-run `mdgraph_sync` and confirm no duplicate-id errors remain.

Never leave a duplicate-id error unreported: the shadowed file silently disappears from search and graph results.