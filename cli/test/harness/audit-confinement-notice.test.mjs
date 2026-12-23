// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Audit mode + confinement + a keychain-backed credential is a harness that
// launches cleanly and then reports "Not logged in", with nothing connecting
// the two. cloister-72f540.
//
// The measured facts behind the notice: a confined process cannot read a
// Keychain item; granting the keychain FILE does not change that (Keychain is
// mediated by securityd over mach/XPC, not by reading the file); nono exposes
// no mach/XPC grant; and `deny_keychains_macos` is in nono's DEFAULT profile,
// inherited by every agent profile it ships. So it is the platform's
// granularity rather than a missing flag.
//
// These assert BOTH directions. A notice that always fires is as wrong as one
// that never does — it would train the operator to ignore it, on exactly the
// setups where audit mode works fine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { listenForStop } from "../../lib/child-processes.mjs";
import { launch } from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The shipped harness targets and the services they name. */
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/** A directory of the test's own, removed when it ends. */
function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The machine a run is planned on, for a test: a checkout of its own (which
 * setup writes into), a home and a repository apart from it, and no system
 * directory granted, so what the run grants is the test's.
 */
function machine(t) {
  const root = scratch(t, "audit-notice-root-");
  const home = scratch(t, "audit-notice-home-");
  const repo = scratch(t, "audit-notice-repo-");
  const deps = {
    homedir: () => home,
    systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
    // Skill verification has its own tests. Keep these warning-order tests
    // independent of whichever personal skills happen to exist under $HOME.
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
  };
  return { root, home, repo, deps };
}

/** Drive `launch` far enough to emit the notice, then stop before the run's authority is made. */
async function noticeFor(t, { credentialFileExists, sandbox = true }) {
  const { root, home, repo, deps: placed } = machine(t);
  let out = "";
  const deps = {
    ...placed,
    errLog: (m) => { out += `${m}\n`; },
    // Only the credential-file probe consults `exists` in a way that matters
    // here; everything else must resolve so the plan is built.
    exists: (p) => (p.endsWith(".credentials.json") ? credentialFileExists : true),
    resolveNativeHelper: () => "/usr/bin/true",
    execFileSync: (file) => {
      if (file === "which") return "/usr/bin/true\n";
      throw new Error(`a plan runs only which, not ${file}`);
    },
    // A confined run's certificates commit to its manifest's digest, which
    // the CAS module computes: the module is not built here, and the digest
    // is the test's.
    ensureWorkerArtifacts: async () => {},
    confinementDigest: async () => new Uint8Array(32),
    // The run's authority. Throwing here stops before any credential exists,
    // which is the point: the notice must be emitted BEFORE minting, so an
    // operator who reads it and aborts has not caused a cert to be written.
    devAuthority: async () => { throw new Error("STOP-BEFORE-MINT"); },
    // The run hears a stop from signals of the test's own, not the test's process.
    listenForStop: (options) => listenForStop({ ...options, signals: new EventEmitter(), streams: [] }),
  };
  const request = {
    root,
    targetName: "claude-code",
    setupOnly: true,
    wantsAudit: true,
    credentialEnv: {},           // no API key ⇒ audit mode
    sandbox: sandbox ? { provider: "nono", workdirs: [repo], label: "--repo" } : null,
  };
  await assert.rejects(launch(request, deps), /STOP-BEFORE-MINT/);
  return { out, home };
}

test("audit + confinement + NO credential file ⇒ the operator is told why, and how to fix it", async (t) => {
  const { out } = await noticeFor(t, { credentialFileExists: false });
  assert.match(out, /may be unauthenticated/, "the symptom must be named");
  assert.match(out, /deny_keychains_macos/, "…with the actual reason, not a vague warning");
  assert.match(out, /Not logged in/, "…and the message the operator will actually see");
  assert.match(out, /ANTHROPIC_API_KEY/, "a warning with no remedy is noise");
  assert.match(out, /custody/, "the remedy must name the lane that works");
});

test("the notice is emitted BEFORE the minting step", async (t) => {
  // Ordering matters: an operator who reads the notice and aborts must not have
  // caused a credential to be written.
  //
  // Asserted as ORDER, not absence. `performSetup` logs that it is making the
  // run's certificate authority and THEN makes it, so the line is present in
  // the log either way — an absence assertion would fail against correct
  // code, which is what the first draft of this test did.
  const { out } = await noticeFor(t, { credentialFileExists: false });
  const notice = out.indexOf("may be unauthenticated");
  const minting = out.indexOf("cloister — making the run's certificate authority…");
  assert.notEqual(notice, -1, "the notice must be emitted");
  assert.notEqual(minting, -1, "the fixture must actually reach the minting step");
  assert.ok(
    notice < minting,
    `the notice must precede minting so aborting on it costs nothing; ` +
    `notice@${notice}, minting@${minting}`,
  );
});

test("a credential FILE under the state dir suppresses it — that setup works", async (t) => {
  // The false-positive direction. `.claude` is granted rw under confinement, so
  // a file-based credential is readable and audit mode authenticates normally.
  // Warning there would be wrong and would erode the warning that matters.
  const { out } = await noticeFor(t, { credentialFileExists: true });
  assert.doesNotMatch(out, /may be unauthenticated/);
});

test("UNCONFINED audit does not warn — the sandbox is what denies the keychain", async (t) => {
  const { out } = await noticeFor(t, { credentialFileExists: false, sandbox: false });
  assert.doesNotMatch(out, /may be unauthenticated/, "no confinement, no keychain denial");
});

test("the state dir the notice names is the one actually granted rw", async (t) => {
  // The notice tells the operator where it looked. If that path drifted from
  // the granted stateDir, the advice would point at a directory the harness
  // does not use — a plausible, wrong instruction.
  const { out, home } = await noticeFor(t, { credentialFileExists: false });
  const target = SHIPPED.targets.find((x) => x.name === "claude-code");
  assert.ok(out.includes(join(home, target.stateDir)), "must name the granted state dir");
});

// ── the harness's OWN config paths must be granted (cloister-72f540) ───────
//
// `~/.claude` and `~/.claude.json` are TWO paths — a directory and a sibling
// file — and granting the directory does not reach the file. Anthropic's
// sandbox-runtime guidance names both
// (code.claude.com/docs/en/sandbox-environments).
//
// Granting only the directory produced `error: An internal error occurred
// (EPERM)` — an opaque failure that I misdiagnosed as an auth problem. With
// both granted, the harness starts and diagnoses ITSELF far more precisely than
// cloister can infer.

test("the plan grants the config FILE, not just the state directory", async (t) => {
  const { resolvePlan } = await import("../../lib/harness/launch.mjs");
  const { root, repo, deps } = machine(t);
  const plan = await resolvePlan({
    root, targetName: "claude-code", setupOnly: true, wantsAudit: true,
    credentialEnv: {},
    sandbox: { provider: "nono", workdirs: [repo], label: "--repo" },
  }, {
    ...deps,
    exists: () => true,
    execFileSync: () => "/usr/bin/true\n",
    resolveNativeHelper: () => "/usr/bin/true",
  });

  assert.equal(
    plan.sandbox.configFile, `${plan.sandbox.stateDir}.json`,
    "the config file is `<stateDir>.json`, so renaming the state dir keeps them paired",
  );
  assert.notEqual(
    plan.sandbox.configFile, plan.sandbox.stateDir,
    "they are different paths — that is the entire bug this asserts against",
  );
});

test("buildPolicy actually EMITS grants for the config file and install tree, in the manifest", async (t) => {
  // The plan carrying the fields proves nothing if the policy drops them —
  // which is the shape of the original defect one layer down.
  const { resolvePlan, buildPolicy } = await import("../../lib/harness/launch.mjs");
  const { root, repo, deps } = machine(t);
  const plan = await resolvePlan({
    root, targetName: "claude-code", setupOnly: true, wantsAudit: true,
    credentialEnv: {},
    sandbox: { provider: "nono", workdirs: [repo], label: "--repo" },
  }, {
    ...deps,
    exists: () => true,
    execFileSync: () => "/usr/bin/true\n",
    resolveNativeHelper: () => "/usr/bin/true",
  });

  const policy = buildPolicy(plan, { certDerB64Url: "x", masterPubB64Std: "y" });
  // Each as the kernel resolves it, which is how the manifest states a grant.
  const { canonicalGrants } = await import("../../lib/harness/run-filesystem.mjs");
  const stated = (/** @type {string} */ path, /** @type {"directory" | "file"} */ type) => {
    const [{ path: resolved }] = canonicalGrants([{ path, access: "read", type, what: path, workspace: false }]);
    return type === "directory" ? `${resolved}/` : resolved;
  };
  const granted = policy.manifest.fs.allow.map((/** @type {any} */ entry) => entry.path ?? entry);
  assert.ok(
    granted.includes(stated(plan.sandbox.configFile, "file")),
    `config file must be granted; got:\n${granted.join("\n")}`,
  );
  if (plan.sandbox.installDir) {
    assert.ok(granted.includes(stated(plan.sandbox.installDir, "directory")), "install tree must be granted");
  }
});
