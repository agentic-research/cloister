// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A confined run's session, on a machine of the test's own: the plan and the
// setup `launchSession` takes (cli/lib/harness/launch.mjs), and seams that
// start stand-ins (./stand-ins.mjs) where it starts processes.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GATEWAY_VARIABLES, WRANGLER_REGISTRY, WRANGLER_TMP } from "../../lib/harness/launch.mjs";
import { scratchPath } from "../../lib/harness/run-filesystem.mjs";
import { DEFAULT_TARGET, loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { sendNoSignals, standIn } from "./stand-ins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The shipped harness targets, which a run's plan names. */
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/**
 * A directory of the test's own, removed when it ends.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} prefix
 */
export function testDirectory(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A run's certificate authority as setup makes one
 * (cli/lib/harness/dev-authority.mjs), whose certificates are texts that
 * stand for one, each its own: `issued` counts them.
 */
export function standInAuthority() {
  const authority = {
    masterPubB64Std: "master",
    peerFp: "fp",
    epoch: 1,
    issuedAtMs: 1_700_000_000_000,
    actorFp: new Uint8Array(32).fill(9),
    lifetimeSeconds: 300,
    issued: 0,
    async issue() {
      authority.issued += 1;
      return {
        certDerB64Url: `cert-${authority.issued}`,
        ephemeralPrivSeedB64Url: "seed-not-a-secret",
        ephemeralPubB64Url: "key-not-a-key",
        notBefore: 1,
        notAfter: 301,
      };
    },
  };
  return authority;
}

/**
 * A run's receipt signer as setup starts one, which listens nowhere: `closed`
 * counts the times the run stopped it.
 */
export function standInReceiptSigner() {
  const signer = {
    origin: "http://127.0.0.1:1",
    token: "fixture-not-a-token",
    closed: 0,
    async close() {
      signer.closed += 1;
    },
  };
  return signer;
}

/**
 * A confined session's plan and setup, and seams whose processes are
 * stand-ins: `started` lists each the session spawned, `router` is the one
 * `startLocalRouter` starts. The test fails when a signal reaches a real
 * process (`sendNoSignals`).
 *
 * @param {import("node:test").TestContext} t
 * @param {{companions?: object[]}} [options]  companion Workers, as `resolvePlan` reads them
 */
export function confinedSession(t, { companions = [] } = {}) {
  const root = testDirectory(t, "run-session-root-");
  const repo = testDirectory(t, "run-session-repo-");
  const scratchDir = scratchPath(testDirectory(t, "run-session-tmp-"));
  const target = SHIPPED.targets.find((row) => row.name === DEFAULT_TARGET);
  // The run's own directory, as setup makes it, beside the checkout.
  const runDir = join(testDirectory(t, "run-session-runs-"), "run");
  mkdirSync(runDir, { mode: 0o700 });
  const variablesPath = join(runDir, GATEWAY_VARIABLES);
  writeFileSync(variablesPath, "written by setup", { mode: 0o600 });
  const wrangler = { tmpDir: join(runDir, WRANGLER_TMP), registryDir: join(runDir, WRANGLER_REGISTRY) };
  for (const dir of [wrangler.tmpDir, wrangler.registryDir]) mkdirSync(dir, { mode: 0o700 });
  // The directory runs keep their receipts in, as setup makes it; the shim
  // makes the run's log there, and a stand-in shim makes none.
  const receiptLog = join(testDirectory(t, "run-session-receipts-"), "run.jsonl");
  const plan = {
    root,
    target,
    auth: { mode: "audit" },
    shimPort: 8799,
    receiptLog,
    baseUrl: "http://127.0.0.1:8799/vault/proxy/fixture",
    confinementManifest: {},
    companions,
    sandbox: {
      provider: "nono",
      confineBin: "/nonexistent-cloister/libexec/cloister-harness",
      workdirs: [repo],
      installDir: null,
      skillStore: null,
      scratchDir,
      configFile: join(root, "fixture-state.json"),
      stateDir: join(root, "fixture-state"),
      filesystem: { grants: [] },
      harnessBin: "/nonexistent-harness/bin/harness",
      harnessArgs: [],
    },
  };
  const artifacts = {
    authority: standInAuthority(),
    receiptSigner: standInReceiptSigner(),
    runDir,
    variablesPath,
    wrangler,
    ephemeralPaths: [runDir],
  };
  /** @type {{command: string, args: string[], options: any, child: ReturnType<typeof standIn>}[]} */
  const started = [];
  const router = standIn({ pid: 4999 });
  const deps = {
    env: {},
    errLog: () => {},
    spawn: (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
      const child = standIn({ pid: 5000 + started.length });
      started.push({ command, args, options, child });
      return child;
    },
    startLocalRouter: () => router,
    // A companion's directory has a wrangler installed, unless a test says
    // otherwise.
    wranglerBin: (/** @type {string} */ dir) => ({ bin: join(dir, "node_modules/wrangler/bin/wrangler.js"), version: "0.0.0-fixture" }),
    assertPortsFree: () => {},
    waitForHealth: async () => {},
    waitForPort: async () => {},
    // Asked to stop, a stand-in's group stops: it is the stand-in alone.
    stopGroup: async (/** @type {ReturnType<typeof standIn>} */ child) => {
      child.kill("SIGTERM");
      return /** @type {const} */ ("ended");
    },
  };
  sendNoSignals(t);
  return { plan, artifacts, deps, started, router, runDir, scratchDir };
}
