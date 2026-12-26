#!/usr/bin/env node
// lint/doc-links.mjs
//
// Drift gate for markdown cross-references — asserts every relative
// link to a `.md` (or other repo path) in the markdown surface
// resolves to an existing file. Motivated by the 2026-06-24 PR #94
// fallout where `docs/tenants/README.md` carried a `[lsp-mcp](lsp-mcp.md)`
// row that pointed at a file deleted in the same PR; nothing caught
// it until the next inner-loop sweep. The same class of bug killed
// the ley-line-mcp tenant doc references later that day.
//
// ── Scope ────────────────────────────────────────────────────────────────
//
//   - Reads every tracked markdown file (lib/tracked-files.mjs), which is
//     what a reader of the repository can open: the docs, each directory's
//     README, the recipes and the specs alike.
//   - Extracts `[label](url)` links. Skips code-block content (``` fenced +
//     `` inline) so doc snippets showing example markdown don't false-flag.
//   - Resolves each relative URL against `path.dirname(file)`. An entry
//     under `changes/`, which CHANGELOG.md does not hold yet
//     (lint/changelog-fragments.mjs), is resolved against the repository's
//     root: it is written as CHANGELOG.md will hold it, and that is where its
//     links are followed from once it is folded in.
//   - Out of scope: http(s)://, mailto:, URIs with the protocol-relative
//     `//` form, and a fragment (`#section`, alone or after a path). GitHub
//     gives a heading its id from the heading as it renders it, so checking
//     one means reading the headings with a Markdown parser and writing each
//     id as GitHub does, which this rail does not.
//
// ── Run ──────────────────────────────────────────────────────────────────
//
//   node lint/doc-links.mjs
//
// Exit 0 = no broken links / Exit 1 = drift / Exit 2 = toolchain error.

import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, resolve as resolvePath, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { CHANGES_DIR, CHANGES_README } from "./changelog-fragments.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.LINT_DOC_LINKS_REPO_ROOT ?? resolvePath(HERE, "..");

// Strip fenced (```…```) and inline (`…`) code blocks. Doc snippets
// showing example markdown like `[ADR-0028](adr/0028-…)` (with ellipsis
// placeholder) shouldn't fail the lint just because they look like a
// link to the regex.
function stripCode(body) {
  // fenced first (so we don't strip inline ` inside fenced)
  let out = body.replace(/```[\s\S]*?```/g, "");
  out = out.replace(/`[^`\n]*`/g, "");
  return out;
}

const LINK_RE = /\[(?:[^\]]*)\]\(([^) ]+)\)/g;

function checkFile(absPath, root, base = dirname(absPath)) {
  const body = stripCode(readFileSync(absPath, "utf-8"));
  const broken = [];
  let m;
  while ((m = LINK_RE.exec(body)) !== null) {
    let url = m[1];
    if (url.startsWith("http://") || url.startsWith("https://")) continue;
    if (url.startsWith("mailto:") || url.startsWith("//"))      continue;
    if (url.startsWith("#"))                                     continue;
    if (url.includes("#")) url = url.split("#")[0];
    if (!url) continue;
    // An absolute filesystem path is NEVER correct in a committed doc — it is
    // machine-dependent. Worse, it produces a FALSE PASS: `resolvePath` ignores
    // the base for an absolute url, so a link like
    // `/Users/<someone>/repo/docs/adr/0007-…md` resolves to itself and
    // `existsSync` is true on the author's machine while failing in CI. That is
    // exactly how a broken link shipped in agent-process-v1.review-changes.md
    // and only surfaced on a CI runner. Reject on shape, not on existence.
    if (url.startsWith("/")) {
      broken.push({
        file: relative(root, absPath),
        url,
        resolved: "ABSOLUTE PATH — machine-dependent; use a repo-relative link",
      });
      continue;
    }
    const resolved = resolvePath(base, url);
    if (!existsSync(resolved)) {
      broken.push({ file: relative(root, absPath), url, resolved: relative(root, resolved) });
    }
  }
  return broken;
}

function main() {
  if (!existsSync(REPO_ROOT) || !statSync(REPO_ROOT).isDirectory()) {
    console.error(`lint-doc-links: REPO_ROOT does not exist or is not a dir: ${REPO_ROOT}`);
    process.exit(2);
  }

  let targets;
  try {
    targets = trackedFiles(REPO_ROOT, "*.md");
  } catch (err) {
    console.error(`lint-doc-links: cannot list the tracked markdown files of ${REPO_ROOT}: ${err.message}`);
    process.exit(2);
  }

  const broken = [];
  for (const file of targets) {
    const absPath = join(REPO_ROOT, file);
    // An entry is read where it will lie; the directory's README, where it lies.
    const entry = file.startsWith(`${CHANGES_DIR}/`) && file !== CHANGES_README;
    broken.push(...checkFile(absPath, REPO_ROOT, entry ? REPO_ROOT : dirname(absPath)));
  }

  if (broken.length > 0) {
    console.error(`lint-doc-links: ${broken.length} broken link(s) across ${targets.length} markdown file(s):`);
    for (const b of broken) {
      console.error(`  ✘ ${b.file} → ${b.url}`);
      console.error(`      resolved: ${b.resolved}`);
    }
    process.exit(1);
  }

  console.log(`lint-doc-links: ok — ${targets.length} markdown file(s) checked, all relative links resolve.`);
}

main();
