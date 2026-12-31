// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The confinement manifest is what a confined run's identity commits to, and
// the one declaration its sandbox applies: `cloister-harness` compiles it into
// the kernel's rules and is given no other list of grants (ADR-0042, amended
// 2026-12-22). These hold the manifest a run writes to that:
//
//   1. It states each grant the run is given, as the run grants it: the path
//      the kernel resolves, read or read-write, a directory with a trailing
//      slash and a file without, and the shim's port as `connectLocal`.
//   2. It is a confinement/v1 document, held to the pinned schema with
//      ADR-0067's validator, whole: it once used a `credentialSource` scheme §5
//      does not close over (cloister-d2ba07) and relative paths (cloister-bd6399).
//   3. The policy the sandbox reads carries it and no second list of grants.
//   4. WHICH repos a run grants changes it, as HOW MANY does: a certificate
//      minted for one run's manifest does not hold another's.
//
// The digest is LLO's BLAKE3 over §7's canonical bytes, taken by the minter and
// checked by cloister-harness, whose crate tests hold its canonicalizer to
// LLO's vectors and each refusal of its compile.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

import {
  buildPolicy, confinementManifest, describeRun, LaunchUsageError, PreconditionError, resolveCompanionWorkers,
  assertPortsFree, resolvePlan,
} from "../../lib/harness/launch.mjs";
import { KEPT_EVERYWHERE } from "../../lib/harness/environment.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { validate } from "../../lib/runtime/json-schema-subset.mjs";
import { freePorts } from "../cluster/free-ports.mjs";

const SCHEMA = JSON.parse(readFileSync(resolve(ROOT, "test/fixtures/llo-confinement-v1/confinement.schema.json"), "utf8"));
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
const NO_SYSTEM = { readDirectories: [], readWriteDirectories: [], readFiles: [] };

/** A file system whose every path is as written: each exists, and none is a link. */
const AS_WRITTEN = {
  realpath: (/** @type {string} */ path) => path,
  stat: (/** @type {string} */ path) => ({ dev: 1n, ino: BigInt(path.length) }),
};

/**
 * @param {string} path @param {"read" | "readwrite"} access @param {"directory" | "file"} type
 */
const grant = (path, access, type) => ({ path, access, type, what: path, workspace: false });

/** A directory of the test's own, by the path the kernel resolves, removed when it ends. */
function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A machine of the test's own, as cli/test/harness/checkout-roots.test.mjs makes one. */
function machine(t) {
  const root = scratch(t, "confinement-shape-root-");
  const home = scratch(t, "confinement-shape-home-");
  const temporary = scratch(t, "confinement-shape-tmp-");
  const deps = {
    env: {},
    homedir: () => home,
    tmpdir: () => temporary,
    getuid: () => 4242,
    systemGrants: () => NO_SYSTEM,
    companionWorkers: () => [],
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    exists: () => true,
    realpathSync: (/** @type {string} */ path) => path,
    resolveNativeHelper: () => "/nonexistent-cloister/libexec/cloister-harness",
    writeFileSync: () => assert.fail("a plan writes nothing"),
    mkdirSync: () => assert.fail("a plan makes nothing"),
  };
  /** @param {string[]} workdirs @param {object} [extra] */
  const plan = (workdirs, extra = {}) => resolvePlan({
    root, targetName: null, setupOnly: true, wantsAudit: true, credentialEnv: {}, shimPort: "8799",
    sandbox: { provider: "nono", workdirs, harnessBin: "/nonexistent-harness/bin/harness" }, ...extra,
  }, deps);
  return { root, home, temporary, deps, plan };
}

/** Whether what a run or its dry run was refused with is the command's fault, in the words of `message`. */
const usageError = (/** @type {string} */ message) => (/** @type {unknown} */ error) => {
  assert.ok(error instanceof LaunchUsageError, String(error));
  assert.equal(error.message, message);
  return true;
};

/** A certificate of the run's and its authority's master, as `buildPolicy` is given them. */
const COMMITMENT = { certDerB64Url: "cert", masterPubB64Std: "master" };

test("the manifest states each grant as the run grants it, and the shim's port", () => {
  // A pinned literal, so a change to how a grant is written has to be
  // deliberate: the digest is committed into every certificate the run
  // issues, and the sandbox compiles exactly this.
  assert.deepEqual(confinementManifest([
    grant("/usr/bin", "read", "directory"),
    grant("/etc/gitconfig", "read", "file"),
    grant("/work/repo", "readwrite", "directory"),
    grant("/home/agent/.harness.json", "readwrite", "file"),
    grant("/", "read", "directory"),
  ], 8799, AS_WRITTEN), {
    version: "cloister/confinement/v1",
    fs: {
      // In the run's order. A directory ends in a slash, as LLO's runtime reads
      // §2 (nono's allow_path), and a file does not (allow_file).
      allow: [
        "/usr/bin/",
        "/etc/gitconfig",
        { path: "/work/repo/", mode: "rw" },
        { path: "/home/agent/.harness.json", mode: "rw" },
        "/",
      ],
    },
    // The one port the agent may dial and may not bind, written as the integer
    // §7 writes a list of one as. No host, no listener, no credential source:
    // the sandbox applies none, and the agent holds no credential.
    network: { connectLocal: 8799 },
  });
});

test("each path is the one the kernel resolves, stated once", (t) => {
  // nono grants the path a grant resolves to, and the sandbox refuses a
  // manifest that names another, so the manifest is written resolved.
  const dir = scratch(t, "confinement-shape-links-");
  mkdirSync(join(dir, "repo"));
  symlinkSync(join(dir, "repo"), join(dir, "link"));
  const manifest = confinementManifest([
    grant(join(dir, "link"), "read", "directory"),
    grant(join(dir, "repo"), "readwrite", "directory"),
    // A path that does not exist yet, the run's scratch directory, is placed by
    // the nearest ancestor that does.
    grant(join(dir, "link", "not-yet"), "readwrite", "directory"),
  ], 8799);
  assert.deepEqual(manifest.fs.allow, [
    // One path granted twice is one entry, read-write if either is.
    { path: `${join(dir, "repo")}/`, mode: "rw" },
    { path: `${join(dir, "repo", "not-yet")}/`, mode: "rw" },
  ]);
});

test("one path granted as a directory and as a file refuses the run", () => {
  assert.throws(
    () => confinementManifest([grant("/x", "read", "directory"), grant("/x", "read", "file")], 8799, AS_WRITTEN),
    (error) => error instanceof PreconditionError && /one path, \/x, granted as a file and as a directory/.test(error.message),
  );
});

test("a run grants something", () => {
  // An empty fs.allow is a valid-looking document that grants nothing: the
  // harness would launch and fail on its first read.
  assert.throws(() => confinementManifest([], 8799, AS_WRITTEN), /grants nothing/);
});

test("a run reads --shim-port as the shim reads the port a run gives it, confined or not", async (t) => {
  const { plan, deps } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  const highest = await plan([repo], { shimPort: "65535" });
  assert.equal(highest.shimPort, 65535);
  assert.deepEqual(highest.confinementManifest.network, { connectLocal: 65535 });
  assert.equal(highest.baseUrl, `http://127.0.0.1:65535/vault/proxy/${highest.target.service}`);
  /** A run that confines nothing, which reads the port all the same. */
  const unconfined = (/** @type {string} */ shimPort) => resolvePlan({
    root: highest.root, targetName: null, setupOnly: true, wantsAudit: true, credentialEnv: {}, sandbox: null, shimPort,
  }, deps);
  assert.equal((await unconfined("9123")).shimPort, 9123);
  // An empty one is no port, and not the default: the command's declaration
  // gives that, to a command line that names none.
  for (const port of ["", "0", "65536", "80a", "-1", "8799.0", "08799", "+8799", " 8799", "1e3"]) {
    const refusal = usageError(
      "--shim-port must be a TCP port from 1 to 65535 written in decimal digits with no leading zero, " +
        `got ${JSON.stringify(port)}`,
    );
    await assert.rejects(plan([repo], { shimPort: port }), refusal);
    await assert.rejects(unconfined(port), refusal);
  }
});

test("a shim port that another of the run's own processes serves at is refused, by a run and its dry run alike", async (t) => {
  const { root, deps } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  /** @param {string} service @param {string | null} dir @param {number} port */
  const companion = (service, dir, port) => ({ binding: service.toUpperCase(), service, envVar: `DIR_${service}`, dir, port });
  // The second is not started: no directory is named for it.
  const beside = { ...deps, companionWorkers: () => [companion("started", "/nonexistent-worker", 8810), companion("absent", null, 8811)] };
  const sandbox = { provider: /** @type {const} */ ("nono"), workdirs: [repo], harnessBin: "/nonexistent-harness/bin/harness" };
  for (const confined of [sandbox, null]) {
    /** @param {string} shimPort @param {boolean} [setupOnly] */
    const asked = (shimPort, setupOnly = false) => {
      const request = { root, targetName: null, setupOnly, wantsAudit: true, credentialEnv: {}, shimPort, sandbox: confined };
      return [resolvePlan(request, beside), describeRun(request, beside)];
    };
    for (const [port, whose] of [["8787", "cloister"], ["8810", "a companion Worker of the run"]]) {
      for (const refused of asked(port)) {
        await assert.rejects(refused, usageError(`--shim-port ${port} is the port ${whose} serves at: name another`));
      }
    }
    // A Worker the run does not start serves nowhere: one with no directory,
    // and any beside a setup check, which starts none.
    await Promise.all([...asked("8811"), ...asked("8810", true)]);
  }
});

test("a run's manifest is a confinement/v1 document", async (t) => {
  const { plan } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  const resolved = await plan([repo]);
  assert.deepEqual(validate(resolved.confinementManifest, SCHEMA), []);
  // Non-vacuity: the validator refuses what §2 and §3 refuse.
  assert.notDeepEqual(validate({ ...resolved.confinementManifest, fs: { allow: ["relative/"] } }, SCHEMA), []);
  assert.notDeepEqual(validate({ ...resolved.confinementManifest, network: { connectLocal: 0 } }, SCHEMA), []);
});

test("a run's manifest is its grants and its shim's port, and an unconfined run has none", async (t) => {
  const { plan, deps } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  const resolved = await plan([repo], { shimPort: "9123" });
  assert.deepEqual(
    resolved.confinementManifest,
    confinementManifest(resolved.sandbox.filesystem.grants, 9123),
  );
  // Every grant, not only the roots: the system's, the harness's state,
  // config file, runtime and install tree, and the run's scratch directory.
  const allow = resolved.confinementManifest.fs.allow.map((/** @type {any} */ entry) => entry.path ?? entry);
  for (const { path, type } of resolved.sandbox.filesystem.grants) {
    assert.ok(allow.includes(type === "directory" ? `${path}/` : path), `${path} is granted and not stated`);
  }
  assert.ok(allow.includes(`${resolved.sandbox.scratchDir}/`), "the run's scratch directory");
  // --no-sandbox confines nothing, so there is nothing to commit to.
  const unconfined = await resolvePlan({
    root: resolved.root, targetName: null, setupOnly: true, wantsAudit: true, credentialEnv: {}, shimPort: "8799", sandbox: null,
  }, deps);
  assert.equal(unconfined.confinementManifest, null);
});

test("WHICH repos a run grants changes its manifest, as HOW MANY does", async (t) => {
  // A certificate commits to one manifest. Were the repos absent from it, one
  // minted for a run over /a would hold a run over /b.
  const { plan } = machine(t);
  const [a, b] = [scratch(t, "confinement-shape-a-"), scratch(t, "confinement-shape-b-")];
  const roots = async (/** @type {string[]} */ workdirs) =>
    (await plan(workdirs)).confinementManifest.fs.allow.filter((/** @type {any} */ entry) =>
      workdirs.some((dir) => entry.path === `${dir}/`));
  assert.deepEqual(await roots([a]), [{ path: `${a}/`, mode: "rw" }]);
  assert.deepEqual(await roots([b]), [{ path: `${b}/`, mode: "rw" }]);
  assert.deepEqual(await roots([a, b]), [{ path: `${a}/`, mode: "rw" }, { path: `${b}/`, mode: "rw" }]);
});

test("the policy carries the manifest, and no second list of grants", async (t) => {
  // The sandbox applied a nono capability manifest of its own, beside the
  // document it checked, and nothing compared the two (ADR-0042, amended
  // 2026-12-22).
  const { plan } = machine(t);
  const resolved = await plan([scratch(t, "confinement-shape-repo-")]);
  const policy = buildPolicy(resolved, COMMITMENT);
  assert.deepEqual(Object.keys(policy).sort(), ["commitment", "env_keep", "env_set", "harness_args", "harness_bin", "manifest"]);
  assert.deepEqual(policy.manifest, resolved.confinementManifest);
  assert.deepEqual(policy.commitment, { cert_der_b64url: "cert", master_pub_b64std: "master" });
  assert.throws(() => buildPolicy({ ...resolved, sandbox: null, confinementManifest: null }, COMMITMENT), /a resolved sandbox/);
});

test("every declared harness's manifest states files, directories and one port, and no credential", async (t) => {
  // Derived from cluster.toml rather than a list here, so a third harness is
  // covered without editing this file. `lint:harness-target-literals` is why no
  // provider name is written down in this test.
  assert.ok(SHIPPED.targets.length >= 1, "cluster.toml must declare at least one harness target");
  const { plan } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  for (const target of SHIPPED.targets) {
    // Each in a mode it declares: audit where it may, else custody with a key,
    // which the vault holds and the manifest never states.
    const audit = target.authModes.includes("audit");
    const key = "fixture-value-not-a-key";
    const { confinementManifest: manifest } = await plan([repo], {
      targetName: target.name, wantsAudit: audit,
      credentialEnv: audit ? {} : { [target.apiKeyEnv]: key },
    });
    assert.deepEqual(Object.keys(manifest).sort(), ["fs", "network", "version"], target.name);
    assert.deepEqual(Object.keys(manifest.network), ["connectLocal"], target.name);
    assert.deepEqual(validate(manifest, SCHEMA), [], target.name);
    assert.ok(!JSON.stringify(manifest).includes(key), `${target.name}: the manifest states no credential`);
  }
});

// ── the set rules belong to the CONFINEMENT, not to one command's flag syntax ──

test("the roots are validated BEFORE the toolchain — the error names the real problem", async () => {
  // Ordering, asserted because it is invisible: resolveSandbox used to resolve
  // the harness executable first, so a nested-root request was reported as
  // "could not resolve claude-code on $PATH" — the wrong problem, behind a
  // 45-second cargo build. A confinement error must not be shadowed by a
  // toolchain one.
  await assert.rejects(
    resolvePlan({
      root: ROOT, targetName: null, setupOnly: true, wantsAudit: false, credentialEnv: {}, shimPort: "8799",
      sandbox: { provider: "nono", workdirs: ["/tmp/x", "/tmp/x/inner"] },
    }, {
      // An environment that names no PATH holds no harness, and there is no
      // confinement helper: either's refusal would be the one reported had the
      // shape not been checked first. The root is this checkout, whose own
      // config sources are not what the test reads.
      env: {},
      exists: () => false,
      loadHarnessConfig,
      assertConfigSourcesSafe: () => {},
      resolveNativeHelper: () => { throw new Error("toolchain reached before the shape was checked"); },
    }),
    /is inside/,
  );
});

// ── relocate, don't narrow ────────────────────────────────────────────────
//
// Two shared writable paths were reachable by anything the harness runs, and
// NEITHER was fixable by narrowing a grant — nono's grants are a UNION, and
// `deny` is a full deny rather than a write-deny. Measured both times.
//
// What works is changing where the bytes live. These assert the resulting
// policy, since the mechanism is only correct if the emitted grants say so.

test("scratch is per-run, and the shared /tmp grant is GONE", async (t) => {
  const repo = scratch(t, "confinement-shape-repo-");
  const shipped = SHIPPED;
  const plan = await resolvePlan({
    // The machine's own system grants, which this test is about, are held to
    // the checkout that serves the run: one at a path none of them reaches.
    root: "/nonexistent-cloister-checkout", targetName: "claude-code", setupOnly: true, wantsAudit: true,
    credentialEnv: {},
    shimPort: "8799",
    sandbox: { provider: "nono", workdirs: [repo], harnessBin: "/usr/bin/true" },
  }, {
    exists: () => true,
    loadHarnessConfig: async () => shipped,
    resolveNativeHelper: () => "/usr/bin/true",
  });
  const policy = buildPolicy(plan, COMMITMENT);
  // The policy grants what the plan's manifest states, and nothing else.
  assert.deepEqual(policy.manifest, plan.confinementManifest);
  const paths = policy.manifest.fs.allow.map((/** @type {any} */ entry) => entry.path ?? entry);

  // The regression this exists for: /tmp was readwrite, so two confined runs
  // shared a path neither declared — a channel between runs.
  assert.ok(!paths.includes("/tmp/"), `/tmp must not be granted; got: ${paths.join(", ")}`);
  assert.ok(!paths.includes("/private/tmp/"), "/private/tmp must not be granted either");

  // …but the harness's OWN per-uid runtime dir must be, or a real launch dies
  // with `EPERM: mkdir '/tmp/claude-501'`. Claude Code uses a FIXED path there,
  // not a TMPDIR lookup, so redirecting scratch does not cover it. `claude
  // doctor` does not hit this — only a full launch does, which is how it
  // reached a user rather than a test.
  // Scoped to one directory, as the kernel resolves it (macOS's /tmp is
  // /private/tmp) — granting /tmp wholesale is what opened the cross-run
  // channel this test exists to keep closed.
  const runtime = paths.find((p) => /^(\/private)?\/tmp\/claude-\d+\/$/.test(p));
  assert.ok(runtime, `the per-uid runtime dir must be granted; got: ${paths.join(", ")}`);

  // …and the replacement must actually exist, or tools lose scratch entirely.
  assert.ok(paths.includes(`${plan.sandbox.scratchDir}/`), "per-run scratch must be granted");
  assert.equal(policy.env_set.TMPDIR, plan.sandbox.scratchDir);
  assert.equal(policy.env_set.TMP, plan.sandbox.scratchDir, "TMP too — tools disagree on which they read");
  assert.equal(policy.env_set.TEMP, plan.sandbox.scratchDir);
});

test("a relocated skills store is granted READ, never readwrite", async () => {
  const { runFilesystem } = await import("../../lib/harness/run-filesystem.mjs");
  const { grants } = runFilesystem({
    workdirs: ["/work"],
    stateDir: "/tmp/state", configFile: "/tmp/state.json", installDir: null,
    skillStore: "/tmp/skillstore", scratchDir: "/tmp/scratch",
  }, {
    runtimeDir: "/tmp/claude-0",
    system: { readDirectories: [], readWriteDirectories: [], readFiles: [] },
  });

  const store = grants.find((g) => g.path === "/tmp/skillstore");
  assert.ok(store, "the relocated store must be granted");
  assert.equal(store.access, "read", "READ — a writable skills tree is the vector this closes");
  // The state dir stays writable; that is the whole point of relocating rather
  // than narrowing. Sessions, history and settings still need it.
  assert.equal(grants.find((g) => g.path === "/tmp/state")?.access, "readwrite");
});

// ── Companion Workers ──────────────────────────────────────────────────────
//
// A real run printed `env.NOTME (notme-bot) Worker local [not connected]`,
// which reads as a broken binding and really means nothing local runs that
// Worker. These assert the SET is DERIVED from wrangler.toml rather than
// hand-listed — a second list is what drifts the first time a binding is
// added — and that the shipped tree's real bindings are covered.

test("companion Workers are derived from wrangler.toml's [[services]]", () => {
  const workers = resolveCompanionWorkers(
    ['[[services]]', 'binding = "A_BINDING"', 'service = "a-worker"', '',
     '[[services]]', 'binding = "B_BINDING"', 'service = "b-worker"'].join("\n"),
    {},
  );
  assert.deepEqual(workers.map((w) => w.service), ["a-worker", "b-worker"]);
  // Absent env → dir null, which the launcher renders as a NAMED warning.
  // Silence is the bug being fixed: [not connected] with no stated cause.
  assert.deepEqual(workers.map((w) => w.dir), [null, null]);
  assert.deepEqual(workers.map((w) => w.envVar),
    ["CLOISTER_WORKER_DIR_A_WORKER", "CLOISTER_WORKER_DIR_B_WORKER"]);
});

test("companion Workers: the env knob supplies the path, and ~ expands", () => {
  const [w] = resolveCompanionWorkers(
    '[[services]]\nbinding = "NOTME"\nservice = "notme-bot"\n',
    { CLOISTER_WORKER_DIR_NOTME_BOT: "~/somewhere/worker", HOME: "/Users/x" },
  );
  assert.equal(w.dir, "/Users/x/somewhere/worker");
});

test("companion Workers: ~ expands to HOME as written, whatever it holds", () => {
  // String.prototype.replace reads `$&`, `$'` and `$$` in replacement text: a
  // HOME passed as the replacement came back with the matched "~" in it.
  const home = "/Users/a$&b$'c$$d";
  const [w] = resolveCompanionWorkers(
    '[[services]]\nbinding = "NOTME"\nservice = "notme-bot"\n',
    { CLOISTER_WORKER_DIR_NOTME_BOT: "~/w", HOME: home },
  );
  assert.equal(w.dir, `${home}/w`);
});

test("no companion Worker can take cloister's port or the shim's", () => {
  // The bug this exists for: `wrangler dev` defaults to 8787 for EVERY worker,
  // and neither cloister's wrangler.toml nor notme's declares a port. An
  // unported companion binds 8787 first and cloister's own `task dev` then dies
  // on `Address already in use` — the feature meant to connect a binding would
  // have broken every run instead. Caught before shipping, railed after.
  const many = Array.from({ length: 12 }, (_, i) =>
    `[[services]]\nbinding = "B${i}"\nservice = "w-${i}"`).join("\n\n");
  const ports = resolveCompanionWorkers(many, {}).map((w) => w.port);
  assert.ok(!ports.includes(8787), `companion took cloister's port: ${ports.join(", ")}`);
  assert.ok(!ports.includes(8799), `companion took the shim's port: ${ports.join(", ")}`);
  assert.equal(new Set(ports).size, ports.length, "…and no two companions collide with each other");
});

test("the SHIPPED wrangler.toml's service bindings are all covered", () => {
  // Against the real tree, so the rail cannot pass on fixtures alone. NOTME is
  // the binding the reported run showed disconnected.
  const real = resolveCompanionWorkers(
    readFileSync(resolve(ROOT, "wrangler.toml"), "utf8"), {},
  );
  assert.ok(real.length > 0, "wrangler.toml declares at least one [[services]] binding");
  assert.ok(real.some((w) => w.binding === "NOTME" && w.service === "notme-bot"),
    `NOTME must be among the derived companions; got: ${real.map((w) => w.binding).join(", ")}`);
});

// ── The ports a run serves at ──────────────────────────────────────────────
//
// A run's health check, its shim and its harness each reach a server by its
// port, so a run starts only while nothing else holds one of its own (ADR-0042,
// amended 2026-12-24). What holds a port is cli/test/ports.test.mjs's.

test("a run may start while nothing holds a port of its own", async () => {
  await assertPortsFree(await freePorts(3));
});

test("a run is refused while something holds a port of its own, and is told each and how to find what does", async (t) => {
  const [first, free, second] = await freePorts(3);
  for (const port of [first, second]) {
    const holder = createServer();
    await new Promise((resolve, reject) => { holder.once("error", reject); holder.listen({ host: "127.0.0.1", port }, () => resolve(undefined)); });
    t.after(() => holder.close());
  }
  await assert.rejects(assertPortsFree([first, free, second]), (/** @type {any} */ error) => {
    assert.ok(error instanceof PreconditionError);
    const lines = error.message.split("\n").map((line) => line.trim());
    assert.equal(lines[0], `already in use: 127.0.0.1:${first}, 127.0.0.1:${second}`);
    assert.ok(lines.includes(`Find what does: lsof -nP -iTCP:${first},${second} -sTCP:LISTEN`), error.message);
    return true;
  });
});

// A run stops each child it starts by its process group, so what wrangler
// starts (workerd) ends with it: `stopGroup`, held in
// cli/test/child-processes.test.mjs with a real group and its grandchild.

test("several bindings on ONE service launch ONE process", () => {
  // Real shape, not hypothetical: cloister binds notme-bot three times — NOTME
  // for the /identity/* fetch proxy, NOTME_JWT and NOTME_RECEIPTS for two
  // distinct RPC entrypoints, each its own binding for least privilege
  // (notme's ReceiptSigner comment is explicit that sharing one binding would
  // redirect /identity/* to a class with no fetch handler).
  //
  // Mapping bindings 1:1 to processes started notme-bot THREE times on three
  // ports. That is not merely wasteful: wrangler pairs service bindings
  // through its dev registry by worker NAME, so three live registrations of
  // one name is the single thing that mechanism cannot survive.
  const workers = resolveCompanionWorkers(
    ['[[services]]', 'binding = "NOTME"', 'service = "notme-bot"', '',
     '[[services]]', 'binding = "NOTME_JWT"', 'service = "notme-bot"',
     'entrypoint = "JwtSigner"', '',
     '[[services]]', 'binding = "NOTME_RECEIPTS"', 'service = "notme-bot"',
     'entrypoint = "ReceiptSigner"', '',
     '[[services]]', 'binding = "OTHER"', 'service = "other-worker"'].join("\n"),
    {},
  );
  assert.deepEqual(workers.map((w) => w.service), ["notme-bot", "other-worker"]);
  // Ports stay distinct across the DEDUPED set — indexing after the dedupe, not
  // before, or the second service would inherit a gap and the assertion above
  // would pass while the ports told a different story.
  assert.equal(new Set(workers.map((w) => w.port)).size, workers.length);
});

test("the real wrangler.toml resolves one process per distinct service", () => {
  // Runs against the SHIPPED tree, so adding a fourth notme binding cannot
  // reintroduce the fan-out without failing here. A fixture-only version of
  // this test would have passed throughout the bug it exists to prevent.
  const workers = resolveCompanionWorkers(
    readFileSync(new URL("../../../wrangler.toml", import.meta.url), "utf8"), {});
  assert.equal(new Set(workers.map((w) => w.service)).size, workers.length,
    "one entry per distinct service");
});

// ── ADR-0064, amended 2026-12-22: the harness's environment is named ──────

test("a confined harness's environment is what its mode keeps and the run sets, for every declared harness", async (t) => {
  // The run stripped the credentials a target declared and handed every other
  // variable of the operator's to the agent. The policy names the harness's
  // whole environment now, and cloister-harness starts it from an empty one
  // (tools/harness-sandbox/test/cloister-harness-binary.test.mjs). Derived from
  // cluster.toml, so a third harness is covered without editing this file.
  const { plan } = machine(t);
  const repo = scratch(t, "confinement-shape-repo-");
  const key = "fixture-value-not-a-key";
  for (const target of SHIPPED.targets) {
    for (const mode of target.authModes) {
      const resolved = await plan([repo], {
        targetName: target.name, wantsAudit: mode === "audit",
        credentialEnv: mode === "audit" ? {} : { [target.apiKeyEnv]: key },
      });
      assert.equal(resolved.auth.mode, mode, `${target.name}: planned in ${mode}`);
      const policy = buildPolicy(resolved, COMMITMENT);
      // The subscription token in audit alone: it is the one credential an
      // audit run has, and in custody, where the vault holds a key, a second
      // path to the provider that no receipt covers.
      const token = mode === "audit" && target.subscriptionTokenEnv !== "" ? [target.subscriptionTokenEnv] : [];
      assert.deepEqual(policy.env_keep, [...KEPT_EVERYWHERE, ...token], `${target.name} in ${mode}`);
      const scratchDir = resolved.sandbox?.scratchDir;
      assert.deepEqual(policy.env_set, {
        [target.baseUrlEnv]: resolved.baseUrl, TMPDIR: scratchDir, TMP: scratchDir, TEMP: scratchDir,
      }, `${target.name} in ${mode}`);
      assert.ok(!JSON.stringify(policy).includes(key), `${target.name}: the policy holds no value of the operator's`);
    }
  }
  // Not vacuous: a declared harness keeps a subscription token in audit.
  assert.ok(SHIPPED.targets.some((target) => target.authModes.includes("audit") && target.subscriptionTokenEnv !== ""));
});
