// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who a bundle given the operator's workspace runs as under compose (ADR-0078
// §3, amended 2026-12-27).
//
// The workspace is mounted as it is, each file with its owner and its modes,
// and an image's own user owns none of them: on Linux it may write only where
// every user may. So a bundle given the workspace runs as the workspace's
// owner, and what it writes there is the owner's.
//
// Which user of a container that is, is the engine's to say:
//
//   - one that gives its containers this machine's users has the owner by its
//     own number;
//   - a rootless one has whoever runs it, who is taken to be whoever asks, as
//     a container's root, and no other user of this machine;
//   - one that remaps its containers' users has none of this machine's;
//   - one on another kernel, a virtual machine's, is given the directory by a
//     file sharing of its own, which says who may write it.
//
// `cloister cluster up` asks, and gives compose the answer as
// CLOISTER_WORKSPACE_USER, the `user` of each such service in the compose
// file. An operator who has set it has chosen. Where none can be chosen, `up`
// starts nothing: a bundle is given what it declares or is refused by name
// (§2).

import { STATE_PATH } from "./state.mjs";
import { WORKSPACE_PATH, WORKSPACE_USER_VARIABLE } from "./workspace.mjs";

/**
 * The services given the workspace, of a compose file or of what `compose
 * config` says it means: where each is given it from, the user it runs as
 * where one is named, and whether it keeps state in a volume.
 *
 * @param {Record<string, {user?: string, volumes?: Array<any>}> | undefined} services
 */
export function workspaceServices(services) {
  return Object.entries(services ?? {}).flatMap(([name, { user = "", volumes = [] }]) => {
    const at = (path) => volumes.find(({ target }) => target === path);
    const workspace = at(WORKSPACE_PATH);
    return workspace === undefined ? [] : [{ name, user, source: workspace.source, keepsVolume: at(STATE_PATH)?.type === "volume" }];
  });
}

/**
 * What the users of a container are to this machine, by what the engine says
 * of itself: docker's and nerdctl's `info`, or podman's.
 *
 * @param {any} info `<engine> info --format '{{json .}}'`, parsed
 * @param {string} kernel this machine's (`os.release()`)
 * @returns {"same" | "rootless" | "remapped" | "elsewhere" | null} null when it does not say
 */
export function containerUsers(info, kernel) {
  const theirs = info?.KernelVersion ?? info?.host?.kernel;
  if (typeof theirs !== "string" || theirs === "") return null;
  if (theirs !== kernel) return "elsewhere";
  const rootless = info.host?.security?.rootless;
  if (typeof rootless === "boolean") return rootless ? "rootless" : "same";
  if (!("SecurityOptions" in info)) return null;
  const says = (name) => (info.SecurityOptions ?? []).some((option) => option.split(",").includes(`name=${name}`));
  if (says("rootless")) return "rootless";
  return says("userns") ? "remapped" : "same";
}

const given = (services) => `workspace ${services[0].source}, given to ${services.map(({ name }) => name).join(", ")}`;

/** What `up` says when the operator chose the user, who is every such service's. */
export const chosenUser = (services) => `${given(services)} as ${services[0].user}, as ${WORKSPACE_USER_VARIABLE} says`;

/**
 * The user the services given the workspace are to run as, and what `up` says
 * of it; or why it starts nothing. No user is one the image keeps.
 *
 * @param {object} asked
 * @param {ReturnType<typeof workspaceServices>} asked.services as `compose config` has them, one at least
 * @param {any} asked.info what the engine says of itself, parsed
 * @param {string} asked.kernel this machine's
 * @param {number} asked.uid whoever asks (`process.getuid()`)
 * @param {(path: string) => {uid: number, gid: number, isDirectory: () => boolean}} asked.stat
 * @returns {{ user?: string, says: string } | { refusal: string }}
 */
export function workspaceUser({ services, info, kernel, uid, stat }) {
  const refused = (why, way = "") => ({ refusal: `${given(services)}: ${why}. Set ${WORKSPACE_USER_VARIABLE} to the user to run as${way} (ADR-0078 §3)` });
  const users = containerUsers(info, kernel);
  if (users === null) return refused("the engine does not say what its containers' users are to this machine");
  if (users === "elsewhere") {
    return { says: `${given(services)} as its image's own user: the engine runs on another kernel than this machine's, and its file sharing says who may write` };
  }

  let owner;
  try {
    owner = stat(services[0].source);
  } catch (error) {
    return { refusal: `${given(services)}: ${error.message}` };
  }
  if (!owner.isDirectory()) return { refusal: `${given(services)}: it is not a directory` };
  const user = `${owner.uid}:${owner.gid}`;
  if (users === "rootless") {
    if (owner.uid !== uid) return refused(`the engine is rootless, so no user of a container is one of this machine's but you, and its owner is ${user}`, `, "0:0" for you`);
    return { user: "0:0", says: `${given(services)} as 0:0, who is you to a rootless engine` };
  }
  if (users === "remapped") return refused(`the engine remaps its containers' users (userns-remap), and none of them is its owner, ${user}`);
  if (owner.uid === 0) return refused("its owner is root", `, "0:0" for root`);
  const keeps = services.filter(({ keepsVolume }) => keepsVolume).map(({ name }) => name);
  if (keeps.length > 0) return refused(`its owner, ${user}, may not write the volume ${keeps.join(", ")} keeps state in, which is the image's user's`);
  return { user, says: `${given(services)} as ${user}, its owner` };
}
