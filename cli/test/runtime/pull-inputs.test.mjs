// cli/test/runtime/pull-inputs.test.mjs
//
// Run with:  node --test cli/test/runtime/pull-inputs.test.mjs
//
// Tests for the lock walk in artifacts-pull.mjs (collectOciRefs), and for
// the command, run as
// `cloister artifacts pull` with a container runtime that records what it is
// asked to pull.
// cli/test/runtime/runtime-tool-stops.test.mjs holds what stops a pull.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectOciRefs,
  parsePullArgs,
  validatePullSafety,
  isAffirmative,
  selectOciRefs,
  detectRuntime,
} from "../../commands/artifacts-pull.mjs";
import { resolveComposeCmd } from "../../commands/cluster.mjs";
import { engineFor } from "../../lib/cluster/compose-up.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLOISTER = resolve(HERE, "../../..", "bin", "cloister.mjs");

// ── collectOciRefs: the lock's images, as every command reads the lock ───
// (`ociImageRef` gives each input's reference, by the ADR-0038 precedence:
// cli/test/runtime/oci-artifact.test.mjs.)

const D = (c) => `sha256:${c.repeat(64)}`;

test("collectOciRefs: one row per input; ref null when no oci; pinned only for digest", () => {
  const doc = {
    inputs: {
      llo:    { sha256: D("1"), oci: { identifier: "ghcr.io/org/llo", version: "0.5.6", unresolved: "unauthorized" } },
      pinned: { sha256: D("2"), oci: { identifier: "ghcr.io/org/x", digest: D("d") } },
      mache:  { sha256: D("3") }, // no oci
    },
  };
  const rows = collectOciRefs(doc);
  assert.deepEqual(rows, [
    { name: "llo",    ref: "ghcr.io/org/llo:0.5.6",   pinned: false },
    { name: "pinned", ref: `ghcr.io/org/x@${D("d")}`, pinned: true },
    { name: "mache",  ref: null,                       pinned: false },
  ]);
});

test("collectOciRefs: a multi-image producer's bundle images are pulled too, each once", () => {
  // compose runs notme-proxy from its [[inputs.notme.ociBundles]] row with
  // pull_policy: never; reading only [inputs.notme.oci] left it unpulled.
  const doc = {
    inputs: {
      notme: {
        oci: { identifier: "ghcr.io/org/notme", digest: D("a") },
        ociBundles: [
          { bundle: "notme-identity", identifier: "ghcr.io/org/notme", digest: D("a") },
          { bundle: "notme-proxy", identifier: "ghcr.io/org/notme-proxy", digest: D("b") },
        ],
      },
      // A producer whose own oci is absent: no "has no oci image" row for it.
      split: { ociBundles: [{ bundle: "s", identifier: "ghcr.io/org/s", version: "1.0", unresolved: "absent" }] },
    },
  };
  assert.deepEqual(collectOciRefs(doc), [
    { name: "notme", ref: `ghcr.io/org/notme@${D("a")}`, pinned: true },
    { name: "notme", bundle: "notme-proxy", ref: `ghcr.io/org/notme-proxy@${D("b")}`, pinned: true },
    { name: "split", bundle: "s", ref: "ghcr.io/org/s:1.0", pinned: false },
  ]);
});

test("collectOciRefs: two producers naming one bundle are refused, as compose refuses them", () => {
  const doc = { inputs: {
    a: { ociBundles: [{ bundle: "b", identifier: "ghcr.io/x/b", digest: D("1") }] },
    c: { ociBundles: [{ bundle: "b", identifier: "ghcr.io/y/b", digest: D("2") }] },
  } };
  assert.throws(() => collectOciRefs(doc), /\[\[inputs\.c\.ociBundles\]\] row 1 \(bundle "b"\): \[\[inputs\.a\.ociBundles\]\] row 1 names the same bundle/);
});

test("collectOciRefs: a lock with no inputs pulls nothing", () => {
  assert.deepEqual(collectOciRefs({}), []);
  assert.deepEqual(collectOciRefs({ inputs: {} }), []);
});

test("collectOciRefs: each operator image the lock pins is pulled by its digest alone (ADR-0083 §2)", () => {
  const lock = {
    inputs: { mache: { oci: { identifier: "ghcr.io/acme/mache", version: "1", digest: D("b") } } },
    images: [{ ref: "ghcr.io/acme/api:1.4", digest: D("a") }, { ref: "docker.io/redis:7", digest: D("a") }],
  };
  const rows = collectOciRefs(lock);
  assert.deepEqual(rows.filter((r) => r.image), [
    { name: "ghcr.io/acme/api:1.4", ref: `ghcr.io/acme/api@${D("a")}`, pinned: true, image: true },
    { name: "docker.io/redis:7", ref: `docker.io/redis@${D("a")}`, pinned: true, image: true },
  ]);
  // Naming inputs pulls only theirs.
  assert.deepEqual(selectOciRefs(rows, ["mache"]).map((r) => r.name), ["mache"]);
  // A row whose digest is not sha256 was skipped, so the image was not pulled
  // and nothing said so: the lock is refused, naming it.
  lock.images.push({ ref: "ghcr.io/acme/bad:1", digest: "sha256:short" });
  assert.throws(() => collectOciRefs(lock), {
    message: /\n {2}- \[\[images\]\] row 3 \(ref "ghcr\.io\/acme\/bad:1"\): its digest "sha256:short" is not a sha256 digest/,
  });
});

test("detectRuntime: the store `cluster up` starts from, by its own rule", (t) => {
  // On a machine with docker and podman, `cluster up` drives podman compose;
  // pulling into docker's store left an offline `cluster up` without its images.
  const bin = mkdtempSync(join(tmpdir(), "pull-runtimes-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const name of ["docker", "podman"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  const env = { PATH: bin };
  assert.equal(detectRuntime(env), "podman");
  assert.equal(detectRuntime(env), engineFor(resolveComposeCmd({ env }), env));
  assert.equal(detectRuntime({ ...env, COMPOSE_CMD: "docker compose" }), "docker");
  assert.equal(detectRuntime({ ...env, CONTAINER_CMD: "another-engine" }), "another-engine");
  assert.equal(detectRuntime({}), null);
});

// ── consent + immutable-artifact policy ──────────────────────────────

test("parsePullArgs: safe defaults require interactive confirmation and immutable refs", () => {
  assert.deepEqual(parsePullArgs([]), {
    printOnly: false,
    yes: false,
    allowUnpinned: false,
    inputs: [],
    dir: ".",
  });
});

test("parsePullArgs: automation and explicit downgrade are separate flags", () => {
  assert.deepEqual(parsePullArgs(["mache", "--yes", "--allow-unpinned"]), {
    printOnly: false,
    yes: true,
    allowUnpinned: true,
    inputs: ["mache"],
    dir: ".",
  });
});

test("parsePullArgs: unknown flags fail loud, in the declared parser's words", () => {
  assert.throws(() => parsePullArgs(["--surprise"]), /unknown option "--surprise" for `cloister artifacts pull`/);
});

test("parsePullArgs: -y is --yes, and inputs may sit among the flags", () => {
  assert.deepEqual(parsePullArgs(["llo", "-y", "mache", "--print"]), {
    printOnly: true,
    yes: true,
    allowUnpinned: false,
    inputs: ["llo", "mache"],
    dir: ".",
  });
});

test("validatePullSafety: digest-pinned rows are accepted", () => {
  assert.doesNotThrow(() => validatePullSafety([
    { name: "mache", ref: "ghcr.io/art/mache@sha256:abc", pinned: true },
  ], { allowUnpinned: false }));
});

test("validatePullSafety: mutable refs are rejected by default", () => {
  assert.throws(
    () => validatePullSafety([
      { name: "llo", ref: "ghcr.io/art/llo:0.8.0", pinned: false },
    ], { allowUnpinned: false }),
    /refusing 1 mutable artifact reference.*--allow-unpinned/s,
  );
});

test("validatePullSafety: explicit downgrade permits mutable refs", () => {
  assert.doesNotThrow(() => validatePullSafety([
    { name: "llo", ref: "ghcr.io/art/llo:0.8.0", pinned: false },
  ], { allowUnpinned: true }));
});

test("isAffirmative: only an explicit yes proceeds", () => {
  for (const answer of ["y", "Y", "yes", " YES "]) {
    assert.equal(isAffirmative(answer), true, answer);
  }
  for (const answer of ["", "n", "no", "sure", "1"]) {
    assert.equal(isAffirmative(answer), false, answer);
  }
});

test("selectOciRefs scopes acquisition without weakening unrelated mutable refs", () => {
  const rows = [
    { name: "llo", ref: "ghcr.io/art/llo:latest", pinned: false },
    { name: "mache", ref: "ghcr.io/art/mache@sha256:abc", pinned: true },
  ];
  assert.deepEqual(selectOciRefs(rows, ["mache"]), [rows[1]]);
  assert.throws(() => selectOciRefs(rows, ["unknown"]), /unknown input/);
});

test("selectOciRefs keeps every image of a selected input", () => {
  const rows = [
    { name: "notme", ref: "ghcr.io/art/notme@sha256:aa", pinned: true },
    { name: "notme", bundle: "notme-proxy", ref: "ghcr.io/art/notme-proxy@sha256:bb", pinned: true },
    { name: "mache", ref: "ghcr.io/art/mache@sha256:cc", pinned: true },
  ];
  assert.deepEqual(selectOciRefs(rows, ["notme"]), rows.slice(0, 2));
  assert.throws(() => selectOciRefs(rows, ["notme", "nope"]), /unknown input selection: nope$/);
});

/** What the lock records of the input `name`, whose server.json is a file of another machine's. */
const inputRow = (name) => `[inputs.${name}]\nref = "file:///${name}/server.json"\nfetchedFrom = "file:///${name}/server.json"`;

/** A cluster.toml that declares the input `name`, its lock, and a stand-in for the container runtime. */
function withPullFixture({ name = "tool", pinned = true, lockText }, fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "cloister-pull-"));
  const toml = resolve(dir, "cluster.toml");
  const lock = resolve(dir, "cluster.lock.toml");
  const runtime = resolve(dir, "fake-runtime");
  const log = resolve(dir, "pull.log");
  const oci = pinned
    ? `identifier = "ghcr.io/art/tool"\ndigest = "${D("a")}"`
    : 'identifier = "ghcr.io/art/tool"\nversion = "1.2.3"\nunresolved = "unauthorized"';
  writeFileSync(toml, [
    "[metadata]", 'name = "pull"', 'version = "0.0.0"', "", `[inputs.${name}]`, `ref = "file:///${name}/server.json"`,
    ...(pinned ? [] : ['mutableTagReason = "its registry gave no digest"']), "",
  ].join("\n"));
  writeFileSync(lock, lockText ?? `schema = "cloister/lockfile/v2"\n${inputRow(name)}\n[inputs.${name}.oci]\n${oci}\n`);
  writeFileSync(runtime, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PULL_LOG"\n');
  chmodSync(runtime, 0o755);
  try {
    fn({ dir, toml, lock, runtime, log });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPull(args, fixture) {
  return spawnSync(process.execPath, [CLOISTER, "artifacts", "pull", "--dir", fixture.dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      CONTAINER_CMD: fixture.runtime,
      PULL_LOG: fixture.log,
    },
  });
}

test("non-interactive invocation downloads nothing without --yes", () => {
  withPullFixture({ pinned: true }, (fixture) => {
    const r = runPull([], fixture);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /without confirmation.*--yes/s);
    assert.equal(existsSync(fixture.log), false);
  });
});

test("--yes materializes the exact digest-pinned reference", () => {
  withPullFixture({ pinned: true }, (fixture) => {
    const r = runPull(["--yes"], fixture);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      readFileSync(fixture.log, "utf8"),
      `pull ghcr.io/art/tool@${D("a")}\n`,
    );
  });
});

test("a machine with neither engine `cluster up` drives is told which were looked for", () => {
  withPullFixture({ pinned: true }, (fixture) => {
    const r = spawnSync(process.execPath, [CLOISTER, "artifacts", "pull", "--yes", "--dir", fixture.dir], { encoding: "utf8", env: { PATH: fixture.dir } });
    assert.deepEqual([r.status, r.stderr], [2, "cloister artifacts pull: no container runtime found (tried podman, docker; set CONTAINER_CMD to override)\n"]);
  });
});

test("--yes pulls every image a multi-image producer pins, naming each bundle's", () => {
  const lockText = [
    'schema = "cloister/lockfile/v2"',
    inputRow("notme"),
    "[inputs.notme.oci]",
    'identifier = "ghcr.io/art/notme"',
    `digest = "${D("a")}"`,
    "[[inputs.notme.ociBundles]]",
    'bundle = "notme-identity"',
    'identifier = "ghcr.io/art/notme"',
    `digest = "${D("a")}"`,
    "[[inputs.notme.ociBundles]]",
    'bundle = "notme-proxy"',
    'identifier = "ghcr.io/art/notme-proxy"',
    `digest = "${D("b")}"`,
    "",
  ].join("\n");
  withPullFixture({ name: "notme", lockText }, (fixture) => {
    const r = runPull(["--yes", "notme"], fixture);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`notme (bundle notme-proxy) → ghcr.io/art/notme-proxy@${D("b")}`), r.stdout);
    assert.equal(
      readFileSync(fixture.log, "utf8"),
      `pull ghcr.io/art/notme@${D("a")}\npull ghcr.io/art/notme-proxy@${D("b")}\n`,
    );
  });
});

test("a lock no command reads is refused, naming the file and each row, and nothing is pulled", () => {
  // The pull read the lock its own way: a row with no bundle, or a digest
  // that is not sha256, was skipped, so an image the lock names went unpulled.
  const lockText = [
    'schema = "cloister/lockfile/v2"',
    "[inputs.tool.oci]",
    'identifier = "ghcr.io/art/tool:1.2"',
    `digest = "${D("a")}"`,
    "[[images]]",
    'ref = "ghcr.io/art/api:1"',
    'digest = "sha256:abc"',
    "",
  ].join("\n");
  withPullFixture({ lockText }, (fixture) => {
    const r = runPull(["--yes"], fixture);
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.startsWith(`cloister artifacts pull: ${fixture.lock} is not read: no writer of the lock writes these rows`), r.stderr);
    assert.match(r.stderr, /\n {2}- \[\[images\]\] row 1 \(ref "ghcr\.io\/art\/api:1"\): its digest "sha256:abc" is not a sha256 digest/);
    assert.match(r.stderr, /\n {2}- \[inputs\.tool\.oci\]: its identifier "ghcr\.io\/art\/tool:1\.2" writes a tag/);
    assert.equal(existsSync(fixture.log), false);
  });
  withPullFixture({ lockText: "schema = \"cloister/lockfile/v2\"\n[inputs.tool\n" }, (fixture) => {
    const r = runPull(["--yes"], fixture);
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.startsWith(`cloister artifacts pull: ${fixture.lock} is not read: it is not TOML: `), r.stderr);
    assert.equal(existsSync(fixture.log), false);
  });
});

test("--yes alone does not authorize a mutable artifact downgrade", () => {
  withPullFixture({ pinned: false }, (fixture) => {
    const r = runPull(["--yes"], fixture);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refusing 1 mutable artifact reference/);
    assert.equal(existsSync(fixture.log), false);
  });
});

test("--allow-unpinned and --yes visibly downgrade and pull", () => {
  withPullFixture({ pinned: false }, (fixture) => {
    const r = runPull(["--allow-unpinned", "--yes"], fixture);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING.*mutable artifact references/s);
    assert.equal(
      readFileSync(fixture.log, "utf8"),
      "pull ghcr.io/art/tool:1.2.3\n",
    );
  });
});

test("a container runtime that cannot start fails each pull, and says why", () => {
  withPullFixture({ pinned: true }, (fixture) => {
    const r = runPull(["--yes"], { ...fixture, runtime: resolve(fixture.dir, "no-such-runtime") });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^cloister artifacts pull: could not start \S*no-such-runtime: spawn \S*no-such-runtime ENOENT$/m);
    assert.ok(r.stderr.includes(`1 image(s) failed to pull: ghcr.io/art/tool@${D("a")}`), r.stderr);
  });
});
