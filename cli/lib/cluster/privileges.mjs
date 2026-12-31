// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Root, as a need a bundle declares once (ADR-0078 §11).
//
// `needsRoot = true` on a bundle's external facet means its program is started
// as root and keeps root's rights over the files and users of its own
// container: it changes a file's owner, reads and writes what another user
// owns, goes on as another user and signals it. A bundle that declares none
// runs as the user its image names, with none of root's rights, and gains
// none. The one right a port row gives is to listen there, where its number is
// one that asks for it.
//
// This file says which rights a program keeps. How each placement gives it
// those and no others is its driver's:
//
//   - compose, on each service it writes (compose-privileges.mjs);
//   - the manifest `cloister cluster lower` writes, in its container's security
//     context (emit-workload.mjs);
//   - a microVM's guest is root of a kernel of its own, and has none of the
//     host's rights, so nothing is given it and nothing taken;
//   - a process the host runtime starts runs as whoever started it, so a launch
//     plan for one that needs root is refused (commands/runtime-plan.mjs).

import { listenAddresses } from "./connections.mjs";
import { workspaceAccess } from "./workspace.mjs";

/**
 * Root's rights over the files and users of a container, by the names Linux
 * gives them. Raw sockets, device files, mounts and networks are none of these.
 */
const FILES_AND_USERS = Object.freeze(["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"]);

/** The right to listen at a port below FIRST_OPEN_PORT. */
export const LOW_PORTS = "NET_BIND_SERVICE";
/** The first port any user may listen at, unless the kernel is told another. */
export const FIRST_OPEN_PORT = 1024;

/**
 * Whether a bundle declares that its program needs root: a validated one (the zod
 * shape), or one as `checkableBundle` gives it.
 */
export const needsRoot = (bundle) => (bundle?.kind?.external?.needsRoot ?? bundle?.needsRoot) === true;

/** The rights a program keeps that needs `root` or not, and listens at `ports`. */
export const rightsKept = ({ root, ports }) => [
  ...(root ? FILES_AND_USERS : []),
  ...(ports.some((number) => number < FIRST_OPEN_PORT) ? [LOW_PORTS] : []),
];

/**
 * The rights the program of `bundle` keeps where `env` places it: what it
 * declares, and what the ports it listens at there ask for.
 *
 * @param {object} bundle a validated bundle (the zod shape)
 * @param {string} env
 */
export const rightsOf = (bundle, env) => rightsKept({
  root: needsRoot(bundle),
  ports: [...(listenAddresses(bundle, env).ports?.values() ?? [])].map(({ number }) => number),
});

/**
 * Refuse a bundle that needs root and is given the workspace, naming each. One
 * given the workspace runs as its owner (ADR-0078 §3).
 *
 * @param {Array<object>} bundles validated bundles (the parseTomlToCluster shape)
 */
export function assertRoot(bundles) {
  const problems = bundles.filter((bundle) => needsRoot(bundle) && workspaceAccess(bundle) !== "").map((bundle) =>
    `bundle ${JSON.stringify(bundle.name)} declares needsRoot = true and workspace = ${JSON.stringify(workspaceAccess(bundle))}. ` +
      `A bundle given the workspace runs as the workspace's owner, so that what it writes there is theirs (ADR-0078 §3), and ` +
      `one that needs root is started as root. Declare one of the two (ADR-0078 §11)`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
}
