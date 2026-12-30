// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for capability-matchmaker.mjs — what a capability is called (ADR-0028),
// and ADR-0027's resolution core (cloister-e059ea). No regex assertions per
// operator standing rule.
//
// These are exhaustive and model-free by design: ADR-0054's whole argument is
// that the symbolic half is PROVABLE rather than sampled, unlike the neural half
// whose correctness we could only measure statistically.
//
// Run: node --test cli/test/cluster/capability-matchmaker.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  MatchError,
  capabilityProblem,
  collectProviders,
  detectCycle,
  matchCapabilities,
} from "../../lib/cluster/capability-matchmaker.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const input = (name, provides = [], requires = []) => ({ name, provides, requires });

// ── what a capability is called (ADR-0028) ────────────────────────────────
for (const [what, text, problem] of [
  ["a name and a version", "cloister/credential-isolation/v1", null],
  ["a version of more than one digit", "cloister/bead-store/v10", null],
  ["a digit in the name", "cloister/oauth2-bridge/v1", null],
  ["a grant a certificate carries", "urn:signet:cap:sign:artifact", "it names a grant, which a certificate carries"],
  ["a workload's identity", "wimse://cluster.example/bundles/router", "it names a workload, as a certificate's subject does"],
  ["no text", "", 'it does not start with "cloister/"'],
  ["another namespace", "io.github.example/bead-store/v1", 'it does not start with "cloister/"'],
  ["no version", "cloister/bead-store", 'it has no name followed by "/v<n>"'],
  ["no name", "cloister/v1", 'it has no name followed by "/v<n>"'],
  ["an empty name", "cloister//v1", 'it has no name followed by "/v<n>"'],
  ["a name of two parts", "cloister/tools/skill/v1", '"tools/skill" is not in kebab-case: non-kebab character "/" (allowed: a-z, 0-9, hyphen)'],
  ["a capital letter", "cloister/BeadStore/v1", '"BeadStore" is not in kebab-case: non-kebab character "B" (allowed: a-z, 0-9, hyphen)'],
  ["an empty version", "cloister/bead-store/v", '"" is not a whole number with no leading zero'],
  ["a version that is a word", "cloister/bead-store/vnext", '"next" is not a whole number with no leading zero'],
  ["a minor version", "cloister/bead-store/v1.2", '"1.2" is not a whole number with no leading zero'],
  ["a version written another way", "cloister/bead-store/v01", '"01" is not a whole number with no leading zero'],
  ["a digest after the version", "cloister/bead-store/v1@sha256:00", "nothing reads a digest after its version"],
]) {
  test(`a capability's name: ${what}`, () => assert.equal(capabilityProblem(text), problem));
}

test("a cluster.toml that names a capability otherwise is refused, with each such value and why", async () => {
  const declaring = (provides, requires) => `[metadata]
name = "probe"
version = "0.1.0"

[inputs.tools]
ref = "github://example/tools/server.json@v1"
provides = ${JSON.stringify(provides)}

[inputs.reader]
ref = "github://example/reader/server.json@v1"
requires = ${JSON.stringify(requires)}
`;
  await parseTomlToCluster(declaring(["cloister/skill/v1"], ["cloister/skill/v1"]));
  const what = "which is not a capability's name, cloister/<name>/v<n> (ADR-0028)";
  await assert.rejects(parseTomlToCluster(declaring(["cloister/skill/v1", "skill/v1"], ["cloister/skill/v1", "wimse://cluster.example/tools"])), {
    message: [
      `input "tools" provides "skill/v1", ${what}: it does not start with "cloister/"`,
      `input "reader" requires "wimse://cluster.example/tools", ${what}: it names a workload, as a certificate's subject does`,
    ].join("\n"),
  });
});

// ── step 1 ────────────────────────────────────────────────────────────────
test("collectProviders indexes every provides, preserving order", () => {
  const p = collectProviders([
    input("mache", ["cloister/code-intelligence/v1"]),
    input("rosary", ["cloister/beads/v1", "cloister/dispatch/v1"]),
  ]);
  assert.deepEqual(p.get("cloister/code-intelligence/v1"), ["mache"]);
  assert.deepEqual(p.get("cloister/beads/v1"), ["rosary"]);
  assert.equal(p.has("cloister/nope/v1"), false);
});

test("an input listing the same capability twice is not ambiguous with itself", () => {
  const p = collectProviders([input("a", ["cap/v1", "cap/v1"])]);
  assert.deepEqual(p.get("cap/v1"), ["a"]);
});

// ── step 2: the fail-closed cases ─────────────────────────────────────────
test("unsatisfied requires is REJECTED and names what is missing", () => {
  const inputs = [input("worker", [], ["cloister/code-intelligence/v1"])];
  assert.throws(
    () => matchCapabilities(inputs),
    (e) => {
      assert.ok(e instanceof MatchError);
      assert.equal(e.code, "unsatisfied");
      assert.ok(e.message.includes("worker"), "names the consumer");
      assert.ok(e.message.includes("cloister/code-intelligence/v1"), "names the capability");
      return true;
    },
  );
});

test("ambiguous requires is REJECTED, lists the candidates, and says what to change", () => {
  const inputs = [
    input("mache", ["cap/v1"]),
    input("llo", ["cap/v1"]),
    input("worker", [], ["cap/v1"]),
  ];
  assert.throws(
    () => matchCapabilities(inputs),
    (e) => {
      assert.equal(e.code, "ambiguous");
      assert.deepEqual(e.detail.candidates, ["mache", "llo"]);
      assert.equal(e.message, 'input "worker" requires "cap/v1"; ambiguous between mache, llo — keep one, and leave "cap/v1" out of every other input\'s `provides`');
      return true;
    },
  );
});

test("an input cannot satisfy its own requires", () => {
  // Self-satisfaction is not wiring; it degenerates the lattice.
  const inputs = [input("solo", ["cap/v1"], ["cap/v1"])];
  assert.throws(() => matchCapabilities(inputs), (e) => e.code === "self-provided");
});

// ── step 4: cycles ────────────────────────────────────────────────────────
test("detectCycle finds a direct 2-node cycle and names the path", () => {
  const cycle = detectCycle([
    { consumer: "a", capability: "x", provider: "b" },
    { consumer: "b", capability: "y", provider: "a" },
  ]);
  assert.ok(cycle !== null);
  assert.ok(cycle.includes("a") && cycle.includes("b"));
});

test("detectCycle finds a 3-node cycle", () => {
  const cycle = detectCycle([
    { consumer: "a", capability: "x", provider: "b" },
    { consumer: "b", capability: "y", provider: "c" },
    { consumer: "c", capability: "z", provider: "a" },
  ]);
  assert.ok(cycle !== null);
  for (const n of ["a", "b", "c"]) assert.ok(cycle.includes(n), `path should name ${n}`);
});

test("a DAG (diamond) is NOT reported as a cycle", () => {
  // a→b, a→c, b→d, c→d. Shared descendants must not look circular.
  assert.equal(
    detectCycle([
      { consumer: "a", capability: "1", provider: "b" },
      { consumer: "a", capability: "2", provider: "c" },
      { consumer: "b", capability: "3", provider: "d" },
      { consumer: "c", capability: "4", provider: "d" },
    ]),
    null,
  );
});

test("matchCapabilities rejects a cycle with the path in the message", () => {
  const inputs = [
    input("a", ["capA/v1"], ["capB/v1"]),
    input("b", ["capB/v1"], ["capA/v1"]),
  ];
  assert.throws(
    () => matchCapabilities(inputs),
    (e) => {
      assert.equal(e.code, "cycle");
      assert.ok(e.message.includes("→"), "renders the cycle path");
      return true;
    },
  );
});

// ── input hygiene ─────────────────────────────────────────────────────────
test("duplicate input names are rejected", () => {
  assert.throws(
    () => matchCapabilities([input("dup", ["a/v1"]), input("dup", ["b/v1"])]),
    (e) => e.code === "duplicate-input",
  );
});

test("an input without a usable name is rejected", () => {
  assert.throws(() => matchCapabilities([{ provides: [] }]), (e) => e.code === "bad-input");
  assert.throws(() => matchCapabilities([{ name: "" }]), (e) => e.code === "bad-input");
});

test("a non-array input set is rejected rather than coerced", () => {
  assert.throws(() => matchCapabilities(null), (e) => e.code === "bad-input");
});

// ── the happy path ────────────────────────────────────────────────────────
test("a satisfiable lattice resolves to explicit bindings", () => {
  const inputs = [
    input("mache", ["cloister/code-intelligence/v1"]),
    input("rosary", ["cloister/beads/v1"], ["cloister/code-intelligence/v1"]),
    input("worker", [], ["cloister/beads/v1"]),
  ];
  const { bindings } = matchCapabilities(inputs);
  assert.deepEqual(bindings, [
    { consumer: "rosary", capability: "cloister/code-intelligence/v1", provider: "mache" },
    { consumer: "worker", capability: "cloister/beads/v1", provider: "rosary" },
  ]);
});

test("inputs with neither provides nor requires are inert, not errors", () => {
  const { bindings } = matchCapabilities([input("standalone")]);
  assert.deepEqual(bindings, []);
});

test("the real cluster.toml inputs resolve (currently no declared lattice)", async () => {
  // Live guard: today no input declares provides/requires, so the matchmaker
  // must be a clean no-op rather than throwing. When a lattice IS declared,
  // this test starts proving the shipped cluster actually resolves.
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("smol-toml");
  const raw = parse(readFileSync("cluster.toml", "utf8"));
  const inputs = Object.entries(raw.inputs ?? {}).map(([name, v]) => ({
    name,
    provides: v.provides ?? [],
    requires: v.requires ?? [],
  }));
  const { bindings } = matchCapabilities(inputs);
  assert.ok(Array.isArray(bindings));
});

// ── substrate-provided capabilities ───────────────────────────────────────
test("a capability the SUBSTRATE provides satisfies a requires", () => {
  // Regression: cloister implements some capabilities in its own src/ rather
  // than delegating to an input (ADR-0024's credential-isolation, by the vault
  // proxy). Modelling only inputs as providers made a CORRECT declaration look
  // unsatisfiable — wiring the build gate surfaced it via a real fixture that
  // declares requires = ["cloister/credential-isolation/v1"].
  const inputs = [input("rosary", [], ["cloister/credential-isolation/v1"])];
  const { bindings } = matchCapabilities(inputs, {
    substrateProvides: ["cloister/credential-isolation/v1"],
  });
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].provider, "<substrate>");
});

test("substrate provision does NOT mask a genuinely missing capability", () => {
  assert.throws(
    () =>
      matchCapabilities([input("x", [], ["cloister/not-provided/v1"])], {
        substrateProvides: ["cloister/credential-isolation/v1"],
      }),
    (e) => e.code === "unsatisfied",
  );
});

test("an input ALSO providing a substrate capability is ambiguous, not silently shadowed", () => {
  const inputs = [
    input("impostor", ["cloister/credential-isolation/v1"]),
    input("consumer", [], ["cloister/credential-isolation/v1"]),
  ];
  assert.throws(
    () => matchCapabilities(inputs, { substrateProvides: ["cloister/credential-isolation/v1"] }),
    (e) => e.code === "ambiguous",
  );
});
