// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A cluster directory whose cluster.toml was edited and not generated again,
// for the tests of what starts a gateway from one (ADR-0090 §4, amended
// 2026-12-31): a copy of this checkout's own, and what is said of each file of
// gateway/ that its cluster.toml does not render now.

import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { editToml } from "./parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** What this checkout's cluster is rendered from, and the file that says a directory is a checkout. */
const COPIED = ["cluster.toml", "cluster.lock.toml", "package.json"];

/**
 * A copy of this checkout's cluster directory, `dir`, as `cloister cluster
 * generate` leaves it, removed when `t` ends. `edit` changes what its
 * cluster.toml says (`editToml`), and no file rendered from it; `generate`
 * runs the command again.
 *
 * @param {import("node:test").TestContext} t
 */
export async function clusterCopy(t) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-cluster-copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of COPIED) copyFileSync(join(ROOT, name), join(dir, name));
  const toml = join(dir, "cluster.toml");
  const edit = (change) => writeFileSync(toml, editToml(readFileSync(toml, "utf8"), change));
  const generate = () => generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  await generate();
  return { dir, edit, generate };
}

/** An edit of this checkout's cluster.toml that the declaration its gateway serves states. */
export const servedEdit = (doc) => { doc.gateway.vaultProxyServices[0].rateLimitPerMinute += 1; };

/** An edit of it that no file of gateway/ states. */
export const unservedEdit = (doc) => { doc.bundles[0].description += " Edited."; };

/** What renders the files of a directory that has a lock, and of one that has none, as a refusal says it. */
export const FROM_BOTH = "cluster.toml and cluster.lock.toml render now";
export const FROM_TOML = "cluster.toml renders now";

/** What is said of the gateway's declaration in `dir` where its cluster.toml does not render it now. */
export const staleDeclaration = (dir, rendered = FROM_BOTH) =>
  `gateway/gateway.json, the declaration the gateway serves, is not what ${rendered}. ` +
  `\`cloister cluster generate --dir ${dir}\` writes it (ADR-0090)`;

/** What is said of the workerd config there. */
export const staleConfig = (dir, rendered = FROM_BOTH) =>
  `gateway/config.capnp is not what ${rendered} from config.capnp, the template of the image this cloister's checkout builds. ` +
  `\`cloister cluster generate --dir ${dir}\` writes it (ADR-0090)`;
