// SPDX-License-Identifier: AGPL-3.0-or-later
//
// harness-targets — read the declared harness profiles (cloister-742e19, ADR-0057).
//
// The profiles themselves live in `cluster.toml` under
// `[[gateway.harnessTargets]]`, projected through manifest/cluster.capnp like
// every other operator-facing declaration. This module only READS them.
//
// Why not a table in this file: cloister's rule is that operator configuration
// goes in the manifest, not in code ("hand-coded route registration goes in the
// manifest, not in TS"). A JS table would be a second config surface an
// operator cannot reach without editing JavaScript — the same defect as the
// hardcoded constants it replaced, one file over. Adding a third harness is a
// TOML row.
//
// What a target deliberately does NOT declare: upstream URL and injection
// strategy. Those belong to the vault service (`[[gateway.vaultProxyServices]]`)
// and are read from there via `service`. Restating them would create two
// statements of one fact that can disagree — which is exactly the class of
// defect this substrate keeps finding.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseTomlToCluster } from "../cluster/toml-to-cluster.mjs";
import { backendServices } from "../cluster/vault-services.mjs";
import { environmentNames } from "./environment.mjs";

/**
 * A skill admitted to the trust boundary (ADR-0061). Verified at LOAD — the
 * skills dir stays writable because nono grants are a union, not an
 * intersection, so a substituted skill fails the NEXT run.
 *
 *   name    directory under the harness skills dir
 *   digest  `sha256:<hex>`; empty ⇒ declared but UNPINNED
 *
 * @typedef {import("../../../src/generated/cluster.zod.js").SkillDeclaration} SkillDeclaration
 */

/**
 * A harness target, as the reader returns it: the generated schema's type, so
 * the fields are stated once, in cluster.capnp.
 *
 *   name        `--target <name>` selector.
 *   service     Vault service; names a vaultProxyServices entry.
 *   entryPoint  Absolute path to the executable. Empty ⇒ resolve `name` on
 *               $PATH (convenience only; unavailable under confinement, which
 *               execs by path).
 *   executable  Binary NAME when it differs from `name` (claude-code's binary
 *               is `claude`). Empty ⇒ use `name`. Distinct from entryPoint,
 *               which is absolute. Per ADR-0060.
 *   apiKeyEnv   Env var supplying a key in custody mode.
 *   baseUrlEnv  Env var the harness reads for the proxy URL.
 *   stripEnv    The other env vars the harness reads a credential from: a
 *               confined harness is given none (./environment.mjs).
 *   subscriptionTokenEnv  The subscription token's env var: a confined
 *               harness keeps it in audit alone (ADR-0064).
 *   stateDirEnv Env var that moves the state dir: a confined harness is not
 *               given it, and a run refuses when it is set (ADR-0061).
 *   stateDir    State dir relative to $HOME.
 *   authModes   "custody" and/or "audit": the modes a run of it takes.
 *   provenance  The URL of the target's owner.
 *
 * @typedef {import("../../../src/generated/cluster.zod.js").HarnessTarget} HarnessTarget
 */

/** @typedef {import("../../../src/generated/cluster.zod.js").VaultProxyService} VaultProxyService */
/** @typedef {import("../../../src/generated/cluster.zod.js").InterlacePolicy} InterlacePolicy */

/** Thrown for operator-facing misuse; callers exit 2 rather than stack-trace. */
export class UsageError extends Error {}

export const DEFAULT_TARGET = "claude-code";

/**
 * The modes a run authenticates in (`AuthPlan`, ./types.mjs): custody vaults a
 * key and injects it, audit receipts the harness's own credential (ADR-0040,
 * ADR-0064).
 */
export const AUTH_MODES = Object.freeze(/** @type {const} */ (["custody", "audit"]));

/**
 * The modes `target` declares, each one a run authenticates in. A run takes
 * only a mode its target declares (`resolveAuth`, ./launch.mjs), so a target
 * that declares none is refused, and so is a mode no run has: a misspelled
 * mode would be one no run takes.
 *
 * @param {{name: string, authModes: readonly string[]}} target
 * @returns {(typeof AUTH_MODES)[number][]}
 */
export function declaredModes(target) {
  if (target.authModes.length === 0) {
    throw new Error(
      `harness target "${target.name}" declares no auth mode, and a run authenticates only in one ` +
      `its target declares: declare ${AUTH_MODES.join(" or ")}`,
    );
  }
  /** @type {(typeof AUTH_MODES)[number][]} */
  const modes = [];
  for (const mode of target.authModes) {
    const known = AUTH_MODES.find((name) => name === mode);
    if (known === undefined) {
      throw new Error(
        `harness target "${target.name}" declares auth mode ${JSON.stringify(mode)}, which no run has: ` +
        `a run authenticates in ${AUTH_MODES.join(" or ")}`,
      );
    }
    modes.push(known);
  }
  return modes;
}

/**
 * Load `[[gateway.harnessTargets]]`, `[[gateway.vaultProxyServices]]`,
 * `[[gateway.skills]]` and `[gateway.policy]` from the operator surface, and
 * which of the services make a backend's requests (ADR-0092).
 *
 * cluster.toml is read by the CLI's one reader of it, `parseTomlToCluster`,
 * which every cluster command uses: the schema's types and defaults, and the
 * checks it makes of a harness target (a unique name, an owner by URL, a
 * declared service). The harness read the TOML itself before, unchecked, so a
 * `stripEnv` written as one string was spread into its characters, and the
 * variable it named was left in the confined harness's environment. It reads
 * each target's modes (`declaredModes`), which refuses none and one no run
 * has, and asks, in every mode it declares, what its confined harness's
 * environment holds (`environmentNames`), which refuses a declaration that
 * says two things of one variable. A run takes only a declared mode, so no
 * policy a run writes holds one. A declaration the reader refuses is a usage
 * error that names the file, the one the operator edits.
 *
 * @param {string} clusterTomlPath
 * @returns {Promise<{targets: readonly HarnessTarget[], services: readonly VaultProxyService[],
 *   backendServices: ReturnType<typeof backendServices>,
 *   skills: readonly SkillDeclaration[], policy: InterlacePolicy}>}
 */
export async function loadHarnessConfig(clusterTomlPath) {
  let cluster;
  try {
    cluster = await parseTomlToCluster(readFileSync(clusterTomlPath, "utf8"));
    for (const target of cluster.gateway.harnessTargets) {
      for (const mode of declaredModes(target)) environmentNames(target, { mode });
    }
  } catch (error) {
    throw new UsageError(`${clusterTomlPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    targets: cluster.gateway.harnessTargets,
    services: cluster.gateway.vaultProxyServices,
    backendServices: backendServices(cluster),
    // ADR-0061 — declared skills, verified at load by verifySkills().
    skills: cluster.gateway.skills,
    // What the gateway publishes of a certificate it admits: a run's
    // certificates live as long as its maximum (./dev-authority.mjs).
    policy: cluster.gateway.policy,
  };
}

/**
 * Declared target names, sorted — for usage text and error messages.
 * @param {readonly HarnessTarget[]} targets
 */
export function targetNames(targets) {
  return targets.map((t) => t.name).sort();
}

/**
 * Resolve `--target <name>` (or HARNESS_TARGET) against the declared set.
 *
 * An unknown name fails and lists what is declared. It must never fall back to
 * a default: a typo would silently launch a different provider and bill the
 * wrong account with nothing indicating anything was wrong.
 *
 * @param {readonly HarnessTarget[]} targets
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} env
 * @returns {HarnessTarget}
 */
export function resolveTarget(targets, argv, env = process.env) {
  if (targets.length === 0) {
    throw new UsageError(
      "no harness targets declared — add a [[gateway.harnessTargets]] entry to cluster.toml",
    );
  }
  const flagIdx = argv.indexOf("--target");
  let name = env.HARNESS_TARGET ?? DEFAULT_TARGET;
  if (flagIdx !== -1) {
    const value = argv[flagIdx + 1];
    if (!value || value.startsWith("--")) {
      throw new UsageError(`--target needs a value (declared: ${targetNames(targets).join(", ")})`);
    }
    name = value;
  }
  const target = targets.find((t) => t.name === name);
  if (!target) {
    throw new UsageError(
      `unknown harness target ${JSON.stringify(name)} (declared: ${targetNames(targets).join(", ")})`,
    );
  }
  return target;
}

/**
 * The declared target of a name, or the default one when none is given
 * (`HARNESS_TARGET`, else the default target). `resolveTarget` reads a
 * command line; a caller that has parsed its own holds the name.
 *
 * @param {readonly HarnessTarget[]} targets
 * @param {string|null} name
 * @param {Record<string, string|undefined>} [env]
 */
export function targetNamed(targets, name, env = process.env) {
  return resolveTarget(targets, name ? ["--target", name] : [], env);
}

/**
 * Where a target's harness keeps its state: the directory the target declares,
 * under the home directory. A confined run is granted it read-write, and the
 * harness's skills are the `skills` directory inside it, so a run, its dry
 * run and `cloister skills` all take it from here.
 *
 * @param {HarnessTarget} target
 * @param {string} [home]
 */
export function harnessStateDir(target, home = homedir()) {
  return join(home, target.stateDir);
}

/**
 * The harness's config file: a sibling of its state directory, not a file
 * inside it (`~/.claude` and `~/.claude.json` are two paths). Derived as the
 * harness derives it, so a target that renames its state directory keeps the
 * two paired.
 *
 * @param {string} stateDir
 */
export function harnessConfigFile(stateDir) {
  return `${stateDir}.json`;
}

/**
 * The vault service a target authenticates through.
 *
 * This is the only cross-reference left: the target names a service, the
 * service owns upstream, injection and the binding that holds its key. There
 * is nothing to reconcile because nothing is stated twice. A run in custody
 * gives the vault the key under that binding (`runVariables`, ./launch.mjs),
 * so a target that declares custody needs its service to name one, whichever
 * mode the run at hand takes.
 *
 * @param {HarnessTarget} target
 * @param {readonly VaultProxyService[]} services
 */
export function serviceFor(target, services) {
  const svc = services.find((s) => s.name === target.service);
  if (!svc) {
    throw new UsageError(
      `harness target ${JSON.stringify(target.name)} names service ` +
        `${JSON.stringify(target.service)}, which no [[gateway.vaultProxyServices]] ` +
        `entry declares (available: ${services.map((s) => s.name).sort().join(", ") || "none"})`,
    );
  }
  if (svc.credentialBinding === "" && declaredModes(target).includes("custody")) {
    throw new UsageError(
      `harness target ${JSON.stringify(target.name)} declares custody, and its service ${JSON.stringify(svc.name)} names no ` +
        `credentialBinding, the binding the vault reads its key from: name one in its [[gateway.vaultProxyServices]] entry (ADR-0058)`,
    );
  }
  return svc;
}
