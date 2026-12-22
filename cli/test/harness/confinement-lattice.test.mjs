// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The confinement meet, held three ways.
//
// To ley-line-open's vectors. confinement/v1 defines the meet (README §7
// "Meet"), and §9 holds a second implementation to every meet and refusal the
// vectors pin, in both operand orders. Every vector file the vendored release
// carries is read, so one a bump adds is held without an edit here.
//
// As algebra. ADR-0068's argument rests on the laws: a meet that is not
// associative gives enforcement points that disagree depending on the order
// events reached them. They are quantified over a corpus that includes the
// documents cloister really emits. The meet is partial (two documents that
// differ in a dimension v1 gives no meet for are refused), so each law is
// stated where the meet is defined, and the refusal is held symmetric.
//
// By name. `leq` is computed with the `meet` it checks, so a meet that is
// wrong consistently satisfies every law: the laws check that the meet agrees
// with itself, and the named tests below them that it means what v1 says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  meet, ratchet, leq, CONFINEMENT_VERSION, DIMENSION_SECTIONS,
} from "../../lib/harness/confinement-lattice.mjs";
import { canonicalJson } from "../../lib/harness/confinement-canonical.mjs";
import { validate } from "../../lib/runtime/json-schema-subset.mjs";
import { ARTIFACTS } from "../../../dev/artifact-registry.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SPEC = resolve(ROOT, "test/fixtures/llo-confinement-v1");
const SCHEMA = JSON.parse(readFileSync(resolve(SPEC, "confinement.schema.json"), "utf8"));

const V = CONFINEMENT_VERSION;

/** The confinement manifests cloister emits, as the artifact registry produces them (ADR-0067 L0). */
const EMITTED = ARTIFACTS.filter(({ schema }) => schema.endsWith("llo-confinement-v1/confinement.schema.json"))
  .map(({ produce }) => produce());

/**
 * Every vector file the vendored release carries, parsed.
 *
 * @type {{ file: string, doc: any }[]}
 */
const VECTORS = readdirSync(resolve(SPEC, "test-vectors"))
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => ({ file, doc: JSON.parse(readFileSync(resolve(SPEC, "test-vectors", file), "utf8")) }));
const PINNED_MEETS = VECTORS.flatMap(({ file, doc }) => (doc.meets ?? []).map((m) => ({ file, ...m })));
const PINNED_REFUSALS = VECTORS.flatMap(({ file, doc }) => (doc.meetRefusals ?? []).map((m) => ({ file, ...m })));

const eq = (a, b) => canonicalJson(a) === canonicalJson(b);

/**
 * The meet, or the refusal it gives.
 *
 * @returns {{ doc?: any, refusal?: string }}
 */
function attempt(a, b) {
  try {
    return { doc: meet(a, b) };
  } catch (error) {
    return { refusal: /** @type {Error} */ (error).message };
  }
}

test("the vendored vectors pin meets and refusals to hold the meet to", () => {
  // Vacuity guard: a release that dropped them would pass every test below.
  assert.ok(PINNED_MEETS.length > 0, "no vector file pins a meet");
  assert.ok(PINNED_REFUSALS.length > 0, "no vector file pins a refusal");
});

test("every meet ley-line-open pins, in both operand orders", () => {
  for (const m of PINNED_MEETS) {
    for (const [a, b] of [[m.left, m.right], [m.right, m.left]]) {
      // The canonical text is the bytes the digest is taken over, and
      // test/wire/confinement-digest.test.ts holds canonicalJson's to LLO's
      // digests, so a meet that reaches the text reaches the digest.
      assert.equal(canonicalJson(meet(a, b)), m.canonical, `${m.file} ${m.name}`);
    }
  }
});

test("every refusal ley-line-open pins, in both operand orders, names its dimension", () => {
  for (const m of PINNED_REFUSALS) {
    for (const [a, b] of [[m.left, m.right], [m.right, m.left]]) {
      assert.throws(() => meet(a, b), (error) => error instanceof Error && error.message.includes(m.refusedNaming),
        `${m.file} ${m.name}: expected a refusal naming ${m.refusedNaming}`);
    }
  }
});

test("a refusal names each dimension by the section the pinned schema gives it", () => {
  // The table names the dimensions the schema defines, no more and no fewer,
  // so a dimension a bump adds fails here until it has its section. Each
  // section is the one the schema's description of the dimension cites.
  assert.deepEqual(
    Object.keys(DIMENSION_SECTIONS).sort(),
    Object.keys(SCHEMA.properties).filter((key) => key !== "version").sort(),
  );
  for (const [dimension, section] of Object.entries(DIMENSION_SECTIONS)) {
    assert.ok(SCHEMA.properties[dimension].description.includes(`README ${section}`),
      `the schema's description of ${dimension} does not cite README ${section}`);
  }
});

// The corpus. The documents cloister emits; each list clause with a grant
// spelled two ways, lists in two orders and a one-element list; the list
// clauses beside a dimension held equal; and each dimension v1 gives no meet
// for, in values that differ.
const CORPUS = [
  { version: V },
  ...EMITTED,
  { version: V, port: { bind: 8443 } },
  { version: V, port: { bind: 8443, address: "127.0.0.1" } },
  { version: V, port: { bind: 8443, address: "0.0.0.0" } },
  { version: V, port: { bind: 8443, address: "10.0.0.5" } },
  { version: V, port: [{ bind: 8443 }] },
  { version: V, port: [{ bind: 8443 }, { bind: 9090 }] },
  { version: V, port: [{ bind: 9090 }, { bind: 8443 }] },
  { version: V, port: [{ bind: 9090 }, { bind: 9100 }] },
  { version: V, network: { connectLocal: 8443 } },
  { version: V, network: { connectLocal: [8443, 9443] } },
  { version: V, network: { connectLocal: [9443, 8443] } },
  { version: V, network: { allowHosts: ["api.example.com"] } },
  { version: V, network: { allowHosts: ["api.example.com"], connectLocal: [8443, 9443] }, port: [{ bind: 8443 }, { bind: 9090 }] },
  { version: V, network: { allowHosts: ["api.example.com"], connectLocal: 8443 }, port: { bind: 9090 } },
  { version: V, network: { allowHosts: ["*.example.com"] } },
  { version: V, fs: { allow: ["/srv/app/"] } },
  { version: V, fs: { allow: ["/srv/app/"] }, port: { bind: 8443 } },
  { version: V, fs: { allow: ["/srv/other/"] }, port: { bind: 8443 } },
  { version: V, fs: { allow: ["/etc/ssl/", "/srv/app/"] } },
  { version: V, fs: { allow: ["/srv/app/", "/etc/ssl/"] } },
  { version: V, fs: { allow: [{ path: "/srv/app/", mode: "rw" }] } },
  // An empty list grants what an omitted block grants, and §7 writes neither.
  { version: V, fs: { allow: [] } },
  { version: V, unixSocket: { allow: ["/run/cloister/shim.sock"] } },
  { version: V, unixSocket: { allow: [{ path: "/run/cloister/shim.sock", mode: "bind" }] } },
  { version: V, credentialSource: "keychain://cloister" },
  { version: V, credentialSource: "file:///etc/cloister/creds" },
];
const pairs = CORPUS.flatMap((a) => CORPUS.map((b) => [a, b]));

test("the corpus is documents the pinned schema admits, among them the ones cloister emits", () => {
  for (const d of CORPUS) assert.deepEqual(validate(d, SCHEMA), [], canonicalJson(d));
  assert.ok(EMITTED.length >= 2, "the registry lists the manifests a run emits");
  // Vacuity guard: the laws below quantify over pairs the meet refuses and
  // pairs it meets, and a meet that drops a grant.
  const results = pairs.map(([a, b]) => ({ a, b, ...attempt(a, b) }));
  assert.ok(results.some((r) => r.refusal !== undefined), "no pair is refused");
  assert.ok(results.some((r) => r.doc !== undefined && !eq(r.doc, r.a)), "no meet narrows its left operand");
});

test("closure — a meet of two valid documents is a valid document", () => {
  // A narrowed state a runner refuses is worse than no narrowing: it fails at
  // exec time, far from the event that caused it.
  for (const [a, b] of pairs) {
    const { doc } = attempt(a, b);
    if (doc === undefined) continue;
    assert.deepEqual(validate(doc, SCHEMA), [],
      `meet is not closed over confinement/v1:\n${canonicalJson(a)}\n∧\n${canonicalJson(b)}\n=\n${canonicalJson(doc)}`);
  }
});

test("the meet refuses a pair whichever document is first, in the same words", () => {
  for (const [a, b] of pairs) {
    assert.equal(attempt(a, b).refusal, attempt(b, a).refusal, `${canonicalJson(a)}\n∧\n${canonicalJson(b)}`);
  }
});

test("commutative — a ∧ b == b ∧ a", () => {
  for (const [a, b] of pairs) {
    const ab = attempt(a, b);
    if (ab.doc === undefined) continue;
    assert.ok(eq(ab.doc, meet(b, a)), `not commutative:\n${canonicalJson(a)}\n∧\n${canonicalJson(b)}`);
  }
});

test("idempotent — a ∧ a is a, in canonical form, and meeting a meet with either side changes nothing", () => {
  for (const d of CORPUS) assert.equal(canonicalJson(meet(d, d)), canonicalJson(d));
  for (const [a, b] of pairs) {
    const { doc } = attempt(a, b);
    if (doc === undefined) continue;
    assert.ok(eq(meet(doc, a), doc) && eq(meet(doc, b), doc),
      `meeting the meet again changed it:\n${canonicalJson(a)}\n∧\n${canonicalJson(b)}`);
  }
});

test("associative — (a ∧ b) ∧ c == a ∧ (b ∧ c), and one is refused when the other is", () => {
  // The property that lets enforcement points agree on an event SET rather
  // than an event ORDER, which is what removes AAM's synchronized-
  // acknowledgment requirement. If this fails, the ratchet needs consensus.
  for (const a of CORPUS) {
    for (const b of CORPUS) {
      const ab = attempt(a, b);
      for (const c of CORPUS) {
        const bc = attempt(b, c);
        const left = ab.doc === undefined ? ab : attempt(ab.doc, c);
        const right = bc.doc === undefined ? bc : attempt(a, bc.doc);
        assert.equal(left.doc === undefined, right.doc === undefined,
          `refused on one side only:\n${canonicalJson(a)}\n${canonicalJson(b)}\n${canonicalJson(c)}`);
        if (left.doc !== undefined) {
          assert.ok(eq(left.doc, right.doc),
            `not associative on\n${canonicalJson(a)}\n${canonicalJson(b)}\n${canonicalJson(c)}`);
        }
      }
    }
  }
});

test("decreasing — a ∧ b refines each side", () => {
  // "Can only narrow", as a theorem rather than a rule someone has to enforce.
  for (const [a, b] of pairs) {
    const { doc } = attempt(a, b);
    if (doc === undefined) continue;
    assert.ok(leq(doc, a), `meet does not refine its left side:\n${canonicalJson(a)}`);
    assert.ok(leq(doc, b), `meet does not refine its right side:\n${canonicalJson(b)}`);
  }
});

test("greatest lower bound — anything that refines both refines the meet", () => {
  // Distinguishes a real meet from merely "some smaller thing": a meet that
  // dropped every grant would pass every other law here.
  for (const c of CORPUS) {
    for (const [a, b] of pairs) {
      if (leq(c, a) && leq(c, b)) {
        assert.ok(leq(c, meet(a, b)),
          `not a greatest lower bound:\n${canonicalJson(c)}\nrefines both, but not\n${canonicalJson(meet(a, b))}`);
      }
    }
  }
});

test("the order is reflexive, antisymmetric and transitive, and two documents the meet refuses are not ordered", () => {
  for (const d of CORPUS) assert.ok(leq(d, d), `not reflexive: ${canonicalJson(d)}`);
  for (const [a, b] of pairs) {
    if (leq(a, b) && leq(b, a)) assert.ok(eq(a, b), `not antisymmetric:\n${canonicalJson(a)}\n${canonicalJson(b)}`);
    if (attempt(a, b).refusal !== undefined) {
      assert.ok(!leq(a, b) && !leq(b, a), `refused, yet ordered:\n${canonicalJson(a)}\n${canonicalJson(b)}`);
    }
  }
  for (const a of CORPUS) {
    for (const b of CORPUS) {
      for (const c of CORPUS) {
        if (leq(a, b) && leq(b, c)) assert.ok(leq(a, c), "not transitive");
      }
    }
  }
});

test("the ratchet is order-independent and duplicate-insensitive, and stays below where it began", () => {
  // Same event set, three deliveries: in order, reversed, and with every event
  // delivered twice. All three must land on the same state, or two enforcement
  // points that saw the same events differently would enforce differently.
  const initial = {
    version: V,
    network: { allowHosts: ["api.example.com"], connectLocal: [8443, 9443] },
    port: [{ bind: 8443 }, { bind: 9090 }],
  };
  const events = [
    { version: V, network: { allowHosts: ["api.example.com"], connectLocal: [8443, 9443] }, port: { bind: 9090 } },
    { version: V, network: { allowHosts: ["api.example.com"], connectLocal: 9443 }, port: [{ bind: 8443 }, { bind: 9090 }] },
  ];
  const forward = ratchet(initial, events);
  assert.equal(canonicalJson(forward), canonicalJson({
    version: V,
    network: { allowHosts: ["api.example.com"], connectLocal: 9443 },
    port: { bind: 9090 },
  }));
  assert.ok(eq(forward, ratchet(initial, [...events].reverse())), "ratchet is order-dependent");
  assert.ok(eq(forward, ratchet(initial, [...events, ...events])), "ratchet is not duplicate-safe");
  assert.deepEqual(validate(forward, SCHEMA), [], "ratcheted state is not a valid document");
  // The commitment argument in ADR-0068: narrowing is monotone, so every state
  // the run reaches refines the document its certificate commits to.
  for (const [a, b] of pairs) {
    const first = attempt(initial, a);
    const state = first.doc === undefined ? first : attempt(first.doc, b);
    if (state.doc !== undefined) {
      assert.ok(leq(state.doc, initial), `a ratcheted state escaped the initial document:\n${canonicalJson(state.doc)}`);
    }
  }
  // A restriction in a dimension v1 gives no meet for is refused, not applied.
  assert.throws(() => ratchet(initial, [{ ...events[0], network: { allowHosts: ["*.example.com"] } }]),
    /§3 network\.allowHosts/);
});

test("an omitted address and an explicit 127.0.0.1 are two grants, so they do not meet", () => {
  // They bind the same interface, and §7 writes them as two documents with
  // two digests. The meet compares canonical grants, as the digest does,
  // so it drops both rather than choose a spelling.
  const m = meet({ version: V, port: { bind: 8443 } }, { version: V, port: { bind: 8443, address: "127.0.0.1" } });
  assert.equal(m.port, undefined);
});

test("0.0.0.0 does not meet an address it covers: the meet compares grants, not the interfaces they reach", () => {
  const all = { version: V, port: { bind: 8443, address: "0.0.0.0" } };
  assert.equal(meet(all, { version: V, port: { bind: 8443, address: "10.0.0.5" } }).port, undefined);
  assert.equal(meet(all, { version: V, port: { bind: 8443 } }).port, undefined);
  assert.deepEqual(meet(all, all).port, { address: "0.0.0.0", bind: 8443 });
});

test("two listeners on different ports meet to none, by omission", () => {
  // §4 spells "no listener" as an OMITTED block. `{bind: 0}` is not the
  // spelling for absence; that one shipped once already.
  const m = meet({ version: V, port: { bind: 8443 } }, { version: V, port: { bind: 9000 } });
  assert.equal(m.port, undefined, "expected the port block to be omitted, not zeroed");
  assert.deepEqual(validate(m, SCHEMA), []);
});

test("a refusal names every dimension the two documents differ in, each by its section", () => {
  const left = {
    version: V,
    fs: { allow: ["/srv/app/"] },
    network: { allowHosts: ["api.example.com"] },
    unixSocket: { allow: ["/run/cloister/shim.sock"] },
    credentialSource: "keychain://cloister",
  };
  const right = {
    version: V,
    fs: { allow: ["/srv/other/"] },
    network: { allowHosts: ["*.example.com"] },
    unixSocket: { allow: [{ path: "/run/cloister/shim.sock", mode: "bind" }] },
    credentialSource: "file:///etc/cloister/creds",
  };
  for (const [a, b] of [[left, right], [right, left]]) {
    assert.throws(() => meet(a, b), (error) => error instanceof Error
      && ["§2 fs.allow", "§3 network.allowHosts", "§5 credentialSource", "§6 unixSocket.allow"]
        .every((name) => error.message.includes(name)));
  }
});

test("a path grant is not narrowed by the meet: v1 refuses rather than invent a rule", () => {
  // ADR-0068 proposes that read-write meets read-only down to read-only.
  // confinement/v1 gives path prefixes no meet, and a runner MUST refuse
  // rather than invent one, so this does.
  const rw = { version: V, fs: { allow: [{ path: "/srv/app/", mode: "rw" }] } };
  const ro = { version: V, fs: { allow: ["/srv/app/"] } };
  assert.throws(() => meet(rw, ro), /§2 fs\.allow/);
  assert.ok(!leq(ro, rw), "a refinement v1 does not define");
});

test("the same path grants in two orders are two documents to the meet, as they are two to the digest", () => {
  // §7 sorts only the two list clauses, so each order of an fs.allow list is
  // its own canonical form and its own digest, and the meet holds them unequal.
  assert.throws(
    () => meet({ version: V, fs: { allow: ["/etc/ssl/", "/srv/app/"] } }, { version: V, fs: { allow: ["/srv/app/", "/etc/ssl/"] } }),
    /§2 fs\.allow/,
  );
});

test("meeting across contract versions is refused, not silently reconciled", () => {
  assert.throws(
    () => meet({ version: V }, { version: "cloister/confinement/v2" }),
    /two contracts/,
  );
});

test("canonicalJson sorts keys, indents by two, and adds no trailing newline", () => {
  // §7's contract. test/wire/confinement-digest.test.ts hashes this same
  // function's output and pins LLO's digest; this pins the shape it emits.
  const out = canonicalJson({ version: V, port: { bind: 8443 }, fs: { allow: ["/a/"] } });
  assert.equal(out, [
    "{",
    '  "fs": {',
    '    "allow": [',
    '      "/a/"',
    "    ]",
    "  },",
    '  "port": {',
    '    "bind": 8443',
    "  },",
    `  "version": "${V}"`,
    "}",
  ].join("\n"));
  assert.ok(!out.endsWith("\n"));
});
