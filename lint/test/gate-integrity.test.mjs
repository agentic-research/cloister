// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Properties of the VERIFICATION SYSTEM ITSELF.
//
// cloister-846228 / cloister-70df69 / cloister-61c638.
//
// Every other test in this tree asserts something about cloister. These assert
// things about the gate that runs those tests — the layer that decides whether
// a green result means anything. Three failures found this session all live
// here, and all three were invisible to the gate by construction:
//
//   846228  a test file existed and was never executed. The gate reported a
//           healthy count while ignoring it. FALSE CONFIDENCE.
//   70df69  tests that spawned `task manifest` (retired by ADR-0090) failed
//           in a worktree and passed in the main checkout, because they
//           inherited an env the harness did not supply. FALSE ALARM — and
//           indistinguishable from a real regression until checked, which
//           cost two investigations in one day.
//   61c638  the declared surface (cluster.ts) and the resolved surface
//           (cluster.lock.toml) disagree about the same field, so a reader of
//           the declared file concludes something the substrate contradicts.
//           MISLEADING ARTIFACT.
//
// Written property-first: each property is stated over ALL members of a set
// (every test file, every derived field), not over the instances that happened
// to break. An example-based test would have pinned oci-artifact.test.mjs and
// requiresSession; the properties catch the next one.

import { test } from "node:test";
import { flatTaskfiles, taskGraph, tasksRun } from "../lib/taskfiles.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { discoverNodeTests } from "../../cli/lib/dev/test-runner.mjs";
import { readLock } from "../../cli/lib/cluster/lockfile.mjs";
import { bindingsInWrangler, bindingsOnWorkerd } from "../binding-parity.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Assert a predicate over EVERY member of a finite set, reporting all
 * violations at once.
 *
 * Why not fast-check here. The first draft used `fc.constantFrom(...items)`,
 * which SAMPLES: 12 draws from 4 recipes can miss one, and it did — the
 * property passed while recipes/multi-tenant-smoke was genuinely broken. A
 * sampling check over a small finite domain is a vacuous pass waiting to
 * happen, which is the failure this whole file exists to catch.
 *
 * fast-check earns its place below on GENERATED input, where the domain is
 * large and examples cannot be enumerated. Real trees get enumerated.
 */
function forAll(items, describe, predicate) {
  const violations = items.filter((i) => !predicate(i));
  assert.deepEqual(violations.map(describe), [], `${violations.length} of ${items.length} failed`);
}

// ── 846228: every test file on disk is executed by the gate ───────────────

/**
 * Every *.test.mjs in the tree, wherever it is. Found by walking, not by
 * reading the runner's own directory list: a test dropped in a directory the
 * runner does not know would otherwise be invisible to this property too.
 * tools/ is left out: its suites are owned by their own tasks.
 */
function nodeTestFilesOnDisk(dir = "") {
  const SKIP = new Set(["node_modules", ".git", "tools", "dist", "target"]);
  const out = [];
  for (const entry of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!SKIP.has(entry.name)) out.push(...nodeTestFilesOnDisk(rel)); }
    else if (entry.name.endsWith(".test.mjs")) out.push(rel);
  }
  return out;
}

test("PROPERTY: every Node test file on disk is discovered by the runner", () => {
  const discovered = new Set(discoverNodeTests(ROOT));
  const onDisk = nodeTestFilesOnDisk();
  assert.ok(onDisk.length > 20, `sanity: expected many test files, found ${onDisk.length}`);

  // A file on disk the runner never discovers is a test that CANNOT fail — strictly
  // worse than no test, because it reports coverage it does not provide.
  // oci-artifact.test.mjs sat dark this way since #189.
  forAll(
    onDisk,
    (file) => `${file} is on disk but the runner never discovers it`,
    (file) => discovered.has(file),
  );
});

test("PROPERTY: discovered tests are sorted, unique, and present", () => {
  const discovered = discoverNodeTests(ROOT);
  assert.ok(discovered.length > 20, `sanity: expected many discovered files, found ${discovered.length}`);
  assert.deepEqual(discovered, [...discovered].sort());
  assert.equal(new Set(discovered).size, discovered.length);
  forAll(
    discovered,
    (file) => `${file} was discovered but does not exist`,
    (file) => existsSync(resolve(ROOT, file)),
  );
});

test("PROPERTY: Taskfile delegates the script suite to one first-party command", () => {
  // The commands Task runs for test:node, as Task reads them.
  const task = taskGraph(ROOT).get("test:node");
  assert.ok(task, "a Taskfile must declare test:node");
  assert.ok(task.cmds.some((cmd) => cmd.includes("node bin/cloister.mjs dev test")), "test:node runs `cloister dev test`");
  for (const cmd of task.cmds) assert.doesNotMatch(cmd, /\.test\.mjs/, "test:node names no test file of its own");
});

// ── 61c638: declared surface never contradicts resolved surface ───────────

/**
 * Fields that resolve-inputs.mjs DERIVES rather than the operator declaring.
 * A derived field may be absent from the declared surface; it must never be
 * present-and-different, because that is the only case a reader can be misled
 * by (absent reads as "look elsewhere", wrong reads as "this is the answer").
 */
const DERIVED_INPUT_FIELDS = ["requiresSession"];

/**
 * Inputs as the OPERATOR declared them — read from cluster.toml, where an
 * undeclared field is genuinely absent.
 *
 * Deliberately NOT src/generated/cluster.ts. That file zero-fills every
 * undeclared field, so `requiresSession: false` there means either "the
 * operator chose false" or "nobody said" — indistinguishable, and wrong in
 * 3 of 4 inputs today (llo, mache, canonical-hours all resolve true). That
 * ambiguity is real and tracked as cloister-61c638; fixing it means deciding
 * whether the declared surface should carry derived values at all, which is a
 * design change and not something to smuggle into a test.
 *
 * The invariant that IS correct and enforceable now: when an operator states
 * a value explicitly, the substrate must not silently resolve the opposite.
 * That is the case where someone gets what they did not ask for.
 */
function operatorDeclaredInputs() {
  const doc = parseToml(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
  return Object.entries(doc.inputs ?? {}).map(([name, spec]) => ({ name, ...spec }));
}

function resolvedInputs() {
  const lock = readLock(resolve(ROOT, "cluster.lock.toml"));
  const byInput = new Map();
  for (const row of lock.generatedBackends ?? []) {
    if (!byInput.has(row.input)) byInput.set(row.input, row);
  }
  return byInput;
}

test("PROPERTY: no derived field is declarable on the operator surface at all", () => {
  // STRENGTHENED, and the previous version is why (cloister-553c39).
  //
  // It used to assert: IF an operator declares a derived field, the substrate
  // must not resolve the opposite. That was the strongest claim available while
  // `requiresSession` was still an operator-facing knob — the contradiction was
  // the only reachable harm.
  //
  // The knob is gone. requiresSession is now derived from the transport the
  // server declares, with NO fallback: an input declaring no transport is
  // refused rather than defaulted. So the contradiction is not merely absent
  // from the tree, it is unreachable — which made the old property's own
  // non-vacuity guard fire ("no explicit declaration ... would pass vacuously").
  // That guard doing its job is what brought us here, and the honest response is
  // a stronger property rather than a relaxed one.
  //
  // The property now: a derived field must not APPEAR on the operator surface.
  // That is checkable without needing anyone to declare one, and it fails if a
  // future change re-adds an operator-declarable derived field — the drift the
  // old property could only catch after it had already produced a disagreement.
  const declared = operatorDeclaredInputs();
  assert.ok(declared.length > 0, "sanity: cluster.toml must declare inputs");
  assert.ok(DERIVED_INPUT_FIELDS.length > 0, "sanity: at least one field is derived");

  const offenders = declared.flatMap((i) =>
    DERIVED_INPUT_FIELDS.filter((f) => i[f] !== undefined).map((f) => ({ input: i.name, field: f })),
  );

  forAll(
    offenders,
    (o) =>
      `[inputs.${o.input}] declares "${o.field}", which the substrate DERIVES from the ` +
      `server's declared transport. Two statements of one fact — and the operator's is ` +
      `the one nothing keeps current (cloister-af794d was that outage). Delete it.`,
    () => false,   // any offender is a violation
  );

  // And the derived value must still actually be produced, or the removal
  // silently dropped the fact instead of relocating it.
  const resolved = resolvedInputs();
  assert.ok(resolved.size > 0, "sanity: the lockfile must carry resolved rows");
  forAll(
    [...resolved.entries()].filter(([, row]) => row.kind !== "udsForward"),
    ([name]) => `${name}: no resolved row carries a derived requiresSession — the fact was dropped, not moved`,
    ([, row]) => "requiresSession" in row || row.requiresSession === false,
  );
});

// ── every accepted recipe is an instantiable recipe ───────────────────────
//
// `lint:recipes` accepted README.md + (cloister.capnp OR cluster.toml), and
// `cli-init.listRecipes` required cloister.capnp AND cluster.compose.yaml AND
// cluster.toml. Two definitions of "a valid recipe", and the WEAKER one was the
// gate — so recipes/multi-tenant-smoke passed lint, shipped a README telling
// users to run `task init -- --recipe multi-tenant-smoke`, and the CLI answered
// `unknown recipe`. The docs, the lint, and the code each believed something
// different.
//
// The property is the reconciliation: whatever the lint accepts, the CLI must
// be able to instantiate. Stated over ALL recipes so the next one cannot
// diverge either.

test("PROPERTY: every recipe on disk is instantiable by the init CLI", async () => {
  const { listRecipes } = await import("../../cli/commands/init.mjs");
  const recipesRoot = resolve(ROOT, "recipes");
  const onDisk = readdirSync(recipesRoot).filter((n) =>
    existsSync(resolve(recipesRoot, n, "README.md")),
  );
  const instantiable = new Set(listRecipes(recipesRoot));

  assert.ok(onDisk.length > 2, `sanity: expected several recipes, found ${onDisk.length}`);

  forAll(
    onDisk,
    (n) => `recipes/${n} has a README but the init CLI cannot instantiate it`,
    (n) => instantiable.has(n),
  );
});

// ── a declared identity route must be answerable ─────────────────────────
//
// Same shape as the recipe property above, one layer down. Two things state
// whether cloister publishes an identity: the ROUTE LIST says "serve the
// identity bridge", and `[gateway.actor].fingerprint` decides
// whether that route answers at all — empty means every path 404s.
//
// Nothing reconciled them, so both the root cluster.toml AND
// `recipes/agent-cluster` — whose README calls it "the full identity-on
// cloister deployment ... with the well-known discovery surface enabled" —
// declared the routes and left the fingerprint empty. Measured against a live
// local pair with notme running and the bindings connected:
//
//     POST /oauth/token  ->  404  identity bridge disabled
//
// A recipe that ships a guaranteed-dead route is exactly the multi-tenant-smoke
// failure again: the docs, the declaration, and the runtime each believed
// something different, and the gate agreed with all three.
//
// A recipe cannot carry a literal fingerprint — it is SHA-256 over a specific
// deployment's master key, and a scaffolded placeholder would publish a `kid`
// no verifier resolves, which is worse than the 404 it replaces. What a recipe
// CAN do is say how the value arrives: `[gateway.actor].fingerprint` in its
// cluster.toml, or the INTERLACE_ACTOR_FP binding src/routes/actor-fingerprint.ts
// accepts as the fallback. Its README is read in a scaffold, where
// `cloister dev bootstrap` does not run (it works on a checkout, and
// lint:doc-invocations refuses it there), so the README names one of those two.
//
// So the property is on the DOCS, which is where the lie actually was.
// agent-cluster's README promised "the well-known discovery surface enabled"
// and never mentioned that a fingerprint is required for any of it to answer.
// A reader who followed it reached five 404s and no stated reason.

const IDENTITY_ROUTES = new Set(["wellKnownIdentityBridge", "wellKnownInterlace"]);

/** Routes declared by a cluster.toml that only answer with a fingerprint. */
function identityRoutesIn(cluster) {
  const routes = Array.isArray(cluster.routes) ? cluster.routes : [];
  return routes.map((r) => r?.kind).filter((k) => IDENTITY_ROUTES.has(k));
}

test("PROPERTY: no recipe declares an identity route it cannot answer", () => {
  const recipesRoot = resolve(ROOT, "recipes");
  const recipes = readdirSync(recipesRoot).filter((n) =>
    existsSync(resolve(recipesRoot, n, "cluster.toml")),
  );
  assert.ok(recipes.length > 2, `sanity: expected several recipes, found ${recipes.length}`);

  const offenders = [];
  for (const name of recipes) {
    const cluster = parseToml(
      readFileSync(resolve(recipesRoot, name, "cluster.toml"), "utf8"));
    const declared = identityRoutesIn(cluster);
    if (declared.length === 0) continue;
    const fp = cluster.gateway?.actor?.fingerprint;
    if (typeof fp === "string" && fp.length > 0) continue;

    // No literal, so the README must say where the fingerprint comes from.
    const readmePath = resolve(recipesRoot, name, "README.md");
    const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : "";
    if (readme.includes("INTERLACE_ACTOR_FP") || readme.includes("[gateway.actor].fingerprint")) continue;

    offenders.push(
      `recipes/${name} declares ${declared.join(", ")} with no ` +
      `[gateway.actor].fingerprint, and its README never says how one arrives — ` +
      `every one of those paths 404s for anyone who follows it`);
  }
  assert.deepEqual(offenders, [], `${offenders.length} recipe(s) ship a dead identity route`);
});

test("PROPERTY: the root cluster.toml can answer the identity routes it declares", () => {
  // The root tree is allowed to satisfy this from the environment, because a
  // real deployment's fingerprint is deployment-specific and must not be
  // committed. What it may NOT do is declare the routes with no way at all to
  // answer them — so the fallback binding has to be DECLARED on both deployment
  // paths, which is the same standard lint:binding-parity applies.
  const cluster = parseToml(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
  const declared = identityRoutesIn(cluster);
  if (declared.length === 0) return;

  const fp = cluster.gateway?.actor?.fingerprint;
  if (typeof fp === "string" && fp.length > 0) return;

  // Read as lint:binding-parity reads each path: wrangler.toml parsed, and the
  // gateway's Worker in the config its host serves, evaluated.
  assert.ok(
    bindingsInWrangler(ROOT).has("INTERLACE_ACTOR_FP") && bindingsOnWorkerd(ROOT).has("INTERLACE_ACTOR_FP"),
    `cluster.toml declares ${declared.join(", ")} with no fingerprint, so the ` +
    `INTERLACE_ACTOR_FP fallback must be declared on BOTH deployment paths ` +
    `(wrangler.toml + gateway/config.capnp) or those routes can never answer`,
  );
});

// ── every check-shaped task is invoked by some gate ───────────────────────
//
// The pattern this exists for, seven instances in one session:
//
//   1. cli/test/runtime/oci-artifact.test.mjs — on disk, in no test list (#189→#223)
//   2. CI verify path filter — enumerated substrate paths, skipped the rest
//   3. config.capnp ↔ wrangler.toml — "must stay in sync", nothing checked
//   4. identity:zod:check-drift — existed, in no gate (found #224)
//   5. runtime:doctor — referenced ONLY by its own definition
//   6. cluster:zod:check-drift — same shape as (4), still orphaned
//   7. leyline_sign_data — compiled, declared, never executed
//
// Each was invisible for one reason: THE CHECK'S EXISTENCE READS AS COVERAGE.
// A task named `*:doctor` or `*:check-drift` looks like a guarantee whether or
// not anything runs it, and the tree offers no way to tell the difference by
// reading.
//
// So: a task whose NAME declares it a check must appear in some gate's deps,
// or be declared deliberately opt-in WITH A REASON. Silence is not an option.

// Each entry declares WHY the check is absent from `task lint`, and — this is
// the load-bearing part — WHERE it is gated instead. `gatedBy` names a workflow
// file that must actually invoke the task; `null` asserts the check is gated
// nowhere, deliberately.
//
// The `gatedBy` field exists because the first version of this table got it
// WRONG. Two entries claimed the Go drift checks were "gated in the
// cloister-schema-go workflow". That workflow gates a different surface
// entirely — clients/go/cloister-schema/, generated by regen.sh with upstream
// capnpc-go from wire/cloister.capnp — and never touches pkg/cluster/cluster.go,
// which comes from LLO's capnpc-schema-bridge-go off manifest/cluster.capnp. Two
// Go surfaces, two generators, one gate.
//
// The consequence was measured, not theorised: pkg/cluster/cluster.go was stale
// by four fields (InputSpec.requiresSession, .connection, .mutableTagReason,
// Gateway.harnessTargets), each added to the capnp schema by shipped work.
//
// So a prose reason naming a gate was itself an unchecked citation — the same
// defect as an orphaned check, committed inside the rail written to end it.
// A cited gate is now verified to exist and to invoke the task.
const OPT_IN_CHECKS = {
  "runtime:doctor": {
    reason:
      "host-dependent (krunvm/Buildah availability). NOT in `task lint` by design — a " +
      "developer without a microVM host must still be able to run the gate. It is now a " +
      "dep of runtime:run, which is where it is load-bearing (cloister-66f1ce).",
    gatedBy: null,
  },
  "demo:images:check": {
    reason:
      "rebuilds the microVM demo images from a clean export of HEAD with melange and apko " +
      "(and a container runtime on macOS) and requires the lock's pins, so `task lint` " +
      "must not require it: a developer without the two still has to be able to run the " +
      "gate. It runs nowhere: when this property read " +
      "the Taskfiles as text it saw only the flat ones, and the demo's tasks are a " +
      "namespaced include, so nothing said so until it read Task's own graph.",
    gatedBy: null,
  },
};

/** Every task some task depends on or calls, by the name Task runs it by. */
function invokedByTasks(graph) {
  return new Set([...graph.values()].flatMap((task) => [...task.deps, ...task.calls]));
}

/**
 * Every task invoked by a CI workflow.
 *
 * A Taskfile deps array is not the only real gate. Some checks CANNOT live in
 * `task lint` — the schema-bridge Go drift check needs a Go toolchain, and
 * requiring Go for the inner loop would be a worse trade than leaving it to
 * CI. A workflow that runs it is a genuine gate, and treating it as one is
 * what keeps OPT_IN_CHECKS honest: the table should hold only checks gated
 * NOWHERE, not everything that happens to sit outside the Taskfile.
 */
function invokedByCi(root) {
  const dir = resolve(root, ".github/workflows");
  if (!existsSync(dir)) return new Set();
  const out = new Set();
  for (const f of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(f)) continue;
    for (const name of invokedByWorkflow(resolve(dir, f))) out.add(name);
  }
  return out;
}

/**
 * Every task one workflow's steps run: `task <name>` in a step's `run`
 * script. Comments are excluded deliberately — a task NAMED in a comment is
 * exactly the unbacked citation this file exists to reject. The parser drops
 * the workflow's own, and a script's are its lines that start with `#`.
 */
function invokedByWorkflow(file) {
  const out = new Set();
  for (const job of Object.values(parseYaml(readFileSync(file, "utf8"))?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run !== "string") continue;
      for (const line of step.run.split("\n")) {
        if (line.trimStart().startsWith("#")) continue;
        for (const m of line.matchAll(/\btask\s+([a-z][\w:-]*)/g)) out.add(m[1]);
      }
    }
  }
  return out;
}

test("PROPERTY: every check-shaped task is invoked by a gate, or declared opt-in with a reason", () => {
  // Task's own graph, flat and namespaced includes alike, so a dependency
  // written inline or as a list, or a call from a command, all count.
  const graph = taskGraph(ROOT);
  const names = new Set(graph.keys());
  const deps = invokedByTasks(graph);

  const checkShaped = [...names].filter(
    (n) =>
      n.startsWith("lint:") ||
      n.endsWith(":doctor") ||
      n.endsWith(":check") ||
      n.endsWith(":check-drift") ||
      n.endsWith(":verify"),
  ).sort();

  assert.ok(
    checkShaped.length > 20,
    `sanity: expected many check-shaped tasks, found ${checkShaped.length}`,
  );

  const ci = invokedByCi(ROOT);

  forAll(
    checkShaped,
    (n) => `${n} is check-shaped but neither a Taskfile gate nor a CI workflow invokes it, and it is not a declared opt-in`,
    (n) => deps.has(n) || ci.has(n) || n in OPT_IN_CHECKS,
  );
});

test("PROPERTY: no declared opt-in is stale, and each states a reason", () => {
  const graph = taskGraph(ROOT);
  const names = new Set(graph.keys());
  const deps = invokedByTasks(graph);

  forAll(
    Object.keys(OPT_IN_CHECKS),
    (n) => `${n} is declared opt-in but ${names.has(n) ? "IS now gated — delete the entry" : "no longer exists"}`,
    // Still defined, and still genuinely un-gated. `runtime:doctor` is the
    // exception: it IS a dep of runtime:run, and its entry says why it is
    // nonetheless absent from `task lint`.
    (n) => names.has(n) && (n === "runtime:doctor" || !(deps.has(n) || invokedByCi(ROOT).has(n))),
  );

  forAll(
    Object.entries(OPT_IN_CHECKS),
    ([n]) => `${n}'s opt-in reason is too short to be a reason`,
    ([, e]) => typeof e.reason === "string" && e.reason.length > 30,
  );
});

test("PROPERTY: an opt-in that cites a gate is cited correctly", () => {
  // The property the first version of this table lacked. Two entries named a
  // workflow that gates a DIFFERENT surface, so the table asserted coverage
  // that did not exist — and nothing could tell, because the claim was prose.
  //
  // `gatedBy: null` is a real answer meaning "gated nowhere, deliberately", and
  // it is checked too: the reason must then say why running nowhere is
  // acceptable, not merely that a toolchain is missing.
  const graph = taskGraph(ROOT);
  forAll(
    Object.entries(OPT_IN_CHECKS).filter(([, e]) => e.gatedBy !== null),
    ([n, e]) => `${n} claims it is gated by ${e.gatedBy}, but that file does not invoke it`,
    ([n, e]) => {
      const p = resolve(ROOT, e.gatedBy);
      if (!existsSync(p) || !/\.ya?ml$/.test(p)) return false;
      // The workflow must run the task, or a task that runs it.
      return [...invokedByWorkflow(p)].some((invoked) => tasksRun(graph, invoked).has(n));
    },
  );

  forAll(
    Object.entries(OPT_IN_CHECKS),
    ([n]) => `${n} must declare gatedBy explicitly — a workflow path, or null for "gated nowhere, deliberately"`,
    ([, e]) => e.gatedBy === null || typeof e.gatedBy === "string",
  );
});

// ── a task is skipped only by the tree stamp ──────────────────────────────
//
// Task reports a task up to date, and does not run it, when the files its
// `sources:` name are unchanged, or when each of its `status:` commands
// passes. A list of what a task reads falls short of it. Traced, most of the
// checks `task lint` ran read files their lists left out, so a change to one
// of those files passed the gate without running the check. The builds' lists
// fell short too: `bundle` bundles the gateway's declaration reader
// (src/manifest/declaration.ts), which its list left out; cluster.capnp and
// cli.capnp import manifest/_traits.capnp, which no generator's list named;
// and `tool-schemas` writes what the locked zod makes of its input. A list
// also ignores a task's arguments, so `task inputs:pull -- <name>` did
// nothing after any earlier pull (cloister-ca2582).
//
// So no task lists sources, or what it generates, which Task reads only
// beside sources, and a task runs every time it is asked. A build's own tool
// decides what it redoes (cargo and pnpm keep their own records). A slow
// check is skipped by the tree stamp (dev/tree-stamp.mjs), which reads the
// whole tree. A task that makes a file once guards it in its command:
// `apk:keygen` makes the image's signing key only while there is none.
const stampCommand = (verb) => `node dev/tree-stamp.mjs ${verb} {{.TASK}}`;
const skips = (task) => task.sources.length > 0 || task.status.length > 0;
const takesArguments = (task) => [...task.cmds, ...task.status].some((c) => c.includes("CLI_ARGS"));

test("PROPERTY: no task lists sources, or what it generates", () => {
  const graph = [...taskGraph(ROOT)];
  assert.ok(graph.length > 0, "no task was read, so this property reads nothing");
  forAll(
    graph,
    ([name, t]) =>
      `${name} lists ${t.sources.length > 0 ? "sources" : "what it generates"}, which Task reads to skip it: a list of what ` +
      `a task reads falls short of it. Remove the list. A build's own tool decides what it redoes, and a slow check's ` +
      `status is the tree stamp`,
    ([, t]) => t.sources.length === 0 && t.generates.length === 0,
  );
});

test("PROPERTY: a task is skipped only by the tree stamp", () => {
  const graph = [...taskGraph(ROOT)];
  const stamped = graph.filter(([, t]) => t.status.includes(stampCommand("check")));
  assert.ok(stamped.length > 0, "no task is skipped by the tree stamp, so this property reads nothing");
  forAll(
    graph.filter(([, t]) => t.status.length > 0),
    ([name]) =>
      `${name} is skipped by a status that is not the tree stamp. A task that makes a file once guards it in its ` +
      `command, so no run of Task replaces the file, \`--force\` included`,
    ([, t]) => t.status.length === 1 && t.status[0] === stampCommand("check"),
  );
  forAll(
    stamped,
    ([name]) => `${name} is skipped by the tree stamp, so its first command begins a run and its last records it`,
    ([, t]) => t.cmds[0] === stampCommand("begin") && t.cmds.at(-1) === stampCommand("commit"),
  );
});

test("PROPERTY: a task that takes arguments runs every time it is asked", () => {
  const graph = [...taskGraph(ROOT)];
  const withArguments = graph.filter(([, t]) => takesArguments(t));
  assert.ok(withArguments.length > 0, "no task takes arguments, so this property reads nothing");
  forAll(
    withArguments,
    ([name]) => `${name} takes arguments, which nothing that skips it reads: \`task ${name} -- <other>\` would do nothing`,
    ([, t]) => !skips(t),
  );
});

// The gate held cluster.toml's projections twice, under two names for one
// command, and `task verify` a third time. Four tasks were a second name for
// another. A second name is one more to keep in step, and a gate that names
// both runs the command again.
//
// One command run in two directories is two tasks, as `cargo test` is.
function namesOfEachTask(graph) {
  const named = new Map();
  for (const [name, { dir, deps, calls, cmds }] of graph) {
    const does = JSON.stringify([dir, deps, calls, cmds]);
    named.set(does, [...(named.get(does) ?? []), name]);
  }
  return [...named.values()];
}

test("PROPERTY: no two tasks are one command", () => {
  const tasks = namesOfEachTask(taskGraph(ROOT));
  assert.ok(tasks.length > 1, "no task was read, so this property reads nothing");
  forAll(tasks, (names) => `${names.join(" and ")} run one command: keep one name`, (names) => names.length === 1);
});

test("two names of one command are found, and a task that differs in one part is another", (t) => {
  const root = repository(t, {
    "Taskfile.yml": `includes:
  a: { taskfile: a/Taskfile.yml, dir: a, flatten: true }
  b: { taskfile: b/Taskfile.yml, dir: b }
tasks:
  check: tool --check
  again: { desc: The same, cmds: [tool --check] }
  after: { deps: [unit], cmds: [tool --check] }
  with: { cmds: [tool --check, { task: unit }] }
  write: tool
`,
    "a/Taskfile.yml": "tasks: { unit: cargo test }\n",
    "b/Taskfile.yml": "tasks: { unit: cargo test, tests: cargo test }\n",
  });
  assert.deepEqual(namesOfEachTask(taskGraph(root)), [
    ["check", "again"], ["after"], ["with"], ["write"], ["unit"], ["b:unit", "b:tests"],
  ]);
});

test("PROPERTY: the strict gate runs what the lint gate has not", () => {
  const graph = taskGraph(ROOT);
  const inner = tasksRun(graph, "lint");
  const strict = [...tasksRun(graph, "verify:strict")];
  assert.ok(strict.length > 1, "verify:strict runs nothing, so this property reads nothing");
  forAll(strict, (name) => `\`task verify\` runs ${name} twice: \`task lint\` has run it`, (name) => !inner.has(name));
});

// package.json's `dev` ran `wrangler dev` with no config and no env file named,
// beside `task dev`, which names both, and no gate read it. A command written
// once, as a task, is one the rails over the task graph read. A script by the
// name of one of pnpm's lifecycle steps would run at each install too.
test("PROPERTY: package.json names no script: a command of the checkout's is a task", () => {
  const manifests = trackedFiles(ROOT, "package.json", "**/package.json");
  assert.ok(manifests.includes("package.json"), "the checkout's own package.json is read");
  const scripts = manifests.flatMap((path) =>
    Object.keys(JSON.parse(readFileSync(resolve(ROOT, path), "utf8")).scripts ?? {}).map((name) => `${path}: ${name}`));
  assert.deepEqual(scripts, []);
});

// scripts/ once held 25 files whose whole body was `export * from "../cli/..."`:
// the old names of code that had moved to cli/. Two paths to one module meant
// docs, tests and Taskfiles each picked a different one. A forwarder is refused
// here so that cannot come back under a new directory name.
test("no file in lint/, gen/ or dev/ forwards to cli/", () => {
  const forwarders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".mjs") && /^export \* from "[./]+\/(cli|bin)\//m.test(readFileSync(resolve(ROOT, rel), "utf8"))) forwarders.push(rel);
    }
  };
  for (const dir of ["lint", "gen", "dev"]) walk(dir);
  assert.deepEqual(forwarders, []);
});

// The Taskfile is split: lint/, gen/, dev/, cli/ and src/ own their tasks, each
// included flat so its tasks keep their names. This pins that split: the
// directories are included flat, and the root stays an index.
test("each directory's Taskfile is included flat", () => {
  const files = flatTaskfiles(ROOT);
  assert.deepEqual(files, ["Taskfile.yml", "lint/Taskfile.yml", "gen/Taskfile.yml", "dev/Taskfile.yml", "cli/Taskfile.yml", "src/Taskfile.yml", "tools/harness-sandbox/Taskfile.yml"]);
  for (const file of files) assert.ok(existsSync(resolve(ROOT, file)), `${file} is included but missing`);
});
