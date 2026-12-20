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
 *   stripEnv    Credential env vars scrubbed before exec.
 *   subscriptionTokenEnv  The subscription token's env var: stripped in
 *               custody, kept in audit (`envStripFor`, ADR-0064).
 *   stateDirEnv Env var overriding the state dir.
 *   stateDir    State dir relative to $HOME.
 *   authModes   "custody" and/or "audit".
 *   provenance  The URL of the target's owner.
 *
 * @typedef {import("../../../src/generated/cluster.zod.js").HarnessTarget} HarnessTarget
 */

/** @typedef {import("../../../src/generated/cluster.zod.js").VaultProxyService} VaultProxyService */

/** Thrown for operator-facing misuse; callers exit 2 rather than stack-trace. */
export class UsageError extends Error {}

export const DEFAULT_TARGET = "claude-code";

/**
 * Load `[[gateway.harnessTargets]]`, `[[gateway.vaultProxyServices]]` and
 * `[[gateway.skills]]` from the operator surface.
 *
 * cluster.toml is read by the CLI's one reader of it, `parseTomlToCluster`,
 * which every cluster command uses: the schema's types and defaults, and the
 * checks it makes of a harness target (a unique name, an owner by URL, a
 * declared service). The harness read the TOML itself before, unchecked, so a
 * `stripEnv` written as one string was spread into its characters, and the
 * variable it named was left in the confined harness's environment. A
 * declaration the reader refuses is a usage error that names the file, the one
 * the operator edits.
 *
 * @param {string} clusterTomlPath
 * @returns {Promise<{targets: readonly HarnessTarget[], services: readonly VaultProxyService[], skills: readonly SkillDeclaration[]}>}
 */
export async function loadHarnessConfig(clusterTomlPath) {
  let cluster;
  try {
    cluster = await parseTomlToCluster(readFileSync(clusterTomlPath, "utf8"));
  } catch (error) {
    throw new UsageError(`${clusterTomlPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    targets: cluster.gateway.harnessTargets,
    services: cluster.gateway.vaultProxyServices,
    // ADR-0061 — declared skills, verified at load by verifySkills().
    skills: cluster.gateway.skills,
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
 * service owns upstream + injection. There is nothing to reconcile because
 * nothing is stated twice.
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
  return svc;
}
