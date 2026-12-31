// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a container compose starts is held to the rights its program keeps
// (ADR-0078 §11; `rightsKept`, privileges.mjs).
//
// An engine starts a container with a list of root's rights nobody asked for,
// and Docker's is longer than podman's. So a service drops every one and adds
// back what its program keeps, whichever engine reads the file. The program
// gains none by starting another one either, such as a setuid program its
// image holds.

import { quoted } from "./compose-file.mjs";

/** The user a bundle that needs root is started as, whatever user its image names. */
export const ROOT = quoted("0");

/** Whether an image starts its program as root, by the user it names: one that names none does. */
export function startsAsRoot(user) {
  const [name] = user.split(":");
  return name === "" || name === "root" || Number(name) === 0;
}

/** What `up` says of the services whose image starts them as root, and whose bundle does not say they need it. */
export const withoutRoot = (services) =>
  `${services.join(", ")}: started as root, as the image says, with none of root's rights that cluster.toml does not ask for. ` +
  "A program that changes a file's owner, or goes on as another user, needs needsRoot = true there (ADR-0078 §11)";

/**
 * Hold `service` to the rights in `kept`.
 *
 * @param {import("./compose-file.mjs").ComposeMap} service
 * @param {string[]} kept
 * @returns the service
 */
export function heldTo(service, kept) {
  service.set("cap_drop", ["ALL"]);
  if (kept.length > 0) service.set("cap_add", kept);
  return service.set("security_opt", ["no-new-privileges:true"]);
}
