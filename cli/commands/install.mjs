// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister install` and `cloister uninstall`. bin/cloister.mjs loads this
// module before the Node dependencies are installed, since installing them is
// the install's first step, so it imports Node's builtins and modules of this
// checkout that need no dependency, and imports what needs one (the render of
// cluster.toml, the runtime's install) once pnpm has installed it.
// cli/test/install.test.mjs runs it in a project that has no node_modules.

import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { helpFor } from "../help.mjs";
import { listenForStop, runInGroup, stopHeard } from "../lib/child-processes.mjs";
import { commandOnPath, isExecutableFile } from "../lib/executable.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { resolveInstallLayout } from "../lib/install-layout.mjs";
import { signalStatus } from "../lib/stop-signals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** An install refused, and the status the command ends with: 1 unless given. */
export class InstallError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number}} [options]
   */
  constructor(message, { status = 1 } = {}) {
    super(message);
    this.status = status;
  }
}

function pathInfo(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function linkTarget(link) {
  const target = readlinkSync(link);
  return resolve(dirname(link), target);
}

export function installCliLink(layout) {
  const source = resolve(layout.checkoutRoot, "bin/cloister.mjs");
  if (!isExecutableFile(source)) {
    throw new InstallError(`the Cloister command is not executable: ${source}`);
  }
  mkdirSync(layout.binDir, { recursive: true });
  const current = pathInfo(layout.cliLink);
  if (current && !current.isSymbolicLink()) {
    throw new InstallError(
      `refusing to overwrite ${layout.cliLink}: it exists and is not a symlink`,
    );
  }
  if (current && linkTarget(layout.cliLink) === source) return source;
  if (current) unlinkSync(layout.cliLink);
  symlinkSync(source, layout.cliLink);
  return source;
}

export function uninstallCliLink(layout) {
  const current = pathInfo(layout.cliLink);
  if (!current) return { removed: false, reason: "absent" };
  if (!current.isSymbolicLink()) {
    throw new InstallError(
      `refusing to remove ${layout.cliLink}: it exists and is not a symlink`,
    );
  }
  const expected = resolve(layout.checkoutRoot, "bin/cloister.mjs");
  const actual = linkTarget(layout.cliLink);
  if (actual !== expected) {
    throw new InstallError(
      `refusing to remove ${layout.cliLink}: it points to ${actual}, not this checkout`,
    );
  }
  unlinkSync(layout.cliLink);
  return { removed: true, reason: "owned" };
}

/**
 * What keeps a shell whose environment is `env` from running the command just
 * installed when `cloister` is typed in it, or null when nothing does. It asks
 * which file runs, not whether PATH holds the directory: PATH may name that
 * directory by another path, or hold another `cloister` before it.
 *
 * @param {ReturnType<typeof resolveInstallLayout>} layout
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function pathProblem({ binDir, cliLink }, env) {
  const name = basename(cliLink);
  const found = commandOnPath(name, env);
  if (found === null) {
    return `${binDir} is not on PATH. Add it to PATH, or set CLOISTER_BIN_DIR to a directory already there.`;
  }
  if (realpathSync(found) === realpathSync(cliLink)) return null;
  return `\`${name}\` on PATH is ${found}, which is another command. Put ${binDir} before it on PATH.`;
}

/**
 * Install the locked Node dependencies: `pnpm install --frozen-lockfile` in
 * the checkout, whose package.json pins the pnpm. pnpm runs in a process group
 * of its own, which `stop` ends (`runInGroup`), with no terminal for its
 * input, so it asks nothing: what an install at a terminal would ask, it
 * decides by the settings in pnpm-workspace.yaml. At a terminal, pnpm 12
 * writes a placeholder into that file for each dependency's build it neither
 * allows nor denies.
 *
 * Node is not checked here: pnpm refuses an install on a Node that
 * `engines.node` in package.json does not admit, node_modules installed or
 * not, and names the range (engineStrict, pnpm-workspace.yaml), which is
 * stated there alone.
 *
 * @param {{root: string, env: Record<string, string | undefined>,
 *          spawn: Function, stop?: AbortSignal}} options
 * @throws InstallError, whose status is 2 when package.json pins no pnpm or
 *   pnpm cannot start, pnpm's own when it fails, and 128 plus the signal's
 *   number when a signal ends it; and the stop's reason, once `stop` is
 *   aborted and pnpm has ended or been killed
 */
export async function installDependencies({ root, env, spawn, stop }) {
  let packageJson;
  try {
    packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch (error) {
    throw new InstallError(`cannot read package.json: ${error.message}`, { status: 2 });
  }
  const packageManager = String(packageJson.packageManager || "");
  if (!/^pnpm@\d/.test(packageManager)) {
    throw new InstallError(`package.json must pin pnpm, got ${JSON.stringify(packageManager)}.`, { status: 2 });
  }
  let result;
  try {
    result = await runInGroup("pnpm", ["install", "--frozen-lockfile"], {
      spawn,
      cwd: root,
      env,
      stdout: "inherit",
      stop,
    });
  } catch (error) {
    if (stop?.aborted) throw stop.reason;
    throw new InstallError(`could not start pnpm (${packageManager}): ${error.message}`, { status: 2 });
  }
  if (result.signal) {
    throw new InstallError(`pnpm was ended by ${result.signal}.`, { status: signalStatus(result.signal) });
  }
  if (result.status !== 0) {
    throw new InstallError(`pnpm exited ${result.status}.`, { status: result.status ?? 1 });
  }
}

/**
 * Run the installed command with `args`, in a process group of its own, which
 * `stop` ends (`runInGroup`), and refuse the install when it fails.
 *
 * @throws the stop's reason, once `stop` is aborted and the command has ended
 *   or been killed
 */
async function verifyInstalledCommand(layout, root, env, spawn, args, label, stop) {
  let result;
  try {
    result = await runInGroup(layout.cliLink, args, {
      spawn,
      cwd: root,
      env,
      stdout: "capture",
      stderr: "capture",
      stop,
    });
  } catch (error) {
    if (stop.aborted) throw stop.reason;
    throw new InstallError(`${label} could not start: ${error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    const ended = result.signal ? `was ended by ${result.signal}` : `failed with exit ${result.status}`;
    throw new InstallError(`${label} ${ended}${detail ? `: ${detail}` : ""}`);
  }
}

/**
 * `cloister install` and `cloister uninstall`. Install hears every request to
 * stop (`listenForStop`) from before it starts anything: what it is running
 * (pnpm's install of the dependencies, a build, the worker's download, a check
 * of the installed command) runs in a process group of its own, which the
 * first request ends, and the command ends with 128 plus the signal's number
 * (141 for an output whose reader is gone, 1 for another output it cannot
 * write). After a stop signal, the CLI's root ends by that signal (`endWith`,
 * ../lib/child-processes.mjs).
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const env = deps.env ?? process.env;
  const spawn = deps.spawn ?? nodeSpawn;
  const [mode, ...rest] = argv;

  if (mode !== "install" && mode !== "uninstall") {
    errLog(`cloister: expected install or uninstall, got ${JSON.stringify(argv.join(" "))}`);
    return 2;
  }
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(argv);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  // Parsed from the declaration, which gives neither command a flag, so
  // anything given is refused by name (ADR-0077 Part 3).
  try {
    parseFlags(mode, rest);
  } catch (error) {
    if (!(error instanceof FlagsError)) throw error;
    errLog(`cloister ${mode}: ${error.message}`);
    return 2;
  }

  const root = resolve(deps.root ?? ROOT);
  const layout = resolveInstallLayout({ env, checkoutRoot: root });
  if (mode === "uninstall") {
    try {
      const result = uninstallCliLink(layout);
      log(result.removed
        ? `cloister uninstall: removed ${layout.cliLink}`
        : `cloister uninstall: nothing installed at ${layout.cliLink}`);
      log(`cloister uninstall: kept the runtime files in ${layout.libexecDir}`);
      return 0;
    } catch (error) {
      errLog(`cloister uninstall: ${error.message}`);
      return 1;
    }
  }

  const listening = listenForStop({
    signals: deps.signals ?? process,
    streams: deps.streams ?? [deps.stdout ?? process.stdout, deps.stderr ?? process.stderr],
    onStop: (stop) => errLog(`cloister install: ${stopHeard(stop)}: stopping the install`),
    onSignalAgain: (signal, count) =>
      errLog(`cloister install: ${count === 1 ? signal : `${signal} again`}: still stopping the install`),
  });
  const stop = listening.signal;
  /** Whether pnpm has installed the dependencies, for a stop to name. */
  let dependencies = false;
  /** What is in place, for a stop to name. */
  const installed = [];
  try {
    await (deps.installDependencies ?? installDependencies)({ root, env, spawn, stop });
    dependencies = true;
    stop.throwIfAborted();

    const generate = deps.generateClusterArtifacts
      ?? (await import("../lib/cluster/generate.mjs")).generateClusterArtifacts;
    await generate({ root, env, warn: errLog });
    stop.throwIfAborted();

    const installProvider = deps.installCompatibilityProvider
      ?? (await import("../lib/runtime/install-compatibility.mjs")).installCompatibilityProvider;
    const record = await installProvider({
      root,
      layout,
      spawn: deps.providerSpawn,
      platform: deps.platform,
      env,
      stop,
    });
    installed.push(`the runtime in ${layout.libexecDir}`);
    stop.throwIfAborted();

    const source = installCliLink(layout);
    installed.push(layout.cliLink);
    await verifyInstalledCommand(layout, root, env, spawn, ["--help"], "installed help check", stop);
    // A confined run is given a directory of its own to work in, never the
    // checkout that serves it (ADR-0042, amended 2026-12-21), so the check
    // names an empty one, made for it and removed after.
    const repo = mkdtempSync(join(tmpdir(), "cloister-install-check-"));
    try {
      await verifyInstalledCommand(
        layout,
        root,
        env,
        spawn,
        ["run", "--dry-run", "--repo", repo],
        "installed confined-run check",
        stop,
      );
    } finally {
      try {
        rmdirSync(repo);
      } catch (error) {
        errLog(`cloister install: could not remove ${repo}: ${error.message}`);
      }
    }

    log(`cloister install: ${layout.cliLink} -> ${source}`);
    log(
      `cloister install: ${record.provider} runtime (${record.maturity}) installed in ` +
      `${layout.libexecDir}`,
    );
    const problem = pathProblem(layout, env);
    if (problem === null) log("cloister install: ready — try: cloister --help");
    else errLog(`cloister install: ${problem}`);
    return 0;
  } catch (error) {
    if (stop.aborted) {
      errLog(!dependencies
        ? "cloister install: stopped while pnpm was installing the dependencies; the installed files were left as they were"
        : installed.length === 0
          ? "cloister install: stopped; the installed files were left as they were"
          : `cloister install: stopped; ${installed.join(" and ")} ${installed.length === 1 ? "is" : "are"} installed, and the installed command was not checked`);
      return /** @type {import("../lib/child-processes.mjs").StopRequested} */ (stop.reason).exitCode;
    }
    errLog(`cloister install: ${error.message}`);
    return error instanceof InstallError ? error.status : 1;
  } finally {
    listening.release();
  }
}
