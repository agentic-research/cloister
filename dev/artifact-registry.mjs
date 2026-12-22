// SPDX-License-Identifier: AGPL-3.0-or-later
//
// artifact-registry — every artifact cloister EMITS that another system
// consumes. ADR-0067 L0.
//
// ## Why a list is the load-bearing part
//
// This is the smallest layer in ADR-0067 and the one the rest depends on.
// Nothing previously enumerated these artifacts, and that absence is exactly
// how two conformance refusals in a single document hid behind one another:
// `credentialSource: "vault://"` (§5, cloister-d2ba07) and bare relative
// `fs.allow` paths (§2, cloister-bd6399). Fixing the first let a parse advance
// far enough to reach the second. Both had been shipping for a year.
//
// There was no list on which the confinement document appeared, so there was no
// place for its coverage to be visibly missing. A registry does not check
// anything by itself; it makes the gap nameable.
//
// ## What an entry means
//
// - `produce()`   — emit the artifact exactly as production does. NOT a fixture
//                   hand-written to look like it. The whole failure mode being
//                   closed is a check that agrees with a document cloister never
//                   actually produced, which is what the canonicalizer's
//                   conformance test was: it proved our canonicalizer matched
//                   LLO's on LLO's vector, and both refusals sailed past it.
// - `schema`      — a VENDORED schema path. Vendored is not convenience: CI has
//                   no sibling checkout, so a check that needs one runs only on
//                   machines where everything already works.
// - `golden`      — committed expected output. Changing the artifact becomes a
//                   reviewed diff instead of a silent digest change that
//                   surfaces later as a §8 commitment mismatch, far from cause.
// - `consumers`   — who parses it. Documentation today; L2's dispatch table when
//                   counterparty conformance lands.

import { confinementManifest } from "../cli/lib/harness/launch.mjs";
import { runFilesystem } from "../cli/lib/harness/run-filesystem.mjs";

/**
 * @typedef {object} Artifact
 * @property {string}   id          stable name, used in golden filenames
 * @property {string}   description one line, for the coverage report
 * @property {() => unknown} produce emit it the way production does
 * @property {string}   schema      repo-relative path to the VENDORED schema
 * @property {string}   golden      repo-relative path to the committed golden
 * @property {string[]} consumers   systems that parse this artifact
 */

/**
 * A machine whose every path is as written: each exists, none is a link and
 * each is a directory of its own, so the manifest a run writes there is the
 * same wherever this runs.
 */
const AS_WRITTEN = {
  realpath: (/** @type {string} */ path) => path,
  stat: (/** @type {string} */ path) => ({ dev: 0n, ino: BigInt(path.length) }),
};

/**
 * The manifest `cloister run` writes for a run confined to `workdirs` on that
 * machine (ADR-0042, amended 2026-12-22): the grants `runFilesystem` gives a
 * run (the system's, the harness's runtime, state, skills store, config file
 * and install tree, the run's scratch directory and each root), as
 * `confinementManifest` writes them, with the shim's port.
 *
 * @param {string[]} workdirs
 */
function harnessManifest(workdirs) {
  const { grants } = runFilesystem({
    workdirs,
    label: "--repo",
    stateDir: "/home/agent/.harness",
    configFile: "/home/agent/.harness.json",
    installDir: "/opt/harness",
    skillStore: "/home/agent/.harness-skills",
    scratchDir: "/tmp/cloister-run-0",
  }, {
    runtimeDir: "/tmp/harness-1000",
    system: { readDirectories: ["/usr/bin", "/usr/lib"], readWriteDirectories: ["/dev"], readFiles: ["/home/agent/.gitconfig"] },
  });
  return confinementManifest(grants, "8799", AS_WRITTEN);
}

/** @type {Artifact[]} */
export const ARTIFACTS = [
  // One-root and multi-root are separate entries: each root is a grant of its
  // own, and two goldens make a change to either visible on its own line.
  {
    id: "confinement-harness-1root",
    description: "confinement/v1 manifest a single-repo harness run's identity commits to and its sandbox applies",
    produce: () => harnessManifest(["/work/repo"]),
    schema: "test/fixtures/llo-confinement-v1/confinement.schema.json",
    golden: "test/fixtures/golden/confinement-harness-1root.json",
    consumers: ["ley-line-open (ConfinementManifest::parse)", "tools/harness-sandbox"],
  },
  {
    id: "confinement-harness-3root",
    description: "the same manifest for a three-root run",
    produce: () => harnessManifest(["/work/a", "/work/b", "/work/c"]),
    schema: "test/fixtures/llo-confinement-v1/confinement.schema.json",
    golden: "test/fixtures/golden/confinement-harness-3root.json",
    consumers: ["ley-line-open (ConfinementManifest::parse)", "tools/harness-sandbox"],
  },
];

/**
 * Canonical bytes for a golden file.
 *
 * Two-space JSON with a trailing newline — a readable diff, which is the point
 * of a golden. This is NOT the confinement/v1 §7 canonical form (that has no
 * trailing newline and is what the digest is taken over);
 * `canonicalJson` in cli/lib/harness/confinement-canonical.mjs owns that, and
 * conflating the two would make this file a second opinion on canonicalization.
 */
export function goldenBytes(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
