#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// fetch-schema-bridge — get the generator as a PUBLISHED, DIGEST-PINNED
// binary instead of building it from a git rev (cloister-9170d0).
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
// is what it trusts, and how it caches. This is the script the repository's
// tasks and CI run, for this checkout.
//
// Usage: node gen/fetch-schema-bridge.mjs [binary-name]
//        node gen/fetch-schema-bridge.mjs --wasm <module.wasm>
// Prints the absolute path of the verified binary on stdout.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureBinary, ensureWasm } from "../cli/lib/runtime/llo-release.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(args = process.argv.slice(2)) {
  const wasm = args[0] === "--wasm";
  const name = (wasm ? args[1] : args[0]) ?? "capnpc-schema-bridge-zod";
  try {
    const path = wasm ? await ensureWasm(name, { root: ROOT }) : await ensureBinary(name, { root: ROOT });
    process.stdout.write(path + "\n");
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (startedAsScript(import.meta.url)) {
  process.exit(await main());
}
