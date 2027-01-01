// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a confined harness's environment holds (ADR-0064, amended 2026-12-22),
// and what each process a run starts beside it on the host is given (ADR-0042,
// amended 2026-12-23).
//
// It starts empty. `cloister-harness` gives the harness the variables the run's
// policy keeps, those of them its own environment has, and the values the
// policy sets, and nothing else, so a variable the operator exported reaches
// the agent only if it is named here. The run stripped a list before: the
// credentials its target was declared to read. Every other variable the
// operator held reached the agent, another provider's key, a cloud's
// credentials and a forge's token among them.

import { trustedCertificateVariables } from "../cluster/trusted-certificates.mjs";
import { explorerSettings } from "../dev/wrangler-explorer.mjs";

/**
 * The variables every confined harness keeps from the operator's environment,
 * whatever its target, as sudo resets an environment (`env_reset`): the ones
 * it gives a command, which say who the operator is, where their home is and
 * where programs are found, and the ones it keeps when their values are safe
 * (`env_check`), which say what terminal the harness draws in and what locale
 * and time zone it speaks. None holds a secret. sudo keeps every `LC_*`; these
 * are the ones the C library reads, as `locale` prints them, which
 * `cli/test/harness/environment.test.mjs` asks it.
 */
export const KEPT_EVERYWHERE = Object.freeze([
  "HOME", "LOGNAME", "MAIL", "SHELL", "USER", "PATH",
  "TERM", "COLORTERM",
  "LANG", "LANGUAGE", "LINGUAS", "LC_ALL",
  "LC_CTYPE", "LC_NUMERIC", "LC_TIME", "LC_COLLATE", "LC_MONETARY", "LC_MESSAGES",
  "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION",
  "TZ",
]);

/**
 * Whether an environment can carry `name`: one that is empty, or that holds
 * `=` or NUL, it cannot. `cloister-harness` refuses one too.
 *
 * @param {unknown} name
 */
function isVariableName(name) {
  return typeof name === "string" && name !== "" && !name.includes("=") && !name.includes("\0");
}

/**
 * The variables a target reads a credential from that its confined harness is
 * never given in this mode: the ones it declares (`stripEnv`), its key
 * (`apiKeyEnv`), which the vault holds, and in custody its subscription token,
 * which audit keeps as the one credential its run has (ADR-0064).
 *
 * @param {{stripEnv: readonly string[], apiKeyEnv: string, subscriptionTokenEnv: string}} target
 * @param {{mode: "custody" | "audit"}} auth
 * @returns {string[]}
 */
export function credentialVariables(target, auth) {
  return [...new Set([
    ...target.stripEnv,
    target.apiKeyEnv,
    ...(auth.mode === "audit" ? [] : [target.subscriptionTokenEnv]),
  ].filter((name) => name !== ""))];
}

/**
 * The names a confined harness's environment holds in this mode. It keeps
 * every harness's (`KEPT_EVERYWHERE`), and in audit its subscription token,
 * from the operator's environment; and the run sets the variable its target
 * reads the shim's address from, and the three a tool may read its temporary
 * directory from: POSIX's utilities read TMPDIR, and other tools TMP or TEMP.
 *
 * It keeps nothing that moves the harness's state (`stateDirEnv`): the harness
 * keeps its state in the directory its target declares, which the run grants
 * and whose skills it verifies (ADR-0061, amended 2026-12-22).
 *
 * A declaration that says two things of one variable is refused: a name kept
 * that the target reads a credential from, kept twice (a subscription token
 * every harness keeps), kept and set, set twice, set that it reads a
 * credential from, or one that moves its state kept or set; and so is a name
 * no environment can carry. `loadHarnessConfig` asks this of every mode a
 * target declares, and a confined run of the mode it resolves before anything
 * is minted (`resolvePlan`), so no policy holds one; `cloister-harness`
 * refuses a policy that names one variable twice.
 *
 * @param {{name: string, baseUrlEnv: string, stateDirEnv: string, stripEnv: readonly string[],
 *   apiKeyEnv: string, subscriptionTokenEnv: string}} target
 * @param {{mode: "custody" | "audit"}} auth
 * @returns {{keep: string[], set: string[]}}
 */
export function environmentNames(target, auth) {
  const keep = [...KEPT_EVERYWHERE];
  if (auth.mode === "audit" && target.subscriptionTokenEnv !== "") keep.push(target.subscriptionTokenEnv);
  const set = [target.baseUrlEnv, "TMPDIR", "TMP", "TEMP"];
  const credentials = credentialVariables(target, auth);
  const named = [...keep, ...set, ...credentials, ...(target.stateDirEnv === "" ? [] : [target.stateDirEnv])];
  const problems = [
    ...named.filter((name) => !isVariableName(name)).map((name) =>
      `${JSON.stringify(name)} is not the name of an environment variable`),
    ...keep.filter((name) => credentials.includes(name)).map((name) =>
      `${name} is kept from the operator's environment in ${auth.mode}, and declared a credential`),
    ...keep.filter((name, at) => keep.indexOf(name) !== at).map((name) =>
      `${name} is kept twice`),
    ...keep.filter((name) => set.includes(name)).map((name) =>
      `${name} is kept from the operator's environment and set by the run`),
    ...set.filter((name, at) => set.indexOf(name) !== at).map((name) =>
      `${name} is set twice`),
    ...set.filter((name) => credentials.includes(name)).map((name) =>
      `${name} is set by the run, and declared a credential`),
    ...[...keep, ...set].filter((name) => name === target.stateDirEnv).map((name) =>
      `${name} moves the harness's state, and is given to it`),
  ];
  if (problems.length) {
    throw new Error(`harness target "${target.name}": ${[...new Set(problems)].join("; ")}`);
  }
  return { keep, set };
}

/**
 * The confined harness's environment as its policy states it: the names it
 * keeps from the operator's environment (`env_keep`), which the policy holds
 * as names, so no value the operator holds is written to disk; and the values
 * the run sets (`env_set`): the shim's address and the run's scratch directory.
 *
 * @param {{name: string, baseUrlEnv: string, stateDirEnv: string, stripEnv: readonly string[],
 *   apiKeyEnv: string, subscriptionTokenEnv: string}} target
 * @param {{mode: "custody" | "audit"}} auth
 * @param {{baseUrl: string, scratchDir: string}} run
 * @returns {{env_keep: string[], env_set: Record<string, string>}}
 */
export function harnessEnvironment(target, auth, { baseUrl, scratchDir }) {
  const { keep, set } = environmentNames(target, auth);
  const [baseUrlEnv, ...scratch] = set;
  return {
    env_keep: keep,
    env_set: Object.fromEntries([[baseUrlEnv, baseUrl], ...scratch.map((name) => [name, scratchDir])]),
  };
}

/**
 * The variables of `names` that `env` holds, each as it holds it, an empty
 * value included. `cloister-harness` reads those of its own environment and no
 * other: it gives the harness the ones its policy keeps that it holds, as it
 * holds them (`harness_environment`, tools/harness-sandbox/src/main.rs), so a
 * run starts it with these alone, of the names the policy keeps (`env_keep`).
 *
 * @param {readonly string[]} names
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function keptVariables(names, env) {
  /** @type {Record<string, string>} */
  const kept = {};
  for (const name of names) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof value === "string") kept[name] = value;
  }
  return kept;
}

/**
 * What a run sets for each `wrangler dev` it starts, whatever the operator's
 * environment holds: no usage metrics, and no error report, which wrangler
 * asks for at the terminal when this is unset, and a run's terminal is the
 * harness's; no request for the `cf` object Miniflare gives each request, as
 * the worker tests have it (dev/worker-test-config.mjs); no banner, which asks
 * the npm registry for a newer release of wrangler; no log file, which
 * wrangler writes beneath its own configuration; and no local explorer, which
 * reads and changes each store of the Worker's at the Worker's own port, and
 * no record of its requests, which the explorer shows (`explorerSettings`,
 * ../dev/wrangler-explorer.mjs).
 */
export const WRANGLER_RUN_SETTINGS = Object.freeze({
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_SEND_ERROR_REPORTS: "false",
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  WRANGLER_HIDE_BANNER: "true",
  WRANGLER_WRITE_LOGS: "false",
  ...explorerSettings({}),
});

/**
 * The variables each `wrangler dev` a run starts keeps from the operator's
 * environment, as it holds them: the ones every confined harness keeps, and
 * XDG_CONFIG_HOME, which says where wrangler keeps its own configuration, so a
 * run's wrangler reads it, and records its device id, where the operator's
 * does.
 */
const WRANGLER_KEPT = Object.freeze([...KEPT_EVERYWHERE, "XDG_CONFIG_HOME"]);

/**
 * The environment a run starts each `wrangler dev` with, the gateway's and
 * each companion's: the variables it keeps from the operator's (`WRANGLER_KEPT`);
 * SSL_CERT_FILE and SSL_CERT_DIR when the operator's sets them, which name the
 * certificates the workerd it starts trusts, as `task serve:local` hands them on
 * (`trustedCertificateVariables`, ../cluster/trusted-certificates.mjs); and what the
 * run sets: its temporary directory, where Miniflare keeps its files; a dev
 * registry of its own (WRANGLER_REGISTRY_PATH), where each `wrangler dev` of
 * the run records the Workers it serves and finds the ones its service bindings
 * name, so the gateway pairs with the companions the run started and with no
 * other `wrangler dev` on the host; and `WRANGLER_RUN_SETTINGS`.
 *
 * No other variable of the operator's reaches it, or the workerd Miniflare
 * starts with wrangler's environment (ADR-0042, amended 2026-12-23).
 *
 * @param {Record<string, string | undefined>} env  the operator's environment
 * @param {import("./types.mjs").WranglerDirs} dirs  the run's own
 * @returns {Record<string, string>}
 */
export function wranglerEnvironment(env, { tmpDir, registryDir }) {
  return {
    ...keptVariables(WRANGLER_KEPT, env),
    ...trustedCertificateVariables(env),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    WRANGLER_REGISTRY_PATH: registryDir,
    ...WRANGLER_RUN_SETTINGS,
  };
}
