import path from "node:path";
import matter from "gray-matter";
import type { MarkdownHeading, NoteRef, ParsedNote, RefKind } from "./types.js";
import { REF_KINDS } from "./types.js";
import { extractInlineTags } from "./tags.js";

const WIKI_LINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g;
const ATX_HEADING_RE = /^(#{1,6})[ \t]+(.+?)\s*$/;

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

const REF_KIND_SET = new Set<string>(REF_KINDS);

function normJira(raw: string): string | null {
  const match = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d+)$/.exec(raw.trim());
  if (!match) return null;
  return `${match[1].toUpperCase()}-${Number(match[2])}`;
}

function normCwe(raw: string): string | null {
  const match = /^(?:cwe[-_ ]?)?0*(\d+)$/i.exec(raw.trim());
  return match ? String(Number(match[1])) : null;
}

function normRepo(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return /^[a-z0-9_.-]+$/.test(value) ? value : null;
}

/**
 * PR numbers restart at 1 in every repository, so a bare "#520" names nothing.
 * The repo comes from the value itself or from the note's single `repo` ref;
 * with several repos and no prefix the ref is dropped instead of guessed.
 */
function normPr(raw: string, repoContext: string | null): string | null {
  const text = raw.trim();
  let repo: string | null = null;
  let number: string | null = null;

  // A Bitbucket URL carries both halves: /repos/<repo>/pull-requests/<n>.
  const fromUrl = /\/repos\/([^/]+)\/pull-requests\/(\d+)/i.exec(text);
  if (fromUrl) {
    repo = normRepo(fromUrl[1]);
    number = fromUrl[2];
  } else {
    const bareUrl = /\/pull-requests\/(\d+)/i.exec(text);
    if (bareUrl) number = bareUrl[1];
  }

  if (number === null) {
    let rest = text;
    const qualified = /^([A-Za-z0-9_.-]+)\s*[#: ]\s*(.*)$/.exec(text);
    if (qualified && !/^pr$/i.test(qualified[1])) {
      repo = normRepo(qualified[1]);
      rest = qualified[2];
    }
    const match = /^(?:pr\s*[-_#\s]*)?#?\s*(\d+)$/i.exec(rest.trim());
    if (!match) return null;
    number = match[1];
  }
  repo = repo ?? repoContext;
  return repo ? `${repo}#${Number(number)}` : null;
}

function normBranch(raw: string, repoContext: string | null): string | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  // Git ref names cannot contain ":", so the first one always ends the repo.
  const split = text.indexOf(":");
  let repo: string | null = null;
  let branch = text;
  if (split > 0) {
    repo = normRepo(text.slice(0, split));
    branch = text.slice(split + 1);
  }
  if (!branch) return null;
  repo = repo ?? repoContext;
  return repo ? `${repo}:${branch}` : null;
}

/**
 * Canonicalize one declared reference. Returns null when the value cannot be
 * read confidently; the caller drops it and reports a warning.
 */
export function normalizeRef(kind: string, raw: string, repoContext: string | null = null): string | null {
  switch (kind) {
    case "jira":
      return normJira(raw);
    case "cwe":
      return normCwe(raw);
    case "pr":
      return normPr(raw, repoContext);
    case "branch":
      return normBranch(raw, repoContext);
    case "repo":
      return normRepo(raw);
    default:
      return null;
  }
}

/** Canonicalize a "kind:value" search filter; null when it is malformed. */
export function parseRefQuery(raw: string): NoteRef | null {
  const split = raw.indexOf(":");
  if (split <= 0) return null;
  const kind = raw.slice(0, split).trim().toLowerCase();
  if (!REF_KIND_SET.has(kind)) return null;
  const value = normalizeRef(kind, raw.slice(split + 1));
  return value ? { kind: kind as RefKind, value } : null;
}

/** Flatten the two accepted `refs` shapes into "kind:value" strings. */
function collectRefEntries(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(collectRefEntries);
  if (value && typeof value === "object") {
    const entries: string[] = [];
    for (const [kind, item] of Object.entries(value as Record<string, unknown>)) {
      for (const raw of collectRefEntries(item)) entries.push(`${kind}:${raw}`);
    }
    return entries;
  }
  return [];
}

function parseRefs(frontmatter: Record<string, unknown>): { refs: NoteRef[]; warnings: string[] } {
  const declared = collectRefEntries(frontmatter.refs);
  if (declared.length === 0) return { refs: [], warnings: [] };

  const warnings: string[] = [];
  const candidates: NoteRef[] = [];
  for (const entry of declared) {
    const split = entry.indexOf(":");
    if (split <= 0) {
      warnings.push(`refs: drop "${entry}" (expected "kind:value")`);
      continue;
    }
    const kind = entry.slice(0, split).trim().toLowerCase();
    if (!REF_KIND_SET.has(kind)) {
      warnings.push(`refs: drop "${entry}" (unknown kind "${kind}")`);
      continue;
    }
    candidates.push({ kind: kind as RefKind, value: entry.slice(split + 1) });
  }

  const repos = candidates
    .filter((ref) => ref.kind === "repo")
    .map((ref) => normRepo(ref.value))
    .filter((value): value is string => value !== null);
  const repoContext = repos.length === 1 ? repos[0] : null;

  const seen = new Set<string>();
  const refs: NoteRef[] = [];
  for (const ref of candidates) {
    const value = normalizeRef(ref.kind, ref.value, repoContext);
    if (!value) {
      const hint =
        (ref.kind === "pr" || ref.kind === "branch") && repos.length > 1
          ? " (several repo refs: prefix it as repo:value)"
          : "";
      warnings.push(`refs: drop ${ref.kind} "${ref.value}"${hint}`);
      continue;
    }
    const key = `${ref.kind}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ kind: ref.kind, value });
  }
  refs.sort((a, b) => REF_KINDS.indexOf(a.kind) - REF_KINDS.indexOf(b.kind) || a.value.localeCompare(b.value));
  return { refs, warnings };
}

function extractLinks(body: string): string[] {
  const links = new Set<string>();
  for (const match of body.matchAll(WIKI_LINK_RE)) {
    links.add(match[1].trim());
  }
  for (const match of body.matchAll(MARKDOWN_LINK_RE)) {
    const target = match[1].trim();
    // Notes link to HTML pages too, so both extensions form graph edges.
    if (/\.(md|html?)$/i.test(target)) {
      // Disk paths are unencoded, so "[x](my%20note.md)" must resolve to "my note.md".
      let decoded = target;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        // Malformed escape: keep the raw target so it is still attempted.
      }
      links.add(decoded);
    }
  }
  return [...links];
}

function slugifyHeading(text: string, seen: Map<string, number>): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "heading";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count + 1}`;
}

export function extractHeadings(body: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const stack: MarkdownHeading[] = [];
  const seen = new Map<string, number>();
  let position = 0;

  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const match = ATX_HEADING_RE.exec(line);
    if (match) {
      const level = match[1].length;
      const text = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (text) {
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        const heading: MarkdownHeading = {
          level,
          text,
          slug: slugifyHeading(text, seen),
          line: index + 1,
          position,
          path: [...stack.map((item) => item.text), text],
        };
        headings.push(heading);
        stack.push(heading);
      }
    }
    position += rawLine.length + 1;
  }

  return headings;
}

function fallbackId(relativePath: string): string {
  return relativePath
    .replace(/\.md$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

export function parseMarkdownNote(relativePath: string, raw: string): ParsedNote {
  const parsed = matter(raw);
  const frontmatter = parsed.data as Record<string, unknown>;
  const body = parsed.content;
  const stem = path.basename(relativePath, path.extname(relativePath));

  const id = asString(frontmatter.id, fallbackId(relativePath));
  const title = asString(frontmatter.title, stem);
  const type = asString(frontmatter.type, "note");
  const status = asString(frontmatter.status, "active");
  const tags = [...new Set([...asStringArray(frontmatter.tags), ...extractInlineTags(body)])];
  const aliases = asStringArray(frontmatter.aliases);
  const created = asString(frontmatter.created, "") || null;
  const updated = asString(frontmatter.updated, "") || null;
  const { refs, warnings: refWarnings } = parseRefs(frontmatter);

  return {
    id,
    path: relativePath,
    title,
    type,
    status,
    tags,
    aliases,
    refs,
    refWarnings,
    created,
    updated,
    frontmatter,
    body,
    headings: extractHeadings(body),
    links: extractLinks(body),
  };
}
