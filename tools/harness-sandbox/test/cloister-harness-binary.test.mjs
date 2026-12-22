// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The `cloister-harness` BINARY — the thing that actually ships.
//
// ── Why this file exists ───────────────────────────────────────────────────
//
// nono-isolation.test.mjs drives the `nono` CLI. That is a different artifact
// from this binary, which consumes nono as a LIBRARY at a version pinned in
// tools/harness-sandbox/Cargo.toml. The two can disagree, and did:
//
//     installed nono CLI      0.56.0
//     Cargo.toml pin          0.70
//
// So the nine green tests next door were not evidence about the pinned library
// at all — they would pass identically with the pin set to anything, because
// they never load it. Bumping 0.54 → 0.70 surfaced that: the build broke
// (`Sandbox::apply` → `apply_auto`), the isolation suite stayed green
// throughout, and nothing in the tree would have caught a semantic change.
//
// This closes that: it runs the compiled binary against a real policy and
// asserts the boundary the binary produces. The policy carries the run's
// confinement/v1 manifest, written by the function `cloister run` writes it
// with (`confinementManifest`), which the binary compiles into the rules it
// applies (ADR-0042, amended 2026-12-22), and the harness's whole environment:
// the names it keeps of the binary's, and the values it sets (ADR-0064, amended
// 2026-12-22).
//
// ── What it deliberately does NOT cover ────────────────────────────────────
//
// The policy here carries no `commitment`, so the §8 commitment check (cert
// chain → committed digest → BLAKE3 of the canonical manifest, verified BEFORE
// the irreversible apply) is skipped. That path needs a minted dev cert, and the
// crate's own tests hold it (`task harness:sandbox:test`). What this asserts is
// the sandbox-and-exec half — the half the nono version bump can break.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, rmdirSync, existsSync, realpathSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEPT_EVERYWHERE } from "../../../cli/lib/harness/environment.mjs";
import { confinementManifest } from "../../../cli/lib/harness/launch.mjs";
import { canonicalGrants } from "../../../cli/lib/harness/run-filesystem.mjs";
import { systemGrants } from "../../../cli/lib/harness/system-grants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE_TREE_BIN = resolve(HERE, "..", "target", "release", "cloister-harness");
const BIN = resolve(process.env.CLOISTER_HARNESS_BIN ?? SOURCE_TREE_BIN);
const REQUIRE = process.env.CLOISTER_REQUIRE_CONFINEMENT === "1";

// Built by `task harness:sandbox:build`, which `verify:strict` depends on. A
// missing binary is a NAMED skip rather than a silent pass — "not built" and
// "confinement is broken" must never look alike.
const SKIP = existsSync(BIN)
  ? false
  : "cloister-harness not built — run `task harness:sandbox:build`";

// $HOME, not /tmp: nono default-ALLOWS /tmp so binaries can run, so an
// ungranted /tmp sibling would be readable for reasons unrelated to the grant.
// The same reason the decoy in nono-isolation.test.mjs lives here.
const BASE = join(homedir(), `.cloister-harness-test-${process.pid}`);
const WORK = join(BASE, "work");
const SECRET = join(BASE, "secret");
const SSH_DIR = join(homedir(), ".ssh");
const SECRET_CONTENT = "MUST-NOT-BE-READABLE-CONFINED";
let createdSshDir = false;

const {
  readDirectories: SYS_READ,
  readWriteDirectories: SYS_RW,
  readFiles: SYS_READ_FILES,
} = systemGrants();

/**
 * The manifest `cloister run` writes for a run confined to `roots`: the
 * machine's system grants, each root read-write, and `read`, each by the path
 * the kernel resolves (`canonicalGrants`), with the shim's port.
 */
function manifestFor(roots, { read = [], port = "8799" } = {}) {
  /** @param {string} path @param {"read" | "readwrite"} access @param {"directory" | "file"} type */
  const grant = (path, access, type) => ({ path, access, type, what: path });
  return confinementManifest(canonicalGrants([
    ...SYS_READ.map((path) => grant(path, "read", "directory")),
    ...SYS_READ_FILES.map((path) => grant(path, "read", "file")),
    ...SYS_RW.map((path) => grant(path, "readwrite", "directory")),
    ...read.map((path) => grant(path, "read", "directory")),
    ...roots.map((path) => grant(path, "readwrite", "directory")),
  ]), port);
}

/**
 * Run `bin` with `args` under a policy whose manifest is `manifest`, which
 * keeps `keep` of the binary's environment, `env`, and sets `set`, as a run's
 * policy does (`harnessEnvironment`, cli/lib/harness/environment.mjs).
 */
function runPolicy(manifest, bin, args, { keep = KEPT_EVERYWHERE, set = {}, env = process.env } = {}) {
  const policy = { manifest, env_keep: keep, env_set: set, harness_bin: bin, harness_args: args };
  const policyPath = join(BASE, "policy.json");
  writeFileSync(policyPath, JSON.stringify(policy));
  // cwd inside a granted root: the confined process cannot getcwd() otherwise,
  // which is noise rather than signal for these assertions.
  return spawnSync(BIN, [policyPath], { cwd: WORK, encoding: "utf8", timeout: 60_000, env });
}

function runConfined(shellScript, { grants = [WORK] } = {}) {
  return runPolicy(manifestFor(grants), "/bin/sh", ["-c", shellScript]);
}

// Can this host actually confine? macOS has Seatbelt; Linux needs a Landlock
// kernel. A runner without it makes `Sandbox::apply_auto` fail, which would
// surface as every assertion below failing for a reason that is a fact about the
// HOST rather than about cloister.
//
// Probed by running the binary once on a trivial script: if the granted root is
// readable, confinement applied. Anything else stands the suite down with the
// binary's own stderr in the reason — the same shape as nono-isolation's
// HAVE_NONO gate next door.
//
// This is the one place a silent skip would be dangerous, so the reason is
// always carried. "This kernel cannot confine" and "confinement is broken" must
// never render identically.
function probeSupport() {
  try {
    mkdirSync(WORK, { recursive: true });
    writeFileSync(join(WORK, "probe.txt"), "probe-ok");
  } catch (err) {
    if (err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS") {
      return `outer sandbox denies $HOME writes (${err.code}) — cannot plant the fixture`;
    }
    throw err;
  }
  const r = runConfined(`cat ${join(WORK, "probe.txt")}`);
  if (`${r.stdout}${r.stderr}`.includes("probe-ok")) return false;
  const why = `${r.stderr || r.stdout || ""}`.trim().split("\n")[0] || `exit ${r.status}`;
  return `cloister-harness could not confine on this host — ${why}`;
}

const SETUP_SKIP = (() => {
  if (SKIP) return SKIP;
  const unsupported = probeSupport();
  if (unsupported) return unsupported;
  try {
    mkdirSync(WORK, { recursive: true });
    mkdirSync(SECRET, { recursive: true });
    if (!existsSync(SSH_DIR)) {
      mkdirSync(SSH_DIR);
      createdSshDir = true;
    }
    writeFileSync(join(WORK, "inside.txt"), "hello-from-workdir");
    writeFileSync(join(SECRET, "secret.txt"), SECRET_CONTENT);
    return false;
  } catch (err) {
    if (err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS") {
      return `outer sandbox denies $HOME writes (${err.code}) — cannot plant the fixture`;
    }
    throw err;
  }
})();

test(
  "cloister-harness: required confinement prerequisite is available",
  { skip: !REQUIRE },
  () => {
    assert.equal(
      SETUP_SKIP,
      false,
      `required confinement prerequisite failed: ${SETUP_SKIP}`,
    );
  },
);

test("cloister-harness: a granted root is readable + writable", { skip: SETUP_SKIP }, () => {
  const r = runConfined(
    `cat ${WORK}/inside.txt; echo x > ${WORK}/written.txt && echo WROTE`,
  );
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /hello-from-workdir/, `granted root must be readable:\n${out}`);
  assert.match(out, /WROTE/, `granted root must be WRITABLE, not merely readable:\n${out}`);
});

test("cloister-harness: an ungranted SIBLING is kernel-denied", { skip: SETUP_SKIP }, () => {
  // The load-bearing case. work/ and secret/ are peers under one parent, so a
  // grant that leaked to the parent would still pass a ~/.ssh-only check.
  const r = runConfined(`cat ${SECRET}/secret.txt 2>&1`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /Operation not permitted|Permission denied/, `expected EPERM:\n${out}`);
  assert.doesNotMatch(out, new RegExp(SECRET_CONTENT), "the secret's contents must never appear");
});

test("cloister-harness: ~/.ssh is kernel-denied", { skip: SETUP_SKIP }, () => {
  // No grant reaches it, so nothing names it: the sandbox applies grants alone.
  const r = runConfined(`ls ${join(homedir(), ".ssh")} 2>&1`);
  assert.match(`${r.stdout}${r.stderr}`, /Operation not permitted|Permission denied/);
});

test("cloister-harness: an ungranted file is denied by every name it has, not only its path", { skip: SETUP_SKIP }, () => {
  // A grant reaches what lies beneath it under any name: /proc, which every run
  // may read on Linux, holds /proc/self/root, the whole tree again, and macOS's
  // /System/Volumes holds /System/Volumes/Data, the volume /Users lies on. The
  // kernel has to judge the file reached, not the name it was asked for.
  const names = [`/proc/self/root${SECRET}/secret.txt`, `/System/Volumes/Data${SECRET}/secret.txt`]
    .filter((name) => existsSync(name));
  if (process.platform === "linux" || process.platform === "darwin") {
    assert.ok(names.length > 0, "a second name for the secret exists on this platform");
  }
  for (const name of names) {
    const r = runConfined(`cat ${name} 2>&1`);
    const out = `${r.stdout}${r.stderr}`;
    assert.match(out, /Operation not permitted|Permission denied/, `${name}:\n${out}`);
    assert.doesNotMatch(out, new RegExp(SECRET_CONTENT), `${name}: the secret's contents must never appear`);
  }
});

test("cloister-harness: a grant written as other than the kernel resolves it is refused, and nothing runs", { skip: SETUP_SKIP }, () => {
  // nono grants the path a link resolves to, so a manifest that names the link
  // would commit to a path the sandbox does not grant (§2).
  const link = join(BASE, "link-to-work");
  symlinkSync(WORK, link);
  const manifest = manifestFor([WORK]);
  manifest.fs.allow.push({ path: `${link}/`, mode: "rw" });
  const r = runPolicy(manifest, "/bin/sh", ["-c", "echo RAN"]);
  assert.notEqual(r.status, 0, "a manifest the sandbox would apply as another must not run");
  assert.match(r.stderr, /which the kernel resolves to/, r.stderr);
  assert.doesNotMatch(r.stdout, /RAN/, "nothing may have been exec'd");
});

test("cloister-harness: the shim's port is dialed and never listened on, and no other port is reached", { skip: SETUP_SKIP }, async (t) => {
  // Two listeners of the test's own: one the manifest grants, as it grants the
  // shim's, and one it does not. The kernel completes a connection to a
  // listener's backlog, so each is reached while spawnSync holds the loop.
  const listening = () => new Promise((settle, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      t.after(() => new Promise((closed) => server.close(closed)));
      settle(server.address().port);
    });
  });
  const shim = await listening();
  const other = await listening();
  // Node's own install tree, read-only, as a run grants the harness's.
  const node = realpathSync(process.execPath);
  const probe = `
    const net = require("node:net");
    const [shim, other] = process.argv.slice(1).map(Number);
    const dial = (port) => new Promise((settle) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.setTimeout(10000, () => { socket.destroy(); settle("timeout"); });
      socket.once("connect", () => { socket.destroy(); settle("connected"); });
      socket.once("error", (error) => settle(error.code));
    });
    const listen = () => new Promise((settle) => {
      const server = net.createServer();
      server.once("error", (error) => settle(error.code));
      server.listen(0, "127.0.0.1", () => server.close(() => settle("listening")));
    });
    (async () => {
      const seen = { shim: await dial(shim), other: await dial(other), listen: await listen() };
      console.log(JSON.stringify(seen));
    })();
  `;
  // The test runner's own settings for Node are not the probe's: a policy keeps
  // none of them.
  const r = runPolicy(
    manifestFor([WORK], { read: [dirname(dirname(node))], port: String(shim) }),
    node,
    ["-e", probe, String(shim), String(other)],
  );
  const line = r.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `the probe printed no result:\n${r.stdout}${r.stderr}`);
  const seen = JSON.parse(line);
  assert.equal(seen.shim, "connected", `the shim's port must be reachable: ${line}`);
  assert.match(seen.other, /^(EACCES|EPERM)$/, `any other port must be kernel-denied: ${line}`);
  assert.match(seen.listen, /^(EACCES|EPERM)$/, `the harness must not listen: ${line}`);
});

test("cloister-harness: the harness's environment is what its policy keeps and sets, and nothing else", { skip: SETUP_SKIP }, () => {
  // The binary starts the harness from an empty environment: a variable of its
  // own reaches the harness only if the policy keeps it. The probe prints the
  // names it was given, never a value of the test's environment, and the two
  // values that are the test's own. It is Node, whose `process.env` is the
  // environment exec gave it. awk is no such probe: GNU awk puts AWKPATH and
  // AWKLIBPATH in its ENVIRON when its environment has neither.
  const env = { ...process.env, FAKE_KEPT: "kept-by-name", FAKE_DROPPED_SECRET: "never-given" };
  delete env.FAKE_KEPT_ABSENT;
  const keep = [...KEPT_EVERYWHERE, "FAKE_KEPT", "FAKE_KEPT_ABSENT"];
  const set = { FAKE_SET: "set-by-the-run", TMPDIR: WORK };
  const node = realpathSync(process.execPath);
  const probe = "console.log(JSON.stringify({ names: Object.keys(process.env), " +
    "kept: process.env.FAKE_KEPT, set: process.env.FAKE_SET }))";
  const r = runPolicy(manifestFor([WORK], { read: [dirname(dirname(node))] }), node, ["-e", probe], { keep, set, env });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `the probe printed no result:\n${r.stdout}${r.stderr}`);
  const seen = JSON.parse(line);
  const names = [...seen.names].sort();
  // Each kept name the binary's environment holds, and each the policy sets.
  const expected = [...keep.filter((name) => Object.hasOwn(env, name)), ...Object.keys(set)].sort();
  assert.deepEqual(names, expected);
  assert.ok(!names.includes("FAKE_DROPPED_SECRET") && !names.includes("FAKE_KEPT_ABSENT"));
  assert.equal(seen.kept, "kept-by-name", "a kept variable keeps its value");
  assert.equal(seen.set, "set-by-the-run", "a set variable has the policy's value");
});

test("cloister-harness: a policy that names a variable twice is refused, and nothing runs", { skip: SETUP_SKIP }, () => {
  // Kept and set, the harness would get one of two values; the binary refuses
  // the policy rather than choose.
  const r = runPolicy(manifestFor([WORK]), "/bin/sh", ["-c", "echo the-harness-ran"], {
    keep: ["HOME", "PATH"], set: { HOME: WORK },
  });
  assert.notEqual(r.status, 0, "a policy that names a variable twice must be a hard failure");
  assert.match(r.stderr, /names HOME twice/);
  assert.doesNotMatch(r.stdout, /the-harness-ran/, "nothing may have been exec'd");
});

test("cloister-harness: the harness holds no capability, and no_new_privs keeps it so", {
  skip: SETUP_SKIP || (process.platform !== "linux" && "capabilities are Linux's"),
}, () => {
  // Root's harness would otherwise hold every capability, and Landlock lets a
  // confined process that holds CAP_SYS_ADMIN or CAP_PERFMON read the
  // environment of each process /proc shows (measured on Linux 6.18; the test
  // below). Run unprivileged, the sets are empty already, so CI runs this file
  // as root too (test:harness-binary:root).
  const r = runConfined("grep -E '^(CapInh|CapPrm|CapEff|CapAmb|NoNewPrivs):' /proc/self/status");
  const fields = Object.fromEntries(r.stdout.trim().split("\n").map((line) => line.split(/:\s*/)));
  assert.deepEqual(fields, {
    CapInh: "0000000000000000", CapPrm: "0000000000000000", CapEff: "0000000000000000",
    CapAmb: "0000000000000000", NoNewPrivs: "1",
  }, `${r.stdout}${r.stderr}`);
});

test("cloister-harness: another process's environment is not readable through /proc", {
  skip: SETUP_SKIP || (process.platform !== "linux" && "/proc/<pid>/environ is Linux's; this host has none"),
}, () => {
  // A run on Linux grants /proc read-only, so what stands between the agent and
  // the environment of every process of the operator's is the kernel's ptrace
  // check: Landlock refuses a sandboxed process access to one outside its
  // domain, the test's own here, which started the binary, unless it holds
  // CAP_SYS_ADMIN or CAP_PERFMON, and the binary leaves it no capability (the
  // test above). The content is sent to /dev/null whatever happens: the script
  // prints only what it was told.
  const pid = process.pid;
  const r = runConfined([
    `cat /proc/${pid}/status >/dev/null && echo status-readable`,
    "cat /proc/self/environ >/dev/null && echo own-environment-readable",
    `cat /proc/${pid}/environ 2>&1 >/dev/null || echo environ-refused`,
  ].join("; "));
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /status-readable/, "the process is there, and /proc is granted");
  assert.match(out, /own-environment-readable/, "the harness reads its own environment");
  assert.match(out, /environ-refused/, "another process's environment must be kernel-denied");
  assert.match(out, /Operation not permitted|Permission denied/);
});

test("cloister-harness: MULTI-ROOT — every granted root is live", { skip: SETUP_SKIP }, () => {
  // `cloister run --repo A --repo B` emits one grant per root, and the attested
  // manifest counts them. This asserts the binary honours more than the first.
  const second = join(BASE, "second");
  mkdirSync(second, { recursive: true });
  writeFileSync(join(second, "b.txt"), "second-root");
  const r = runConfined(
    `cat ${WORK}/inside.txt; cat ${second}/b.txt; cat ${SECRET}/secret.txt 2>&1`,
    { grants: [WORK, second] },
  );
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /hello-from-workdir/, "first root");
  assert.match(out, /second-root/, "second root — a grant list truncated to one would fail here");
  assert.match(out, /Operation not permitted|Permission denied/, "…and the sibling still denied");
});

test("cloister-harness: a malformed policy is refused, not applied", { skip: SETUP_SKIP }, () => {
  const bad = join(BASE, "bad.json");
  writeFileSync(bad, "{ not json");
  const r = spawnSync(BIN, [bad], { cwd: WORK, encoding: "utf8", timeout: 60_000 });
  assert.notEqual(r.status, 0, "a policy it cannot parse must be a hard failure");
  assert.doesNotMatch(`${r.stdout}`, /hello-from-workdir/, "nothing may have been exec'd");
});

test.after(() => {
  if (!SETUP_SKIP) rmSync(BASE, { recursive: true, force: true });
  if (createdSshDir) {
    // Remove only the empty directory this test created. If another process
    // put anything there during the test, rmdir refuses rather than deleting it.
    try { rmdirSync(SSH_DIR); } catch (error) {
      if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") throw error;
    }
  }
});
