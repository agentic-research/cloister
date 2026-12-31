// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A stand-in container engine for the tests of `cloister cluster up` and
// `cloister cluster down` under compose: it answers the commands they give
// docker or podman, from the images, containers and networks a test
// names, and stops and removes a container, or removes a network, as they do.
// It answers for compose too, which `up` asks what it is, whether it reads the
// run's files, and for each service's hash.
// dev/compose-up-images.mjs and dev/compose-serves.mjs run both against a real
// one.

/** What Docker Compose says it is, by docker or by podman. */
export const DOCKER_COMPOSE = "Docker Compose version v5.1.3";

/** Compose's label on a container: the hash of its service, as its files said it when the container was made. */
const CONFIG_HASH = "com.docker.compose.config-hash";
const serviceOf = (row) => row.Config.Labels["com.docker.compose.service"];

/**
 * An engine that holds `images` (ref → inspect row, whose image has a user of
 * its own unless its `Config` names another), can pull `pulls`
 * (ref → the row it then holds), has `containers` (inspect rows; see
 * `container`), and the `networks` of their project, by name, of which another
 * compose than Docker Compose made `others`. It records every
 * command it is asked to run in `calls`, `left()` says which containers it has,
 * and `takeDown(services)` removes theirs, as compose's `down` does. `hashes` is
 * what its compose says of the services of the run's files, by name: by default
 * each container is of the files as they are, and null is a compose that has no
 * such command. `unread` is why its compose does not read the files, when it
 * does not, and `compose` what it says it is.
 */
export function engine({ images = {}, pulls = {}, containers = [], networks = [], others = [], compose = DOCKER_COMPOSE, unread = null, hashes = Object.fromEntries(containers.map((row) => [serviceOf(row), row.Config.Labels[CONFIG_HASH]])) } = {}) {
  const held = new Map(Object.entries(images));
  const rows = structuredClone(containers);
  const nets = new Set(networks);
  const calls = [];
  const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
  const no = (stderr) => ({ status: 1, stdout: "", stderr });
  const exec = (bin, args) => {
    calls.push([bin, ...args].join(" "));
    if (args[0] === "image" && args[1] === "inspect") {
      const row = held.get(args[2]);
      return row ? ok(JSON.stringify([{ Config: { User: "65532" }, ...row }])) : no(`Error: No such image: ${args[2]}`);
    }
    if (args[0] === "pull") {
      const ref = args.at(-1);
      if (!pulls[ref]) return no(`Error response from daemon: pull access denied for ${ref}`);
      held.set(ref, pulls[ref]);
      return ok();
    }
    if (args[0] === "tag") {
      const id = args[1];
      held.set(args[2], { Id: id, RepoDigests: [] });
      return ok();
    }
    if (args[0] === "image" && args[1] === "rm") return held.delete(args[2]) ? ok(`Untagged: ${args[2]}`) : no("No such image");
    if (args[0] === "ps") return ok(rows.map((row) => row.Id).join("\n"));
    if (args[0] === "network" && args[1] === "ls") {
      // Docker Compose alone writes this label on a network it makes.
      const listed = args.includes("label=com.docker.compose.network") ? [...nets].filter((name) => !others.includes(name)) : [...nets];
      return ok(listed.map((name) => `${name}\n`).join(""));
    }
    if (args[0] === "network" && args[1] === "rm") {
      if (rows.some((row) => args[2] in row.NetworkSettings.Networks)) return no(`Error response from daemon: network ${args[2]} has active endpoints`);
      return nets.delete(args[2]) ? ok(args[2]) : no(`Error response from daemon: network ${args[2]} not found`);
    }
    if (args[0] === "container" && args[1] === "inspect") return ok(JSON.stringify(args.slice(2).map((id) => rows.find((row) => row.Id === id))));
    if (args.at(-1) === "version") return ok(`${compose}\n`);
    if (args.at(-3) === "config" && args.at(-2) === "--hash") {
      return hashes === null ? no("unknown flag: --hash") : ok(Object.entries(hashes).map(([service, hash]) => `${service} ${hash}\n`).join(""));
    }
    if (args.at(-1) === "config") return unread === null ? ok("each value it reads") : no(unread);
    if (args[0] === "stop") {
      const failed = args.slice(1).filter((id) => {
        const row = rows.find((one) => one.Id === id);
        if (row === undefined || row.unstoppable) return true;
        Object.assign(row.State, { Status: "exited", Running: false, ExitCode: 137 });
        return false;
      });
      return failed.length === 0 ? ok() : no(failed.map((id) => `Error response from daemon: cannot stop container: ${id}`).join("\n"));
    }
    const id = args.at(-1);
    const row = rows.find((one) => one.Id === id);
    if (args[0] === "logs" && args[1] === "--tail") return ok(...(row?.said ?? []));
    if (args[0] === "rm" && args[1] === "--volumes") {
      // None removes a container that runs, and podman none another has joined.
      if (row === undefined || row.State.Running || rows.some((one) => one.HostConfig.NetworkMode === `container:${id}`)) {
        return no(`Error response from daemon: cannot remove container ${id}`);
      }
      rows.splice(rows.indexOf(row), 1);
      return ok(id);
    }
    return no(`unexpected: ${args.join(" ")}`);
  };
  const takeDown = (/** @type {string[]} */ services) => rows.splice(0, rows.length, ...rows.filter((row) => !services.includes(serviceOf(row))));
  return { exec, calls, held, takeDown, left: () => rows.map((row) => row.Id) };
}

/**
 * A container as an engine describes one: `service`'s, of the project shop, as
 * cloister's compose file makes it, which runs, made when compose's hash of the
 * service was `made-<service>`. `joins` is the id of the one whose network
 * namespace it joined, else it is on `networks`, and `state` what is otherwise
 * so of its State. `said` is what it wrote, to its stdout and to its stderr.
 */
export const container = (service, { labels = {}, joins, networks = ["shop_between.router.tool"], state = {}, ...more } = {}) => ({
  Id: `c-${service}`,
  Config: { Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service, [CONFIG_HASH]: `made-${service}`, "cloister.bundle": service.split(".")[0], ...labels } },
  State: { Status: "running", Running: true, OOMKilled: false, ExitCode: 0, Error: "", StartedAt: "2026-12-27T12:00:00Z", ...state },
  HostConfig: { NetworkMode: joins === undefined ? networks[0] : `container:${joins}` },
  NetworkSettings: { Networks: Object.fromEntries(joins === undefined ? networks.map((name) => [name, {}]) : []) },
  Mounts: [],
  ...more,
});

/** The labels of a container another compose than Docker Compose made of the file: it writes no hash of the service of Docker Compose's. */
export const ANOTHERS = { [CONFIG_HASH]: undefined };
/** The labels of a container an operator added to the cluster's project, which no compose file of cloister's made. */
export const ADDED = { "cloister.bundle": undefined };
/** The labels of one an operator made of a service with `compose run`. */
export const ONE_OFF = { "com.docker.compose.oneoff": "True" };

/** The State of a container that has ended with `ExitCode`. */
export const ended = (ExitCode, more = {}) => ({ Status: "exited", Running: false, ExitCode, ...more });
