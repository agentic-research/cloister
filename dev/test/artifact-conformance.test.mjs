// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0067 L1 — every registered artifact validates against its VENDORED schema
// and matches its committed golden.
//
// Portable by construction: the schema is vendored, so this runs on a CI box
// with no sibling checkout. That is the requirement, not a convenience. The
// strongest confinement check cloister had before this was local-only, which
// meant it was absent from precisely the machine where a drifted artifact would
// otherwise go unnoticed.
//
// What this catches that source inspection did not: `cloister-d2ba07`
// (`credentialSource: "vault://"`, a §5 scheme the spec does not close over) and
// `cloister-bd6399` (bare relative `fs.allow` paths, refused by §2). Both shipped
// for a year. Both were in the SAME emitted document, and the second hid behind
// the first — fixing §5 let a parse advance far enough to reach §2. Validating
// the whole document reports both at once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { ARTIFACTS, goldenBytes } from "../artifact-registry.mjs";
import { validate, UnsupportedSchemaError } from "../../gen/lib/json-schema-subset.mjs";
import { parseVectors, pinnedTag, vendoredFrom } from "../../gen/vendor-llo-spec.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(resolve(ROOT, p), "utf8");

test("the registry is not empty — an empty list passes every test below", () => {
  // The vacuity guard. Every assertion in this file iterates ARTIFACTS, so an
  // empty registry is green and means nothing. ADR-0067's whole premise is that
  // an unlisted artifact is an unchecked one.
  assert.ok(ARTIFACTS.length > 0, "no artifacts registered");
});

for (const artifact of ARTIFACTS) {
  test(`${artifact.id}: validates against the vendored schema`, () => {
    const schema = JSON.parse(read(artifact.schema));
    let errors;
    try {
      errors = validate(artifact.produce(), schema);
    } catch (err) {
      if (err instanceof UnsupportedSchemaError) {
        // Distinguished deliberately: this means the SCHEMA moved past the
        // validator, not that the document is wrong. Failing here is correct —
        // the alternative is skipping the keyword and reporting a pass for
        // something never checked.
        assert.fail(`vendored schema uses an unimplemented keyword — ${err.message}`);
      }
      throw err;
    }
    assert.deepEqual(errors, [], `${artifact.id} is not a valid ${artifact.schema}`);
  });

  test(`${artifact.id}: matches its committed golden`, () => {
    assert.ok(existsSync(resolve(ROOT, artifact.golden)),
      `golden missing — regenerate with \`task artifacts:golden\``);
    assert.equal(
      goldenBytes(artifact.produce()),
      read(artifact.golden),
      `${artifact.id} changed.\n\n` +
      `If deliberate, run \`task artifacts:golden\` and COMMIT the diff — that diff is\n` +
      `the review. For confinement documents it also changes the confinementDigest\n` +
      `committed into every minted cert, so previously-minted certs stop verifying;\n` +
      `say so in the commit message and the CHANGELOG.`,
    );
  });
}

test("the validator refuses a schema keyword it does not implement", () => {
  // Non-vacuity for the fail-closed property, which is the only thing making a
  // hand-written validator safe to trust. A validator that ignores what it does
  // not understand reports "valid" for a document it never checked.
  assert.throws(
    () => validate({ a: [] }, { type: "object", properties: { a: { type: "array", maxItems: 1 } } }),
    UnsupportedSchemaError,
  );
});

test("minItems and uniqueItems are enforced, not merely tolerated", () => {
  // confinement/v1 @ v0.32.0 lets §4 `port` be a non-empty list of distinct
  // grants. Both halves must bite: `[]` is refused (it gives "no listener" a
  // second spelling), and the same grant twice is refused even when its keys
  // are written in another order — JSON-Schema equality ignores key order.
  const schema = JSON.parse(read(ARTIFACTS[0].schema));
  const base = ARTIFACTS[0].produce();
  const withPort = (port) => validate({ ...base, port }, schema);

  assert.deepEqual(withPort({ bind: 8443 }), [], "the single-grant form stays valid");
  assert.deepEqual(withPort([{ bind: 8443 }, { bind: 9090 }]), [], "a list of distinct grants is valid");
  assert.notDeepEqual(withPort([]), [], "an empty port list must be refused (minItems)");
  assert.notDeepEqual(
    withPort([{ bind: 8443, address: "0.0.0.0" }, { address: "0.0.0.0", bind: 8443 }]),
    [],
    "a repeated grant must be refused regardless of key order (uniqueItems)",
  );
  assert.deepEqual(
    validate([{ a: 1, b: [1, 2] }, { a: 1, b: [2, 1] }], { type: "array", uniqueItems: true }),
    [],
    "array order is significant to instance equality",
  );
});

test("a refused oneOf reports the branch of the value's type, and counts otherwise", () => {
  // Every branch's complaints together bury the useful one, and a bare count
  // says nothing of which field is wrong. A value of one branch's type is
  // written as that branch, so that branch's complaints are the ones reported.
  // Inv 11 says each refusal of a confinement facet in these words.
  const schema = JSON.parse(read(ARTIFACTS[0].schema));
  const base = ARTIFACTS[0].produce();
  assert.deepEqual(validate({ ...base, port: { bind: 80 } }, schema), ["$.port.bind: 80 below minimum 1024"]);
  assert.deepEqual(validate({ ...base, port: [] }, schema), ["$.port: fewer than minItems 1"]);
  assert.deepEqual(
    validate({ ...base, fs: { allow: [{ path: "/srv/", mode: "ro" }] } }, schema),
    ['$.fs.allow[0].mode: "ro" not in ["rw"]'],
  );
  // No branch of the value's type, or two, or two branches that fit: the
  // count is what is known.
  assert.deepEqual(validate({ ...base, fs: { allow: [7] } }, schema),
    ["$.fs.allow[0]: matched 0 of 2 oneOf branches, expected exactly 1"]);
  assert.deepEqual(validate("x", { oneOf: [{ type: "string", minLength: 2 }, { type: "string", pattern: "^y" }] }),
    ["$: matched 0 of 2 oneOf branches, expected exactly 1"]);
  assert.deepEqual(validate("x", { oneOf: [{ type: "string" }, { minLength: 1 }] }),
    ["$: matched 2 of 2 oneOf branches, expected exactly 1"]);
});

test("the validator rejects the documents that actually shipped broken", () => {
  // The regression pin, and the reason to trust the layer at all: the two real
  // defects must FAIL here. A validator that passes everything is the vacuous
  // outcome this harness exists to replace.
  const schema = JSON.parse(read(ARTIFACTS[0].schema));
  const current = ARTIFACTS[0].produce();

  const withVaultScheme = { ...current, credentialSource: "vault://claude-code" };
  assert.notDeepEqual(validate(withVaultScheme, schema), [],
    "cloister-d2ba07's vault:// scheme must be refused by §5");

  const withRelativePaths = {
    ...current,
    fs: { allow: [{ path: "workspace", mode: "rw" }, { path: "state", mode: "rw" }] },
  };
  assert.notDeepEqual(validate(withRelativePaths, schema), [],
    "cloister-bd6399's bare relative paths must be refused by §2");
});

test("the vendored schema matches its pinned digest", () => {
  // The vendored copy is the thing every check above trusts. Pinning it means a
  // silent edit to the local copy — which would weaken every artifact check at
  // once — fails here instead of passing everywhere.
  const rows = parseVectors(read("test/fixtures/llo-confinement-v1/VECTORS.sha256"));
  const pin = rows.find((r) => r.path === "confinement.schema.json");
  assert.ok(pin, "VECTORS.sha256 lists confinement.schema.json");
  const actual = createHash("sha256").update(readFileSync(
    resolve(ROOT, "test/fixtures/llo-confinement-v1/confinement.schema.json"))).digest("hex");
  assert.equal(actual, pin.sha256, "vendored schema does not match VECTORS.sha256");
});

test("the vendored schema says it is the pinned release's", () => {
  // gen/vendor-llo-spec.mjs writes it from git at the pinned release's commit
  // and heads VECTORS.sha256 with that release. Here, without an LLO checkout,
  // the header is held to the pin, so a bump that did not re-vendor fails.
  // Whether the bytes ARE that release's is checked against LLO itself, by the
  // CI job that clones it at the tag and runs `vendor-llo-spec.mjs --check`.
  //
  // This replaces a test that compared by tag only when an LLO checkout sat
  // beside cloister. CI never had one, so it never ran there, and the copy it
  // guarded was v0.21.1's schema while cloister pinned v0.30.0.
  const from = vendoredFrom(read("test/fixtures/llo-confinement-v1/VECTORS.sha256"));
  assert.ok(from, "VECTORS.sha256 is headed by the release it was vendored from");
  assert.equal(from.tag, pinnedTag());
});
