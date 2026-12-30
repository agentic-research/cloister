#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// fetch-schema-bridge — the path of a program of ley-line-open's pinned
// release: a PUBLISHED, DIGEST-PINNED binary, not one built from a git rev
// (cloister-9170d0).
//
// ── The bug this replaces ─────────────────────────────────────────────────
//
// `task cluster:zod` used to build the plugin from a SHA-pinned git dep. That
// pin sat at v0.7.9 while the fix cloister needed shipped in 0.11.3, so the
// regen ran, exited 0, and wrote a cluster.zod.ts produced by a generator five
// minor versions stale. Nothing reported it. The tell was a diff size: two
// lines where a real regen moves ~244.
//
// The release tag was never the delivery path either — v0.11.3 shipped no
// plugin binaries at all, so consumers HAD to pin a git SHA and build it.
// ley-line-open v0.12.0 fixed that (ley-line-open-f72fca thread); this makes
// cloister consume it.
//
// The fetch itself is the CLI's, since `cloister runtime install` and
// `cloister dev wasm` take assets of the same release:
// cli/lib/runtime/llo-release.mjs, which says why the digest and not the tag
// is what it trusts, and how it caches. gen/schema-bridge.mjs asks it for each
// generator it runs. This is for a program something else runs: `leyline` in
// CI's smoke, and the generator of the execution contract in `task llo:bump`.
//
// Usage: node gen/fetch-schema-bridge.mjs <name>
// Prints the absolute path of the verified binary on stdout.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureBinary } from "../cli/lib/runtime/llo-release.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main([name]) {
  if (name === undefined) {
    console.error("usage: node gen/fetch-schema-bridge.mjs <name>");
    return 2;
  }
  try {
    process.stdout.write(`${await ensureBinary(name, { root: ROOT })}\n`);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (startedAsScript(import.meta)) {
  process.exit(await main(process.argv.slice(2)));
}
