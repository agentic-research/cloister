#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { constants, accessSync, readFileSync } from "node:fs";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInGroup, signalGroup } from "../child-processes.mjs";
import { resolveInstallLayout } from "../install-layout.mjs";
import { STOP_SIGNALS, signalStatus } from "../stop-signals.mjs";
import { hearRunStops } from "./run-stops.mjs";
import {
  readProviderRecord,
  resolveMicrovm,
  resolveProviderArtifact,
  RuntimeProviderError,
} from "./provider-record.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHostRuntime({ env = process.env } = {}) {
  if (env.CLOISTER_HOST_RUNTIME_BIN) {
    if (!isExecutable(env.CLOISTER_HOST_RUNTIME_BIN)) {
      throw new RuntimeProviderError(
        `CLOISTER_HOST_RUNTIME_BIN is not executable: ${env.CLOISTER_HOST_RUNTIME_BIN}`,
      );
    }
    return { command: env.CLOISTER_HOST_RUNTIME_BIN, source: "explicit override" };
  }

  const layout = resolveInstallLayout({ env, checkoutRoot: REPO_ROOT });
  const record = readProviderRecord(layout);
  const command = resolveProviderArtifact(record, "hostRuntime");
  if (!isExecutable(command)) {
    throw new RuntimeProviderError(`installed host runtime is not executable: ${command}`);
  }
  return { command, source: "compatibility provider", record };
}

/**
 * The environment the host runtime is started with (cloister-991e65).
 *
 * cloister-host-runtime reads its microVM deployment facts from env, with
 * defaults (/usr/local/libexec, /var/lib/cloister) that `runtime install` never
 * populated. The installed record now names them, so they are passed here. An
 * explicitly set variable still wins: these are operator facts, and the
 * operator overriding one is a decision, not drift.
 *
 * DYLD_LIBRARY_PATH: libkrun inside the worker loads libkrunfw by bare name
 * ("libkrunfw.5.dylib"), so the granted absolute path is not what dlopen
 * searches, and the VM fails with "Couldn't find or load libkrunfw.5.dylib".
 * LLO's own hypervisor tests set the same variable. Tracked upstream as
 * ley-line-open-a267af; remove this line when the worker loads the path it is
 * granted.
 *
 * @param {any} record @param {Record<string, string|undefined>} env
 */
export function hostRuntimeEnv(record, env, { pinned } = {}) {
  const microvm = resolveMicrovm(record);
  if (!microvm) return env;
  // An explicitly set worker is the operator's, and is what runs: it is not
  // checked against the pin. The installed one is.
  if (!env.CLOISTER_KRUN_WORKER) refuseUnpinnedWorker(record, pinned ?? pinnedKrunWorkers());
  const out = { ...env };
  const set = (key, value) => { if (!out[key]) out[key] = value; };
  set("CLOISTER_KRUN_WORKER", microvm.krunWorker);
  set("CLOISTER_CAS_ROOT", microvm.casRoot);
  // The host runtime re-attaches the CAS volume from here (a reboot or logout
  // detaches it) and checks it is the CLOISTER_CAS_ROOT above.
  if (microvm.casStateDir) set("CLOISTER_CAS_STATE_DIR", microvm.casStateDir);
  set("CLOISTER_EPHEMERAL_ROOT", microvm.runRoot);
  set("CLOISTER_LIBKRUNFW", microvm.libkrunfw);
  set("DYLD_LIBRARY_PATH", dirname(microvm.libkrunfw));
  return out;
}

/**
 * The leyline-krun-worker digests this checkout pins, and the LLO release they
 * are from (schema-bridge.lock.json).
 *
 * `runtime install` fetches the worker by that pinned digest and builds the
 * host runtime against the pinned leyline-runtime in the same step, and the
 * two must match: a newer worker needs the host runtime it was released with.
 * So an installed worker this checkout does not pin means the pair was
 * installed for another release. The record cannot say so itself: it holds
 * the digest of what was installed, which is why it is compared with the pin.
 */
export function pinnedKrunWorkers(root = REPO_ROOT) {
  const file = resolve(root, "schema-bridge.lock.json");
  let lock;
  try {
    lock = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new RuntimeProviderError(`cannot check the installed microVM worker against this checkout's pin: ${file}: ${error.message}`);
  }
  const digests = Object.values(lock?.binaries?.["leyline-krun-worker"] ?? {})
    .filter((digest) => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest));
  if (digests.length === 0) {
    throw new RuntimeProviderError(`${file} pins no leyline-krun-worker, so the installed one cannot be checked`);
  }
  return { version: String(lock.version ?? ""), digests };
}

/** Refuse an installed worker this checkout does not pin, with the step that fixes it. */
function refuseUnpinnedWorker(record, { version, digests }) {
  if (digests.includes(record.microvm.krunWorker.sha256)) return;
  throw new RuntimeProviderError(
    `the installed leyline-krun-worker is not the one this checkout pins for ley-line-open ${version} ` +
      "(schema-bridge.lock.json). It and the host runtime beside it were installed for another release.\n" +
      "Run: cloister runtime install",
  );
}

export class CompatibilityRuntimeError extends Error {
  constructor(message, evidence) {
    super(message);
    this.name = "CompatibilityRuntimeError";
    Object.assign(this, evidence);
  }
}

/**
 * The host runtime's answer to a command that prints JSON (`doctor`,
 * `import-oci`, …), read from how the command ended: its JSON, with the
 * binary that gave it, or a CompatibilityRuntimeError that says why there is
 * none.
 *
 * @param {{command: string, source: string, record?: object}} binary
 * @param {{status: number | null, signal: string | null, stdout?: string,
 *          stderr?: string, error?: Error}} result
 */
function compatibilityAnswer(binary, result) {
  const evidence = {
    command: binary.command,
    provider: binary.source,
    status: result.status ?? null,
    signal: result.signal ?? null,
    stderr: result.stderr ?? "",
    spawnError: result.error,
  };

  if (result.error) {
    throw new CompatibilityRuntimeError(
      `unable to execute ${binary.command}: ${result.error.message}`,
      evidence,
    );
  }
  if (result.signal) {
    throw new CompatibilityRuntimeError(
      `compatibility runtime terminated by ${result.signal}`,
      evidence,
    );
  }
  if (result.status !== 0) {
    const detail = evidence.stderr.trim();
    throw new CompatibilityRuntimeError(
      `compatibility runtime exited with status ${result.status}${detail ? `: ${detail}` : ""}`,
      evidence,
    );
  }

  let data;
  try {
    data = JSON.parse(result.stdout ?? "");
  } catch (cause) {
    throw new CompatibilityRuntimeError(
      `compatibility runtime returned invalid JSON: ${cause.message}`,
      { ...evidence, cause },
    );
  }
  return {
    data,
    command: binary.command,
    provider: binary.source,
    record: binary.record,
  };
}

/**
 * Run the host runtime with `args`, a command that answers at once in JSON
 * (`doctor`, a platform or store query), and return its answer
 * (`compatibilityAnswer`). It runs synchronously, so a request to stop heard
 * meanwhile is acted on once it returns. A command that can take a while runs
 * through `waitForCompatibilityJson`, which a stop ends.
 */
export function runCompatibilityJson(args, deps = {}) {
  const env = deps.env ?? process.env;
  const spawn = deps.spawnSync ?? spawnSync;
  const binary = resolveHostRuntime({ env });
  const result = spawn(binary.command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: binary.record ? hostRuntimeEnv(binary.record, env) : env,
  });
  return compatibilityAnswer(binary, result);
}

/**
 * Run the host runtime with `args`, a command that prints JSON once it has
 * done what can take a while (`import-oci`), in a process group of its own,
 * which `stop` ends (`runInGroup`), and return its answer
 * (`compatibilityAnswer`).
 *
 * @param {string[]} args
 * @param {{env?: Record<string, string | undefined>, stop?: AbortSignal, spawn?: Function}} [deps]
 * @throws the stop's reason, once `stop` is aborted and the host runtime has
 *   ended or been killed
 */
export async function waitForCompatibilityJson(args, deps = {}) {
  const env = deps.env ?? process.env;
  const binary = resolveHostRuntime({ env });
  let ended;
  try {
    ended = await runInGroup(binary.command, args, {
      spawn: deps.spawn ?? nodeSpawn,
      env: binary.record ? hostRuntimeEnv(binary.record, env) : env,
      stdout: "capture",
      stderr: "capture",
      stop: deps.stop,
    });
  } catch (error) {
    if (deps.stop?.aborted) throw deps.stop.reason;
    return compatibilityAnswer(binary, { status: null, signal: null, error: /** @type {Error} */ (error) });
  }
  return compatibilityAnswer(binary, ended);
}

/**
 * The host runtime a command runs, with the environment it runs in; null when
 * there is none, once the command has been told why and what installs one.
 *
 * @param {Record<string, string | undefined>} env
 * @param {(message: string) => void} errLog
 */
function hostRuntimeOrSay(env, errLog) {
  try {
    const binary = resolveHostRuntime({ env });
    if (binary.record) binary.env = hostRuntimeEnv(binary.record, env);
    return binary;
  } catch (error) {
    if (!(error instanceof RuntimeProviderError)) throw error;
    errLog(`cloister: ${error.message}`);
    if (!/cloister runtime install/.test(error.message)) {
      errLog("Run: cloister runtime install");
    }
    return null;
  }
}

/**
 * What a command says once it has killed a host runtime (SIGKILL), whose run
 * may not have ended with it.
 */
export const KILLED_HOST_RUNTIME =
  "A krun worker from LLO 0.31 or later exits with its host runtime and takes its VM " +
  "with it (ley-line-open-f963e6). One installed before that can still be running: " +
  "check `ps` for leyline-krun-worker, and re-run `cloister runtime install`.";

/**
 * Run a host launch plan with the host runtime, and wait for the run to end,
 * passing on every request to stop it (ADR-0071, amended 2026-12-22).
 *
 * The host runtime runs in a process group of its own, so a signal from the
 * terminal reaches cloister alone, which decides what becomes of the run. Its
 * standard input is a pipe cloister holds and never writes: it closes when
 * cloister ends, for any reason, SIGKILL included, and the host runtime takes
 * that as a request to stop (`run --stop-on-stdin-eof`), as it does for each
 * run `cluster up` starts.
 *
 * - The first request to stop (`hearRunStops`) is passed on as the signal
 *   cloister heard, which the host runtime takes as a request to cancel its
 *   run, and it ends with 128 plus its number. An output that cannot be
 *   written, and standard input closing, are passed on as SIGTERM.
 * - The second says the run is still stopping, and the third kills the host
 *   runtime and whatever else runs in its process group
 *   (KILLED_HOST_RUNTIME).
 *
 * Its standard output and error are cloister's own.
 *
 * @param {string} planPath
 * @param {{stopOnStdinEof?: boolean, env?: Record<string, string | undefined>,
 *          errLog?: (message: string) => void, spawn?: Function,
 *          signals?: {on: Function, off: Function},
 *          streams?: {on: Function, off: Function}[],
 *          stdin?: {on: Function, off: Function, resume: Function, pause: Function}}} [deps]
 * @returns {Promise<number>} the status: the host runtime's own (124 when its
 *   wall-clock ceiling stopped the run, 1 for a run that failed, 2 for a plan
 *   it refused) when nothing asked cloister to stop; the first request's when
 *   something did, 128 plus the signal's number; 128 plus the number of a
 *   signal that ended the host runtime itself; 1 once it was killed; 2 when it
 *   could not be started
 */
export async function runHostRuntimePlan(planPath, deps = {}) {
  const env = deps.env ?? process.env;
  const errLog = deps.errLog ?? console.error;
  const spawn = deps.spawn ?? nodeSpawn;
  const say = (/** @type {string} */ message) => errLog(`cloister runtime run: ${message}`);
  const binary = hostRuntimeOrSay(env, errLog);
  if (binary === null) return 2;

  /** @type {any} */
  let child = null;
  /** @type {import("../child-processes.mjs").StopRequested | null} */
  let stopped = null;
  let killed = false;
  const stops = hearRunStops({
    signals: deps.signals,
    streams: deps.streams,
    stdin: deps.stopOnStdinEof ? (deps.stdin ?? process.stdin) : undefined,
    onRequest: (stop, why, count) => {
      if (count === 1) {
        stopped = stop;
        say(`${why}: stopping the run`);
        // The host runtime hears the four stop signals, and takes any other
        // request as SIGTERM.
        child?.kill(stop.signal !== null && STOP_SIGNALS.includes(stop.signal) ? stop.signal : "SIGTERM");
      } else if (count === 2) {
        say(`${why}: still stopping the run${child?.pid === undefined ? "" : ` (host runtime pid ${child.pid})`}; one more signal kills the host runtime`);
      } else if (!killed && child) {
        killed = true;
        const failed = signalGroup(child, "SIGKILL");
        say(failed === null
          ? `${why}: killed the host runtime (pid ${child.pid}). ${KILLED_HOST_RUNTIME}`
          : `${why}: could not kill the host runtime (pid ${child.pid}): ${failed}`);
      }
    },
  });
  try {
    child = spawn(binary.command, ["run", "--stop-on-stdin-eof", planPath], {
      env: binary.env ?? env,
      // stdin: the pipe cloister holds, and never writes.
      stdio: ["pipe", "inherit", "inherit"],
      detached: true,
    });
    // A write is never made, so the pipe fails only once the host runtime has
    // ended, which its close reports.
    child.stdin?.on("error", () => {}); // lint-allow-silent: the host runtime's end is reported by its close
    /** @type {{status: number | null, signal: string | null, error?: Error}} */
    const ended = await new Promise((done) => {
      child.once("error", (/** @type {Error} */ error) => done({ status: null, signal: null, error }));
      child.once("close", (/** @type {number | null} */ status, /** @type {string | null} */ signal) => done({ status, signal }));
    });
    if (ended.error) {
      errLog(`cloister: unable to execute ${binary.command}: ${ended.error.message}`);
      errLog("Run: cloister runtime install");
      return 2;
    }
    if (killed) return 1;
    if (stopped !== null) return /** @type {import("../child-processes.mjs").StopRequested} */ (stopped).exitCode;
    if (ended.signal) {
      errLog(`cloister: the host runtime was ended by ${ended.signal}`);
      return signalStatus(ended.signal);
    }
    return ended.status ?? 1;
  } finally {
    child?.stdin?.destroy();
    stops.release();
  }
}

/**
 * Run the host runtime with `args` to its end (`runtime import`'s
 * `import-oci`), its output cloister's own, in a process group of its own,
 * which `stop` ends (`runInGroup`).
 *
 * @param {string[]} args
 * @param {{env?: Record<string, string | undefined>, errLog?: (message: string) => void,
 *          stop?: AbortSignal, spawn?: Function}} [deps]
 * @returns {Promise<number>} its status; 128 plus the number of a signal that
 *   ended it; 2 when there is none to run, or it cannot be started
 * @throws the stop's reason, once `stop` is aborted and the host runtime has
 *   ended or been killed
 */
export async function runHostRuntime(args, deps = {}) {
  const env = deps.env ?? process.env;
  const errLog = deps.errLog ?? console.error;
  const binary = hostRuntimeOrSay(env, errLog);
  if (binary === null) return 2;
  let ended;
  try {
    ended = await runInGroup(binary.command, args, {
      spawn: deps.spawn ?? nodeSpawn,
      env: binary.env ?? env,
      stdout: "inherit",
      stderr: "inherit",
      stop: deps.stop,
    });
  } catch (error) {
    if (deps.stop?.aborted) throw deps.stop.reason;
    errLog(`cloister: unable to execute ${binary.command}: ${/** @type {Error} */ (error).message}`);
    errLog("Run: cloister runtime install");
    return 2;
  }
  if (ended.signal) {
    errLog(`cloister: the host runtime was ended by ${ended.signal}`);
    return signalStatus(ended.signal);
  }
  return ended.status ?? 1;
}
