// lint/test/doc-links.test.mjs
//
// Run with:  node --test lint/test/doc-links.test.mjs
//
// lint/doc-links.mjs: every link a tracked Markdown file gives to something of
// this repository leads there. Each case is a repository of the test's own (the
// rail reads what git tracks), given to the script by LINT_DOC_LINKS_REPO_ROOT;
// the last ones read this one.

import { spawnSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { listRecipes, runInit } from "../../cli/commands/init.mjs";
import { REPOSITORY, docLinks } from "../doc-links.mjs";
import { scaffoldDocs } from "../doc-invocations.mjs";
import { linksAndIds } from "../lib/markdown.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import { repository } from "./fixtures/repository.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const run = (root) => spawnSync(process.execPath, [join(REPO, "lint/doc-links.mjs")], {
  env: { ...process.env, LINT_DOC_LINKS_REPO_ROOT: root },
  encoding: "utf8",
  timeout: 60_000,
});

/** Each link of a repository of `files` that leads nowhere, as [file, link, why]. */
const broken = (t, files, options) => docLinks(repository(t, files, options)).broken.map(({ file, link, why }) => [file, link, why]);

test("a link leads to a file or a directory git tracks, from the file it is in", (t) => {
  assert.deepEqual(broken(t, {
    "README.md": "# repo\nSee [getting started](GETTING-STARTED.md), [the docs](docs/), [them again](docs), [one](./docs/one.md) and [notes](..notes.md).\n",
    "GETTING-STARTED.md": "# getting started\nBack to [the page](README.md).\n",
    "..notes.md": "# notes\n",
    "docs/README.md": "# docs\nSee [one](one.md), [up](../README.md) and [the root](..).\n",
    "docs/one.md": "# one\n",
    "docs/sub/page.md": "# sub\nBack to [the page](../../README.md), by [its script](../../tools/a%20b.mjs).\n",
    "tools/a b.mjs": "export {};\n",
  }), []);
});

test("a link to a file that is gone, or that git does not track, is refused, in every Markdown file git tracks", (t) => {
  const files = {
    "README.md": "# repo\n[a](missing-a.md) and [b](docs/missing-b.md)\n",
    "wire/README.md": "# wire\nSee [the spec](spec.md) and [what a build leaves](../dist/out.js).\n",
    "dist/out.js": "built\n",
    "docs/draft.md": "# draft\nSee [nothing](nothing.md).\n",
  };
  assert.deepEqual(broken(t, files, { untracked: ["dist/out.js", "docs/draft.md"] }), [
    ["README.md", "missing-a.md", "git tracks no missing-a.md"],
    ["README.md", "docs/missing-b.md", "git tracks no docs/missing-b.md"],
    ["wire/README.md", "spec.md", "git tracks no wire/spec.md"],
    ["wire/README.md", "../dist/out.js", "git tracks no dist/out.js"],
  ]);
});

test("an absolute path, one that leads out of the repository and one that does not decode are refused by what they are", (t) => {
  // An absolute path resolves to itself, so one that exists here would pass here
  // and fail on every other machine.
  assert.deepEqual(broken(t, {
    "docs/page.md": `# page\n[here](${REPO}/README.md), [out](../../other/README.md) and [neither](a%zz.md)\n`,
  }), [
    ["docs/page.md", `${REPO}/README.md`, "an absolute path is one machine's: write it from this file"],
    ["docs/page.md", "../../other/README.md", "it leads out of the repository"],
    ["docs/page.md", "a%zz.md", "its percent escapes are none"],
  ]);
});

test("a fragment is the id GitHub gives a heading of the file it is of", (t) => {
  assert.deepEqual(broken(t, {
    "docs/README.md": [
      "---", "title: The page", "status: Accepted", "---", "", "# docs", "",
      "[own](#docs), [other](one.md#a-heading), [second](one.md#a-heading-1), [code](one.md#5-cloister-run---repo), [none](one.md#).", "",
      "[gone](one.md#a-title), [own gone](#nothing), [in an example](one.md#an-example), [cased](one.md#A-Heading), [values](#title-the-page-status-accepted).", "",
      "[no page](../tools/run.mjs#L3), [no page either](sub#notes).", "",
    ].join("\n"),
    "docs/one.md": "# one\n\n## A heading\n\n```md\n## An example\n```\n\n### A heading\n\n### 5. `cloister run --repo`\n",
    "docs/sub/notes.md": "# notes\n",
    "tools/run.mjs": "export {};\n",
  }), [
    ["docs/README.md", "one.md#a-title", "docs/one.md has no heading whose id is a-title"],
    ["docs/README.md", "#nothing", "docs/README.md has no heading whose id is nothing"],
    ["docs/README.md", "one.md#an-example", "docs/one.md has no heading whose id is an-example"],
    ["docs/README.md", "one.md#A-Heading", "docs/one.md has no heading whose id is A-Heading"],
    ["docs/README.md", "#title-the-page-status-accepted", "docs/README.md has no heading whose id is title-the-page-status-accepted"],
    ["docs/README.md", "../tools/run.mjs#L3", "a fragment is a heading's of a Markdown file, and tools/run.mjs is none"],
    ["docs/README.md", "sub#notes", "a fragment is a heading's of a Markdown file, and docs/sub is none"],
  ]);
});

/**
 * Headings of this repository, each with the id GitHub gives it, read from its
 * own rendering of the page on 2026-12-27.
 */
const IDS = [
  ["Build & test", "build--test"],
  ["b) `notme` — for `/identity/*`", "b-notme--for-identity"],
  ["Off-platform peers (CF Tunnel / WARP)", "off-platform-peers-cf-tunnel--warp"],
  ["4. In the host runtime until it leaves (ADR-0084 §5)", "4-in-the-host-runtime-until-it-leaves-adr-0084-5"],
  ["Two layers: condition *and* flow", "two-layers-condition-and-flow"],
  ["bead_create — local DO", "bead_create--local-do"],
  ["ADR-0025 — Bidi TOML ↔ capnp pipeline (Phase 1)", "adr-0025--bidi-toml--capnp-pipeline-phase-1"],
  ["5. `--locked` makes the lock authoritative", "5---locked-makes-the-lock-authoritative"],
  ["Per-step (mean, µs)", "per-step-mean-µs"],
  ["Migration shape: today's \"backends\" → bundles", "migration-shape-todays-backends--bundles"],
  ["The 80% framing as a heuristic", "the-80-framing-as-a-heuristic"],
];

test("a heading's id is the one GitHub gives it, and each later heading of one id gets a number", () => {
  for (const [heading, id] of IDS) assert.deepEqual([...linksAndIds(`## ${heading}\n`).ids], [id], heading);
  assert.deepEqual([...linksAndIds("# Use\n\n## Use\n\n### Another\n\n# Use\n").ids], ["use", "use-1", "another", "use-2"]);
  // To Markdown the last line of the frontmatter and the rule beneath it are a heading.
  assert.deepEqual([...linksAndIds("---\ntitle: Use\n---\n\n# Use\n").ids], ["use"]);
});

test("a link is what the parser says is one: an example is none, and a reference, an autolink and an image are", (t) => {
  assert.deepEqual(broken(t, {
    "README.md": [
      "# repo", "", "```md", "[example](nope-1.md)", "```", "", "Written `[so](nope-2.md)`, \\[or so\\](nope-3.md).", "",
      "| a | b |", "|---|---|", "| [cell](gone-1.md) | x |", "",
      "- a list's [item](gone-2.md)", "  > and [a quote](gone-3.md) in it", "",
      "[**strong**][ref], [a label] and ![an image](gone-5.png).", "", "[ref]: gone-4.md", "[a label]: gone-6.md \"with a title\"", "",
    ].join("\n"),
  }), [1, 2, 3, 4, 6, 5].map((n) => ["README.md", `gone-${n}.${n === 5 ? "png" : "md"}`, `git tracks no gone-${n}.${n === 5 ? "png" : "md"}`]));
});

test("another site's link is not followed, and a URL of this repository's main is held as a path is", (t) => {
  const files = {
    "README.md": "# repo\n[a site](https://example.com/README.md#x), <https://example.com>, [mail](mailto:x@y.z), [a host](//cdn.example.com/x) and [the project](https://github.com/agentic-research/cloister/releases).\n",
    "docs/one.md": `# one\n[page](${REPOSITORY}/blob/main/README.md#repo), [docs](${REPOSITORY}/tree/main/docs)\n`,
  };
  const { broken: none, count } = docLinks(repository(t, files));
  assert.deepEqual(none, []);
  assert.deepEqual(count, { files: 2, here: 2, headings: 1, elsewhere: 5 });
  assert.deepEqual(broken(t, {
    ...files,
    "docs/one.md": `# one\n[gone](${REPOSITORY}/blob/main/gone.md), [no heading](${REPOSITORY}/blob/main/README.md#gone)\n`,
  }), [
    ["docs/one.md", `${REPOSITORY}/blob/main/gone.md`, "git tracks no gone.md"],
    ["docs/one.md", `${REPOSITORY}/blob/main/README.md#gone`, "README.md has no heading whose id is gone"],
  ]);
  assert.equal(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).repository.url, `git+${REPOSITORY}.git`);
});

test("an entry under changes/ is read from the root, where CHANGELOG.md will hold it", (t) => {
  const files = {
    "CHANGELOG.md": "# changelog\nSee [pending](changes/README.md).\n",
    "docs/one.md": "# one\n",
    "changes/README.md": "# pending\nFolded into [the changelog](../CHANGELOG.md).\n",
    "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](docs/one.md).\n",
  };
  assert.deepEqual(broken(t, files), []);
  assert.deepEqual(broken(t, { ...files, "changes/cloister-abc123.md": "### 2026-12 — Title\n\n- See [one](../docs/one.md).\n" }), [
    ["changes/cloister-abc123.md", "../docs/one.md", "it leads out of the repository"],
  ]);
  // The directory's README is no entry: it is read where it lies.
  assert.deepEqual(broken(t, { ...files, "changes/README.md": "# pending\nFolded into [the changelog](CHANGELOG.md).\n" }), [
    ["changes/README.md", "CHANGELOG.md", "git tracks no changes/CHANGELOG.md"],
  ]);
});

/** A recipe `cloister init` offers, whose README is `readme`. */
const recipe = (readme) => ({
  "docs/one.md": "# one\n",
  "recipes/two/README.md": "# two\n",
  "recipes/one/README.md": readme,
  "recipes/one/cluster.toml": "",
  "recipes/one/cluster.compose.yaml": "",
  "recipes/one/gateway/gateway.json": "",
});

test("a recipe's README is read in a scaffold too: its relative links stay beneath it, and any other page is a URL", (t) => {
  assert.deepEqual(broken(t, recipe(`# one\n## Use\n[declared](cluster.toml), [rendered](./gateway/gateway.json), [below](#use), [here](.) and [a page](${REPOSITORY}/blob/main/docs/one.md#one)\n`)), []);
  const said = (path) => `\`cloister init\` copies this file into a scaffold, which does not hold ${path}: write ${REPOSITORY}/blob/main/${path}`;
  assert.deepEqual(broken(t, recipe("# one\n[a page](../../docs/one.md), [the root](../..), [another's](../two/README.md), [and of a like name](../one-more/README.md)\n")), [
    ["recipes/one/README.md", "../../docs/one.md", said("docs/one.md")],
    ["recipes/one/README.md", "../..", said(".")],
    ["recipes/one/README.md", "../two/README.md", said("recipes/two/README.md")],
    ["recipes/one/README.md", "../one-more/README.md", said("recipes/one-more/README.md")],
  ]);
});

test("a scaffold holds every file its recipe has, so a link that stays beneath the README leads there too", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "doc-links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recipes = listRecipes(join(REPO, "recipes"));
  assert.ok(recipes.length > 0);
  for (const name of recipes) {
    const out = join(dir, name);
    const written = await runInit({ recipe: name, out, name: null, port: null, force: false }, { log: () => {}, warn: () => {}, env: {} });
    const has = trackedFiles(REPO, `recipes/${name}`).map((file) => posix.relative(`recipes/${name}`, file));
    assert.deepEqual(has.filter((file) => !written.includes(join(out, file))), [], name);
    assert.ok(scaffoldDocs(REPO).includes(`recipes/${name}/README.md`), name);
  }
});

test("what the reader does not read is refused: a link, an anchor or a heading in HTML, and a heading whose id it does not know", (t) => {
  const why = "this rail reads no HTML, image or entity here: write it as Markdown's text";
  for (const [text, link] of [
    ['a\n\nSee <a href="b.md">b</a>.\n', '<a href="b.md">'],
    ['a\n\n<IMG src="b.png">\n', '<IMG src="b.png">'],
    ['a\n\n<a name="b"></a>\n', '<a name="b">'],
    ["a\n\n<h2>b</h2>\n", "<h2>b</h2>"],
    ["# a <br> b\n", "# a <br> b"],
    ["# a &mdash; b\n", "# a &mdash; b"],
    ["# **a &#8212; b**\n", "# **a &#8212; b**"],
  ]) {
    assert.deepEqual(broken(t, { "docs/a.md": text }), [["docs/a.md", link, why]], text);
  }
  // Other HTML, and an entity in a passage, are neither.
  assert.deepEqual(broken(t, { "docs/a.md": "# a & b\n\n<details><summary>More</summary>\n\nx &mdash; y\n\n</details>\n\n<!-- a note -->\n" }), []);
});

test("the script names each link that leads nowhere and ends with 1, and with 2 where git lists nothing", (t) => {
  const bad = run(repository(t, { "README.md": "# repo\n[a](gone.md) and [b](#gone)\n", "one.md": "# one\n" }));
  assert.deepEqual([bad.status, bad.stdout, bad.stderr], [1, "", [
    "lint:doc-links: 2 link(s) of 2 Markdown file(s) lead nowhere:",
    "  ✘ README.md → gone.md: git tracks no gone.md",
    "  ✘ README.md → #gone: README.md has no heading whose id is gone",
    "",
  ].join("\n")]);
  const dir = mkdtempSync(join(tmpdir(), "doc-links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const none = run(dir);
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /^lint:doc-links: cannot read the links of the tracked Markdown files of .*: Command failed: git ls-files/m);
});

test("the tree passes, and links of each kind are read in it", () => {
  const { broken: found, count } = docLinks(REPO);
  assert.deepEqual(found, []);
  for (const kind of ["here", "headings", "elsewhere"]) assert.ok(count[kind] > 0, kind);
  assert.equal(count.files, trackedFiles(REPO, "*.md").length);
  const { status, stdout, stderr } = run(REPO);
  assert.deepEqual([status, stderr], [0, ""]);
  assert.ok(stdout.startsWith(`lint:doc-links: OK — ${count.files} Markdown file(s): ${count.here} link(s) to this repository's files, `), stdout);
});
