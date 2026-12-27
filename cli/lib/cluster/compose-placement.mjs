// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which bundles the compose file runs (ADR-0070 §2 amendment 2026-11-19).
//
// `compose` is a placement kind. `emit-compose` writes a service for each
// external bundle placed `compose` in the compose env, and for no other. A
// bundle that says it is a microVM is no longer run as a plain container
// because compose happened to be the thing started.
//
// One compatibility rule, stated and not inferred per bundle: a cluster in
// which NO bundle declares a placement row was written before this existed,
// and compose ran every external bundle in it. It still does, and the file
// says so. The first placement row anywhere ends that: from then on the rows
// are what is run.
//
// `emit-compose` and `graph.mjs` both read this, so the graph cannot describe
// a service the file does not contain.
//
// It also names the variable that holds each secret the compose env reads
// (`secretVariables`), which `emit-compose` writes into the file and a run of
// the gateway's host on this host reads from its shell (`task serve:local`),
// so the two read one variable (ADR-0074 §4).

import { isVariableName } from "./compose-file.mjs";
import { COMPOSE_ENV, DEFAULT_SECRET_KEY, checkableBundle, envSource, placementFor, secretIn, secretKeyOf } from "./connections.mjs";
import { placedConnections, placedEnvRows, runsGateway } from "./hosts.mjs";

const isExternal = (bundle) => Boolean(bundle?.kind && typeof bundle.kind === "object" && "external" in bundle.kind);

/**
 * @param {object} cluster a parsed cluster
 * @param {string} [env] the env compose is emitted for
 * @returns {{
 *   env: string,
 *   legacy: boolean,
 *   cluster: object,
 *   skipped: Array<{name: string, kind: string|null, reason: string}>,
 * }}
 *   `cluster` is the input with the external bundles compose does not run
 *   removed (a Worker inside another bundle's workerd stays: it has no
 *   service either way), and with the connections that stay inside one host
 *   removed: those are bindings in the host's workerd config, and compose
 *   carries nothing for them (ADR-0089 §4). Which those are is read from the
 *   cluster as declared, where every host is. `skipped` names each removed
 *   bundle and why. `legacy` is true when no bundle declares a placement row.
 */
export function composeView(cluster, env = COMPOSE_ENV) {
  const bundles = cluster.bundles ?? [];
  const legacy = !bundles.some((b) => (b.placements ?? []).length > 0);
  const skipped = [];
  const kept = bundles.filter((b) => {
    if (!isExternal(b) || legacy) return true;
    const kind = placementFor(checkableBundle(b), env);
    if (kind === "compose") return true;
    skipped.push({
      name: b.name,
      kind,
      reason: kind === null
        ? `it has placements, and none is for env "${env}"`
        : `it is placed "${kind}" for env "${env}"${(b.placements ?? []).length === 0 ? " (implicitly, from its executionMode)" : ""}`,
    });
    return false;
  });
  return { env, legacy, cluster: { ...cluster, bundles: kept, connections: placedConnections(cluster) }, skipped };
}

/**
 * Which bundle's network namespace each bundle joins under compose: the one
 * its compose placement names in `sharesNetworkOf` (ADR-0075 §8). No bundle
 * joins one by its name. The rule that put `mache` in `cloister-router`'s
 * namespace, in a cluster with no placement row, is retired, and a cluster it
 * applied to is refused when it is parsed (`assertNoNamespaceByName`,
 * ADR-0075 §16).
 *
 * @param {object} cluster a parsed cluster (or the view's)
 * @param {string} [env] the compose env
 * @returns {Map<string, string>} bundle name → the bundle it joins. A bundle
 *   with a network of its own is absent.
 */
export function namespaceHosts(cluster, env = COMPOSE_ENV) {
  const hosts = new Map();
  for (const b of (cluster.bundles ?? []).filter(isExternal)) {
    const host = (b.placements ?? []).find((p) => p.env === env)?.sharesNetworkOf ?? "";
    if (host !== "") hosts.set(b.name, host);
  }
  return hosts;
}

/**
 * The variable that holds each secret `bundles` read in the compose env
 * (ADR-0074 §4, amendments of 2026-12-09 and 2026-12-19). Compose takes a
 * secret from a variable of the environment it runs in, and a run of the
 * gateway's host on this host takes it from the same variable of its shell,
 * so both read the name here.
 *
 * A secret reaches only the gateway's host. Its configuration holds the
 * platform's own keys, which its config takes from its environment (ADR-0090
 * §5). Any other bundle holds no credential: the vault injects one on the way
 * out (ADR-0081 §2, ADR-0082). So any other bundle's secret row is refused,
 * by name.
 *
 * The variable is what the compose placement calls the secret (`secretIn`):
 * the row's own name for it, or the one a `[[bundles.placements.secrets]]`
 * row gives. A variable holds one value, with no key or version. So a row
 * that reads a key or version other than the default has its variable named
 * by a placement row, and one variable is read for one secret at one key.
 *
 * Throws for a row it cannot name. The message begins at the bundle, and its
 * reader says who it is before it.
 *
 * @param {Array<object>} bundles validated bundles; one that is not external reads none
 * @param {string} [env] the compose env
 * @returns {Map<string, {variable: string, secret: string, key: string, bundle: string, row: string}>}
 *   keyed `bundle\0row`
 */
export function secretVariables(bundles, env = COMPOSE_ENV) {
  const out = new Map();
  const byVariable = new Map();
  const named = `a [[bundles.placements.secrets]] row on its compose placement for env "${env}" names the variable`;
  for (const b of bundles ?? []) {
    if (!isExternal(b)) continue;
    for (const row of placedEnvRows(b)) {
      if (envSource(row) !== "secret") continue;
      const where = `bundle "${b.name}" env "${row.name}"`;
      if (!runsGateway(b)) {
        throw new Error(
          `${where} takes its value from secret "${row.secret}". Under compose a secret reaches only the gateway's host, ` +
            "whose configuration holds the platform's own keys (ADR-0090 §5). Any other bundle holds no credential: " +
            "the vault injects one on its way out (ADR-0081 §2, ADR-0082). A value that is not a credential is a literal",
        );
      }
      const { secret: variable, placed } = secretIn(row, b, env);
      const key = secretKeyOf(row);
      if (key !== DEFAULT_SECRET_KEY && !placed.secret) {
        throw new Error(
          `${where} reads key "${key}" of secret "${row.secret}". Compose takes a secret from a variable of the environment ` +
            `it runs in, which holds one value, with no key or version, so ${named} that holds that key's value`,
        );
      }
      if (!isVariableName(variable)) {
        throw new Error(
          `${where} reads secret "${variable}", which compose takes from a variable of the environment it runs in, ` +
            `and "${variable}" is not a variable's name (letters, digits and "_", not starting with a digit)` +
            (placed.secret ? "" : `. If the variable has another name, ${named}`),
        );
      }
      const entry = { variable, secret: row.secret, key, bundle: b.name, row: row.name };
      const first = byVariable.get(variable);
      if (first && (first.secret !== entry.secret || first.key !== entry.key)) {
        const read = (e) => `secret "${e.secret}" at key "${e.key}" (bundle "${e.bundle}" env "${e.row}")`;
        throw new Error(
          `variable "${variable}" is read for ${read(first)} and for ${read(entry)}, and a variable holds one value. ` +
            "A [[bundles.placements.secrets]] row names another variable for one of them",
        );
      }
      if (!first) byVariable.set(variable, entry);
      out.set(`${b.name}\u0000${row.name}`, entry);
    }
  }
  return out;
}

/**
 * Each variable `secrets` names, once, with the secret it holds and every row
 * that reads it, in the order first read: what the compose file's header says
 * of a variable, and what a run that lacks one says of it.
 *
 * @param {ReturnType<typeof secretVariables>} secrets
 * @returns {Array<{variable: string, text: string}>}
 */
export function secretVariableLines(secrets) {
  const byVariable = new Map();
  for (const s of secrets.values()) {
    if (!byVariable.has(s.variable)) byVariable.set(s.variable, { ...s, readers: [] });
    byVariable.get(s.variable).readers.push(`env ${s.row} of "${s.bundle}"`);
  }
  return [...byVariable.values()].map((v) => ({
    variable: v.variable,
    text: `${v.variable}: secret ${JSON.stringify(v.secret)}${v.key === DEFAULT_SECRET_KEY ? "" : ` at key ${JSON.stringify(v.key)}`}, read as ${v.readers.join(", ")}`,
  }));
}
