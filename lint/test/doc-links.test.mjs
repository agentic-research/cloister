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
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LINT_SCRIPT = resolve(REPO_ROOT, "lint/doc-links.mjs");

function write(dir, files) {
  for (const [relPath, body] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
}

/** A checkout holding `files`, each tracked, and `untracked`, which are not. */
function makeRepo(files, untracked = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "doc-links-lint-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  write(dir, files);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  write(dir, untracked);
  return {
    dir,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

function runLint(repoRoot) {
  return spawnSync("node", [LINT_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, LINT_DOC_LINKS_REPO_ROOT: repoRoot },
    encoding: "utf8",
  });
}

// ── Tests ────────────────────────────────────────────────────────────

test("all links resolve → exit 0", () => {
  const repo = makeRepo({
    "README.md":          "# repo\nSee [getting-started](GETTING-STARTED.md) and [docs](docs/README.md).\n",
    "GETTING-STARTED.md": "# getting started\nBack to [README](README.md).\n",
    "docs/README.md":     "# docs\nLinks to [one](one.md) and [up](../README.md).\n",
    "docs/one.md":        "# one\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /all relative links resolve/);
  } finally {
    repo.cleanup();
  }
});

test("dangling link to deleted sibling → exit 1 with broken path", () => {
  const repo = makeRepo({
    "docs/README.md": "# docs\nSee [lsp-mcp](lsp-mcp.md) for details.\n",
    // Note: lsp-mcp.md intentionally not created — the PR-#94 case.
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}\nstdout: ${r.stdout}`);
    assert.match(r.stderr, /1 broken link/);
    assert.match(r.stderr, /docs\/README\.md → lsp-mcp\.md/);
  } finally {
    repo.cleanup();
  }
});

test("http(s)://, mailto:, # anchors all skipped → exit 0", () => {
  const repo = makeRepo({
    "README.md": "# repo\n[ext](https://example.com)\n[mail](mailto:x@y.z)\n[anchor](#section)\n[proto](//cdn.example.com/x)\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  } finally {
    repo.cleanup();
  }
});

test("links inside fenced code blocks are NOT flagged", () => {
  const repo = makeRepo({
    "docs/README.md": "# docs\nExample syntax:\n\n```\n[example](does-not-exist.md)\n```\n\nAnd inline `[also](nope.md)` is skipped too.\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /all relative links resolve/);
  } finally {
    repo.cleanup();
  }
});

test("link with #fragment resolves against the path before #", () => {
  const repo = makeRepo({
    "docs/README.md":    "# docs\nSee [section](one.md#a-heading).\n",
    "docs/one.md":       "# one\n## A Heading\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  } finally {
    repo.cleanup();
  }
});

test("multiple broken links across files → all reported, exit 1", () => {
  const repo = makeRepo({
    "README.md":        "# repo\n[a](missing-a.md) and [b](docs/missing-b.md)\n",
    "docs/README.md":   "# docs\n[c](missing-c.md)\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /3 broken link/);
    assert.match(r.stderr, /missing-a\.md/);
    assert.match(r.stderr, /missing-b\.md/);
    assert.match(r.stderr, /missing-c\.md/);
  } finally {
    repo.cleanup();
  }
});

test("every tracked markdown file is read, wherever it lies", () => {
  const repo = makeRepo({
    "README.md":      "# repo\n",
    "wire/README.md": "# wire\nSee [the spec](spec.md).\n",
    "recipes/one/README.md": "# one\nBack to [the root](../../README.md).\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}\nstdout: ${r.stdout}`);
    assert.match(r.stderr, /1 broken link\(s\) across 3 markdown file/);
    assert.match(r.stderr, /wire\/README\.md → spec\.md/);
  } finally {
    repo.cleanup();
  }
});

test("a markdown file git does not track is not read", () => {
  const repo = makeRepo(
    { "README.md": "# repo\n" },
    { "docs/draft.md": "# draft\nSee [nothing](nothing.md).\n" },
  );
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /1 markdown file\(s\) checked/);
  } finally {
    repo.cleanup();
  }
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

test("relative ../ resolves correctly", () => {
  const repo = makeRepo({
    "README.md":           "# top\n",
    "docs/sub/page.md":    "# sub\nBack to [top](../../README.md).\n",
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstderr: ${r.stderr}`);
  } finally {
    repo.cleanup();
  }
});

test("absolute filesystem path is rejected on SHAPE, even when it exists locally", () => {
  // Regression: `resolvePath(base, url)` ignores the base for an absolute url,
  // so a link like `/Users/<author>/repo/docs/x.md` resolved to itself and
  // existsSync() was TRUE on the author's machine — a false pass that only
  // failed on a CI runner. An absolute path is machine-dependent and is never
  // correct in a committed doc, so reject it regardless of existence.
  const repo = makeRepo({
    "docs/here.md": "# here\n",
    // Point at a path that genuinely exists on this machine.
    "docs/page.md": `# page\n[abs](${process.cwd()}/README.md)\n`,
  });
  try {
    const r = runLint(repo.dir);
    assert.equal(r.status, 1, `expected exit 1 (absolute path), got ${r.status}`);
    assert.ok(r.stderr.includes("ABSOLUTE PATH"), `stderr should name the cause: ${r.stderr}`);
  } finally {
    repo.cleanup();
  }
});

test("an entry under changes/ is read from the root, where CHANGELOG.md will hold it", () => {
  const files = {
    "CHANGELOG.md":      "# changelog\nSee [pending](changes/README.md).\n",
    "docs/one.md":       "# one\n",
    "changes/README.md": "# pending\nFolded into [the changelog](../CHANGELOG.md).\n",
  };
  const fromRoot = makeRepo({ ...files, "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](docs/one.md).\n" });
  const fromItsDirectory = makeRepo({ ...files, "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](../docs/one.md).\n" });
  const readmeFromRoot = makeRepo({ ...files, "changes/README.md": "# pending\nFolded into [the changelog](CHANGELOG.md).\n" });
  try {
    const ok = runLint(fromRoot.dir);
    assert.equal(ok.status, 0, `expected exit 0, got ${ok.status}\nstderr: ${ok.stderr}`);
    assert.match(ok.stdout, /4 markdown file\(s\) checked/);

    const entry = runLint(fromItsDirectory.dir);
    assert.equal(entry.status, 1, `expected exit 1, got ${entry.status}\nstdout: ${entry.stdout}`);
    assert.match(entry.stderr, /1 broken link/);
    assert.match(entry.stderr, /changes\/cloister-abc123\.md → \.\.\/docs\/one\.md/);

    // The directory's README is no entry: it is read where it lies.
    const readme = runLint(readmeFromRoot.dir);
    assert.equal(readme.status, 1, `expected exit 1, got ${readme.status}\nstdout: ${readme.stdout}`);
    assert.match(readme.stderr, /changes\/README\.md → CHANGELOG\.md/);
  } finally {
    fromRoot.cleanup();
    fromItsDirectory.cleanup();
    readmeFromRoot.cleanup();
  }
});
