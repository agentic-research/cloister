// lint/test/doc-links.test.mjs
//
// Run with:  node --test lint/test/doc-links.test.mjs
//
// Contract tests for lint/doc-links.mjs — the drift gate that
// catches the PR-#94 class of bug where a doc page deletion leaves
// dangling [foo](foo.md) references in sibling pages. Tests synthesize
// a tmpdir, populate it with markdown files, track them in a git index
// (the rail reads what git tracks), and point LINT_DOC_LINKS_REPO_ROOT at it.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { repository } from "./fixtures/repository.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LINT_SCRIPT = resolve(REPO_ROOT, "lint/doc-links.mjs");

function runLint(repoRoot) {
  return spawnSync("node", [LINT_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, LINT_DOC_LINKS_REPO_ROOT: repoRoot },
    encoding: "utf8",
  });
}

// ── Tests ────────────────────────────────────────────────────────────

test("all links resolve → exit 0", (t) => {
  const repo = repository(t, {
    "README.md":          "# repo\nSee [getting-started](GETTING-STARTED.md) and [docs](docs/README.md).\n",
    "GETTING-STARTED.md": "# getting started\nBack to [README](README.md).\n",
    "docs/README.md":     "# docs\nLinks to [one](one.md) and [up](../README.md).\n",
    "docs/one.md":        "# one\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /all relative links resolve/);
});

test("dangling link to deleted sibling → exit 1 with broken path", (t) => {
  const repo = repository(t, {
    "docs/README.md": "# docs\nSee [lsp-mcp](lsp-mcp.md) for details.\n",
    // Note: lsp-mcp.md intentionally not created — the PR-#94 case.
  });
  const r = runLint(repo);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\nstdout: ${r.stdout}`);
  assert.match(r.stderr, /1 broken link/);
  assert.match(r.stderr, /docs\/README\.md → lsp-mcp\.md/);
});

test("http(s)://, mailto:, # anchors all skipped → exit 0", (t) => {
  const repo = repository(t, {
    "README.md": "# repo\n[ext](https://example.com)\n[mail](mailto:x@y.z)\n[anchor](#section)\n[proto](//cdn.example.com/x)\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
});

test("links inside fenced code blocks are NOT flagged", (t) => {
  const repo = repository(t, {
    "docs/README.md": "# docs\nExample syntax:\n\n```\n[example](does-not-exist.md)\n```\n\nAnd inline `[also](nope.md)` is skipped too.\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /all relative links resolve/);
});

test("link with #fragment resolves against the path before #", (t) => {
  const repo = repository(t, {
    "docs/README.md":    "# docs\nSee [section](one.md#a-heading).\n",
    "docs/one.md":       "# one\n## A Heading\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
});

test("multiple broken links across files → all reported, exit 1", (t) => {
  const repo = repository(t, {
    "README.md":        "# repo\n[a](missing-a.md) and [b](docs/missing-b.md)\n",
    "docs/README.md":   "# docs\n[c](missing-c.md)\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /3 broken link/);
  assert.match(r.stderr, /missing-a\.md/);
  assert.match(r.stderr, /missing-b\.md/);
  assert.match(r.stderr, /missing-c\.md/);
});

test("every tracked markdown file is read, wherever it lies", (t) => {
  const repo = repository(t, {
    "README.md":      "# repo\n",
    "wire/README.md": "# wire\nSee [the spec](spec.md).\n",
    "recipes/one/README.md": "# one\nBack to [the root](../../README.md).\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\nstdout: ${r.stdout}`);
  assert.match(r.stderr, /1 broken link\(s\) across 3 markdown file/);
  assert.match(r.stderr, /wire\/README\.md → spec\.md/);
});

test("a markdown file git does not track is not read", (t) => {
  const repo = repository(
    t,
    { "README.md": "# repo\n", "docs/draft.md": "# draft\nSee [nothing](nothing.md).\n" },
    { untracked: ["docs/draft.md"] },
  );
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /1 markdown file\(s\) checked/);
});

test("a directory that is no checkout is a toolchain error", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "doc-links-lint-"));
  try {
    const r = runLint(dir);
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /cannot list the tracked markdown files/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relative ../ resolves correctly", (t) => {
  const repo = repository(t, {
    "README.md":           "# top\n",
    "docs/sub/page.md":    "# sub\nBack to [top](../../README.md).\n",
  });
  const r = runLint(repo);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
});

test("absolute filesystem path is rejected on SHAPE, even when it exists locally", (t) => {
  // Regression: `resolvePath(base, url)` ignores the base for an absolute url,
  // so a link like `/Users/<author>/repo/docs/x.md` resolved to itself and
  // existsSync() was TRUE on the author's machine — a false pass that only
  // failed on a CI runner. An absolute path is machine-dependent and is never
  // correct in a committed doc, so reject it regardless of existence.
  const repo = repository(t, {
    "docs/here.md": "# here\n",
    // Point at a path that genuinely exists on this machine.
    "docs/page.md": `# page\n[abs](${process.cwd()}/README.md)\n`,
  });
  const r = runLint(repo);
  assert.equal(r.status, 1, `expected exit 1 (absolute path), got ${r.status}`);
  assert.ok(r.stderr.includes("ABSOLUTE PATH"), `stderr should name the cause: ${r.stderr}`);
});

test("an entry under changes/ is read from the root, where CHANGELOG.md will hold it", (t) => {
  const files = {
    "CHANGELOG.md":      "# changelog\nSee [pending](changes/README.md).\n",
    "docs/one.md":       "# one\n",
    "changes/README.md": "# pending\nFolded into [the changelog](../CHANGELOG.md).\n",
  };
  const fromRoot = repository(t, { ...files, "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](docs/one.md).\n" });
  const fromItsDirectory = repository(t, { ...files, "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](../docs/one.md).\n" });
  const readmeFromRoot = repository(t, { ...files, "changes/README.md": "# pending\nFolded into [the changelog](CHANGELOG.md).\n" });
  const ok = runLint(fromRoot);
  assert.equal(ok.status, 0, `expected exit 0, got ${ok.status}\nstderr: ${ok.stderr}`);
  assert.match(ok.stdout, /4 markdown file\(s\) checked/);

  const entry = runLint(fromItsDirectory);
  assert.equal(entry.status, 1, `expected exit 1, got ${entry.status}\nstdout: ${entry.stdout}`);
  assert.match(entry.stderr, /1 broken link/);
  assert.match(entry.stderr, /changes\/cloister-abc123\.md → \.\.\/docs\/one\.md/);

  // The directory's README is no entry: it is read where it lies.
  const readme = runLint(readmeFromRoot);
  assert.equal(readme.status, 1, `expected exit 1, got ${readme.status}\nstdout: ${readme.stdout}`);
  assert.match(readme.stderr, /changes\/README\.md → CHANGELOG\.md/);
});
