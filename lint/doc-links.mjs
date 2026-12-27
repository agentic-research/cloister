#!/usr/bin/env node
// lint/doc-links.mjs
//
// Every link a tracked Markdown file gives to something of this repository
// leads there. A page that is removed, renamed or given another heading leaves
// each link to it behind, and nothing else reads them.
//
// A link is what the parser says one is (`linksAndIds`, lint/lib/markdown.mjs):
// an inline link, one through a reference, an autolink or an image. An example
// in a code block or a code span is none.
//
//   - A relative link names a file git tracks, or a directory of one. What is
//     only on the machine that runs this is not there for a reader.
//   - A `#fragment` is the id GitHub gives a heading of the Markdown file it is
//     of. No other file's fragment is read, so one is refused.
//   - A URL of this repository's main (REPOSITORY) is held as a relative link
//     is. Another site's is not followed.
//   - What the reader does not read is refused: a link, an anchor or a heading
//     written as a tag of HTML, and a heading whose id it does not know.
//   - An entry under `changes/`, which CHANGELOG.md does not hold yet
//     (lint/changelog-fragments.mjs), is read from the repository's root: it is
//     written as CHANGELOG.md will hold it, and that is where its links are
//     followed from once it is folded in.
//   - A document `cloister init` copies into a scaffold (`scaffoldDocs`,
//     lint/doc-invocations.mjs) is read there too. A scaffold holds every file
//     of its recipe and nothing else of this repository, so such a document's
//     relative links stay in its own directory, and it names any other file by
//     its URL on main.
//
// ── Run ──────────────────────────────────────────────────────────────
//
//   node lint/doc-links.mjs
//
// Exit 0 = every link leads somewhere / 1 = one does not / 2 = toolchain error.

import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { CHANGES_DIR, CHANGES_README } from "./changelog-fragments.mjs";
import { scaffoldDocs } from "./doc-invocations.mjs";
import { linksAndIds } from "./lib/markdown.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const ROOT = process.env.LINT_DOC_LINKS_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** This repository on GitHub, as package.json names it. */
export const REPOSITORY = "https://github.com/agentic-research/cloister";

/** Where a page of the repository's main is, a file's and a directory's. */
const ON_MAIN = [`${REPOSITORY}/blob/main/`, `${REPOSITORY}/tree/main/`];

/** `text` with its percent escapes read, or null where they are none. */
function unescaped(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/**
 * The file or directory of the repository that `href` names, relative to its
 * root, and the fragment after it: `path` is null for what is another site's.
 * A relative one is read from `from`, the directory of the file it is in.
 */
function targetOf(href, file, from) {
  const [before, ...after] = href.split("#");
  const fragment = after.join("#");
  const own = ON_MAIN.find((base) => before.startsWith(base));
  if (own !== undefined) return { path: before.slice(own.length), fragment };
  if (URL.canParse(href) || href.startsWith("//")) return { path: null, fragment };
  if (before === "") return { path: file, fragment };
  return { path: before.startsWith("/") ? before : posix.join(from, before), fragment };
}

/**
 * Each link of the tracked Markdown files at `root` that leads nowhere, or is
 * not read, as `{ file, link, why }`, and how many of each kind were read.
 */
export function docLinks(root = ROOT) {
  const tracked = trackedFiles(root);
  const documents = tracked.filter((file) => file.endsWith(".md"));
  const files = new Set(tracked);
  const directories = new Set(["."]);
  for (const file of tracked) for (let dir = posix.dirname(file); !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir);
  const read = new Map();
  for (const file of documents) read.set(file, linksAndIds(readFileSync(resolve(root, file), "utf8")));
  const inScaffold = new Set(scaffoldDocs(root));

  const count = { files: documents.length, here: 0, headings: 0, elsewhere: 0 };
  const broken = [];
  for (const file of documents) {
    const entry = file.startsWith(`${CHANGES_DIR}/`) && file !== CHANGES_README;
    const from = entry ? "." : posix.dirname(file);
    const problem = (href) => {
      const { path: written, fragment } = targetOf(href, file, from);
      if (written === null) {
        count.elsewhere += 1;
        return null;
      }
      count.here += 1;
      // It resolves to itself, so it would lead somewhere on the machine that wrote it.
      if (written.startsWith("/")) return "an absolute path is one machine's: write it from this file";
      const decoded = unescaped(written);
      if (decoded === null) return "its percent escapes are none";
      const path = posix.join(decoded, ".");
      if (`${path}/`.startsWith("../")) return "it leads out of the repository";
      if (inScaffold.has(file) && !ON_MAIN.some((base) => href.startsWith(base)) && !`${path}/`.startsWith(`${from}/`)) {
        return `\`cloister init\` copies this file into a scaffold, which does not hold ${path}: write ${ON_MAIN[0]}${path}`;
      }
      if (!files.has(path) && !directories.has(path)) return `git tracks no ${path}`;
      if (fragment === "") return null;
      count.headings += 1;
      const target = read.get(path);
      if (target === undefined) return `a fragment is a heading's of a Markdown file, and ${path} is none`;
      return target.ids.has(unescaped(fragment)) ? null : `${path} has no heading whose id is ${fragment}`;
    };
    const { links, unread } = read.get(file);
    for (const link of links) {
      const why = problem(link);
      if (why !== null) broken.push({ file, link, why });
    }
    for (const link of unread) broken.push({ file, link, why: "this rail reads no HTML, image or entity here: write it as Markdown's text" });
  }
  return { broken, count };
}

function main() {
  let answer;
  try {
    answer = docLinks(ROOT);
  } catch (error) {
    console.error(`lint:doc-links: cannot read the links of the tracked Markdown files of ${ROOT}: ${error.message}`);
    process.exit(2);
  }
  const { broken, count } = answer;
  if (broken.length > 0) {
    console.error(`lint:doc-links: ${broken.length} link(s) of ${count.files} Markdown file(s) lead nowhere:`);
    for (const { file, link, why } of broken) console.error(`  ✘ ${file} → ${link}: ${why}`);
    process.exit(1);
  }
  console.log(
    `lint:doc-links: OK — ${count.files} Markdown file(s): ${count.here} link(s) to this repository's files, ` +
      `${count.headings} of them to a heading, and ${count.elsewhere} to other sites, which are not followed`,
  );
}

if (startedAsScript(import.meta)) main();
