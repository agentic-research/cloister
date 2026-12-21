// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The confinement facet's fields are the pinned confinement/v1 schema's,
// compared field by field (cloister-a34edc, ADR-0067).
//
// `struct Confinement` (manifest/cluster.capnp) mirrors LLO's
// ConfinementManifest by hand, and the published cluster.toml schema is
// generated from it. Inv 11 holds each facet a cluster.toml declares to the
// pinned schema, value by value, so it says nothing of a field no bundle
// declares, nor of a field the spec gains in a release. This reads the
// property paths each schema names, as the validator reads them
// (`propertyPaths`, cli/lib/runtime/json-schema-subset.mjs), and holds the two
// together: every field the facet takes is one the spec defines at the same
// path, and every field the spec defines is one the facet takes or one
// NOT_CARRIED says why it does not take. A release that adds a field fails
// here until the facet carries it or says why not.
//
// The pinned schema is the vendored one: `lint:upstream-pins` and the CI job
// `llo-checked` hold it to the release cluster.toml pins.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { propertyPaths } from "../../cli/lib/runtime/json-schema-subset.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const schemaAt = (path) => JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));

/** Where a cluster.toml declares a bundle's facet. */
const FACET = "bundles.confinement";

/**
 * The spec's fields the facet does not take, each with why. A name covers
 * every field beneath it.
 */
const NOT_CARRIED = Object.freeze({
  version:
    "the contract's identifier, which the document writer adds to every document a facet means " +
    "(`confinementDocument`, lint/bundle-isolation.mjs)",
  unixSocket:
    "§6 grants are derived from the bundle's ports and connections by `cloister runtime plan` " +
    "(ADR-0070 §4), and the parser refuses one written by hand",
  "network.connectLocal":
    "no placement lowers an edge to a loopback dial: on the microVM placement an edge is a §6 grant " +
    "(ADR-0070 §4). With no field to declare one, a document grants no loopback port, which §3 denies",
});

const SPEC = propertyPaths(schemaAt("test/fixtures/llo-confinement-v1/confinement.schema.json"));
const FACET_FIELDS = propertyPaths(schemaAt("schema/cluster.toml.schema.json"))
  .filter((path) => path.startsWith(`${FACET}.`))
  .map((path) => path.slice(FACET.length + 1));

const within = (path, name) => path === name || path.startsWith(`${name}.`);
const notCarried = (path) => Object.keys(NOT_CARRIED).some((name) => within(path, name));

test("both schemas name the fields compared here", () => {
  // Each list read empty would pass every test below.
  for (const [what, paths] of [["the facet", FACET_FIELDS], ["the pinned spec", SPEC]]) {
    for (const path of ["fs.allow.path", "network.allowHosts", "port.bind", "credentialSource"]) {
      assert.ok(paths.includes(path), `${what} names no ${path}: ${paths.join(", ")}`);
    }
  }
});

test("every field the facet takes is one the pinned spec defines, at the same path", () => {
  assert.deepEqual(
    FACET_FIELDS.filter((path) => !SPEC.includes(path)),
    [],
    `a field of ${FACET} is no field of the pinned confinement/v1 schema, so the document it means carries ` +
      `a field no runner reads, or the document writer drops it: rename it to the spec's, or remove it ` +
      `from struct Confinement (manifest/cluster.capnp)`,
  );
});

test("every field the pinned spec defines is one the facet takes, or NOT_CARRIED says why not", () => {
  assert.deepEqual(
    SPEC.filter((path) => !FACET_FIELDS.includes(path) && !notCarried(path)),
    [],
    `a field of the pinned confinement/v1 schema that ${FACET} does not take: carry it in struct ` +
      `Confinement (manifest/cluster.capnp) and in the document Inv 11 writes, or say in NOT_CARRIED why not`,
  );
});

test("NOT_CARRIED names a field the spec defines and the facet does not take", () => {
  // A name the spec dropped, or one the facet came to take, is a reason that
  // no longer holds.
  for (const name of Object.keys(NOT_CARRIED)) {
    assert.ok(SPEC.includes(name), `NOT_CARRIED names ${name}, which the pinned schema does not define`);
    assert.deepEqual(FACET_FIELDS.filter((path) => within(path, name)), [], `the facet takes ${name}, which NOT_CARRIED names`);
  }
});
