// SPDX-License-Identifier: AGPL-3.0-or-later
//
// confinement/v1 §7: the canonical text `canonicalJson` writes, held to every
// case ley-line-open pins, read from the vectors vendored from the release
// cloister pins (test/fixtures/llo-confinement-v1, gen/vendor-llo-spec.mjs).
//
// test/wire/confinement-digest.test.ts hashes the same output with the
// substrate BLAKE3 and compares each case's digest; that test runs in workerd,
// where the BLAKE3 is. This one compares text, so a failure shows where the
// bytes differ, and reads CONFINEMENT_DIGESTS.blake3, which needs no hashing to
// connect to the cases.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../lib/harness/confinement-canonical.mjs";
import { parseVectors } from "../../../gen/vendor-llo-spec.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DIR = resolve(ROOT, "test/fixtures/llo-confinement-v1");
const read = (rel) => readFileSync(resolve(DIR, rel), "utf8");
const vectors = (rel) => JSON.parse(read(rel));

const portList = vectors("test-vectors/manifest-port-list.json");
const guestPort = vectors("test-vectors/manifest-guest-port.json");

for (const [file, doc] of [["manifest-port-list.json", portList], ["manifest-guest-port.json", guestPort]]) {
  test(`${file} carries cases`, () => {
    assert.ok(doc.cases.length > 0, `${file} has no cases, so the tests below would pass on nothing`);
  });
  for (const c of doc.cases) {
    test(`${file} ${c.name}: canonicalJson writes the pinned canonical text`, () => {
      assert.equal(canonicalJson(c.input), c.canonical);
    });
  }
}

test("every pinned meet result is already canonical", () => {
  // The meets themselves are the lattice's (ADR-0068), which LLO's v1 meet
  // defines more narrowly; what this holds is that each result LLO writes is
  // a text canonicalJson leaves as it is.
  for (const m of portList.meets) assert.equal(canonicalJson(JSON.parse(m.canonical)), m.canonical, m.name);
});

test("the canonical vector is its own canonical form, at the digest CONFINEMENT_DIGESTS.blake3 pins", () => {
  const text = read("test-vectors/manifest-canonical.json");
  assert.equal(canonicalJson(JSON.parse(text)), text);
  // The digest is the one the case of the same canonical text pins, which
  // test/wire/confinement-digest.test.ts holds canonicalJson's bytes to.
  const pin = parseVectors(read("CONFINEMENT_DIGESTS.blake3"))
    .find((row) => row.path === "test-vectors/manifest-canonical.json");
  assert.ok(pin, "CONFINEMENT_DIGESTS.blake3 pins manifest-canonical.json");
  const same = portList.cases.find((c) => c.canonical === text);
  assert.ok(same, "a port-list case writes the canonical vector's text");
  assert.equal(same.confinementDigest, `blake3-256:${pin.sha256}`);
});

test("keys sort by their bytes, which is not JavaScript's string order", () => {
  // U+FFFF and U+10000: UTF-16 puts the second first (a surrogate, 0xD800, is
  // below 0xFFFF), UTF-8 puts it second (0xF0 is above 0xEF), and §7 sorts by
  // bytes, as LLO's BTreeMap<String, _> does.
  const text = canonicalJson({ "\u{10000}": 1, "\u{FFFF}": 2 });
  assert.ok(text.indexOf("\u{FFFF}") < text.indexOf("\u{10000}"), text);
});

test("a block that grants nothing is omitted, as LLO's canonical form omits it", () => {
  // LLO's parser reads an empty allow list as no grant and rebuilds the
  // canonical form from what it read (ConfinementManifest::canonical_value),
  // so each of these digests as the document without the block.
  const bare = { version: "cloister/confinement/v1" };
  for (const doc of [
    { ...bare, fs: { allow: [] } },
    { ...bare, unixSocket: { allow: [] } },
    { ...bare, network: { allowHosts: [] } },
    { ...bare, network: { connectLocal: [] } },
    { ...bare, port: [] },
  ]) {
    assert.equal(canonicalJson(doc), canonicalJson(bare), JSON.stringify(doc));
  }
  assert.equal(
    canonicalJson({ ...bare, network: { allowHosts: [], connectLocal: [8443] } }),
    canonicalJson({ ...bare, network: { connectLocal: 8443 } }),
  );
});
