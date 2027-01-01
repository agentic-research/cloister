// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { writeGeneratedFile } from "../atomic-write.mjs";
import { clusterFiles } from "./cluster-directory.mjs";
import { readResolvedCluster, rendersNow } from "./cluster-lock.mjs";
import { clusterToToml } from "./cluster-to-toml.mjs";
import { GATEWAY_DECLARATION, lockedGeneratedBackends, renderGatewayDeclaration } from "./emit-gateway.mjs";
import { generatedCompose } from "./emit-compose.mjs";
import { ociPins } from "../oci-artifact.mjs";
import { GATEWAY_CONFIG_FILE, renderGatewayConfig, servedDigest } from "./gateway-config.mjs";
import { gatewayHost } from "./gateway-host.mjs";
import { noLeaseAdmitted } from "./lease-authority.mjs";
import { servicesWithNoCredential } from "./vault-credentials.mjs";
import { unplacedInputs } from "./workerd-bindings.mjs";

export class ClusterGenerationError extends Error {}

/**
 * config.capnp, the template of the gateway's Worker, in the checkout this
 * command runs from: the one the image this checkout builds was built from,
 * which the gateway holds a rendered config to when it starts (ADR-0090 §6).
 */
export const GATEWAY_TEMPLATE = new URL("../../../config.capnp", import.meta.url);

function readOptional(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/**
 * The cluster in the directory `root`, and what its lock gives a render of it.
 *
 * The lock is read once, held to that cluster.toml (`clusterLock`): the
 * backends an input brings are the lock's, so a lock of another cluster.toml
 * would render what this one does not say. Every pin it holds reaches the
 * render as one object, so a pin added to `ociPins` cannot be dropped by a
 * destructuring list here. One was: operator image pins (ADR-0083 §2) reached
 * emit-compose's own main and not this path, which writes the committed file.
 */
async function lockedCluster(root) {
  try {
    const { cluster, lock } = await readResolvedCluster(root);
    const locked = lock ?? {};
    return {
      cluster,
      lock,
      pins: ociPins(locked),
      generatedBackends: await lockedGeneratedBackends(locked, clusterFiles(root).lock),
    };
  } catch (error) {
    throw new ClusterGenerationError(error.message);
  }
}

/** What `render` makes of the cluster.toml in `root`, whose refusal names the file. */
async function renderedFrom(root, render) {
  try {
    return await render();
  } catch (error) {
    throw new ClusterGenerationError(`${clusterFiles(root).toml}: ${error.message}`);
  }
}

/**
 * What the operator is told that `cluster`, whose gateway's declaration is the
 * text `gateway`, lacks, a sentence each: what its gateway checks a lease with
 * (ADR-0053, amended 2026-12-27), each input nothing starts (ADR-0075 §17),
 * and each service of the vault's that has callers and no credential
 * (ADR-0058). None of it is a reason to refuse the cluster: a new one's notme,
 * for one, makes the key a lease is checked under when it first runs.
 */
function lackedBy(cluster, gateway) {
  return [noLeaseAdmitted(cluster, JSON.parse(gateway)), ...unplacedInputs(cluster), ...servicesWithNoCredential(cluster)]
    .filter((note) => note !== null);
}

/**
 * What `cloister cluster generate` writes into `gateway/` for `cluster`, whose
 * lock's generated backends are `generatedBackends`: the gateway's
 * declaration, and the workerd config of the bundle that runs the gateway's
 * Worker, which embeds it (null when no bundle does). Throws the render's
 * refusal.
 */
export async function renderGateway(cluster, generatedBackends, { template = GATEWAY_TEMPLATE, warn = console.warn } = {}) {
  const gateway = await renderGatewayDeclaration(cluster, generatedBackends, { warn });
  // The config embeds the declaration, and binds the names it gives.
  const gatewayConfig = gatewayHost(cluster) === null ? null : renderGatewayConfig(readFileSync(template, "utf8"), cluster, JSON.parse(gateway));
  return { gateway, gatewayConfig };
}

/**
 * What the gateway of the cluster directory `root` serves by its `cluster` and its
 * `lock`, as `readResolvedCluster` reads them: the texts of its two files, as
 * `generateClusterArtifacts` writes them, their digest, and what the operator is told
 * that the cluster lacks (`notes`).
 *
 * @param {string} root
 * @param {{cluster: object, lock: object | null}} read
 * @returns {Promise<{gateway: string, gatewayConfig: string | null, digest: string, notes: string[]}>}
 */
export async function servedGateway(root, { cluster, lock }) {
  const generatedBackends = await lockedGeneratedBackends(lock ?? {}, clusterFiles(root).lock);
  const rendered = await renderedFrom(root, () => renderGateway(cluster, generatedBackends, { warn: () => {} }));
  return { ...rendered, digest: servedDigest(rendered), notes: lackedBy(cluster, rendered.gateway) };
}

/**
 * Write, or with `check` only compare, what a cluster directory runs from:
 * canonical cluster.toml, the gateway's declaration (gateway/gateway.json,
 * ADR-0090), the workerd config of the bundle that runs the gateway
 * (gateway/config.capnp, §2) and cluster.compose.yaml. A file only this
 * repository reads is generated by a script in gen/ (ADR-0087):
 * src/generated/cluster.ts by gen/cluster-ts.mjs.
 *
 * A cluster no bundle of which runs the gateway has no gateway/config.capnp:
 * one there is reported, and removed when not checking, as a file that
 * differs from what cluster.toml renders.
 */
export async function generateClusterArtifacts({
  root,
  check = false,
  env = process.env,
  warn = console.warn,
  template = GATEWAY_TEMPLATE,
}) {
  const { root: resolvedRoot, toml } = clusterFiles(root);
  const paths = {
    toml,
    gateway: resolve(resolvedRoot, GATEWAY_DECLARATION),
    gatewayConfig: resolve(resolvedRoot, GATEWAY_CONFIG_FILE),
    compose: resolve(resolvedRoot, "cluster.compose.yaml"),
  };

  const { cluster, pins, generatedBackends } = await lockedCluster(root);

  // Compute every projection before touching any destination. A parse or
  // render failure therefore leaves the previous generated set intact.
  const { gateway, gatewayConfig } = await renderedFrom(root, () => renderGateway(cluster, generatedBackends, { template, warn }));
  // A null body is a file cluster.toml renders none of.
  const bodies = {
    toml: clusterToToml(cluster),
    gateway,
    gatewayConfig,
    compose: generatedCompose(cluster, pins, { env, warn }),
  };

  const changed = Object.entries(bodies)
    .filter(([key, body]) => readOptional(paths[key]) !== body)
    .map(([key]) => paths[key]);
  const removed = Object.entries(bodies)
    .filter(([key, body]) => body === null && changed.includes(paths[key]))
    .map(([key]) => paths[key]);

  if (!check) {
    for (const [key, body] of Object.entries(bodies)) {
      if (!changed.includes(paths[key])) continue;
      if (body === null) rmSync(paths[key]);
      else writeGeneratedFile(paths[key], body);
    }
  }

  // A directory generated before ADR-0090 carries a cloister.capnp, which
  // nothing reads now. It is the operator's to remove, so it is named, not
  // deleted.
  const retired = resolve(resolvedRoot, "cloister.capnp");
  if (existsSync(retired)) {
    warn(
      `cloister cluster generate: ${retired} is no longer read: the gateway reads ` +
      `${GATEWAY_DECLARATION}, which this command writes (ADR-0090). Remove it.`,
    );
  }

  return {
    root: resolvedRoot,
    cluster,
    // What the operator is told that the cluster these files start lacks. A
    // caller says it.
    notes: lackedBy(cluster, gateway),
    files: {
      toml: paths.toml,
      gateway: paths.gateway,
      // Null when no bundle runs the gateway, and cluster.toml renders none.
      gatewayConfig: gatewayConfig === null ? null : paths.gatewayConfig,
      compose: paths.compose,
    },
    // Each file that differs from what cluster.toml renders, and of those,
    // each it renders none of (written, or with `check` reported, as removed).
    changed,
    removed,
  };
}

/** The command that writes what cluster.toml in `root` renders, as a refusal names it. */
const generates = (root) => `\`cloister cluster generate --dir ${clusterFiles(root).root}\``;

/** The text of the file `name` of the directory `root`, or null where there is none. */
const textIn = (root, name) => readOptional(resolve(clusterFiles(root).root, name));

/**
 * Why the gateway's declaration in the directory `root` is not `rendered`, what
 * its cluster.toml and `lock` render now, or null when it is.
 */
function staleDeclaration(root, lock, rendered) {
  if (textIn(root, GATEWAY_DECLARATION) === rendered) return null;
  return `${GATEWAY_DECLARATION}, the declaration the gateway serves, is not what ${rendersNow(lock)}. ` +
    `${generates(root)} writes it (ADR-0090)`;
}

/**
 * Why the workerd config in the directory `root` is not `rendered`, the text
 * its cluster.toml and `lock` render now or null for no file, or null when it
 * is.
 */
function staleConfig(root, lock, rendered) {
  if (textIn(root, GATEWAY_CONFIG_FILE) === rendered) return null;
  return rendered === null
    ? `${GATEWAY_CONFIG_FILE} is not rendered by cluster.toml, which declares no bundle that runs the gateway. ` +
      `${generates(root)} removes it (ADR-0090)`
    : `${GATEWAY_CONFIG_FILE} is not what ${rendersNow(lock)} from config.capnp, the template of the image this ` +
      `cloister's checkout builds. ${generates(root)} writes it (ADR-0090)`;
}

/**
 * What a launcher that has workerd serve the gateway of the cluster directory
 * `root` refuses before it starts anything (ADR-0090 §4, amended 2026-12-31):
 * each file of the directory's gateway/ that is not what its cluster.toml
 * renders now, by the render `generateClusterArtifacts` writes it with. A
 * stale file there would run a declaration, or a config, that cluster.toml no
 * longer says. Only gateway/ is compared: cluster.compose.yaml is
 * `composeDrift`'s (compose-up.mjs), and a cluster.toml not in canonical form
 * is no reason to refuse a run.
 *
 * Beside them it gives what the operator is told that the cluster lacks, and
 * the bundle that runs the gateway with the digest of what it serves, or null
 * where none does.
 *
 * @param {string} root
 * @returns {Promise<{stale: string[], notes: string[], served: {bundle: string, digest: string} | null}>}
 *          `stale` holds one sentence for each stale file, or the refusal of a
 *          cluster.toml that cannot be rendered
 */
export async function gatewayDrift(root) {
  try {
    const { cluster, lock } = await lockedCluster(root);
    const { gateway, gatewayConfig, digest, notes } = await servedGateway(root, { cluster, lock });
    const host = gatewayHost(cluster);
    return {
      stale: [staleDeclaration(root, lock, gateway), staleConfig(root, lock, gatewayConfig)].filter((problem) => problem !== null),
      notes,
      served: host === null ? null : { bundle: host.name, digest },
    };
  } catch (error) {
    if (error instanceof ClusterGenerationError) return { stale: [error.message], notes: [], served: null };
    throw error;
  }
}

/**
 * What a launcher that has `wrangler dev` serve the gateway of the checkout
 * `root` refuses before it makes or starts anything, a sentence, or null when
 * there is nothing: the gateway's declaration, held as `gatewayDrift` holds
 * it. The Worker wrangler bundles imports that file (src/cloudflare.ts), and
 * no other of gateway/.
 *
 * @param {string} root
 * @returns {Promise<string | null>}
 */
export async function declarationDrift(root) {
  try {
    const { cluster, lock, generatedBackends } = await lockedCluster(root);
    const rendered = await renderedFrom(root, () => renderGatewayDeclaration(cluster, generatedBackends, { warn: () => {} }));
    return staleDeclaration(root, lock, rendered);
  } catch (error) {
    if (error instanceof ClusterGenerationError) return error.message;
    throw error;
  }
}
