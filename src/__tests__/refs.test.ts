import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, searchNotes, getNote, getStatus } from "../db.js";
import { parseMarkdownNote, parseRefQuery } from "../parser.js";
import { syncVault } from "../indexer.js";

function parseNote(frontmatter: string[], body = "Body content.") {
  return parseMarkdownNote("notes/sample.md", ["---", ...frontmatter, "---", body].join("\n"));
}

function createTempVault() {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mdgraph-refs-")));
  const vaultDir = path.join(tmpDir, "vault");
  fs.mkdirSync(vaultDir, { recursive: true });
  const store = openDb(vaultDir);
  return {
    vaultDir,
    store,
    write(name: string, lines: string[]) {
      fs.writeFileSync(path.join(vaultDir, name), lines.join("\n"), "utf-8");
    },
    close() {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("note refs", () => {
  it("canonicalizes every ref kind", () => {
    const note = parseNote([
      "id: cwe-798",
      "refs:",
      "  jira: [trar-9986, TRAR-10062]",
      '  cwe: ["CWE-0798", 798]',
      "  repo: [MKT_IFD_Common]",
      '  pr: ["mkt_ifd_common#0520"]',
      '  branch: ["mkt_ifd_common:feature/TRAR-10062-x"]',
    ]);

    expect(note.refs).toEqual([
      { kind: "jira", value: "TRAR-10062" },
      { kind: "jira", value: "TRAR-9986" },
      { kind: "cwe", value: "798" },
      { kind: "pr", value: "mkt_ifd_common#520" },
      { kind: "branch", value: "mkt_ifd_common:feature/TRAR-10062-x" },
      { kind: "repo", value: "mkt_ifd_common" },
    ]);
    expect(note.refWarnings).toEqual([]);
  });

  it("qualifies a bare pr or branch when the note names exactly one repo", () => {
    const note = parseNote([
      "refs:",
      "  repo: [mkt_ifd_common]",
      '  pr: ["#520", "PR-521", "mkt_ifd_common 522"]',
      '  branch: ["feature/TRAR-10062-x"]',
    ]);

    expect(note.refs.filter((ref) => ref.kind === "pr").map((ref) => ref.value)).toEqual([
      "mkt_ifd_common#520",
      "mkt_ifd_common#521",
      "mkt_ifd_common#522",
    ]);
    expect(note.refs.find((ref) => ref.kind === "branch")?.value).toBe("mkt_ifd_common:feature/TRAR-10062-x");
    expect(note.refWarnings).toEqual([]);
  });

  it("drops a bare pr when several repos are named instead of guessing", () => {
    const note = parseNote(["refs:", "  repo: [mkt_ifd_common, mkt_ifd_ui]", '  pr: ["#520"]']);

    expect(note.refs.map((ref) => ref.kind)).toEqual(["repo", "repo"]);
    expect(note.refWarnings).toHaveLength(1);
    expect(note.refWarnings[0]).toContain("several repo refs");
  });

  it("accepts the flat array form and survives through gray-matter", () => {
    const note = parseNote(['refs: ["jira:TRAR-9986", "cwe:798"]']);

    expect(note.refs).toEqual([
      { kind: "jira", value: "TRAR-9986" },
      { kind: "cwe", value: "798" },
    ]);
  });

  it("reads a PR number out of a Bitbucket URL", () => {
    const note = parseNote([
      "refs:",
      "  repo: [mkt_ifd_common]",
      '  pr: ["https://git.rakuten-it.com/projects/ADMKTIFD/repos/mkt_ifd_common/pull-requests/520/overview"]',
    ]);

    expect(note.refs.find((ref) => ref.kind === "pr")?.value).toBe("mkt_ifd_common#520");
  });

  it("warns on unknown kinds and malformed entries", () => {
    const note = parseNote(['refs: ["commit:2f9c1ab", "notakind"]']);

    expect(note.refs).toEqual([]);
    expect(note.refWarnings).toHaveLength(2);
  });

  it("canonicalizes search filters and rejects malformed ones", () => {
    expect(parseRefQuery("pr:#520")).toBeNull(); // no repo context: ambiguous by design
    expect(parseRefQuery("pr:mkt_ifd_common#520")).toEqual({ kind: "pr", value: "mkt_ifd_common#520" });
    expect(parseRefQuery("cwe:CWE-798")).toEqual({ kind: "cwe", value: "798" });
    expect(parseRefQuery("commit:2f9c1ab")).toBeNull();
    expect(parseRefQuery("no-separator")).toBeNull();
  });

  it("indexes refs and finds notes by them", async () => {
    const vault = createTempVault();
    try {
      vault.write("cwe-798.md", [
        "---",
        "id: cwe-798",
        "title: CWE-798 Hard-coded Credentials",
        "type: knowledge",
        "tags: [security, cwe]",
        "refs:",
        "  jira: [TRAR-9986]",
        "  cwe: [798]",
        "  repo: [mkt_ifd_common]",
        '  pr: ["mkt_ifd_common#520"]',
        "---",
        "JWT secrets were hard-coded in application.properties.",
      ]);
      await syncVault(vault.store.db, vault.vaultDir);

      const byRef = searchNotes(vault.store.db, "", { ref: "pr:mkt_ifd_common#520" });
      expect(byRef.map((row) => row.id)).toEqual(["cwe-798"]);
      expect(byRef[0].refs).toEqual([
        "cwe:798",
        "jira:TRAR-9986",
        "pr:mkt_ifd_common#520",
        "repo:mkt_ifd_common",
      ]);

      const combined = searchNotes(vault.store.db, "jwt", { ref: "cwe:798" });
      expect(combined.map((row) => row.id)).toEqual(["cwe-798"]);

      expect(searchNotes(vault.store.db, "jwt", { ref: "cwe:295" })).toEqual([]);
      expect(getNote(vault.store.db, "cwe-798")?.refs).toContain("cwe:798");
      expect(getStatus(vault.store.db).ref_kinds).toEqual(
        expect.arrayContaining([{ kind: "cwe", count: 1 }]),
      );
    } finally {
      vault.close();
    }
  });

  it("replaces refs on reindex instead of accumulating them", async () => {
    const vault = createTempVault();
    try {
      const lines = (cwe: number) => [
        "---",
        "id: note-a",
        "title: Note A",
        "refs:",
        `  cwe: [${cwe}]`,
        "---",
        "Body.",
      ];
      vault.write("note-a.md", lines(798));
      await syncVault(vault.store.db, vault.vaultDir);

      vault.write("note-a.md", lines(295));
      await syncVault(vault.store.db, vault.vaultDir);

      expect(searchNotes(vault.store.db, "", { ref: "cwe:798" })).toEqual([]);
      expect(searchNotes(vault.store.db, "", { ref: "cwe:295" }).map((row) => row.id)).toEqual(["note-a"]);
    } finally {
      vault.close();
    }
  });

  it("rejects a malformed ref filter loudly", () => {
    const vault = createTempVault();
    try {
      expect(() => searchNotes(vault.store.db, "", { ref: "commit:2f9c1ab" })).toThrow(/Invalid ref filter/);
    } finally {
      vault.close();
    }
  });
});
