#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/vendor-llo-spec.mjs — write every file cloister keeps of ley-line-open's,
// from the release it pins, and check that each is still that release's.
//
//   node gen/vendor-llo-spec.mjs <ley-line-open checkout>          write
//   node gen/vendor-llo-spec.mjs --check <ley-line-open checkout>  compare
//
// LLO owns these contracts. cloister keeps them so that it builds, and its
// tests run, without an LLO checkout, and a copy is only worth having while it
// is the pinned release's. Some were not: the confinement schema and the
// execution vectors were v0.21.1's and v0.29.0's when cloister pinned v0.30.0,
// because nothing wrote them on a bump, and the one check that compared them
// ran only when an LLO checkout happened to sit beside cloister, which CI
// never has.
//
// So each is written here, and only here:
//
//   - from git at the pinned release's commit (`git show <commit>:<path>`),
//     never from a working tree, so the checkout may be on any branch;
//   - at the digest LLO lists beside it, where it lists one (VECTORS.sha256).
//     A release that lists a vector COPIED neither keeps nor leaves out is
//     refused, so a new one is somebody's decision;
//   - into one list, gen/ley-line-open.sha256: each file at its digest, headed
//     by the release and commit they are of. The script's test holds the files
//     to it, and lint:upstream-pins holds its release and commit to every other
//     pin, so a bump that skipped this fails there. It is in sha256sum's
//     format, which `sha256sum -c` checks at the checkout's root.
//
// `task llo:bump` runs it, and CI runs `--check` against a fresh clone of LLO
// at the pinned tag (the llo-checked job), so the comparison is never skipped
// for want of a checkout.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { readLock, sha256 } from "../cli/lib/runtime/llo-release.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { generatedText } from "./schema-bridge.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/** Every file the script writes, at its digest. */
export const LLO_LIST = "gen/ley-line-open.sha256";

/** LLO's specs, in its tree. */
const SPECS = "rs/ll-core/schema-spec";

/**
 * The files kept as LLO has them: `files`, each in `from` there and in `into`
 * here. Where LLO lists a directory's vectors (VECTORS.sha256), `leftOut` holds
 * each one it lists that is not kept, with why.
 */
export const COPIED = [
  {
    // The annotations the schemas in manifest/ are marked with.
    from: SPECS,
    into: "manifest",
    files: ["_traits.capnp"],
  },
  {
    // MCP's own schema for the revision the edge speaks, as LLO pins it by
    // digest (ley-line-open-60f0d3). It is MCP's contract, not LLO's: cloister
    // takes LLO's copy so one release pins it for both. The gateway reads it
    // at run time (`src/backends.ts`), to hold every tool result it writes to
    // what MCP defines, so it lives beside the gateway's code.
    from: "rs/ll-core/mcp-protocol-schema",
    into: "src/generated/mcp",
    files: ["protocol.2026-07-28.json"],
  },
  {
    // The schema, and the vectors and digests §9 holds a canonicalizer to:
    // cloister's two (cli/lib/harness/confinement-canonical.mjs and the
    // harness runner's) are each tested against every case.
    from: `${SPECS}/confinement/v1`,
    into: "test/fixtures/llo-confinement-v1",
    files: [
      "CONFINEMENT_DIGESTS.blake3",
      "confinement.schema.json",
      "test-vectors/manifest-canonical.json",
      "test-vectors/manifest-guest-port.json",
      "test-vectors/manifest-port-list.json",
    ],
    leftOut: {},
  },
  {
    // The document a bridged edge is built into (cloister-55424e), which
    // rs/crates/host-runtime/tests/connections_vectors.rs builds for each case.
    from: `${SPECS}/connections/v1`,
    into: "test/fixtures/llo-connections-v1",
    files: [
      "CONNECTIONS_DIGESTS.blake3",
      "test-vectors/connections-canonical.json",
      "test-vectors/connections-cases.json",
      "test-vectors/connections-multi.json",
    ],
    leftOut: {},
  },
  {
    // What the vault's route is held to (ADR-0082). These run through the code:
    //   - injection, through the vault's Durable Object, in
    //     test/routes/credential-isolation-conformance.test.ts;
    //   - path parsing in test/routes/vault-proxy-path-vectors.test.ts;
    //   - reserved headers in test/routes/vault-proxy-reserved-headers.test.ts;
    //   - credential leaks in test/routes/receipt-guard.test.ts;
    //   - the bytes a request's signature covers in
    //     test/wire/lease-envelope.test.ts.
    // Malformed envelopes, the error bodies and the receipt commitment do not
    // yet (ADR-0082, Consequences).
    from: `${SPECS}/credential-isolation/v1`,
    into: "test/fixtures/llo-credential-isolation-v1",
    files: [
      "test-vectors/adversarial-credential-leak.json",
      "test-vectors/adversarial-malformed-envelope.json",
      "test-vectors/adversarial-tamper-canonical.json",
      "test-vectors/error-responses.json",
      "test-vectors/injection-collision.json",
      "test-vectors/injection-fixtures.json",
      "test-vectors/path-parsing.json",
      "test-vectors/proxy-envelope-canonical.json",
      "test-vectors/receipt-commitment.json",
      "test-vectors/reserved-response-headers.json",
    ],
    leftOut: {},
  },
  {
    // What LLO says a run looks like. cli/test/runtime/llo-execution-vector.test.mjs
    // puts each through the check cloister makes of what it sends (OPERATIONS).
    from: `${SPECS}/execution/v1`,
    into: "test/fixtures/llo-execution-v1",
    files: ["test-vectors/canonical-run.json", "test-vectors/oci-resources.json"],
    leftOut: {
      // cloister's grants are written in rs/crates/host-runtime/src/issue.rs, with LLO's crates.
      "test-vectors/connections-grant.json": "a grant that carries connections, and no grant cloister writes does",
      "test-vectors/rootfs-manifest.json": "the manifest of an imported image, which LLO's own code writes and reads",
      "test-vectors/run-grant-signing.json": "the bytes a grant's issuer signs, which LLO's `grant_signing_bytes` gives",
      "test-vectors/run-id.json": "a run's id, which LLO's `derive_run_id` makes",
    },
  },
  {
    // The messages cloister and a backend send each other, in the two byte
    // forms a decoder must accept (`wire/frames.md`).
    // test/wire/llo-net-vectors.test.ts puts each through cloister's codecs.
    from: `${SPECS}/leyline-net/v1/test-vectors`,
    into: "test/fixtures/llo-leyline-net-v1",
    files: ["canonical", "reference"].flatMap((form) => [
      "manifest-canonical",
      "manifest-zero-sequence",
      "tool-call-basic",
      "tool-call-empty",
      "tool-call-with-args",
      "tool-result-binary",
      "tool-result-empty",
      "tool-result-error-empty",
      "tool-result-error-with-text",
      "tool-result-mixed",
      "tool-result-resource",
      "tool-result-text",
    ].map((vector) => `${form}/${vector}.bin`)),
    leftOut: {
      "digests.json": "the vectors' digests, which the list holds",
      "fixtures.capnp": "the values the vectors are written from",
    },
  },
];

/**
 * execution/v1's operations, as LLO's generator writes them of its schema.
 * `callLloJson` checks each request to LLO and each answer against them
 * (ADR-0063 §1).
 */
const OPERATIONS = "src/generated/llo-execution-tools.json";

/**
 * A list of digests: `<64 hex>  <path>` per line; `#` comments and blank lines
 * skipped. Throws on any other line, so a malformed list is not read as a
 * shorter one.
 *
 * @param {string} text
 * @returns {{sha256: string, path: string}[]}
 */
export function parseVectors(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.length === 0 || t.startsWith("#")) continue;
    const m = /^([0-9a-f]{64})\s+(\S.*)$/.exec(t);
    if (!m) throw new Error(`unparseable line in a list of digests: ${line}`);
    rows.push({ sha256: m[1], path: m[2] });
  }
  return rows;
}

const HEADER = /^# ley-line-open (\S+) ([0-9a-f]{40})\n/;

/**
 * The release the script's list says, in its first line, that its files are of,
 * or null.
 *
 * @param {string} text
 * @returns {{tag: string, commit: string} | null}
 */
export function vendoredFrom(text) {
  const m = HEADER.exec(text);
  return m ? { tag: m[1], commit: m[2] } : null;
}

/** What git prints for `args` in a ley-line-open checkout. */
function git(lloRoot, ...args) {
  return execFileSync("git", ["-C", lloRoot, ...args], { maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * The files of COPIED, by their path here, as a release has them. Throws when
 * one is not the file LLO lists, and when LLO lists a vector the table does not
 * name, or no longer lists one the table leaves out.
 *
 * @param {string} lloRoot a ley-line-open checkout that has `commit`
 * @param {{tag: string, commit: string}} release
 * @returns {Record<string, Buffer>}
 */
export function copiesOf(lloRoot, { tag, commit }) {
  const copies = {};
  for (const { from, into, files, leftOut } of COPIED) {
    const show = (path) => git(lloRoot, "show", `${commit}:${from}/${path}`);
    const listed = new Map(leftOut === undefined ? [] : parseVectors(show("VECTORS.sha256").toString("utf8")).map((row) => [row.path, row.sha256]));
    const undecided = [...listed.keys()].filter((path) => !files.includes(path) && !Object.hasOwn(leftOut, path));
    if (undecided.length > 0) throw new Error(`${from} at ${tag} lists ${undecided.join(", ")}, which COPIED in gen/vendor-llo-spec.mjs neither keeps nor leaves out`);
    const gone = Object.keys(leftOut ?? {}).filter((path) => !listed.has(path));
    if (gone.length > 0) throw new Error(`${from} at ${tag} no longer lists ${gone.join(", ")}, which COPIED in gen/vendor-llo-spec.mjs leaves out`);
    for (const path of files) {
      const bytes = show(path);
      if (listed.has(path) && listed.get(path) !== sha256(bytes)) throw new Error(`${from}/${path} at ${tag} is not the file LLO's VECTORS.sha256 lists`);
      copies[`${into}/${path}`] = bytes;
    }
  }
  return copies;
}

/** What the pinned generator writes of a release's execution/v1 schema, which capnp reads, with what that imports, from a directory. */
async function operationsOf(lloRoot, commit) {
  const dir = mkdtempSync(join(tmpdir(), "llo-schemas-"));
  try {
    const paths = git(lloRoot, "ls-tree", "-r", "-z", "--name-only", commit, `${SPECS}/`).toString("utf8").split("\0");
    for (const path of paths.filter((path) => path.endsWith(".capnp"))) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), git(lloRoot, "show", `${commit}:${path}`));
    }
    return Buffer.from(await generatedText("tooldefs", "execution/v1/execution.capnp", join(dir, SPECS)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Write each file that is not a release's. A `dry` run writes nothing.
 *
 * @param {string} lloRoot a ley-line-open checkout that has `commit`
 * @param {{tag: string, commit: string, dry?: boolean}} at
 * @returns {Promise<string[]>} the paths of those files
 */
export async function vendorLloSpecs(lloRoot, { tag, commit, dry = false }) {
  const files = { ...copiesOf(lloRoot, { tag, commit }), [OPERATIONS]: await operationsOf(lloRoot, commit) };
  files[LLO_LIST] = Buffer.from([
    `# ley-line-open ${tag} ${commit}`,
    "# Generated by gen/vendor-llo-spec.mjs. Do not edit: `task llo:bump` writes it.",
    ...Object.keys(files).sort().map((path) => `${sha256(files[path])}  ${path}`),
    "",
  ].join("\n"));
  const stale = Object.keys(files).filter((path) => !existsSync(join(ROOT, path)) || !readFileSync(join(ROOT, path)).equals(files[path]));
  if (!dry) for (const path of stale) writeGeneratedFile(join(ROOT, path), files[path]);
  return stale;
}

async function main(argv) {
  const check = argv.includes("--check");
  const lloRoot = argv.find((arg) => !arg.startsWith("--"));
  if (lloRoot === undefined) {
    console.error("usage: node gen/vendor-llo-spec.mjs [--check] <ley-line-open checkout>");
    return 2;
  }
  const tag = readLock(ROOT).version;
  const commit = git(lloRoot, "rev-parse", `${tag}^{commit}`).toString("utf8").trim();
  const release = `ley-line-open ${tag}'s (${commit.slice(0, 12)})`;
  const stale = await vendorLloSpecs(lloRoot, { tag, commit, dry: check });
  if (check && stale.length > 0) {
    for (const path of stale) console.error(`vendor-llo-spec: ${path} is not ${release}`);
    console.error("vendor-llo-spec: run `task llo:vendor -- <ley-line-open checkout>`, or `task llo:bump`");
    return 1;
  }
  for (const path of stale) console.log(`vendor-llo-spec: wrote ${path}`);
  console.log(`vendor-llo-spec: OK — every file kept of it is ${release}`);
  return 0;
}

if (startedAsScript(import.meta)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`vendor-llo-spec: ${error.message}`);
    process.exitCode = 1;
  }
}
