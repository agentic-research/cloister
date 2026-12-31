// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness launch pipeline — the orchestration itself, as a library.
//
//     resolvePlan(request)  → LaunchPlan       every precondition checked
//     performSetup(plan)    → SetupArtifacts   makes the run's authority, writes the gateway's variables
//     launchSession(plan, artifacts) → HarnessSession
//
// ── Why this is a library and not a script ────────────────────────────────
//
// `cloister run` calls it in its own process, with a LaunchRequest that has a
// type. A program of its own would be told the run as text, in variables or
// arguments, with no type and no checker, and the shape of the confinement —
// the security-relevant part — would rest on a name two programs must agree
// on: a typo on either side is a run that is not confined as asked.
//
// ── The ordering is carried by types, not by line numbers ─────────────────
//
// Minting is the security-relevant, non-retryable step. Every precondition it
// depends on is checked in resolvePlan, which is the ONLY producer of a
// LaunchPlan; performSetup requires one. So "checked before minting" is not a
// comment about statement order — there is no way to call the minting step
// without holding the proof that the checks ran. Same for launchSession, which
// requires the SetupArtifacts that only performSetup produces.
//
// Per cloister-eb27ae (mint-before-precondition) and cloister-eb33d4
// (--help minted a credential). Both were ordering bugs in a script.

import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  writeFileSync, rmSync, existsSync, readFileSync, realpathSync,
  lstatSync, mkdirSync, statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseToml } from "smol-toml";

import { isRecord } from "../../../src/wire/json-object.ts";
import {
  certificateAnswer,
  isCertificateRequest,
  refusedAnswer,
} from "../../../src/harness-shim/certificate-protocol.ts";
import { SHIM_SETTINGS } from "../../../src/harness-shim/settings.ts";
import { fingerprintOf } from "../../../src/routes/actor-fingerprint.ts";
import { tcpPortValue } from "../../../src/wire/decimal.ts";
import { MAX_CLOCK_SKEW_MS } from "../../../src/wire/lease-envelope.ts";
import { VAULT_PROXY_PREFIX } from "../../../src/manifest/route-paths.ts";
import {
  StopRequested,
  isRunning,
  listenForStop,
  stopGroup,
} from "../child-processes.mjs";
import { clusterFiles } from "../cluster/cluster-directory.mjs";
import { makesRequestsOf, withNoCredential } from "../cluster/vault-services.mjs";
import { assertConfigSourcesSafe, ConfigSourceError } from "../dev/config-sources.mjs";
import { ROUTER_PORT, startLocalRouter } from "../dev/router.mjs";
import { CAS_WASM, ensureWorkerArtifacts } from "../dev/worker-artifacts.mjs";
import { wranglerBin } from "../dev/wrangler-bin.mjs";
import { WRANGLER_CONFIG_NAMES, wranglerConfigIn } from "../dev/wrangler-config.mjs";
import { EnvFileError, envFileText, wranglerReads } from "../dev/wrangler-env-files.mjs";
import { listenArgs } from "../dev/wrangler-listen.mjs";
import { commandOnPath, isExecutableFile } from "../executable.mjs";
import { resolveInstallLayout } from "../install-layout.mjs";
import { addressInUse } from "../ports.mjs";
import { shellWord } from "../printed-text.mjs";
import { signalStatus } from "../stop-signals.mjs";
import {
  readProviderRecord,
  resolveProviderArtifact,
  RuntimeProviderError,
} from "../runtime/provider-record.mjs";

import { confinementDigest, devAuthority } from "./dev-authority.mjs";
import { serveReceiptSigner } from "./receipt-signer.mjs";
import { environmentNames, harnessEnvironment, keptVariables, wranglerEnvironment } from "./environment.mjs";
import { readSkills, skillRefusal, skillsDirOf } from "./skills.mjs";
import {
  declaredModes,
  harnessConfigFile,
  harnessStateDir,
  loadHarnessConfig,
  serviceFor,
  targetNamed,
  UsageError,
} from "./targets.mjs";
import { LaunchUsageError, PreconditionError } from "./types.mjs";
import { systemGrants } from "./system-grants.mjs";
import {
  canonicalGrants,
  harnessRuntimeDir,
  makeScratch,
  refuseWithheld,
  removeScratch,
  runFilesystem,
  SCRATCH_PREFIX,
  scratchPath,
  validateWorkdirSet,
  withheldOverlaps,
  withheldRefusal,
  withheldTrees,
} from "./run-filesystem.mjs";

/** @typedef {import("./types.mjs").LaunchDeps} LaunchDeps */

export { LaunchUsageError, PreconditionError, validateWorkdirSet };

const CLOISTER_BASE = `http://127.0.0.1:${ROUTER_PORT}`;

/**
 * The port the harness shim listens on for a run, which its manifest lets the
 * agent dial: `--shim-port`, whose default the command's declaration states
 * (cli/surface.mjs), read as the shim reads the port a run gives it
 * (`tcpPortValue`). Every run reads it, confined or not, and a plan holds the
 * port it read.
 *
 * @param {{shimPort: string}} request
 * @returns {number}
 */
function requestedShimPort(request) {
  const port = tcpPortValue(request.shimPort);
  if (port === null) {
    throw new LaunchUsageError(
      "--shim-port must be a TCP port from 1 to 65535 written in decimal digits with no leading zero, " +
        `got ${JSON.stringify(request.shimPort)}`,
    );
  }
  return port;
}

/**
 * Refuse a shim port another of the run's own processes serves at: cloister's,
 * or a companion Worker's. Of a run's ports the command chooses this one
 * alone, so the clash is the command's, and its dry run refuses it too.
 *
 * @param {number} shimPort
 * @param {import("./types.mjs").CompanionWorker[]} companions
 */
function refuseSharedShimPort(shimPort, companions) {
  const other = shimPort === ROUTER_PORT ? "cloister"
    : companionPorts(companions).includes(shimPort) ? "a companion Worker of the run"
    : null;
  if (other === null) return;
  throw new LaunchUsageError(`--shim-port ${shimPort} is the port ${other} serves at: name another`);
}

/**
 * Where runs keep what is theirs in the operator's state, which no grant of a
 * confined run reaches (`withheldTrees`): the directory each run keeps what it
 * gives the gateway in, a directory of its own beneath it (`performSetup`),
 * and the one each keeps the receipts its shim verifies in, a file of its own
 * there, which outlives the run.
 *
 * @param {LaunchDeps} deps
 * @returns {{runs: string, receipts: string}}
 */
function runState(deps) {
  const layout = resolveInstallLayout({ env: deps.env ?? process.env, home: (deps.homedir ?? homedir)() });
  return { runs: layout.harnessRuns, receipts: layout.harnessReceipts };
}

/**
 * The harness shim, from the checkout's root. A run starts it with the Node
 * the CLI runs on and no loader: Node strips its types, as it does the rest of
 * src/ (cli/test/generated-typescript.test.mjs).
 */
export const HARNESS_SHIM = "src/harness-shim/main.ts";
// Companion Workers start here, above cloister's 8787 and the shim's 8799.
// wrangler dev defaults to 8787 for EVERY worker, so an unported companion
// takes cloister's port, which cloister's own wrangler is then refused.
const COMPANION_PORT_BASE = 8810;

/**
 * The confinement/v1 manifest a confined run's certificates commit to (§8),
 * and the one declaration its sandbox applies (ADR-0042, amended 2026-12-22):
 * `cloister-harness` compiles it into the kernel's rules itself, as LLO's
 * runtime compiles one (ley-line-open's ADR-0035, decision 1), and is given no
 * other list of grants. So the rules applied and the digest committed are two
 * projections of one object, and cannot disagree.
 *
 * It states every grant the run is given, from the one list a run is held to
 * (./run-filesystem.mjs), each by the path the kernel resolves
 * (`canonicalGrants`, which reads `io`), once: a directory with a trailing
 * slash and a file without,
 * which is how LLO's runtime reads §2 (nono's `allow_path` against
 * `allow_file`), a read grant as its path and a read-write grant as
 * `{path, mode: "rw"}`. Its `network` is the shim's port as `connectLocal`
 * (§3): the one port on loopback the agent may dial, and may not bind.
 *
 * It names no host, no listener and no `credentialSource`, since the sandbox
 * applies none. The agent holds no credential: custody vaults the key, and the
 * vault presents it as the service declares (ADR-0082), so a credential source
 * would claim a binding the process does not have (cloister-d2ba07, §5: "A
 * bundle needing no credentials omits the field").
 *
 * The digest names the run's own paths, its scratch directory among them, so
 * it differs from run to run: a run's authority is made once its manifest is
 * built, and nothing compares one run's digest with another's.
 *
 * @param {import("./run-filesystem.mjs").Grant[]} grants  the run's, as `runFilesystem` gives them
 * @param {number} shimPort  the run's, as `requestedShimPort` reads it
 * @param {Parameters<typeof canonicalGrants>[1]} [io]  the file system the paths are resolved on
 */
export function confinementManifest(grants, shimPort, io) {
  if (grants.length === 0) {
    throw new LaunchUsageError("a confined run grants at least the roots it is asked for, and this one grants nothing");
  }
  return {
    version: "cloister/confinement/v1",
    fs: {
      allow: canonicalGrants(grants, io).map(({ path, access, type }) => {
        const written = type === "directory" && !path.endsWith("/") ? `${path}/` : path;
        return access === "readwrite" ? { path: written, mode: "rw" } : written;
      }),
    },
    // One port is written as the integer, as §7 writes a list of one.
    network: { connectLocal: shimPort },
  };
}

/**
 * Resolve the relocated skills store.
 *
 * It implements "relocate, don't narrow" (./run-filesystem.mjs). It never MOVES
 * an operator's files: the skills store is adopted only when `<stateDir>/skills`
 * is ALREADY a symlink, and reported-but-not-changed otherwise.
 *
 * That restraint is deliberate. Silently relocating someone's skills directory
 * — during a command whose job is to launch a harness — is the kind of helpful
 * action that is indistinguishable from data loss when it goes wrong, and the
 * operator has no reason to expect it. `cloister skills relocate` is where that
 * belongs, as an act someone chooses.
 *
 * @param {string} stateDir
 * @param {LaunchDeps & {realpathSync?: Function, lstatSync?: Function}} [deps]
 * @returns {{skillStore: string|null, adopted: boolean}}
 */
export function resolveRelocations(stateDir, deps = {}) {
  const exists = deps.exists ?? existsSync;
  const lstat = deps.lstatSync ?? lstatSync;
  const real = deps.realpathSync ?? realpathSync;

  const skillsPath = skillsDirOf(stateDir);
  let skillStore = null;
  let adopted = false;
  if (exists(skillsPath)) {
    try {
      if (lstat(skillsPath).isSymbolicLink()) {
        // Already relocated — grant the TARGET read, and the subtree is
        // immutable because the symlink resolves to that grant.
        skillStore = real(skillsPath);
        adopted = true;
      }
    } catch { /* lint-allow-silent: an unreadable skills path is reported by verifySkills, not here */ }
  }
  return { skillStore, adopted };
}

/**
 * Verify every DECLARED skill before anything is minted (ADR-0061).
 *
 * Confinement already bounds how much damage a skill can do — proven three
 * levels deep, across a language boundary. This answers the different question
 * of WHICH skills ran, which is the one an operator has to answer to a
 * colleague.
 *
 * Five outcomes, all of them loud:
 *
 *   pinned + matching    verified, named in the receipt
 *   pinned + mismatched  the run REFUSES — content changed under a pin
 *   declared, no digest  admitted UNPINNED, and says so every run with the
 *                        digest to paste, so pinning is one copy away
 *   declared, not there  the run REFUSES — it would not be the declared one
 *   declared, unreadable the run REFUSES — what cannot be read has no digest
 *                        to verify
 *
 * An undeclared directory is reported, not honoured silently: the operator
 * should know their harness can see content the manifest never admitted.
 *
 * NOT continuous. The skills directory stays writable because nono's grants are
 * a union rather than an intersection — a narrower read grant does not
 * constrain a broader rw parent (measured; ADR-0061). A skill substituted
 * mid-run is caught on the NEXT run, not blocked in this one, and the receipt
 * says "verified at load" rather than implying more.
 *
 * @param {any} plan
 * @param {(m: string) => void} log
 * @param {LaunchDeps & {readdirSync?: Function, readFileSync?: Function, statSync?: Function}} [deps]
 * @returns {{name: string, digest: string, pinned: boolean}[]}
 */
export function verifySkills(plan, log, deps = {}) {
  if (!plan.sandbox) throw new LaunchUsageError("verifySkills needs a resolved sandbox");
  const declared = plan.skills ?? [];
  const exists = deps.exists ?? existsSync;
  const skillsDir = skillsDirOf(plan.sandbox.stateDir);

  if (declared.length === 0 && !exists(skillsDir)) return [];

  // What state each declared skill is in is read by one function, which
  // `cloister run --dry-run` and `cloister skills list` ask too (`readSkills`,
  // ./skills.mjs; ADR-0061, amended 2026-12-20). What a state means for a run
  // is `skillRefusal`'s to say: ABSENT, UNREADABLE and CHANGED refuse it, by
  // name.
  //
  // A directory that cannot be listed holds nothing that function reads, so
  // every declared skill is then ABSENT and refuses below, by name, rather
  // than with a stack trace. Nothing is treated as verified that was not read.
  const read = readSkills(skillsDir, declared, deps);
  const verified = [];
  for (const skill of read.declared) {
    const refusal = skillRefusal(skill, skillsDir);
    if (refusal !== null) throw new PreconditionError(refusal, 1);
    if (skill.state === "unpinned") {
      log(`cloister — skill ${skill.name}: UNPINNED. Pin it with  digest = "${skill.digest}"`);
    }
    verified.push({ name: skill.name, digest: skill.digest, pinned: skill.state === "pinned" });
  }

  const undeclared = read.undeclared;
  // ── the receipt ─────────────────────────────────────────────────────────
  //
  // The FULL picture goes to a file; stdout gets one line. A real machine has
  // dozens of skills, and a wall of names on every run is how a true warning
  // becomes scrollback — the operator stops reading it, which costs more than
  // not printing it. The count is the signal, the receipt is the detail.
  //
  // This is also what ADR-0043 promised and had not delivered: a LOAD-EVENT
  // RECEIPT, so which skills were present is answerable after the fact rather
  // than only at the moment it scrolled past.
  const receipt = {
    version: "cloister/skill-load/v1",
    skillsDir,
    // "at load" is stated in the artifact itself, because the artifact will
    // outlive the conversation where the distinction was explained.
    verifiedAt: "load",
    note: "Verification is at load, not continuous: the skills directory stays " +
          "writable (nono grants are a union, not an intersection), so a skill " +
          "substituted mid-run is caught on the NEXT run. See ADR-0061.",
    verified,
    undeclared,
  };
  const receiptPath = join(plan.root ?? ".", ".harness-skills.json");
  try {
    (deps.writeFileSync ?? writeFileSync)(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  } catch { /* lint-allow-silent: the summary line below is the report; a receipt we could not write must not fail a run that is otherwise fine */ }

  const pinned = verified.filter((v) => v.pinned).length;
  const parts = [];
  if (verified.length) parts.push(`${verified.length} declared (${pinned} pinned)`);
  if (undeclared.length) parts.push(`${undeclared.length} UNDECLARED`);
  if (parts.length) log(`cloister — skills: ${parts.join(", ")} · ${receiptPath}`);
  return verified;
}

/**
 * Resolve a LaunchRequest into a LaunchPlan, running every precondition.
 *
 * Throws before anything is minted or written. Holding the returned plan is the
 * proof that the preflight passed.
 *
 * @param {import("./types.mjs").LaunchRequest} request
 * @param {LaunchDeps} [deps]
 * @returns {Promise<import("./types.mjs").LaunchPlan>}
 */
export async function resolvePlan(request, deps = {}) {
  const exists = deps.exists ?? existsSync;
  const { root, setupOnly } = request;

  // --setup-only never starts the local router, so it does not need .env.local.
  if (!setupOnly && !exists(resolve(root, ".env.local"))) {
    throw new PreconditionError(
      `.env.local is missing, and the launch step needs it.\n` +
      `  run: cloister dev bootstrap\n` +
      `  (checked BEFORE minting, so nothing has been written and no cert exists yet)`,
      1,
    );
  }

  // A .dev.vars there is bound by no launch, but a wrangler dev started by
  // hand binds it in place of .env.local, and an older run's may hold its key.
  // The router refuses one; a run refuses it first, as a setup check would.
  try {
    (deps.assertConfigSourcesSafe ?? assertConfigSourcesSafe)(root);
  } catch (error) {
    if (!(error instanceof ConfigSourceError)) throw error;
    throw new PreconditionError(
      `${error.message}\n  (checked BEFORE minting, so nothing has been written and no cert exists yet)`,
      1,
    );
  }

  // Which harness. Declared in harness-targets.mjs; this file holds NO provider
  // literals (lint:harness-target-literals enforces it). Cross-checked against
  // cluster.toml's vaultProxyServices before anything is minted, so a
  // disagreement is a named error here rather than a provider 401 later.
  const { target, service, backendServices, skills, certificateLifetimeSeconds } = await readDeclared(request, deps);

  // The port the shim listens on, which the run's base URL and its manifest
  // name. Every run reads it, confined or not, as its dry run does.
  const shimPort = requestedShimPort(request);

  // The mode is one the target declares, and reading the declaration asked of
  // each what a confined harness's environment holds (`loadHarnessConfig`):
  // the policy a confined run writes was checked before anything is minted.
  const auth = resolveAuth(target, request);

  // What the run gives the gateway, written once the run's authority is made
  // (`performSetup`), as wrangler's reader reads it. Each value but the
  // authority's and its signer's is known now, the key and what the
  // declaration names, so one the file cannot carry is refused before
  // anything is minted. The authority's are base64, hex and numbers, and the
  // signer's an origin and hex, which it carries as written.
  try {
    envFileText(runVariables(
      { service, auth },
      { masterPubB64Std: "", epoch: 0, issuedAtMs: 0, peerFp: "" },
      { origin: "", token: "" },
    ));
  } catch (error) {
    if (!(error instanceof EnvFileError)) throw error;
    throw new LaunchUsageError(`the run cannot write what it gives the gateway: ${error.message}.`);
  }

  // The companion Workers a launch starts beside cloister. Read here, before
  // anything is minted, since each one's directory serves the run as the
  // checkout does, and the sandbox is held to both. --setup-only starts none.
  const companions = setupOnly ? [] : companionWorkers(root, deps);
  refuseSharedShimPort(shimPort, companions);

  const state = runState(deps);
  let sandbox = null;
  if (request.sandbox) {
    sandbox = resolveSandbox(request.sandbox, target, root, companions, {
      env: deps.env ?? process.env,
      deps,
      resolveNativeHelper: deps.resolveNativeHelper ?? resolveNativeHelper,
      state,
    });
  }
  const runId = randomUUID();

  return {
    root,
    target,
    service,
    backendServices,
    auth,
    sandbox,
    companions,
    shimPort,
    baseUrl: `http://127.0.0.1:${shimPort}${VAULT_PROXY_PREFIX}${target.service}`,
    setupOnly,
    // How long each certificate the run's authority issues is valid: the
    // gateway's declared maximum (`readDeclared`).
    certificateLifetimeSeconds,
    // The run's own directory, named now and made once the run's authority
    // is, beneath one no grant reaches (`withheldTrees`).
    runDir: join(state.runs, runId),
    // The file the run's shim keeps the receipts it verifies in, named for
    // the run beneath a directory no grant reaches, which setup makes; the
    // shim makes the file (src/harness-shim/receipt-log.ts).
    receiptLog: join(state.receipts, `${runId}.jsonl`),
    // Declared skills, carried so verifySkills can run against the resolved
    // plan — BEFORE performSetup mints anything (ADR-0061).
    skills,
    // Built from the grants the run was held to. A run that confines nothing
    // commits to nothing: its certificates are issued with no manifest
    // (ADR-0042, amended 2026-12-22).
    confinementManifest: sandbox ? confinementManifest(sandbox.filesystem.grants, shimPort) : null,
  };
}

/**
 * What the cluster.toml at `clusterTomlPath` declares of a run
 * (`loadHarnessConfig`), where the gateway the run starts serves that
 * declaration. It serves the one `cloister cluster generate` wrote beside it,
 * gateway/gateway.json, so a run would give one gateway what another declares
 * (ADR-0090 §4, amended 2026-12-31).
 *
 * @param {string} clusterTomlPath
 */
async function loadServedConfig(clusterTomlPath) {
  const config = await loadHarnessConfig(clusterTomlPath);
  const { declarationDrift } = await import("../cluster/generate.mjs");
  const problem = await declarationDrift(dirname(clusterTomlPath));
  if (problem !== null) throw new PreconditionError(problem, 1);
  return config;
}

/**
 * What the declaration says of a run: the target it names, the vault service
 * that target authenticates through, the ones that make a backend's requests,
 * the declared skills, and how long each of the run's certificates is valid. A
 * run and its dry run both read it here, so a dry run refuses what a run
 * refuses of the declaration, in the same words.
 *
 * @param {Pick<import("./types.mjs").LaunchRequest, "root" | "targetName">} request
 * @param {LaunchDeps} deps
 */
async function readDeclared(request, deps) {
  const readHarnessConfig = deps.loadHarnessConfig ?? loadServedConfig;
  try {
    const cfg = await readHarnessConfig(clusterFiles(request.root).toml);
    const target = targetNamed(cfg.targets, request.targetName, deps.env ?? process.env);
    return {
      target,
      service: serviceFor(target, cfg.services),
      backendServices: cfg.backendServices,
      skills: cfg.skills ?? [],
      certificateLifetimeSeconds: runCertificateLifetime(cfg.policy.maxCertLifetimeSeconds),
    };
  } catch (err) {
    if (err instanceof UsageError) throw new LaunchUsageError(err.message);
    throw err;
  }
}

/**
 * How long each of a run's certificates is valid: the gateway's declared
 * maximum (`[gateway.policy].maxCertLifetimeSeconds`), which it publishes and
 * holds a certificate to. The gateway admits a request signed up to
 * MAX_CLOCK_SKEW_MS before it reads it (src/wire/lease-envelope.ts), so the
 * shim signs only with a certificate still valid that long after it signs
 * (`usableAt`, src/harness-shim/certificate-source.ts), read to the second as
 * the gateway reads its clock. A certificate valid for longer is usable for
 * at least the difference once it is issued. One valid for that long or less
 * is usable for at most what is left of the second it was issued in, so a
 * maximum of that or less is refused.
 *
 * @param {number} declared  seconds
 * @returns {number}
 */
function runCertificateLifetime(declared) {
  if (declared * 1000 <= MAX_CLOCK_SKEW_MS) {
    throw new LaunchUsageError(
      `the gateway's maximum certificate lifetime ([gateway.policy].maxCertLifetimeSeconds) is ${declared} s, ` +
      `and the shim signs only with a certificate that stays valid for the ${MAX_CLOCK_SKEW_MS / 1000} s ` +
      `a signed request may take to reach the gateway: declare more than ${MAX_CLOCK_SKEW_MS / 1000}.`,
    );
  }
  return declared;
}

/**
 * What a run of `request` would launch and admit, said without running it
 * (ADR-0061, amended 2026-12-20): the declared target, and for a confined run
 * what it grants (ADR-0042, amended 2026-12-21) and the state of each declared
 * skill in its state directory, read by the function a run reads it with
 * (`readSkills`, ./skills.mjs).
 *
 * It reads the request and the declaration as a run does, so it refuses what a
 * run refuses of them: a file the parser refuses, a harness no target
 * declares, a target whose service is not declared, `--audit` on a target that
 * declares no audit mode, roots that repeat or nest, and a root that reaches a
 * tree the run is served from. It mints nothing, writes nothing and starts
 * nothing. What it finds of the machine that a run refuses, it reports: each
 * other grant that reaches a tree the run is served from (`served`), and each
 * skill's state. It checks nothing else a run needs of the machine
 * (`.env.local`, a key, the confinement helper, the harness's executable and
 * so the install tree a run grants): `resolvePlan` checks those when a run is
 * asked for.
 *
 * A run verifies skills only when it is confined, since only then does
 * cloister start the harness, so `confined` is null for a run that is not.
 * What the harness's environment holds (`environment`) it says for each mode
 * the target declares: which one a run takes turns on the key it reads
 * (`resolveAuth`), which a dry run does not check.
 *
 * @param {import("./types.mjs").LaunchRequest} request
 * @param {LaunchDeps & import("./skills.mjs").SkillIo} [deps]
 * @returns {Promise<{
 *   target: import("./targets.mjs").HarnessTarget,
 *   confined: null | {stateDir: string, configFile: string, scratch: string, skillsDir: string,
 *     skills: ReturnType<typeof readSkills>, shimPort: number, withheld: string | null,
 *     environment: Record<string, {keep: string[], set: string[]}>},
 * }>}
 */
export async function describeRun(request, deps = {}) {
  const { target, skills } = await readDeclared(request, deps);
  refuseUndeclaredAudit(target, request.wantsAudit);
  // A run reads the shim's port whether it is confined or not (`resolvePlan`).
  const shimPort = requestedShimPort(request);
  const companions = request.setupOnly ? [] : companionWorkers(request.root, deps);
  refuseSharedShimPort(shimPort, companions);
  if (!request.sandbox) return { target, confined: null };
  const workdirs = sandboxRoots(request.sandbox);
  const confined = confinedFilesystem(workdirs, target, null, deps);
  const overlaps = withheldOverlaps(
    confined.filesystem.grants,
    withheldTrees(request.root, companions, confined.home, runState(deps)),
  );
  // A root the command names that reaches a tree is the command's to change,
  // so the dry run refuses it as a run does, in the same words.
  if (overlaps.some(({ grant }) => grant.workspace)) refuseWithheld(overlaps);
  const skillsDir = skillsDirOf(confined.stateDir);
  return {
    target,
    confined: {
      stateDir: confined.stateDir,
      configFile: confined.configFile,
      // Its name is the run's own, made when the run starts.
      scratch: join(dirname(confined.scratchDir), `${SCRATCH_PREFIX}<id>`),
      skillsDir,
      skills: readSkills(skillsDir, skills, deps),
      // The port the agent may dial, which its manifest states (`connectLocal`).
      shimPort,
      // What a run refuses of the machine, in the words it refuses it with.
      withheld: overlaps.length ? withheldRefusal(overlaps) : null,
      // The names the harness's environment holds, in each mode the target
      // declares, as the run's policy states them (./environment.mjs).
      environment: Object.fromEntries(declaredModes(target).map((mode) => [mode, environmentNames(target, { mode })])),
    },
  };
}

/**
 * The companion Workers a launch starts beside cloister: those the checkout's
 * wrangler.toml binds, each with the directory its variable names
 * (`resolveCompanionWorkers`).
 *
 * @param {string} root
 * @param {LaunchDeps} deps
 */
function companionWorkers(root, deps) {
  const env = deps.env ?? process.env;
  if (deps.companionWorkers) return deps.companionWorkers(root, env);
  return resolveCompanionWorkers(readFileSync(resolve(root, "wrangler.toml"), "utf8"), env);
}

/**
 * The roots a confined run is asked for, absolute and validated as a set.
 *
 * No default: a run is confined to the roots it names and to no other. It
 * once took the directory it was started in, which is the checkout itself when
 * a run is started where the checkout's tasks run (ADR-0042, amended
 * 2026-12-21).
 *
 * @param {import("./types.mjs").SandboxRequest} requested
 */
function sandboxRoots(requested) {
  return validateWorkdirSet((requested.workdirs ?? []).map((path) => resolve(path)));
}

/**
 * What a confined run grants on the file system (./run-filesystem.mjs), from
 * the machine it runs on: a run and its dry run read it here.
 *
 * @param {string[]} workdirs  the validated roots
 * @param {any} target
 * @param {string | null} installDir  the harness's install tree, when resolved
 * @param {LaunchDeps} deps
 */
function confinedFilesystem(workdirs, target, installDir, deps) {
  const home = (deps.homedir ?? homedir)();
  const stateDir = harnessStateDir(target, home);
  refuseMovedState(target, stateDir, deps.env ?? process.env);
  // "Relocate, don't narrow" (./run-filesystem.mjs). Adopts an existing
  // symlink; never moves an operator's files.
  const { skillStore } = resolveRelocations(stateDir, deps);
  // A path only: the run makes the directory when it starts the agent.
  const scratchDir = scratchPath((deps.tmpdir ?? tmpdir)());
  const uid = deps.getuid ? deps.getuid() : typeof process.getuid === "function" ? process.getuid() : 0;
  const configFile = harnessConfigFile(stateDir);
  const { grants } = runFilesystem(
    { workdirs, stateDir, configFile, skillStore, scratchDir, installDir },
    { runtimeDir: harnessRuntimeDir(uid), system: (deps.systemGrants ?? systemGrants)({ home }) },
  );
  // Each as the kernel resolves it, which is how the run's manifest states it.
  return { home, stateDir, configFile, skillStore, scratchDir, filesystem: { grants } };
}

/**
 * A confined harness keeps its state in the directory its target declares: the
 * run grants it, verifies the skills in it, and gives the harness no variable
 * that would move it (./environment.mjs). An operator whose environment moves
 * it (`stateDirEnv`) keeps their harness's state somewhere else, so a run that
 * started the harness on the declared directory would start it on another
 * login, other settings and other skills, and say nothing. It refuses, and so
 * does a dry run, which reads the file system a run grants here too
 * (ADR-0061, amended 2026-12-22).
 *
 * @param {any} target
 * @param {string} stateDir  the declared state directory
 * @param {Record<string, string | undefined>} env  the operator's environment
 */
function refuseMovedState(target, stateDir, env) {
  const variable = target.stateDirEnv;
  if (variable !== "" && (env[variable] ?? "") !== "") {
    throw new LaunchUsageError(
      `${variable} is set, and moves ${target.name}'s state out of the directory its target declares. ` +
      `A confined run gives the harness that one, ${stateDir}, which it grants and whose skills it verifies, ` +
      `and not ${variable}: unset it for the run (env -u ${variable} cloister run …).`,
    );
  }
}

/**
 * `--audit` asked of a target that declares no audit mode. It is a refusal of
 * the command against the declaration, whatever the machine holds, so a dry
 * run makes it too (`describeRun`).
 *
 * @param {any} target
 * @param {boolean | undefined} wantsAudit
 */
function refuseUndeclaredAudit(target, wantsAudit) {
  if (wantsAudit && !target.authModes.includes("audit")) {
    throw new LaunchUsageError(
      `target ${JSON.stringify(target.name)} does not support --audit ` +
      `(declared modes: ${target.authModes.join(", ")}).`,
    );
  }
}

/**
 * The mode a run authenticates in, which is one its target declares (ADR-0040,
 * amended 2026-12-22). AUDIT: no key to vault — forward the harness's OWN auth
 * + receipt. CUSTODY: vault the key + inject it.
 *
 * `--audit` asks for audit, and a target that does not declare it refuses the
 * run. Otherwise a run that holds the target's key is in custody where the
 * target declares it, and in audit where the target declares audit alone; a
 * run that holds no key is in audit where the target declares it, and a
 * target that declares custody alone refuses it. A key a run holds for a
 * target that declares audit alone is not used: a confined harness is given it
 * in neither mode (ADR-0064). Audit only makes sense where the provider sells
 * a subscription that vaulting a key would silently bypass, so asking for it
 * on a custody-only target is a named refusal — never a silent downgrade that
 * would move billing without saying so.
 *
 * The result is a tagged union, so "custody without a key" is not representable
 * past this function.
 *
 * @param {any} target
 * @param {import("./types.mjs").LaunchRequest} request
 * @returns {import("./types.mjs").AuthPlan}
 */
function resolveAuth(target, request) {
  const modes = declaredModes(target);
  refuseUndeclaredAudit(target, request.wantsAudit);
  const apiKey = request.credentialEnv?.[target.apiKeyEnv] || null;
  if (modes.includes("audit") && (request.wantsAudit || !apiKey || !modes.includes("custody"))) {
    return { mode: "audit" };
  }
  // Custody is the one mode left, and the target declares it.
  if (!apiKey) {
    throw new LaunchUsageError(
      `custody mode needs ${target.apiKeyEnv} (vaulted, never in the harness env), ` +
      `and target ${JSON.stringify(target.name)} declares custody alone.`,
    );
  }
  return { mode: "custody", apiKey };
}

/**
 * Resolve a confined run: its roots, what it grants, the harness's executable
 * and the digest-verified installed confinement helper.
 *
 * @param {import("./types.mjs").SandboxRequest} requested
 * @param {any} target
 * @param {string} root
 * @param {{service: string, envVar: string, dir: string | null}[]} companions  the Workers the run
 *   starts, whose directories serve it as the checkout does
 * @param {{env: Record<string,string|undefined>, deps: LaunchDeps,
 *          resolveNativeHelper: Function, state: {runs: string, receipts: string}}} io  `state`
 *   is where runs keep what is theirs (`runState`), which no grant may reach
 * @returns {import("./types.mjs").SandboxPlan}
 */
function resolveSandbox(requested, target, root, companions, { env, deps, resolveNativeHelper, state }) {
  // The roots are checked first, and what the run grants is held to the trees
  // no grant may reach before the installed helper is read and before the
  // executable's refusal is made. Neither of those is the security
  // boundary — and when the executable check ran first, a nested-root request
  // was reported as "could not resolve claude-code on $PATH", which names the
  // wrong problem and hides the real one behind a runtime-provider lookup.
  const workdirs = sandboxRoots(requested);

  // The executable is a DECLARED absolute path — the same concept as a bundle's
  // `entryPoint`, and for the same reason: confined exec resolves by path with
  // no $PATH inside the sandbox. Falling back to a $PATH lookup is a convenience
  // for the unconfined case only, and its failure is a named error pointing at
  // the declaration — the silent version is where `claude: command not found`
  // came from.
  // Four rungs, each narrower than the last (ADR-0060):
  //   harnessBin  explicit per-invocation override
  //   entryPoint  absolute path, pinned deployment — WHERE
  //   executable  the binary's name when it differs from the selector — WHAT
  //   name        the default, correct wherever selector and binary coincide
  //
  // The third rung exists because `name` was doing both jobs: the product is
  // `claude-code`, the binary is `claude`, so the fallback looked for a binary
  // that has never existed and the verb failed on a stock install.
  const cmd = requested.harnessBin || target.entryPoint || target.executable || target.name;
  let harnessBin = cmd;
  /** @type {PreconditionError | null} */
  let unresolved = null;
  if (!cmd.includes("/")) {
    const found = commandOnPath(cmd, env);
    if (found !== null) {
      harnessBin = found;
    } else {
      unresolved = new PreconditionError(
        `could not resolve ${JSON.stringify(cmd)} on $PATH. Declare an absolute ` +
        `\`entryPoint\` on the ${JSON.stringify(target.name)} [[gateway.harnessTargets]] ` +
        `row in cluster.toml (required under confinement).`, 2,
      );
    }
  }

  // Derived, not declared: the install tree is wherever the resolved executable
  // actually lives, which a manifest field would only restate and then rot.
  // `~/.local/bin/claude` is a shim, so follow it to the real binary and grant
  // its versioned root. An executable that does not resolve is refused here,
  // before anything is minted, rather than by the helper's exec once
  // everything has started.
  let installDir = null;
  if (!unresolved) {
    try {
      const real = (deps.realpathSync ?? realpathSync)(harnessBin);
      const versions = real.indexOf("/versions/");
      installDir = versions > 0 ? real.slice(0, versions) : dirname(real);
    } catch (error) {
      unresolved = new PreconditionError(
        `the harness's executable ${harnessBin} cannot be resolved ` +
        `(${String(/** @type {{code?: unknown}} */ (error)?.code ?? error)}).`, 2,
      );
    }
  }

  // What the run grants, held to the trees no grant may reach: the ones it is
  // served from, and the operator's credentials (ADR-0042, amended 2026-12-21
  // and 2026-12-22). One list: the run's manifest states the grants checked
  // here, and the sandbox applies that manifest.
  const placed = confinedFilesystem(workdirs, target, installDir, deps);
  refuseWithheld(withheldOverlaps(placed.filesystem.grants, withheldTrees(root, companions, placed.home, state)));
  if (unresolved) throw unresolved;

  const confineBin = resolveNativeHelper({ root, env });

  return {
    provider: "nono",
    confineBin,
    workdirs,
    installDir,
    skillStore: placed.skillStore,
    scratchDir: placed.scratchDir,
    // The sibling config file, which a dry run names too.
    configFile: placed.configFile,
    stateDir: placed.stateDir,
    filesystem: placed.filesystem,
    harnessBin,
    harnessArgs: requested.harnessArgs ?? [],
  };
}

/**
 * Resolve only the installed provider or an explicit operator override.
 *
 * @param {{root?:string, env?:Record<string,string|undefined>}} [options]
 */
export function resolveNativeHelper({ root, env = process.env } = {}) {
  const override = env.CLOISTER_HARNESS_BIN;
  if (override) {
    if (!isExecutableFile(override)) {
      throw new PreconditionError(
        `CLOISTER_HARNESS_BIN is not executable: ${override}\n` +
        "No fallback was used because an explicit override must fail closed.",
        2,
      );
    }
    return override;
  }

  try {
    const layout = resolveInstallLayout({ env, checkoutRoot: root ?? process.cwd() });
    const record = readProviderRecord(layout);
    const helper = resolveProviderArtifact(record, "nativeHelper");
    if (!isExecutableFile(helper)) {
      throw new RuntimeProviderError(`installed native helper is not executable: ${helper}`);
    }
    return helper;
  } catch (error) {
    if (!(error instanceof RuntimeProviderError)) throw error;
    // The reason, and what mends it, which a missing record's already says.
    const mend = "Run: cloister runtime install";
    throw new PreconditionError(error.message.includes(mend) ? error.message : `${error.message}\n${mend}`, 2);
  }
}

/** The file a run writes in its directory, which wrangler dev binds after `.env.local`. */
export const GATEWAY_VARIABLES = "gateway.env";

/** The file a confined run writes there too, which its sandbox reads before it confines (`buildPolicy`). */
export const SANDBOX_POLICY = "policy.json";

/** The directories a run makes in its own for each `wrangler dev` it starts (`WranglerDirs`). */
export const WRANGLER_TMP = "tmp";
export const WRANGLER_REGISTRY = "registry";

/**
 * What a run gives the gateway's Worker (ADR-0042): each name of dev mode the
 * gateway reads, and the binding the vault service its harness uses names for
 * its credential, which is empty in audit. wrangler binds the run's file after
 * `.env.local`, a later file's value over an earlier one's, so no value
 * `.env.local` holds for one of them reaches a run.
 *
 * Another service's credential is `.env.local`'s to give, as it is under `task
 * dev`. The run's peer is admitted to its harness's service and to no other
 * (`applyDevRun`), so the vault sends that credential for a backend that names
 * the service (ADR-0092), or for a peer the declaration admits.
 *
 * `cli/test/harness/run-variables.test.mjs` holds the names to the ones the
 * gateway's code reads and its declaration gives.
 *
 * @param {Pick<import("./types.mjs").LaunchPlan, "service" | "auth">} plan
 * @param {Pick<import("./dev-authority.mjs").DevAuthority, "masterPubB64Std" | "epoch" | "issuedAtMs" | "peerFp">} authority
 * @param {Pick<import("./receipt-signer.mjs").ReceiptSignerServer, "origin" | "token">} signer  the
 *   run's receipt signer
 * @returns {Record<string, string>}
 */
export function runVariables(plan, authority, signer) {
  return {
    CLOISTER_MODE: "dev",
    // The master the run's certificates are issued under, which the lease
    // gate trusts in place of notme's bundle (`devCaBundle`).
    DEV_CA_MASTER: authority.masterPubB64Std,
    DEV_CA_EPOCH: String(authority.epoch),
    // When the authority was made, which the gateway publishes as the issue
    // time of its one epoch, with the master as its actor (`runAuthority`).
    DEV_CA_ISSUED_AT_MS: String(authority.issuedAtMs),
    // The service the run's harness uses, which admits the run's peer, and in
    // audit is passed through, so the vault reads no key for it.
    DEV_RUN_SERVICE: plan.service.name,
    DEV_RUN_PEER: authority.peerFp,
    DEV_RUN_MODE: plan.auth.mode,
    // The run's receipt signer, which signs the gateway's receipts as the
    // authority the gateway trusts, and the token it knows the gateway by
    // (`runReceiptSigner`, src/routes/receipt-emitter.ts).
    DEV_RECEIPT_SIGNER: signer.origin,
    DEV_RECEIPT_SIGNER_TOKEN: signer.token,
    // Custody: the key, under the name its service's declaration gives, where
    // the vault reads it (ADR-0058, amended 2026-12-29).
    ...(plan.service.credentialBinding === "" ? {}
      : { [plan.service.credentialBinding]: plan.auth.mode === "custody" ? plan.auth.apiKey : "" }),
  };
}

/**
 * What the operator is told of each vault service that a backend has make its
 * requests (ADR-0092) and that this run's gateway has no credential for: the
 * harness is listed none of that backend's tools, and only the gateway's log
 * would say why. The run gives its own service's (`runVariables`), and
 * `.env.local` each other's, which is read only where a backend needs one.
 *
 * @param {import("./types.mjs").LaunchPlan} plan
 * @param {LaunchDeps} deps
 * @returns {Promise<string[]>}
 */
async function uncredentialedBackends({ root, service, backendServices, auth }, deps) {
  const own = service.credentialBinding;
  const given = backendServices.every((asked) => asked.service.credentialBinding === own)
    ? new Set()
    : await givenByLocalEnv(root, deps);
  const lacks = (/** @type {string} */ binding) => {
    if (binding === own) return auth.mode === "custody" ? null : `a run in audit leaves ${binding} empty, since its harness brings its own`;
    return given.has(binding) ? null : `.env.local gives no ${binding}, the secret that holds its key`;
  };
  return backendServices.flatMap((asked) => withNoCredential(asked.service, [makesRequestsOf(asked)], lacks));
}

/**
 * The names the checkout's `.env.local` gives a value that is not empty, as the
 * vault asks of a credential, read as `wrangler dev` binds them. None where the
 * checkout has no such file, which only a run that starts no gateway goes on
 * without (`resolvePlan`).
 *
 * @param {string} root
 * @param {LaunchDeps} deps
 * @returns {Promise<Set<string>>}
 */
async function givenByLocalEnv(root, { spawn = nodeSpawn, stop }) {
  const file = resolve(root, ".env.local");
  const unread = (/** @type {unknown} */ why) =>
    new PreconditionError(`${file} could not be read, and a run gives the gateway what it holds: ${String(why)}`);
  let text;
  try {
    text = readFileSync(file);
  } catch (error) {
    const code = /** @type {{code?: unknown}} */ (error)?.code;
    if (code === "ENOENT") return new Set();
    throw unread(code ?? error);
  }
  try {
    const values = await wranglerReads({ checkout: root, text, spawn, stop });
    return new Set([...values].filter(([, value]) => value !== "").map(([name]) => name));
  } catch (error) {
    if (!(error instanceof EnvFileError)) throw error;
    throw unread(error.message);
  }
}

/**
 * Make a run's own directory: its parent, the directory runs keep what they
 * give the gateway in, as needed, and the run's directory itself, new, which
 * only the operator may open.
 *
 * @param {string} runDir
 * @param {(path: string, options: {recursive?: boolean, mode: number}) => void} mkdir
 */
function makeRunDir(runDir, mkdir) {
  try {
    mkdir(dirname(runDir), { recursive: true, mode: 0o700 });
    mkdir(runDir, { mode: 0o700 });
  } catch (error) {
    throw new PreconditionError(
      `the run's directory ${runDir} could not be made ` +
      `(${String(/** @type {{code?: unknown}} */ (error)?.code ?? error)}). A run makes it beneath ` +
      `cloister's state directory: set CLOISTER_STATE_DIR to a directory you can write.`,
      2,
    );
  }
}

/**
 * Make the directory runs keep the receipts their harness shim verifies in,
 * as needed, which only the operator may open. Each run's log is a file of its
 * own there, which the shim makes (src/harness-shim/receipt-log.ts), and which
 * outlives the run, so the directory is not among what the run removes.
 *
 * @param {string} dir
 * @param {(path: string, options: {recursive?: boolean, mode: number}) => void} mkdir
 */
function makeReceiptsDir(dir, mkdir) {
  try {
    mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new PreconditionError(
      `the directory runs keep their receipts in, ${dir}, could not be made ` +
      `(${String(/** @type {{code?: unknown}} */ (error)?.code ?? error)}). A run makes it beneath ` +
      `cloister's state directory: set CLOISTER_STATE_DIR to a directory you can write.`,
      2,
    );
  }
}

/**
 * What becomes of a run's receipt log once the run's shim has stopped: a log
 * that holds receipts stays, the operator's record of what the gateway
 * answered, and the run says where it is and the command that checks it; one
 * that holds none goes. A shim that has not ended may still write to it, so
 * then the log stays whatever it holds. A shim that stopped before it made the
 * file leaves none.
 *
 * The command names the key the run's authority signed with, since nothing of
 * the authority outlasts the run, and a log is checked by no key of its own
 * (`cloister receipts verify`; ADR-0040, amended 2026-12-26).
 *
 * @param {string} path
 * @param {string} key  the key the run's gateway signed its receipts with
 * @param {boolean} shimEnded
 * @param {{stat: (path: string) => {size: number}, rm: typeof rmSync, log: (line: string) => void}} io
 */
function settleReceiptLog(path, key, shimEnded, { stat, rm, log }) {
  let size;
  try {
    size = stat(path).size;
  } catch (error) {
    const code = /** @type {{code?: unknown}} */ (error)?.code;
    if (code === "ENOENT") return;
    log(`cloister — the receipts the harness shim verified are in ${path}, which could not be read (${String(code ?? error)}).`);
    return;
  }
  if (size === 0 && shimEnded) {
    removeWritten(path, rm, log);
    return;
  }
  log(`cloister — the receipts the harness shim verified are kept in ${path}.`);
  log(`cloister — check them at any later time with: cloister receipts verify ${shellWord(path)} --key ${key}`);
}

/**
 * Remove what a run wrote, whole, and say so when it stays.
 *
 * @param {string} path
 * @param {(path: string, options: {force: boolean, recursive: boolean}) => void} rm
 * @param {(line: string) => void} log
 */
function removeWritten(path, rm, log) {
  try {
    rm(path, { force: true, recursive: true });
  } catch (error) {
    log(`cloister — ${path} was not removed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Stop the run's receipt signer, and say so when it does not stop.
 *
 * @param {import("./receipt-signer.mjs").ReceiptSignerServer} signer
 * @param {(line: string) => void} log
 */
async function closeReceiptSigner(signer, log) {
  try {
    await signer.close();
  } catch (error) {
    log(`cloister — the run's receipt signer did not stop: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Make the run's certificate authority (./dev-authority.mjs) and write what
 * the run gives the gateway: the authority's master, which the gateway trusts
 * as its dev CA, the run's service, and where the run's receipt signer
 * listens, which signs the gateway's receipts as the authority
 * (./receipt-signer.mjs). The authority lives in this process: its master
 * signs each certificate the run issues and each receipt, and no file holds
 * it.
 *
 * A confined run's certificates commit to its confinement manifest: the
 * BLAKE3-256 of its §7 canonical bytes, which the runner recomputes from the
 * manifest in the policy before it confines (§8). One canonicalizer writes
 * the bytes, and the gateway's BLAKE3 hashes them (`confinementDigest`), so
 * the digest is no one's opinion. A run that confines nothing commits to
 * none.
 *
 * The variables go in a file of the run's own, in a directory only the
 * operator may open, beneath one no grant of a confined run reaches
 * (`withheldTrees`). The file is written as wrangler's reader reads it, every
 * value as given (`envFileText`).
 *
 * Requires a LaunchPlan, which only resolvePlan produces — so this cannot run
 * before the preconditions were checked. A setup that fails or is stopped
 * leaves nothing behind, and its signer stopped.
 *
 * @param {import("./types.mjs").LaunchPlan} plan
 * @param {LaunchDeps} [deps]
 * @returns {Promise<import("./types.mjs").SetupArtifacts>}
 * @throws the stop's reason when `deps.stop` is aborted
 */
export async function performSetup(plan, deps = {}) {
  const write = deps.writeFileSync ?? writeFileSync;
  const rm = deps.rmSync ?? rmSync;
  const mkdir = deps.mkdirSync ?? mkdirSync;
  const log = deps.errLog ?? ((/** @type {string} */ m) => process.stderr.write(`${m}\n`));
  const digestOf = deps.confinementDigest
    ?? ((/** @type {object} */ manifest) => confinementDigest(manifest, readFileSync(resolve(plan.root, CAS_WASM.path))));

  deps.stop?.throwIfAborted();
  /** Whether this setup made the run's directory, which is then its to remove. */
  let made = false;
  /** @type {import("./receipt-signer.mjs").ReceiptSignerServer | null} */
  let receiptSigner = null;
  try {
    log("cloister — making the run's certificate authority…");
    const authority = await (deps.devAuthority ?? devAuthority)({
      lifetimeSeconds: plan.certificateLifetimeSeconds,
      confinementDigest: plan.confinementManifest ? await digestOf(plan.confinementManifest) : null,
    });
    // A stop while the authority was made starts no signer.
    deps.stop?.throwIfAborted();
    receiptSigner = await (deps.serveReceiptSigner ?? serveReceiptSigner)(authority, { log });

    // Every value but the authority's and its signer's was held to the file
    // when the run was planned (`resolvePlan`). The authority's are base64,
    // hex and a number, and the signer's an origin and hex, which the file
    // carries as written.
    const text = envFileText(runVariables(plan, authority, receiptSigner));
    deps.stop?.throwIfAborted();
    makeRunDir(plan.runDir, mkdir);
    made = true;
    makeReceiptsDir(dirname(plan.receiptLog), mkdir);
    const variablesPath = join(plan.runDir, GATEWAY_VARIABLES);
    // Made by this write alone (`wx`), and readable by the operator alone.
    write(variablesPath, text, { mode: 0o600, flag: "wx" });
    // Each `wrangler dev` the run starts keeps its temporary files, and finds
    // the run's other Workers, here (`wranglerEnvironment`, ./environment.mjs).
    /** @type {import("./types.mjs").WranglerDirs} */
    const wrangler = { tmpDir: join(plan.runDir, WRANGLER_TMP), registryDir: join(plan.runDir, WRANGLER_REGISTRY) };
    for (const dir of [wrangler.tmpDir, wrangler.registryDir]) mkdir(dir, { mode: 0o700 });
    log(`cloister — wrote the gateway's variables in ${plan.runDir} (peerFp ${authority.peerFp}, ` +
        `service ${plan.target.service}, ${plan.auth.mode === "audit" ? "passthrough" : "vaulted"}).`);
    log(`cloister — the run's authority signs the gateway's receipts at ${receiptSigner.origin}.`);

    // What a run writes for the processes it starts goes in its directory,
    // the sandbox's policy too, and teardown removes the directory whole. A
    // list of files to remove is how a written one gets left behind: nothing
    // fails, the disk just keeps a dev credential nobody meant to persist.
    return { authority, receiptSigner, runDir: plan.runDir, variablesPath, wrangler };
  } catch (error) {
    // No run follows a setup that did not finish, so what it wrote goes, and
    // its signer stops.
    if (made) removeWritten(plan.runDir, rm, log);
    if (receiptSigner !== null) await closeReceiptSigner(receiptSigner, log);
    throw error;
  }
}

/**
 * The confined harness's policy, built from the plan. Pure — writing it is the
 * caller's job.
 *
 * It carries the run's confinement manifest and no other list of grants:
 * `cloister-harness` compiles the manifest into the rules it applies, after it
 * checks that a certificate of the run commits to it (§8), so what the run's
 * certificates commit to is what the sandbox applies (ADR-0042, amended
 * 2026-12-22). Its grants were held, when the run was planned, to the trees no
 * grant may reach (`resolveSandbox`; ./run-filesystem.mjs, where each grant is
 * explained).
 *
 * @param {import("./types.mjs").LaunchPlan} plan
 * @param {{certDerB64Url: string, masterPubB64Std: string}} commitment  a
 *   certificate the run's authority issued, and the authority's master
 */
export function buildPolicy(plan, commitment) {
  const { target } = plan;
  const sandbox = plan.sandbox;
  if (!sandbox || !plan.confinementManifest) throw new LaunchUsageError("buildPolicy needs a resolved sandbox");
  return {
    manifest: plan.confinementManifest,
    // A certificate the run issued, which commits to this manifest: the
    // sandbox verifies it against the master, and refuses to confine unless
    // the digest it commits is the manifest's.
    commitment: {
      cert_der_b64url: commitment.certDerB64Url,
      master_pub_b64std: commitment.masterPubB64Std,
    },
    // The harness's whole environment: what it keeps of the operator's, by
    // name, and what the run sets, the shim's address and the run's scratch
    // directory. Nothing else reaches it, a credential least of all: cloister
    // injects that at the proxy (./environment.mjs).
    ...harnessEnvironment(target, plan.auth, { baseUrl: plan.baseUrl, scratchDir: sandbox.scratchDir }),
    harness_bin: sandbox.harnessBin,
    harness_args: sandbox.harnessArgs,
  };
}

/**
 * The local Workers a run needs alongside cloister, derived from the
 * `[[services]]` bindings wrangler.toml already declares.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * A service binding only connects to another `wrangler dev` process running
 * locally. Nothing started one, so a real run printed:
 *
 *     env.NOTME (notme-bot)   Worker   local [not connected]
 *
 * which reads as a broken binding and really means "the Worker it names is not
 * running". `notme-bot` exists and starts clean — it was simply never launched.
 *
 * ── Why the SET is derived and only the PATH is an env knob ────────────────
 *
 * Which Workers a run needs is already stated once, in wrangler.toml's
 * `[[services]]` entries, and `lint:binding-parity` governs that list. A second
 * hand-maintained list here would be manumation — it would drift the first time
 * someone added a binding.
 *
 * WHERE each Worker's checkout lives is machine-specific and must NOT be
 * committed: ADR-0026 bans the `[inputs.*] from =` dev-escape precisely because
 * a committed local path silently wins over the declared `ref`, and
 * `lint:dev-escape` enforces it. So the path comes from the environment, per
 * service, and its absence is a NAMED warning rather than a silent
 * `[not connected]`.
 *
 *     CLOISTER_WORKER_DIR_NOTME_BOT=~/src/notme/worker
 *
 * ── Why each companion gets an explicit port ───────────────────────────────
 *
 * `wrangler dev` defaults to 8787 and NEITHER cloister's wrangler.toml nor
 * notme's declares a port. Started with no `--port`, the companion binds 8787
 * first and then cloister's own `wrangler dev`, which is named it, is refused
 * it, so the feature meant to connect a binding would instead break every run.
 *
 * Ports are assigned off COMPANION_PORT_BASE by index, which is safe because
 * wrangler pairs service bindings through its dev registry by worker NAME, not
 * by port. Nothing reads these; they only have to not collide.
 *
 * Each listens at that port of 127.0.0.1, whatever its own config says, and so
 * does its debugger (`listenArgs`).
 *
 * @param {string} wranglerToml  contents of wrangler.toml
 * @param {Record<string,string|undefined>} env
 * @returns {{binding:string, service:string, dir:string|null, envVar:string, port:number}[]}
 */
export function resolveCompanionWorkers(wranglerToml, env = process.env) {
  // Parsed, not pattern-matched: `lint:structured-parse` — and a regex over
  // TOML would mis-read a `service` key belonging to any other table.
  const parsed = parseToml(wranglerToml);
  const raw = Array.isArray(parsed.services) ? parsed.services : [];
  /** @type {{service: string, binding: string}[]} */
  const services = [];
  for (const sv of raw) {
    // Narrowed by inspection rather than asserted: wrangler.toml is operator
    // input, and a `[[services]]` entry missing either key is a config error to
    // skip, not a crash inside a launch that has already minted an identity.
    if (!isRecord(sv)) continue;
    const row = /** @type {Record<string, unknown>} */ (sv);
    if (typeof row.service === "string" && typeof row.binding === "string") {
      services.push({ service: row.service, binding: row.binding });
    }
  }
  // ONE PROCESS PER SERVICE, not per binding. Several bindings may name the
  // same Worker — cloister binds notme-bot three times (NOTME for the
  // /identity/* fetch proxy, NOTME_JWT and NOTME_RECEIPTS for two distinct RPC
  // entrypoints, each its own binding for least privilege). Mapping bindings
  // 1:1 to processes launched notme-bot THREE times on three ports.
  //
  // Not merely wasteful: the comment above this function says wrangler pairs
  // service bindings through its dev registry by worker NAME, not by port. So
  // three live registrations of one name is the one thing that reasoning
  // cannot survive. Deduping here rather than at the call site keeps the
  // invariant with the derivation — this function's contract is "the Workers a
  // run needs", and a Worker needed twice is still one Worker.
  //
  // First binding wins for the reported `binding` field; it is only used in
  // log lines naming which binding prompted the launch.
  const byService = [];
  const seen = new Set();
  for (const sv of services) {
    if (seen.has(sv.service)) continue;
    seen.add(sv.service);
    byService.push(sv);
  }

  return byService.map((sv, i) => {
    const envVar = `CLOISTER_WORKER_DIR_${sv.service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    const dir = env[envVar];
    return {
      binding: sv.binding,
      service: sv.service,
      envVar,
      port: COMPANION_PORT_BASE + i,
      dir: dir ? dir.replace(/^~(?=$|\/)/, () => env.HOME ?? homedir()) : null,
    };
  });
}

// Operational lines are prefixed `cloister —`: the product's name, whichever
// command or task a run was started by.

/*
 * Each child a run starts beside the harness runs in a process group of its
 * own, and the run stops the group, not the child: SIGTERM, then SIGKILL when
 * it has not ended within the grace (`stopGroup`, ../child-processes.mjs).
 *
 * cloister is started through wrangler, which spawns `workerd`. That is a
 * GRANDCHILD: stopping only wrangler can leave it running, holding its ports,
 * after the run has exited, as five runs once left five, at 8787 to 8791.
 */

/** The port of each companion Worker a run starts: one it has a directory for. */
function companionPorts(/** @type {import("./types.mjs").CompanionWorker[]} */ companions) {
  return companions.filter((c) => c.dir).map((c) => c.port);
}

/** The ports a run serves at, no two of them one (`refuseSharedShimPort`): the router's, the shim's, and each companion Worker's it starts. */
function ownedPorts(/** @type {import("./types.mjs").LaunchPlan} */ plan) {
  return [ROUTER_PORT, plan.shimPort, ...companionPorts(plan.companions)];
}

/**
 * Refuse a run while something else holds a port it serves at. Its health
 * check, its shim and its harness each reach a server by its port, so what
 * answers there must be what the run started: a gateway that an earlier run
 * left, say, answers a health check as well as this run's (ADR-0042, amended
 * 2026-12-24).
 *
 * A port taken after this is refused by the process the run named it to, which
 * ends.
 *
 * @param {number[]} ports
 * @returns {Promise<void>}
 */
export async function assertPortsFree(ports) {
  const held = [];
  for (const port of ports) {
    const at = await addressInUse(port);
    if (at !== null) held.push({ port, at });
  }
  if (held.length === 0) return;
  throw new PreconditionError(
    `already in use: ${held.map(({ at }) => at).join(", ")}\n` +
      "  A run serves at its own ports, and starts only while nothing else holds one.\n" +
      `  Find what does: lsof -nP -iTCP:${held.map(({ port }) => port).join(",")} -sTCP:LISTEN\n` +
      "  A workerd there may be one a killed run left: stop its `wrangler dev`.",
  );
}

/**
 * The shim's environment: the run's settings for it, which are the only
 * variables the shim reads (src/harness-shim/settings.ts), and no variable of
 * the operator's (ADR-0042, amended 2026-12-23). A shim a run starts serves
 * that run: its certificates are the run's, which it asks the run for over its
 * channel, so it is given no certificate command, and it carries the harness's
 * own Authorization on only in audit mode. The run's authority signs the
 * receipts of its gateway's answers (`runReceiptSigner`,
 * src/routes/receipt-emitter.ts), so the shim holds each to the authority's
 * key, epoch and fingerprint (ADR-0040, amended 2026-12-23), and keeps each
 * that verifies in the run's receipt log before it relays the answer
 * (ADR-0040, amended 2026-12-24).
 *
 * @param {Pick<import("./types.mjs").LaunchPlan, "shimPort" | "auth" | "receiptLog">} plan
 * @param {Pick<import("./dev-authority.mjs").DevAuthority, "masterPubB64Std" | "epoch" | "actorFp">} authority
 * @returns {Record<string, string>}
 */
export function shimEnvironment(plan, authority) {
  return {
    [SHIM_SETTINGS.port]: String(plan.shimPort),
    [SHIM_SETTINGS.cloisterBaseUrl]: CLOISTER_BASE,
    [SHIM_SETTINGS.receiptKey]: authority.masterPubB64Std,
    [SHIM_SETTINGS.receiptEpoch]: String(authority.epoch),
    [SHIM_SETTINGS.receiptActorFp]: fingerprintOf(authority.actorFp),
    // Each receipt that verifies is kept there before its answer is relayed.
    [SHIM_SETTINGS.receiptLog]: plan.receiptLog,
    // Audit preserves the harness's own Authorization (OAuth) through to
    // cloister's passthrough proxy; custody strips it (cloister injects).
    ...(plan.auth.mode === "audit" ? { [SHIM_SETTINGS.preserveAuth]: "1" } : {}),
  };
}

/**
 * Answer each certificate request the shim sends with a certificate the run's
 * authority issues then, or with why it issued none
 * (src/harness-shim/certificate-protocol.ts), in the order the requests came.
 * A message that asks for no certificate is reported, and answered with
 * nothing. An answer the channel cannot carry is reported: the shim, which
 * waits for it, fails the request that asked, and asks again.
 *
 * @param {{on(event: "message", cb: (message: unknown) => void): void,
 *          send(message: unknown, cb: (error: Error | null) => void): unknown}} shim
 *   the shim's process, started with an IPC channel
 * @param {Pick<import("./dev-authority.mjs").DevAuthority, "issue">} authority
 * @param {(line: string) => void} log
 */
export function serveCertificates(shim, authority, log) {
  /** The answer before, which each waits for, so they go in the order asked. */
  /** @type {Promise<void>} */
  let previous = Promise.resolve();
  shim.on("message", (message) => {
    if (!isCertificateRequest(message)) {
      log("cloister — the harness shim sent a message that asks for no certificate, and it is not answered");
      return;
    }
    const issued = authority.issue().then(
      (c) => certificateAnswer({ certB64: c.certDerB64Url, privSeedB64: c.ephemeralPrivSeedB64Url, pubKeyB64: c.ephemeralPubB64Url }),
      (error) => {
        const why = error instanceof Error ? error.message : String(error);
        log(`cloister — the run's authority issued no certificate for the harness shim: ${why}`);
        return refusedAnswer(why);
      },
    );
    previous = previous.then(() => issued).then((answer) => {
      shim.send(answer, (error) => {
        if (error) log(`cloister — a certificate was not sent to the harness shim: ${error.message}`);
      });
    }).catch((error) => {
      log(`cloister — a certificate was not sent to the harness shim: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
}

/** The terminal's keys: what it sends its foreground process group for ^C and ^\\. */
const TERMINAL_KEYS = Object.freeze(["SIGINT", "SIGQUIT"]);

/**
 * How a run ends when a child of its ends: in its words, for the log.
 *
 * @param {number | null} code @param {string | null} signal
 */
const describeEnd = (code, signal) => (signal ? `ended by ${signal}` : `exited ${code}`);

/**
 * Launch cloister + the shim, then either start the confined harness or print
 * the export line. Requires the SetupArtifacts that only performSetup produces.
 *
 * The session owns what it starts until all of it has ended. It ends once:
 * when the confined harness ends, with the harness's status; when the router
 * or the shim ends first, or a child cannot start, with 1; or when `deps.stop`
 * is aborted, with the stop's status. Then it stops every child it started,
 * each by its group, removes what the run wrote, and waits for the agent to
 * end before it removes the agent's scratch directory. A companion Worker
 * that ends costs the routes its binding serves, and nothing more.
 *
 * @param {import("./types.mjs").LaunchPlan} plan
 * @param {import("./types.mjs").SetupArtifacts} artifacts
 * @param {LaunchDeps} [deps]
 * @returns {Promise<import("./types.mjs").HarnessSession>}
 * @throws what ended the start, when the session ends before the harness is
 *   started: the stop's reason, or why the start could not go on
 */
export async function launchSession(plan, artifacts, deps = {}) {
  const spawn = deps.spawn ?? nodeSpawn;
  const write = deps.writeFileSync ?? writeFileSync;
  const rm = deps.rmSync ?? rmSync;
  const log = deps.errLog ?? ((/** @type {string} */ m) => process.stderr.write(`${m}\n`));
  const waitHealth = deps.waitForHealth ?? waitForHealth;
  const waitPort = deps.waitForPort ?? waitForPort;
  const stopOne = deps.stopGroup ?? stopGroup;
  const { stop } = deps;
  const { authority, runDir } = artifacts;

  // Read when the run was planned, before anything was minted (`resolvePlan`).
  const { companions } = plan;
  // What each process the run starts on the host is given is stated for it,
  // from the operator's environment (./environment.mjs; ADR-0042, amended
  // 2026-12-23): each `wrangler dev` its own, the shim its settings, and the
  // confinement helper the names its policy keeps.
  const operatorEnv = deps.env ?? process.env;
  const wranglerEnv = wranglerEnvironment(operatorEnv, artifacts.wrangler);

  /** @type {{name: string, child: any}[]} what the run started beside the harness */
  const started = [];
  /** @type {any} */
  let confined = null;
  /** @type {any} the harness shim, once it is started, which keeps the run's receipts */
  let shimChild = null;
  let scratchMade = false;

  // The waits a start makes end when the run does, whatever ends it.
  const ending = new AbortController();
  /** @type {(end: import("./types.mjs").SessionEnd) => void} */
  let settle = () => {};
  /** @type {Promise<import("./types.mjs").SessionEnd>} */
  const done = new Promise((res) => { settle = res; });
  /** Why the run ended, as a start that it ended throws it. */
  /** @type {unknown} */
  let endedBy = null;
  /** @type {Promise<void> | null} */
  let teardown = null;

  /**
   * Stop what the run started and remove what it wrote, then settle `done`.
   * A step that throws is reported, and the run still settles: a run that
   * cannot end is worse than one that ends saying what it left.
   *
   * @param {import("./types.mjs").SessionEnd} end
   */
  const tearDown = async (end) => {
    /** Whether the shim is known to have ended, so it writes no more receipts. */
    let shimEnded = false;
    try {
      stop?.removeEventListener("abort", onStop);
      ending.abort();
      /** @type {Promise<{name: string, child: any, how: string}>[]} */
      let stopping = [];
      try {
        // Every child is asked to end before the run waits for any of them.
        // The confined harness is cloister-harness, which execs the harness in
        // cloister's own process group. That group may hold what started
        // cloister, so cloister does not signal it: the harness is asked
        // itself, and what it started is its to stop.
        if (isRunning(confined)) confined.kill("SIGTERM");
        stopping = started.map(({ name, child }) => stopOne(child).then((how) => ({ name, child, how })));
      } finally {
        // The run's directory goes next, whatever else fails, while its
        // processes end: a cloister killed outright from here on leaves less
        // behind. Not before they are asked to end: wrangler restarts workerd
        // when a file it reads changes. What keeps it from going is said
        // below, if it still does.
        removeWritten(runDir, rm, () => {});
      }
      const [stopped] = await Promise.all([
        Promise.all(stopping),
        // The agent's scratch goes once the agent has ended, by a removal no
        // process it leaves running can redirect (./run-filesystem.mjs).
        scratchMade && plan.sandbox
          ? removeScratch(plan.sandbox.scratchDir, confined, { log, removeTree: deps.removeTree })
          : undefined,
      ]);
      for (const { name, child, how } of stopped) {
        if (how === "killed") log(`cloister — ${name} had not ended a grace period after SIGTERM, and was killed`);
        if (how === "running") log(`cloister — ${name} (process group ${child.pid}) has not ended after SIGKILL`);
      }
      const shimStop = stopped.find(({ child }) => child === shimChild);
      shimEnded = shimStop !== undefined && shimStop.how !== "running";
    } catch (error) {
      log(`cloister — stopping the run failed: ${error instanceof Error ? error.message : String(error)}`);
      end = { ...end, code: end.code || 1 };
    } finally {
      // Once more, now that the run has stopped what it started: a wrangler
      // asked to end as it starts may write there first, which keeps the
      // removal above from finishing or makes the directory anew.
      removeWritten(runDir, rm, log);
      // The receipts the shim kept are the operator's record of what the
      // gateway answered: the run says where they are, whatever else failed,
      // and removes a log that holds none only once the shim has ended.
      if (shimChild !== null) {
        settleReceiptLog(plan.receiptLog, authority.masterPubB64Std, shimEnded, { stat: deps.statSync ?? statSync, rm, log });
      }
      // The run's receipt signer stops last, once what it signs for has been
      // stopped, whatever else failed.
      await closeReceiptSigner(artifacts.receiptSigner, log);
      settle(end);
    }
  };

  /**
   * End the run, once: every caller awaits the same teardown.
   *
   * @param {import("./types.mjs").SessionEnd} [end]
   * @param {unknown} [cause]
   * @returns {Promise<void>}
   */
  const shutdown = (end = { code: 0, signal: null }, cause = null) => {
    if (!teardown) {
      endedBy = cause;
      // Assigned before any of it runs, so a child that ends while it runs,
      // as each it stops does, finds the run already ending.
      teardown = Promise.resolve().then(() => tearDown(end));
    }
    return teardown;
  };
  const onStop = () => {
    const reason = stop?.reason;
    void shutdown(
      reason instanceof StopRequested ? { code: reason.exitCode, signal: reason.signal } : { code: 1, signal: null },
      reason,
    );
  };
  if (stop?.aborted) onStop();
  else stop?.addEventListener("abort", onStop, { once: true });

  /**
   * Hear a child's end from the moment it is started: one that ends during
   * the start ends the start too.
   *
   * @param {string} name
   * @param {any} child
   * @param {"harness" | "required" | "optional"} role
   */
  const watch = (name, child, role) => {
    child.once("exit", (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
      if (teardown) return;
      if (role === "harness") {
        void shutdown({ code: signal ? signalStatus(signal) : (code ?? 1), signal });
      } else if (role === "required") {
        const why = `${name} ${describeEnd(code, signal)}, so the run cannot go on`;
        log(`cloister — ${why}; stopping it`);
        void shutdown({ code: 1, signal: null }, new Error(why));
      } else {
        log(`cloister — ${name} ${describeEnd(code, signal)}; the routes its binding serves are [not connected]`);
      }
    });
    // A process the system could not start reports it here, and has no id
    // and no exit. One that started reports here a signal it could not be
    // sent, which may come more than once: an error no listener hears ends
    // cloister, and what it started with it.
    child.on("error", (/** @type {unknown} */ error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (typeof child.pid === "number") {
        log(`cloister — ${name}: ${message}`);
        return;
      }
      const why = `${name} could not start: ${message}`;
      log(`cloister — ${why}`);
      if (role !== "optional" && !teardown) void shutdown({ code: 1, signal: null }, new Error(why));
    });
  };

  try {
    // A port taken while the run's authority was made is refused here, with
    // what the run wrote removed (`launch` refused one taken before it).
    await (deps.assertPortsFree ?? assertPortsFree)(ownedPorts(plan));
    // A stop that came meanwhile has ended the run, which would stop nothing
    // started from here on.
    ending.signal.throwIfAborted();

    // Companion Workers FIRST: wrangler pairs service bindings through its dev
    // registry at startup, so one started after cloister still reports
    // [not connected] for that whole session.
    for (const c of companions) {
      if (!c.dir) {
        log(
          `cloister — env.${c.binding} (${c.service}) will report [not connected]: ` +
          `nothing local is running it.\n` +
          `  Set ${c.envVar}=<path to its worker dir> to have this run start it.\n` +
          `  Not fatal — it costs the routes that binding serves, nothing else.`,
        );
        continue;
      }
      // The config its directory holds, which wrangler is named, as the
      // gateway's is: named none, it reads one from a directory above
      // (../dev/wrangler-config.mjs).
      let config;
      try {
        config = wranglerConfigIn(c.dir);
      } catch (error) {
        log(
          `cloister — env.${c.binding} (${c.service}) will report [not connected]: ` +
          `the wrangler config in ${c.dir} could not be read (${error instanceof Error ? error.message : String(error)}).\n` +
          `  Not fatal — it costs the routes that binding serves, nothing else.`,
        );
        continue;
      }
      if (config === null) {
        log(
          `cloister — env.${c.binding} (${c.service}) will report [not connected]: ` +
          `${c.dir} holds no wrangler config (${WRANGLER_CONFIG_NAMES.join(", ")}).\n` +
          `  Write the config wrangler serves it with there to have this run start it.\n` +
          `  Not fatal — it costs the routes that binding serves, nothing else.`,
        );
        continue;
      }
      // The wrangler installed for its directory, run by its bin with this
      // Node, as the gateway's is (../dev/wrangler-bin.mjs).
      let installed;
      try {
        installed = (deps.wranglerBin ?? wranglerBin)(c.dir);
      } catch (error) {
        log(
          `cloister — env.${c.binding} (${c.service}) will report [not connected]: ` +
          `the wrangler in ${c.dir} could not be read (${error instanceof Error ? error.message : String(error)}).\n` +
          `  Not fatal — it costs the routes that binding serves, nothing else.`,
        );
        continue;
      }
      if (installed === null) {
        log(
          `cloister — env.${c.binding} (${c.service}) will report [not connected]: ` +
          `no wrangler is installed in ${c.dir}.\n` +
          `  Install its dependencies there to have this run start it.\n` +
          `  Not fatal — it costs the routes that binding serves, nothing else.`,
        );
        continue;
      }
      log(`cloister — starting companion Worker ${c.service} (env.${c.binding}) on :${c.port} from ${config}`);
      const companion = spawn(process.execPath, [
        installed.bin, "dev", "--config", config, ...listenArgs(installed.version), "--port", String(c.port),
      ], { cwd: c.dir, stdio: "inherit", detached: true, env: wranglerEnv });
      // Stopped with the run, like every child: a wrangler dev left running
      // holds its port, so the next run's companion fails to bind, which
      // presents as [not connected] again.
      started.push({ name: `companion Worker ${c.service}`, child: companion });
      watch(`companion Worker ${c.service}`, companion, "optional");
      // WAIT for it to bind before moving on. Starting it is not enough: wrangler
      // pairs service bindings through its dev registry at cloister's startup, so
      // a companion still booting when cloister starts is a companion cloister
      // never sees — the binding reports [not connected] for the whole session
      // even though the process is right there. Observed exactly that.
      try {
        await waitPort(`http://127.0.0.1:${c.port}/`, 60_000, ending.signal);
      } catch (error) {
        ending.signal.throwIfAborted();
        // Non-fatal by design: a companion that will not come up costs the routes
        // its binding serves, and nothing else. Stopping the run over it would
        // make an optional dependency mandatory.
        log(
          `cloister — ${c.service} did not come up on :${c.port} ` +
          `(${error instanceof Error ? error.message : String(error)}); env.${c.binding} will be [not connected].`,
        );
      }
    }

    // The gateway binds .env.local, then what the run gives it, over it.
    const cloister = (deps.startLocalRouter ?? startLocalRouter)({
      root: plan.root,
      env: wranglerEnv,
      spawn,
      envFiles: [artifacts.variablesPath],
    });
    started.push({ name: "the router (wrangler dev)", child: cloister });
    watch("the router (wrangler dev)", cloister, "required");
    await waitHealth(`${CLOISTER_BASE}/health`, 60_000, ending.signal);

    const shim = spawn(process.execPath, [HARNESS_SHIM], {
      cwd: plan.root,
      // It reads nothing from the terminal, which is the harness's. Its
      // fourth descriptor is the IPC channel it asks the run for each
      // certificate over (src/harness-shim/certificate-source.ts), and Node
      // closes it when the run ends, which ends the shim.
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      detached: true,
      env: shimEnvironment(plan, authority),
    });
    started.push({ name: "the harness shim", child: shim });
    shimChild = shim;
    watch("the harness shim", shim, "required");
    serveCertificates(shim, authority, log);
    // The harness's first request goes to the shim, so it is listening first.
    await waitPort(`http://127.0.0.1:${plan.shimPort}/`, 60_000, ending.signal);

    const bar = "─".repeat(64);
    if (plan.sandbox) {
      // The agent's scratch, made for this run alone (./run-filesystem.mjs).
      makeScratch(plan.sandbox.scratchDir, deps.mkdirSync ?? mkdirSync);
      scratchMade = true;

      // The sandbox checks one certificate of the run's against the master
      // before it confines: each commits to the manifest, and it reads only
      // the commitment, never the window.
      const certificate = await authority.issue();
      // A stop that came meanwhile has ended the run, which writes nothing and
      // starts nothing from here on.
      ending.signal.throwIfAborted();
      const policy = buildPolicy(plan, { certDerB64Url: certificate.certDerB64Url, masterPubB64Std: authority.masterPubB64Std });
      // Written as the gateway's variables are (`performSetup`).
      const policyPath = join(runDir, SANDBOX_POLICY);
      write(policyPath, JSON.stringify(policy, null, 2), { mode: 0o600, flag: "wx" });

      // Not a group of its own: the harness is the terminal's, in the
      // foreground with cloister, and the keys it sends are its own (`launch`).
      confined = spawn(plan.sandbox.confineBin, [policyPath], {
        // What it reads of its own environment, and no other variable: the
        // names its policy keeps, which it gives the harness.
        env: keptVariables(policy.env_keep, operatorEnv),
        // The FIRST declared root is the primary: it is what a relative path
        // inside the harness resolves against.
        cwd: plan.sandbox.workdirs[0], stdio: "inherit",
      });
      watch("the confined harness", confined, "harness");
    } else {
      const t = plan.target;
      log(`\n${bar}\ncloister — ready. In your harness shell:\n`);
      log(`  export ${t.baseUrlEnv}="${plan.baseUrl}"`);
      if (plan.auth.mode === "audit") {
        log(`  # DO NOT set ${t.stripEnv.join(" / ")} — either leaves your`);
        log(`  # Max subscription. Base-URL only keeps the subscription; cloister receipts`);
        log(`  # each call (audit, not custody — there's no key to vault).`);
      } else {
        log(`  # no ${t.apiKeyEnv} on the harness — the key is vaulted in cloister.`);
      }
      log(`  ${t.entryPoint || t.name}`);
      log(`  # (or: cloister run --harness ${t.name} --repo "$PWD" to launch it kernel-confined)`);
      log(`${bar}\n`);
    }
  } catch (error) {
    // A start that something else ended throws what ended it: a stop, or a
    // child that ended or could not start.
    await shutdown({ code: 1, signal: null }, error);
    throw endedBy ?? error;
  }

  return { done, shutdown, confined };
}

/**
 * Resolves once `url` answers 2xx; rejects when `signal` is aborted, or after
 * `timeoutMs`.
 *
 * @param {string} url @param {number} timeoutMs @param {AbortSignal} [signal]
 */
async function waitForHealth(url, timeoutMs, signal) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    signal?.throwIfAborted();
    try {
      const r = await fetch(url, { signal });
      if (r.ok) return;
    } catch {
      signal?.throwIfAborted();
      /* lint-allow-silent: cloister not up yet — the timeout is the report */
    }
    await sleep(500, undefined, { signal });
  }
  throw new Error(`cloister did not become healthy at ${url} within ${timeoutMs}ms`);
}

/**
 * Resolves once a request to `url` connects — any HTTP response (even 404)
 * means something is bound there; only a connect error (fetch throws) means
 * not-yet-listening. Rejects when `signal` is aborted, or after `timeoutMs`.
 *
 * @param {string} url @param {number} timeoutMs @param {AbortSignal} [signal]
 */
async function waitForPort(url, timeoutMs, signal) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    signal?.throwIfAborted();
    try {
      await fetch(url, { method: "HEAD", signal });
      return;
    } catch {
      signal?.throwIfAborted();
      /* lint-allow-silent: nothing bound yet — the timeout is the report */
    }
    await sleep(200, undefined, { signal });
  }
  throw new Error(`nothing answered at ${url} within ${timeoutMs}ms`);
}

/**
 * Audit mode + confinement + a Keychain-backed credential = a harness that
 * launches fine and then reports "Not logged in", with nothing saying why.
 *
 * Measured, not assumed (cloister-72f540): a confined process cannot read a
 * Keychain item, and granting the keychain FILE does not change that, because
 * Keychain is mediated by securityd over mach/XPC rather than by reading the
 * file. nono has no mach/XPC grant to reach for, and `deny_keychains_macos` is
 * in its DEFAULT profile — every agent profile it ships inherits it. So this is
 * the platform's granularity, not a missing flag.
 *
 * That matches the licensing side independently: an Anthropic seat token is
 * harness-bound by policy as much as by mechanism, so cloister relaying it is
 * the disallowed shape even where it would work.
 *
 * WARN rather than refuse. On a setup whose credential lives in a FILE under
 * the harness's state dir, audit mode works fine — that directory is granted
 * rw. Failing closed would break a working configuration to prevent a confusing
 * message, which is the wrong trade. The operator gets the explanation and the
 * alternative, and keeps the decision.
 *
 * @param {import("./types.mjs").LaunchPlan} plan
 * @param {(message: string) => void} log
 * @param {LaunchDeps} [deps]
 */
function warnIfAuditIsUnauthenticated(plan, log, deps = {}) {
  if (plan.auth.mode !== "audit" || !plan.sandbox) return;
  const exists = deps.exists ?? existsSync;
  // Existence only — never read. Whether a credential FILE is present is what
  // decides if this warning applies; its contents are none of cloister's
  // business, and in audit mode the whole point is that cloister never holds
  // the credential.
  if (exists(join(plan.sandbox.stateDir, ".credentials.json"))) return;

  log(
    `cloister — NOTE: audit mode under confinement may be unauthenticated.\n` +
    `  No credential file in ${plan.sandbox.stateDir}, so ${plan.target.name} likely\n` +
    `  authenticates from the system keychain — which the sandbox denies by design\n` +
    `  (nono's default profile carries deny_keychains_macos; there is no per-item\n` +
    `  grant). The harness may report "Not logged in".\n` +
    `  To run authenticated: set ${plan.target.apiKeyEnv} and use the custody lane —\n` +
    `  the key is vaulted and injected at the proxy, never entering the harness env.`,
  );
}

/**
 * The whole pipeline, for a caller that wants the default wiring.
 *
 * A run hears every request to stop (../child-processes.mjs) from before it
 * writes anything until everything it started has ended. A stop before the
 * session runs throws the stop (StopRequested), once what was started is
 * stopped and what was written is removed; one after ends the session, with
 * the stop's status. While the confined harness runs, the terminal's keys are
 * its own: it shares cloister's process group, so ^C and ^\\ reach it as they
 * reach cloister, and it decides what they do. SIGTERM and SIGHUP stop the run.
 *
 * @param {import("./types.mjs").LaunchRequest} request
 * @param {LaunchDeps} [deps]
 */
export async function launch(request, deps = {}) {
  const log = deps.errLog ?? ((/** @type {string} */ m) => process.stderr.write(`${m}\n`));
  /** @type {any} */
  let harness = null;
  const listening = (deps.listenForStop ?? listenForStop)({
    heard: (signal) => !(isRunning(harness) && TERMINAL_KEYS.includes(signal)),
    onStop: (stop) => log(`cloister — ${stop.message}; stopping the run`),
  });
  const stop = listening.signal;
  try {
    const plan = await resolvePlan(request, deps);
    log(`cloister — target ${plan.target.name} · ` +
        (plan.auth.mode === "audit"
          ? "AUDIT mode (forward harness auth + receipt; no key vaulted)"
          : "CUSTODY mode (API key vaulted + injected)"));
    warnIfAuditIsUnauthenticated(plan, log, deps);
    for (const said of await uncredentialedBackends(plan, { ...deps, stop })) log(`cloister — ${said}`);
    // ADR-0061: verify declared skills BEFORE minting. Same ordering as every
    // other precondition — an operator who aborts on a failed pin has not caused
    // a credential to be written.
    if (plan.sandbox) verifySkills(plan, log, deps);
    // The Worker cannot start without its wasm modules (cloister-1b92fa), and a
    // run owns its ports. Both before minting: a run that cannot start has no
    // reason to write a credential. --setup-only starts nothing, so it needs
    // neither, but a confined run's certificates commit to its manifest's
    // digest, which the CAS module computes (`performSetup`).
    const ensure = deps.ensureWorkerArtifacts ?? ensureWorkerArtifacts;
    const env = deps.env ?? process.env;
    if (!plan.setupOnly) {
      await (deps.assertPortsFree ?? assertPortsFree)(ownedPorts(plan));
      await ensure({ root: plan.root, env, log, stop });
    } else if (plan.confinementManifest) {
      await ensure({ root: plan.root, env, log, stop, modules: [CAS_WASM] });
    }

    const artifacts = await performSetup(plan, { ...deps, stop });
    if (plan.setupOnly) {
      // A check that the run's authority issues a certificate and that its
      // variables are written: no session follows to read them, so what was
      // written goes, whether the authority issued one or not, and so does
      // the certificate, which no shim holds. No gateway asks the signer.
      try {
        await artifacts.authority.issue();
      } finally {
        removeWritten(artifacts.runDir, deps.rmSync ?? rmSync, log);
        await closeReceiptSigner(artifacts.receiptSigner, log);
      }
      log("cloister — --setup-only: the run's authority issued a certificate and the gateway's variables " +
          "were written, then removed; nothing is launched.");
      listening.release();
      return { plan, artifacts, session: null };
    }
    const session = await launchSession(plan, artifacts, { ...deps, stop });
    harness = session.confined;
    void session.done.then(() => listening.release());
    return { plan, artifacts, session };
  } catch (error) {
    listening.release();
    throw error;
  }
}
