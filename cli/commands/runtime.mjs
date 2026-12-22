// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync as nodeExistsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listenForStop, stopHeard } from "../lib/child-processes.mjs";
import { resolveInstallLayout } from "../lib/install-layout.mjs";
import {
  runCompatibilityJson as invokeCompatibilityJson,
  runHostRuntimePlan,
} from "../lib/runtime/compatibility-client.mjs";
import {
  lloCapabilities,
  lloStatus,
  lloInspect,
  lloCollect,
  lloCancel,
  lloCleanup,
  lloProvision,
} from "../lib/runtime/llo-client.mjs";
import { holdLloRun } from "../lib/runtime/llo-run.mjs";
import { assertNoCasRootOverride } from "../lib/runtime/cas-root.mjs";
import {
  RuntimeNotInstalledError,
  RuntimeProviderError,
  readProviderRecord,
} from "../lib/runtime/provider-record.mjs";
import { helpFor } from "../help.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { commandFor } from "../surface.mjs";
import { emitPlan, planOptions } from "./runtime-plan.mjs";
import { importImage, importOptions } from "./runtime-import.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// `krunvmCompatibility` is the persisted provider-record identifier and stays
// as-is so existing records validate; what it runs is LLO's libkrun worker,
// not krunvm (cloister-17e502), so that is what the operator is shown.
function backendLabel(backend) {
  return backend === "krunvmCompatibility" ? "libkrun microVM (LLO worker)" : backend;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** The CAS volume's state, when the record names one (cloister-727354). */
function renderVolume(volume, log) {
  if (volume === undefined) return;
  if (volume === null) {
    log("CAS volume: none (a plain directory; case-sensitivity unknown). Run: cloister runtime install");
    return;
  }
  const cs = volume.caseSensitive === null ? "unknown (not attached)" : volume.caseSensitive ? "yes" : "NO";
  log(`CAS volume: ${volume.image} (${volume.attached ? "attached" : "not attached"}; case-sensitive: ${cs})`);
  if (!volume.attached && volume.imageExists) {
    // A reboot or logout detaches it; nothing needs reinstalling.
    log("It is re-attached automatically by `cluster up`, `runtime plan` and `runtime import`.");
  }
}

function renderStorageStatus(status, log) {
  if (status.state === "notPrepared") {
    log("Runtime storage is not prepared.");
    log(`Provider: ${status.provider} (${status.maturity})`);
    log(`Backend: ${backendLabel(status.backend)}`);
    log(`Storage: ${status.storageVolume}`);
    renderVolume(status.volume, log);
    if (status.provider === "llo") log("Provision through the LLO execution/v1 provider");
    else if (!(status.volume?.imageExists && !status.volume?.attached)) log("Run: cloister runtime install");
    return;
  }

  log("Runtime storage is prepared.");
  log(`Provider: ${status.provider} (${status.maturity})`);
  log(`Backend: ${backendLabel(status.backend)}`);
  log(`Storage: ${status.storageVolume}`);
  renderVolume(status.volume, log);
  if (status.capacity) {
    log(
      `Capacity: ${formatBytes(status.capacity.usedBytes)} used; ` +
      `${formatBytes(status.capacity.availableBytes)} available`,
    );
  }
  if (status.trackedRuns !== null && status.trackedRuns !== undefined) {
    log(`Tracked runs: ${status.trackedRuns}; running: ${status.runningRuns}`);
  }
}

function doctorReport(invocation) {
  const record = invocation.record;
  return {
    schema: "cloister/runtime-doctor/v1",
    provider: {
      name: record?.provider ?? "compatibility",
      maturity: record?.maturity ?? "experimental",
      transport: record?.transport ?? "subprocess (explicit development override)",
      apiVersion: record?.apiVersion ?? "cloister/compatibility-runtime/v1",
      backends: record?.backends ?? ["krunvmCompatibility"],
      hostRuntimeDigest: record?.artifacts?.hostRuntime?.sha256 ?? null,
    },
    checks: invocation.data,
  };
}

function lloDoctorReport(capabilities) {
  const names = Array.isArray(capabilities?.capabilities)
    ? capabilities.capabilities.map((entry) => entry.name)
    : [];
  return {
    schema: "cloister/runtime-doctor/v1",
    provider: {
      name: "llo",
      maturity: "native",
      transport: "uds",
      apiVersion: "cloister/execution/v1",
      backends: names.filter((name) => name?.startsWith("backend/")),
      hostRuntimeDigest: null,
    },
    checks: { llo: capabilities },
  };
}

function renderDoctor(report, log) {
  const provider = report.provider;
  log(`Runtime provider: ${provider.name} (${provider.maturity})`);
  log(`Transport: ${provider.transport}`);
  log(`Backends: ${provider.backends.map(backendLabel).join(", ")}`);
  log(`Host runtime digest: ${provider.hostRuntimeDigest ?? "not available for explicit override"}`);
  const storage = report.checks.storage;
  if (storage) {
    log(`Storage: ${storage.state} (${storage.storageVolume})`);
  }
  // The host runtime answers {available} per tier (cloister-17e502 retired the
  // krunvm/buildah PATH probe). This used to read `.krunvm` / `.buildah`, which
  // no longer exist, and so printed "missing" for both on every host.
  for (const tier of ["microvm", "process"]) {
    const check = report.checks[tier];
    if (check && typeof check.available === "boolean") {
      log(`${tier === "microvm" ? "microVM" : "process"}: ${check.available ? "available" : "unavailable"}`);
    }
  }
}

function reportRuntimeError(error, errLog) {
  errLog(`cloister runtime: ${error.message}`);
  if (error instanceof RuntimeProviderError && !/cloister runtime install/.test(error.message)) {
    errLog("Run: cloister runtime install");
  }
  return error instanceof RuntimeProviderError ? 2 : 1;
}

/**
 * The options a `runtime plan` command line gives: its flags, parsed from the
 * command's declaration (cli/surface.mjs), then checked (planOptions).
 *
 * @param {string[]} argv what follows `cloister runtime plan`
 */
export function parsePlanArgs(argv) {
  return planOptions(parseFlags("runtime plan", argv));
}

/**
 * The options a `runtime import` command line gives: its flags, parsed from
 * the command's declaration, then checked (importOptions).
 *
 * @param {string[]} argv what follows `cloister runtime import`
 */
export function parseImportArgs(argv) {
  return importOptions(parseFlags("runtime import", argv));
}

/** The storage backends LLO provisions (`runtime storage init --backend`). */
const BACKENDS = ["native", "microVm"];

/**
 * `cloister runtime <command>`. Every runtime command is parsed from its
 * declaration in cli/surface.mjs (ADR-0077 Part 3), before any provider is
 * asked anything, so a command line is refused the same way whichever
 * provider would run it.
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const env = deps.env ?? process.env;
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["runtime", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  const declared = commandFor(["runtime", ...argv]);
  if (!declared) {
    // `cloister runtime` and `cloister runtime storage` name no command: say
    // which there are.
    const group = argv[0] === "storage" ? ["runtime", "storage"] : ["runtime"];
    const word = argv[group.length - 1];
    if (word === undefined) {
      errLog(helpFor([...group, "--help"]));
      return 2;
    }
    errLog(`cloister runtime: unknown ${group.join(" ")} command ${JSON.stringify(word)}`);
    return 2;
  }
  const words = declared.name.split(" ");
  let flags;
  try {
    flags = parseFlags(declared.name, argv.slice(words.length - 1));
  } catch (error) {
    if (!(error instanceof FlagsError)) throw error;
    errLog(`cloister runtime: ${error.message}`);
    return 2;
  }
  // The streams a command that hears a request to stop listens on: one it can
  // no longer write is such a request (`listenForStop`).
  const streams = deps.streams ?? [deps.stdout ?? process.stdout, deps.stderr ?? process.stderr];
  const io = { ...deps, log, errLog, env, streams };
  switch (declared.name) {
    case "runtime plan": return plan(flags, io);
    case "runtime install": return install(io);
    case "runtime import": return importCommand(flags, io);
    case "runtime run": return run(flags, io);
    case "runtime inspect":
    case "runtime collect":
    case "runtime cancel":
    case "runtime cleanup":
      return lifecycle(words[1], flags, io);
    case "runtime doctor": return doctor(flags, io);
    case "runtime storage init": return storageInit(flags, io);
    case "runtime storage status": return storageStatus(flags, io);
    default:
      throw new Error(`internal: \`cloister ${declared.name}\` is declared and nothing runs it`);
  }
}

async function plan(flags, io) {
  let opts;
  try {
    opts = planOptions(flags);
  } catch (error) {
    io.errLog(`cloister runtime plan: ${error.message}`);
    return 2;
  }
  // The kubernetes driver's reader, which the composition root
  // (cli/index.mjs) gives: the two placements a bridged edge joins meet
  // there (ADR-0081).
  return emitPlan(opts, { log: io.log, error: io.errLog, env: io.env, nodePortReader: io.nodePortReader });
}

async function importCommand(flags, io) {
  let opts;
  try {
    opts = importOptions(flags);
  } catch (error) {
    io.errLog(`cloister runtime import: ${error.message}`);
    return 2;
  }
  return importImage(opts, io);
}

/**
 * Run a plan on the provider the environment names, and hold the run until it
 * ends (ADR-0071, amended 2026-12-22): the compatibility runtime's host
 * runtime runs a host launch plan (`runHostRuntimePlan`), and LLO's
 * execution provider an envelope (`holdLloRun`). Each hears the same
 * requests to stop: a stop signal, an output it cannot write, and, with
 * `--stop-on-stdin-eof`, standard input closing.
 */
async function run(flags, io) {
  const held = { ...io, stopOnStdinEof: flags.stopOnStdinEof === true };
  const socketPath = io.env.CLOISTER_LLO_CONTROL_SOCKET;
  if (!socketPath) return (io.runHostRuntimePlan ?? runHostRuntimePlan)(flags.plan, held);
  return (io.holdLloRun ?? holdLloRun)(socketPath, flags.plan, held);
}

async function lifecycle(sub, flags, io) {
  let cursor = 0;
  if (flags.afterSequence !== undefined) {
    cursor = Number(flags.afterSequence);
    if (!/^[0-9]+$/.test(flags.afterSequence) || !Number.isSafeInteger(cursor)) {
      io.errLog(`cloister runtime: <after-sequence> must be a non-negative integer, not ${JSON.stringify(flags.afterSequence)}`);
      return 2;
    }
  }
  const socketPath = io.env.CLOISTER_LLO_CONTROL_SOCKET;
  if (!socketPath) {
    io.errLog(`cloister runtime ${sub}: set CLOISTER_LLO_CONTROL_SOCKET to use the LLO provider`);
    return 2;
  }
  try {
    const value = sub === "inspect"
      ? await (io.lloInspect ?? lloInspect)(socketPath, flags.runId, cursor, io)
      : sub === "collect"
        ? await (io.lloCollect ?? lloCollect)(socketPath, flags.runId, io)
        : sub === "cancel"
          ? await (io.lloCancel ?? lloCancel)(socketPath, flags.runId, flags.idempotencyKey, io)
          : await (io.lloCleanup ?? lloCleanup)(socketPath, flags.runId, flags.idempotencyKey, io);
    io.log(JSON.stringify(value));
    return 0;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return reportRuntimeError(error, io.errLog);
  }
}

async function doctor(flags, io) {
  const lloSocket = io.env.CLOISTER_LLO_CONTROL_SOCKET;
  try {
    const report = lloSocket
      ? lloDoctorReport(await (io.lloCapabilities ?? lloCapabilities)(lloSocket, io))
      : doctorReport((io.runCompatibilityJson ?? invokeCompatibilityJson)(["doctor"], {
        env: io.env,
        spawnSync: io.spawnSync,
      }));
    if (flags.json) io.log(JSON.stringify(report, null, 2));
    else renderDoctor(report, io.log);
    return 0;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return reportRuntimeError(error, io.errLog);
  }
}

async function storageInit(flags, io) {
  if (!BACKENDS.includes(flags.backend)) {
    io.errLog(`cloister runtime: --backend must be one of ${BACKENDS.join(", ")}, not ${JSON.stringify(flags.backend)}`);
    return 2;
  }
  const socketPath = io.env.CLOISTER_LLO_CONTROL_SOCKET;
  if (!socketPath) {
    // The compatibility provider needs no storage step: `cloister runtime
    // install` creates the microVM store. The krunvm sparsebundle this used
    // to create is read by nothing since cloister-17e502 (cloister-a4e446).
    io.errLog("cloister runtime storage init: only the LLO provider has a storage step (set CLOISTER_LLO_CONTROL_SOCKET).");
    io.errLog("  For the compatibility provider, `cloister runtime install` creates the microVM store.");
    return 2;
  }
  try {
    const response = await (io.lloProvision ?? lloProvision)(socketPath, flags.backend, flags.idempotencyKey, io);
    io.log(JSON.stringify(response));
    return 0;
  } catch (cause) {
    io.errLog(`cloister runtime storage init: ${cause.message}`);
    return 1;
  }
}

async function storageStatus(flags, io) {
  const { env } = io;
  const lloSocket = env.CLOISTER_LLO_CONTROL_SOCKET;
  try {
    let data;
    if (lloSocket) {
      const value = await (io.lloStatus ?? lloStatus)(lloSocket, io);
      data = {
        state: value.provisioned ? "prepared" : "notPrepared",
        provider: "llo",
        maturity: "native",
        backend: value.backend || "unavailable",
        storageVolume: "managed by LLO",
        trackedRuns: null,
        runningRuns: null,
      };
    } else {
      // The compatibility provider's storage is the microVM store that
      // `cloister runtime install` provisioned and RECORDED: the CAS root
      // is read from the provider record (the one place it is decided,
      // cloister-727354), never re-derived from the install layout. The
      // volume itself is observed by the host runtime's read-only
      // `cas-status` (no create, no attach). Run lifecycle moved to LLO in
      // cloister-17e502 (cloister-a4e446).
      const layout = resolveInstallLayout({ env, checkoutRoot: resolve(io.root ?? ROOT) });
      const exists = io.existsSync ?? nodeExistsSync;
      let microvm = null;
      try {
        microvm = (io.readProviderRecord ?? readProviderRecord)(layout).microvm ?? null;
      } catch (error) {
        if (!(error instanceof RuntimeNotInstalledError)) throw error;
      }
      if (microvm) assertNoCasRootOverride(env, microvm.casRoot);
      const base = {
        provider: "compatibility",
        maturity: "experimental",
        backend: "microVm",
        trackedRuns: null,
        runningRuns: null,
      };
      if (!microvm) {
        data = { ...base, state: "notPrepared", storageVolume: "not installed", volume: null };
      } else if (!microvm.casStateDir) {
        // A record from before the CAS volume: a plain directory, whose
        // case-sensitivity was never established.
        data = {
          ...base,
          state: exists(microvm.casRoot) && exists(microvm.runRoot) ? "prepared" : "notPrepared",
          storageVolume: microvm.casRoot,
          volume: null,
        };
      } else {
        const runJson = io.runCompatibilityJson ?? invokeCompatibilityJson;
        const observed = runJson(["cas-status", "--state-dir", microvm.casStateDir], { env }).data;
        const caseSensitive = observed.filesystem?.caseSensitive ?? null;
        data = {
          ...base,
          state: observed.attached && caseSensitive === true && exists(microvm.runRoot) ? "prepared" : "notPrepared",
          storageVolume: microvm.casRoot,
          volume: {
            image: observed.image,
            mountpoint: observed.mountpoint,
            attached: observed.attached,
            imageExists: observed.imageExists,
            caseSensitive,
            normalizationSensitive: observed.filesystem?.normalizationSensitive ?? null,
          },
        };
      }
    }
    if (flags.json) io.log(JSON.stringify(data, null, 2));
    else renderStorageStatus(data, io.log);
    return 0;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return reportRuntimeError(error, io.errLog);
  }
}

/**
 * `runtime install`: build and install the compatibility provider. A request
 * to stop (`listenForStop`) ends what the install is running, and the command,
 * with 128 plus the signal's number, the installed files left as they were:
 * the CLI's root ends by the signal itself (`endWith`,
 * ../lib/child-processes.mjs).
 */
async function install(io) {
  const root = resolve(io.root ?? ROOT);
  const layout = resolveInstallLayout({ env: io.env, checkoutRoot: root });
  const listening = listenForStop({
    signals: io.signals ?? process,
    streams: io.streams,
    onStop: (stop) => io.errLog(`cloister runtime install: ${stopHeard(stop)}: stopping the install`),
    onSignalAgain: (signal, count) =>
      io.errLog(`cloister runtime install: ${count === 1 ? signal : `${signal} again`}: still stopping the install`),
  });
  try {
    const installProvider = io.installCompatibilityProvider
      ?? (await import("../lib/runtime/install-compatibility.mjs")).installCompatibilityProvider;
    const record = await installProvider({
      root, layout, spawn: io.spawn, platform: io.platform, env: io.env,
      log: (m) => io.log(`cloister runtime install: ${m}`),
      stop: listening.signal,
    });
    io.log(
      `cloister runtime install: installed ${record.provider} provider ` +
      `(${record.maturity}) in ${layout.libexecDir}`,
    );
    if (record.microvm) {
      io.log(
        `cloister runtime install: microVM tier — worker ${record.microvm.krunWorker.file}, ` +
        `guest kernel ${record.microvm.libkrunfw.path}, store ${record.microvm.casRoot}`,
      );
    }
    return 0;
  } catch (error) {
    if (listening.signal.aborted) {
      io.errLog("cloister runtime install: stopped; the installed files were left as they were");
      return /** @type {import("../lib/child-processes.mjs").StopRequested} */ (listening.signal.reason).exitCode;
    }
    io.errLog(`cloister runtime install: ${error.message}`);
    return 1;
  } finally {
    listening.release();
  }
}
