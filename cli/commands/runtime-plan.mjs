#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lower one external bundle plus its lockfile-pinned OCI input into the
// fail-closed cloister/host-runtime/v1 contract.
//
// cluster.toml goes through `parseTomlToCluster` — the same pipeline as
// `cluster:toml`, with the strict ClusterSchema and every step-4 check — before
// anything is lowered (cloister-991e65). There is no second, looser parse:
// a typo'd key, a duplicate bundle, a string port or a misspelled table fails
// here exactly as it fails the build.

import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath, dirname, relative as relativePath } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";
import { isCanonicalAbsolutePath } from "../lib/canonical-path.mjs";
import { isSha256Digest } from "../lib/oci-artifact.mjs";
import {
  importCommand,
  lockedPin,
  pullable,
  isBlake3Digest,
  rootfsRows,
  rootfsHex,
  selectRootfs,
} from "../lib/runtime/rootfs-lock.mjs";
import { lazyRootfsInCas } from "../lib/runtime/cas-root.mjs";
import { lazyGuestPlatform, queryPlatformAdmits } from "../lib/runtime/guest-platform.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { placedEnvRows } from "../lib/cluster/hosts.mjs";
import { hostFlags } from "../lib/cluster/worker-connections.mjs";
import {
  DEFAULT_CHANNEL_DIR,
  checkableBundle,
  URL_SCHEMES,
  connectionKey,
  lowerBridgedConnections,
  lowerChannels,
} from "../lib/cluster/connections.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";
import { workspaceAccess } from "../lib/cluster/workspace.mjs";
import { STATE_PATH, stateName } from "../lib/cluster/state.mjs";
import { CPU_PERIOD_US, bundleLimits, cpuQuotaUs } from "../lib/cluster/limits.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "../..");

/**
 * Why a launch plan cannot give `bundle` its declared state, or null when it
 * declares none.
 *
 * A microVM keeps nothing across runs but what ley-line-open's `guestState`
 * gives it (confinement/v1, ley-line-open#600), which the ley-line-open this
 * cloister pins does not have. A process placed by the host runtime runs on
 * the host's filesystem, where nothing gives it a state of its own at
 * STATE_PATH. Starting the bundle without its state would run it on a root
 * discarded at the end of the run, so the plan is refused instead.
 */
function stateRefusalForPlan(bundle, mode) {
  const state = stateName(bundle);
  if (state === "") return null;
  const who = `bundle ${JSON.stringify(bundle.name)} declares state = ${JSON.stringify(state)}`;
  return mode === "microvm"
    ? `${who}, which a microVM keeps across runs only through ley-line-open's guestState ` +
        `(ley-line-open#600), and the ley-line-open this cloister pins has none. Refusing rather than ` +
        `starting it on a root that is discarded when the run ends (ADR-0078 §4)`
    : `${who}, and a process the host runtime starts is given no state at ${STATE_PATH}: it runs on the ` +
        `host's own filesystem. Refusing rather than starting it without its state (ADR-0078 §4)`;
}

function requiredValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parsePlanArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-") && !opts.bundle) {
      opts.bundle = arg;
    } else if (arg === "--workspace") {
      opts.workspace = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--control-socket") {
      opts.controlSocket = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--env") {
      opts.env = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--channel-dir") {
      opts.channelDir = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--dir") {
      opts.dir = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--output") {
      opts.output = requiredValue(argv, i, arg);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (opts.help) return opts;
  if (!opts.bundle) throw new Error("missing required bundle name");
  if (!opts.workspace) throw new Error("--workspace is required");
  if (!isAbsolute(opts.workspace)) throw new Error("--workspace must be absolute");
  if (!isCanonicalAbsolutePath(opts.workspace)) {
    throw new Error("--workspace must be a canonical absolute path");
  }
  opts.controlSocket ??= `/tmp/cloister-host-runtime/${opts.bundle}.sock`;
  if (!isAbsolute(opts.controlSocket)) throw new Error("--control-socket must be absolute");
  if (!isCanonicalAbsolutePath(opts.controlSocket)) {
    throw new Error("--control-socket must be a canonical absolute path");
  }
  opts.env ??= "local";
  opts.channelDir ??= DEFAULT_CHANNEL_DIR;
  if (!isAbsolute(opts.channelDir)) throw new Error("--channel-dir must be absolute");
  // The confinement digest commits to each grant's path string, so the
  // directory is spelled one way only: no trailing slash.
  if (!isCanonicalAbsolutePath(opts.channelDir) || (opts.channelDir.endsWith("/") && opts.channelDir !== "/")) {
    throw new Error("--channel-dir must be a canonical absolute path (no trailing slash)");
  }
  if (opts.output && !isAbsolute(opts.output)) throw new Error("--output must be absolute");
  if (opts.output && !isCanonicalAbsolutePath(opts.output)) {
    throw new Error("--output must be a canonical absolute path");
  }
  return opts;
}

/**
 * Validate `tomlString` with the full cluster pipeline, then lower one bundle.
 * The only entry point that starts from cluster.toml text.
 */
export async function planFromToml(tomlString, lock, options) {
  return buildLaunchPlan(await parseTomlToCluster(tomlString), lock, options);
}

/**
 * Lower one bundle of an ALREADY VALIDATED cluster (the `parseTomlToCluster`
 * shape: `kind` is `{ external: {...} }`, confinement normalized). Callers
 * holding cluster.toml text use `planFromToml`.
 */
export function buildLaunchPlan(cluster, lock, options) {
  const bundle = (cluster?.bundles ?? []).find((candidate) => candidate.name === options.bundle);
  if (!bundle) throw new Error(`bundle ${JSON.stringify(options.bundle)} is not declared`);
  const external = bundle.kind?.external;
  if (!external) {
    throw new Error(`bundle ${JSON.stringify(options.bundle)} is not an external bundle`);
  }

  if (!["microvm", "process"].includes(external.executionMode)) {
    throw new Error(
      `bundle ${JSON.stringify(options.bundle)} requires executionMode = "microvm" or "process"`,
    );
  }
  // A declared state is given by every placement or refused by name
  // (ADR-0078 §4), and the host runtime cannot give one yet.
  const stateRefusal = stateRefusalForPlan(bundle, external.executionMode);
  if (stateRefusal !== null) throw new Error(stateRefusal);
  if (typeof external.entryPoint !== "string" || !isAbsolute(external.entryPoint)) {
    throw new Error(
      `bundle ${JSON.stringify(options.bundle)} requires an absolute external.entryPoint`,
    );
  }
  if (!isCanonicalAbsolutePath(external.entryPoint)) {
    throw new Error(
      `bundle ${JSON.stringify(options.bundle)} requires a canonical external.entryPoint`,
    );
  }

  // The pin of the image every placement runs for the bundle, which the
  // cluster decides (ADR-0083 §1): the lock row that decided it (lockedPin).
  const pin = lockedPin(lock, options.bundle, cluster);
  const oci = pin.oci;
  if (oci === null) throw new Error(pin.why);
  // The host runtime names the image it runs by this (`artifact.image`), and
  // refuses a plan without it.
  if (pin.image.trim() === "") {
    throw new Error(`bundle ${JSON.stringify(options.bundle)}'s image has no name to run it by (${pin.table} identifier)`);
  }
  if (!isSha256Digest(oci.digest)) {
    throw new Error(
      `bundle ${JSON.stringify(options.bundle)} requires an immutable sha256 digest in cluster.lock.toml (${pin.table})`,
    );
  }
  // The microVM tier runs a CAS rootfs (`blake3-256:`), never an OCI image
  // reference: the host runtime refuses a sha256 artifact for LLO execution.
  // The rootfs is the one `runtime import --bundle` derived from THIS pinned
  // image and recorded beside it; a plan is never emitted without it
  // (cloister-991e65). Process mode is unchanged and keeps the image digest.
  const digest = external.executionMode === "microvm"
    ? microvmRootfs(lock, pin, options)
    : oci.digest;

  // Defense in depth: parseTomlToCluster already refuses this. §6 grants come
  // only from declared ports and connections, never from the plan's input.
  if (bundle.confinement?.unixSocket !== undefined) {
    throw new Error(
      `bundle ${JSON.stringify(options.bundle)} carries confinement.unixSocket; §6 grants ` +
        `are derived from ports and connections, never written by hand`,
    );
  }

  // ADR-0069 / ADR-0070 §4 (cloister-991e65): declared ports + connections
  // lower to confinement/v1 §6 grants. The declarations were checked by
  // parseTomlToCluster; lowerChannelGrants keeps its own refusals as defense
  // in depth.
  const bundles = cluster.bundles.map(checkableBundle);
  const env = options.env ?? "local";
  const channelDir = options.channelDir ?? DEFAULT_CHANNEL_DIR;
  const { grants, dials } = lowerChannels(bundles, cluster.connections ?? [], { bundle: bundle.name, env, channelDir });
  // A microvm → kubernetes edge also lowers to a connections/v1 entry for
  // LLO's broker (cloister-55424e); the §6 connect grant above names the same
  // socket path. The host port is read from the target's Service.
  const connections = lowerBridgedConnections(bundles, cluster.connections ?? [], {
    bundle: bundle.name,
    env,
    channelDir,
    hostPort: (targetName, portName) => {
      // Only the kubernetes placement reads its Service, and this driver may
      // not import that one (ADR-0081 §3): the caller hands in its reader.
      if (typeof options.nodePortReader !== "function" || typeof options.readManifest !== "function") {
        throw new Error(
          `a bridged connection to "${targetName}" is dialled at its Service's node port, which only the ` +
            `kubernetes placement reads, and this caller gave no reader for it. Run \`cloister runtime plan\``,
        );
      }
      return options.nodePortReader({ bundles, env, readManifest: options.readManifest })(targetName, portName);
    },
  });
  const baseConfinement = bundle.confinement;
  // The key is added only when there is a grant, so a plan for a bundle with
  // no declarations is byte-identical to one emitted before this lowering.
  const confinement = grants.length > 0
    ? { ...baseConfinement, unixSocket: { allow: grants } }
    : baseConfinement;

  // A bundle that names a Worker has no variable for a connection: each row
  // bound to one is a service binding in its host's workerd config. One
  // inside the workerd has no address, and no grant presents it. One that
  // leaves it is dialled at the guest port its grant presents, which workerd
  // is given on its command line, after the bundle's args (`hostFlags`,
  // ADR-0075 §14), whichever Worker of the workerd reads it (ADR-0089 §4).
  // The gateway's host has variables too: its configuration values, which
  // its config takes from its environment (ADR-0090 §5).
  const environment = lowerEnvironment(bundle.name, placedEnvRows(bundle), dials);
  const flags = hostFlags(cluster, bundle, (r) => {
    const dial = dials.get(connectionKey(r.bundle, r.connection));
    if (!dial) {
      throw new Error(`bundle ${JSON.stringify(r.bundle)} reads connection ${JSON.stringify(r.connection)} as binding ${JSON.stringify(r.name)}, which this bundle does not declare for this environment, so no grant presents it`);
    }
    return `127.0.0.1:${dial.guestPort}`;
  });
  const limits = planLimits(bundle);

  return {
    schema: "cloister/host-runtime/v1",
    bundle: bundle.name,
    mode: external.executionMode,
    artifact: {
      image: pin.image,
      digest,
      entrypoint: external.entryPoint,
      args: [...(Array.isArray(external.args) ? external.args : []), ...flags],
    },
    confinement,
    // Added only when a bridged edge exists, so every other plan is
    // byte-identical to one emitted before this lowering (cloister-55424e).
    ...(connections.length > 0 ? { connections } : {}),
    workspace: options.workspace,
    controlSocket: options.controlSocket,
    // Added only when declared, so a plan for a bundle with no env is
    // byte-identical to one emitted before this lowering (cloister-2af426).
    ...(environment.length > 0 ? { environment } : {}),
    // The declared workspace (ADR-0078), carried rather than dropped: the
    // host runtime gives it to the guest at /work, or refuses the plan by name
    // while it cannot (cloister-dc4a53). Added only when declared.
    ...(workspaceAccess(bundle) !== "" ? { workspaceAccess: workspaceAccess(bundle) } : {}),
    // The declared limits (ADR-0088), in LLO's units. The host runtime asks
    // LLO for them whatever the tier enforces, and LLO refuses by name what
    // it cannot apply. Added only when declared.
    ...(limits ? { limits } : {}),
  };
}

/**
 * A bundle's declared limits as the launch plan carries them: bytes of memory,
 * and a CFS quota of microseconds per period, each only when declared
 * (ADR-0088 §3). Null when the bundle declares none. Every value is an
 * integer JSON carries exactly, or the plan is refused, naming the field.
 */
export function planLimits(bundle) {
  const { cpu, memory } = bundleLimits(bundle);
  if (!cpu && !memory) return null;
  const exact = (field, text, amount) => {
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(
        `bundle ${JSON.stringify(bundle.name)} [bundles.external.limits] ${field} ${JSON.stringify(text)} is more than ` +
          `a launch plan carries exactly (${Number.MAX_SAFE_INTEGER} ${field === "memory" ? "bytes" : "microseconds of quota"})`,
      );
    }
    return Number(amount);
  };
  return {
    ...(memory ? { memoryBytes: exact("memory", memory.text, memory.bytes) } : {}),
    ...(cpu ? { cpuQuotaUs: exact("cpu", cpu.text, cpuQuotaUs(cpu.millicores)), cpuPeriodUs: CPU_PERIOD_US } : {}),
  };
}

/**
 * A bundle's declared environment as `{ name, value }` rows in declaration
 * order. Refusals name the bundle and the variable, never the value: values
 * are stored in the plan and are not secrets, but an error is logged.
 *
 * A row bound to a connection is given that connection's address IN THE
 * GUEST (ADR-0074 §7): `<scheme>://127.0.0.1:<guestPort>`, plus the row's
 * path. confinement/v1 §6 presents a dial grant on the guest's loopback at
 * the grant's `guestPort`, and says a workload learns that address from its
 * configuration. `dials` is built in the same pass as the grants
 * (`lowerChannels`), so the address names a port a grant presents, and a
 * connection with no grant has no address to write.
 *
 * A row bound to a secret is refused. The only credential path into a guest
 * is the vault (confinement/v1 §5); nothing puts a secret's value in a
 * launch plan, and starting the workload without the variable would be the
 * silent version of that.
 */
export function lowerEnvironment(bundleName, env, dials = new Map()) {
  if (env === undefined || env === null) return [];
  const bundleText = JSON.stringify(bundleName);
  const seen = new Set();
  return env.map((entry) => {
    const { name } = entry ?? {};
    let { value } = entry ?? {};
    if (typeof entry?.secret === "string" && entry.secret !== "") {
      throw new Error(
        `bundle ${bundleText} environment variable ${JSON.stringify(name)} is bound to secret ${JSON.stringify(entry.secret)}; ` +
          `a launch plan carries no secret, and the only credential path into a microVM is the vault ` +
          `(confinement/v1 §5). Give this bundle the credential through a vault slice`,
      );
    }
    if (typeof entry?.connection === "string" && entry.connection !== "") {
      const where = `bundle ${bundleText} environment variable ${JSON.stringify(name)}`;
      const dial = dials.get(connectionKey(bundleName, entry.connection));
      if (!dial) {
        throw new Error(`${where} is bound to connection ${JSON.stringify(entry.connection)}, which this bundle does not declare for this environment, so no grant presents it`);
      }
      const scheme = Object.hasOwn(URL_SCHEMES, dial.appProtocol) ? URL_SCHEMES[dial.appProtocol] : undefined;
      if (!scheme) {
        throw new Error(
          `${where}: connection ${JSON.stringify(entry.connection)} speaks ${JSON.stringify(dial.appProtocol)}, which has no URL form here. ` +
            `It is presented in the guest at 127.0.0.1:${dial.guestPort}; set the variable with a literal value in the form the workload reads`,
        );
      }
      value = `${scheme}://127.0.0.1:${dial.guestPort}${typeof entry.path === "string" ? entry.path : ""}`;
    }
    if (typeof name !== "string" || name === "") {
      throw new Error(`bundle ${bundleText} declares an environment variable with an empty or non-string name`);
    }
    const nameText = JSON.stringify(name);
    if (name.includes("=")) {
      throw new Error(`bundle ${bundleText} environment variable ${nameText}: a name must not contain "="`);
    }
    if (name.includes("\u0000")) {
      throw new Error(`bundle ${bundleText} environment variable ${nameText}: a name must not contain NUL`);
    }
    if (typeof value !== "string") {
      throw new Error(`bundle ${bundleText} environment variable ${nameText}: the value must be a string`);
    }
    if (value.includes("\u0000")) {
      throw new Error(`bundle ${bundleText} environment variable ${nameText}: the value must not contain NUL`);
    }
    if (seen.has(name)) {
      throw new Error(`bundle ${bundleText} declares environment variable ${nameText} twice`);
    }
    seen.add(name);
    return { name, value };
  });
}

/**
 * The recorded, present rootfs for a microvm bundle ON THIS HOST'S GUEST
 * PLATFORM, or a refusal naming the exact command that fixes it.
 * `options.guestPlatform()` names the platform the host runtime boots and
 * `options.rootfsInCas(hex)` answers whether the CAS holds a rootfs; both are
 * and `options.platformAdmits` (`(platform, candidates) => {admitted, overlapping}`) answers platform admission
 * (LLO's rule, via the host runtime); all are required, so a caller cannot skip either check (cloister-1c4ef5).
 */
function microvmRootfs(lock, pin, options) {
  const bundle = options.bundle;
  const oci = pin.oci;
  const rows = rootfsRows(pin, bundle, { dir: options.dir });
  const pulls = pullable(pin);
  // Where the rows live, for messages: on the row that pins the image
  // (lockedPin), which a bundle shares with every bundle that runs the image.
  const rowsAt = pin.rows;
  // Nothing recorded: the platform cannot change the answer, so the host
  // runtime is not asked.
  if (rows.length === 0) {
    throw new Error(
      `bundle "${bundle}" is a microvm bundle with no imported rootfs in cluster.lock.toml ` +
        `(${rowsAt}). Import its pinned image first:\n  ` +
        importCommand(bundle, options.dir, undefined, pulls),
    );
  }
  if (typeof options.guestPlatform !== "function") {
    throw new Error("internal: buildLaunchPlan needs guestPlatform to select a microvm rootfs");
  }
  const platform = options.guestPlatform();
  const recorded = selectRootfs(rows, platform, bundle, options.platformAdmits);
  if (!recorded) {
    // The recorded rows' symlink policy carries into the remedy: an import
    // without it would fail, or build a different tree. Rows that disagree
    // are listed, not guessed between.
    const policies = [...new Set(rows.map((r) => r.symlinks))];
    const remedy = policies.length === 1
      ? importCommand(bundle, options.dir, policies[0], pulls)
      : `${importCommand(bundle, options.dir, undefined, pulls)} --symlinks <policy>\n` +
        `The recorded rows disagree on --symlinks: ` +
        rows.map((r) => `${r.platform} used ${r.symlinks}`).join("; ");
    throw new Error(
      `bundle "${bundle}" is a microvm bundle with no imported rootfs for this host's guest ` +
        `platform ${platform} in cluster.lock.toml (${rowsAt}) ` +
        `(it records ${rows.map((r) => r.platform).join(", ")}). ` +
        `Import its pinned image on this host:\n  ${remedy}`,
    );
  }
  const fix = importCommand(bundle, options.dir, recorded.symlinks, pulls);
  if (!isBlake3Digest(recorded.digest)) {
    throw new Error(
      `bundle "${bundle}" records rootfs ${JSON.stringify(recorded.digest)} for ${recorded.platform}, ` +
        `which is not a blake3-256 digest. Re-import:\n  ${fix}`,
    );
  }
  // Bound by value, not by position: the rootfs must be the one imported from
  // the image pinned NOW. A hand-edited pin never runs an old rootfs.
  if (recorded.image !== oci.digest) {
    throw new Error(
      `bundle "${bundle}"'s ${recorded.platform} rootfs ${recorded.digest} was imported from ` +
        `${recorded.image ?? "an unrecorded image"} (${rowsAt} image), ` +
        `but the lock now pins ${oci.digest}. Re-import the pinned image:\n  ${fix}`,
    );
  }
  if (typeof options.rootfsInCas !== "function") {
    throw new Error("internal: buildLaunchPlan needs rootfsInCas to verify a microvm rootfs");
  }
  const where = options.rootfsInCas(rootfsHex(recorded.digest));
  if (!where.present) {
    throw new Error(
      `bundle "${bundle}"'s ${recorded.platform} rootfs ${recorded.digest} is recorded in ` +
        `cluster.lock.toml but is not in the CAS (${where.casRoot}). Re-import it:\n  ${fix}`,
    );
  }
  return recorded.digest;
}

function printHelp(log = console.log) {
  log("Usage: cloister runtime plan <bundle> --workspace <absolute-path> [options]");
  log("");
  log("Options:");
  log("  --control-socket <path>  Host-runtime control socket");
  log('  --env <name>             Environment whose connection targets to lower (default "local")');
  log(`  --channel-dir <path>     Directory of channel sockets (default ${DEFAULT_CHANNEL_DIR})`);
  log("  --dir <path>             Cluster directory holding cluster.toml + cluster.lock.toml");
  log("  --output <path>          Write JSON atomically-addressable plan input");
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;
  let opts;
  try {
    opts = parsePlanArgs(argv);
  } catch (cause) {
    error(`emit-host-launch-plan: ${cause.message}`);
    return 2;
  }
  if (opts.help) {
    printHelp(log);
    return 0;
  }

  try {
    const root = opts.dir ? resolvePath(opts.dir) : REPO_ROOT;
    const clusterPath = process.env.CLOISTER_CLUSTER_TOML
      ? resolvePath(process.env.CLOISTER_CLUSTER_TOML)
      : resolvePath(root, "cluster.toml");
    const lockPath = process.env.CLOISTER_LOCKFILE
      ? resolvePath(process.env.CLOISTER_LOCKFILE)
      : resolvePath(root, "cluster.lock.toml");
    const lock = parseToml(readFileSync(lockPath, "utf8"));
    const plan = await planFromToml(readFileSync(clusterPath, "utf8"), lock, {
      ...opts,
      // Only used to spell the fix in a refusal: the directory `runtime
      // import --dir` must be given to reach the same lock.
      dir: opts.dir ?? (relativePath(process.cwd(), root) || "."),
      // Attaches the CAS volume (or refuses by name) on first use, before
      // the presence check — a detached volume is never read as "re-import".
      rootfsInCas: io.rootfsInCas ?? lazyRootfsInCas({ env: io.env ?? process.env, warn: error }),
      guestPlatform: io.guestPlatform ?? lazyGuestPlatform({ env: io.env ?? process.env }),
      readManifest: io.readManifest ?? ((path) => readFileSync(resolvePath(dirname(clusterPath), path), "utf8")),
      // From the composition root (cli/index.mjs): the kubernetes driver's.
      nodePortReader: io.nodePortReader,
      platformAdmits:
        io.platformAdmits ?? ((p, c) => queryPlatformAdmits(p, c, { env: io.env ?? process.env })),
    });
    const json = `${JSON.stringify(plan, null, 2)}\n`;
    if (opts.output) {
      writeFileSync(opts.output, json, { mode: 0o600 });
      log(`emit-host-launch-plan: wrote ${opts.output}`);
    } else {
      log(json.trimEnd());
    }
    return 0;
  } catch (cause) {
    error(`emit-host-launch-plan: ${cause.message}`);
    return 2;
  }
}

if (startedAsScript(import.meta.url)) {
  process.exit(await main());
}
