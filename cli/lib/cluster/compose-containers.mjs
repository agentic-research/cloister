// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/compose-containers.mjs — what the last run of a compose
// cluster left, and what `cloister cluster up` and `cloister cluster down`
// clear of it.
//
// A run starts from its bundle's image and the state its bundle declares, on
// every placement (ADR-0078 §4, §8). Compose starts a container that has ended
// again as it was left, with what its program wrote in it. So `up` removes
// each container that does not run, and compose, finding none, makes a new
// one. A declared state is in a named volume, or a directory of the host's,
// and stays.
//
// A container that runs is left running, but for one that keeps what another
// had when it was started, and has no more, or will not have once compose has
// made that one anew: the network namespace it joined (ADR-0091 §3), or the
// address its workerd looked up (ADR-0075 §23) (`leftBehind`). And but for a
// stray: one of a service the file no longer names, since its bundle has left
// cluster.toml or needs no relay now, or one that another compose than Docker
// Compose made (ADR-0009). Docker Compose leaves either running, under the name
// its bundle has on the cluster's networks. `up` and `down` remove it, and each
// stray network (`removeStrays`, `strayNetworks`, ADR-0071). `up` does so before
// compose makes the networks the file names now, since an engine has addresses
// for so many at a time, and so stops each container on one first (`runningOn`).

import { asciiText } from "../printed-text.mjs";
import { signalStatus } from "../stop-signals.mjs";
import { STATE_PATH } from "./state.mjs";

/** Cloister's label on each container its compose file makes: the bundle that runs in it, or whose port it presents. */
export const BUNDLE_LABEL = "cloister.bundle";
/** The labels compose writes on each container it makes: its project, and its service. */
const PROJECT_LABEL = "com.docker.compose.project";
export const SERVICE_LABEL = "com.docker.compose.service";
/** Compose's own label on a container `compose run` made: it is its operator's, not its service's. */
const ONE_OFF_LABEL = "com.docker.compose.oneoff";
/**
 * Docker Compose's own label on each container it makes: the hash of the
 * service, as its files said it then. It finds its own by that label. Another
 * compose may write the project's and the service's, and not this one.
 */
const CONFIG_HASH_LABEL = "com.docker.compose.config-hash";
/** And on each network it makes: the file's name for it. It starts nothing on one of the project's that has none. */
const NETWORK_LABEL = "com.docker.compose.network";

/** How many lines `up` prints of the log of a container that failed, since its log goes with it. */
const LAST_LINES = 10;

/** How a program ends that was asked to and has no more to say: by itself, or by the signal it was asked with. */
const ASKED_TO_END = [0, signalStatus("SIGTERM")];

export const labelsOf = (row) => row?.Config?.Labels ?? {};

/** The engine's last words, for a refusal: its stderr, trimmed to a line or two. */
export function said(result) {
  const text = String(result.stderr || result.error?.message || "").split("\n").map((line) => line.trim()).filter(Boolean).slice(-2).join(" ");
  return text === "" ? "" : ` (${text})`;
}

/** What `text` says as JSON, or null where it is none. */
export function jsonOf(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The project's containers, running or not, as the engine describes them, or
 * why it does not say. A run that cannot tell what the last one left starts
 * nothing.
 *
 * @param {{exec: Function, engine: string, project: string}} asked
 * @returns {Promise<{rows: object[]} | {refusal: string}>}
 */
export async function projectContainers({ exec, engine, project }) {
  const listed = await exec(engine, ["ps", "-a", "-q", "--filter", `label=${PROJECT_LABEL}=${project}`]);
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (listed.status === 0 && ids.length === 0) return { rows: [] };
  const described = listed.status === 0 ? await exec(engine, ["container", "inspect", ...ids]) : listed;
  const rows = described.status === 0 ? jsonOf(described.stdout) : null;
  return Array.isArray(rows) ? { rows } : { refusal: `the engine does not say which containers ${project} has${said(described)}` };
}

/** The id of the container whose network namespace this one joined, or null when it joined none. */
const joinedId = (row) => /^container:(.*)$/.exec(row.HostConfig?.NetworkMode ?? "")?.[1] ?? null;
/** The networks a container is on. Of one that joined another's namespace podman gives the other's, and docker none. */
const networksOf = (row) => Object.keys(row.NetworkSettings?.Networks ?? {});

/**
 * When the engine started a container, in nanoseconds, or null where it does
 * not say: it writes RFC 3339, with as much of the fraction as is not zero.
 */
function startedAt({ State: { StartedAt } }) {
  const [, seconds, fraction = "", zone] = /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(StartedAt ?? "") ?? [];
  return seconds === undefined ? null : BigInt(Date.parse(`${seconds}${zone}`)) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
}

/** Whether an operator made a container themselves, with `compose run`: it is theirs to stop, and to remove. */
const isOneOff = (row) => labelsOf(row)[ONE_OFF_LABEL] === "True";
/** Whether a compose file of cloister's made a container. One an operator added to the cluster's project carries no label of cloister's. */
const isCloisters = (row) => labelsOf(row)[BUNDLE_LABEL] !== undefined && !isOneOff(row);
/** Whether Docker Compose made a container, and not another compose. */
const isComposes = (row) => labelsOf(row)[CONFIG_HASH_LABEL] !== undefined;
/** Which of `services` have a container that Docker Compose made of a file of cloister's, running or not. */
export const servicesLeft = (rows, services) =>
  services.filter((service) => rows.some((row) => isCloisters(row) && isComposes(row) && labelsOf(row)[SERVICE_LABEL] === service));
/** The order containers are removed in: podman removes none whose network namespace another has joined. */
const joinedFirst = (a, b) => Number(joinedId(a) === null) - Number(joinedId(b) === null);
/** What a container may keep of another's from when it was started, and where that is decided. */
const NAMESPACE = { kept: "whose network namespace it joined", adr: "ADR-0091 §3" };
const ADDRESS = { kept: "whose address it looks up once, as it starts", adr: "ADR-0075 §23" };

/**
 * What a container of cloister's that runs keeps of others: the network
 * namespace of the one it joined, and the address of each its service is
 * started after. `other` is undefined where that one is not there, and `gone`
 * says so.
 *
 * @param {object} row
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string, after: string[]}>} services the file's (composeServices)
 * @returns {Array<{other: object | undefined, gone: string, kept: string, adr: string}>}
 */
function keptOf(row, rows, services) {
  if (!row.State.Running || !isCloisters(row)) return [];
  const joined = joinedId(row);
  const after = services.find(({ service }) => service === labelsOf(row)[SERVICE_LABEL])?.after ?? [];
  return [
    ...(joined === null ? [] : [{ other: rows.find(({ Id }) => Id === joined), gone: "the container whose network namespace it joined is gone", ...NAMESPACE }]),
    ...after.flatMap((name) => {
      const found = rows.filter((one) => isCloisters(one) && labelsOf(one)[SERVICE_LABEL] === name);
      return (found.length === 0 ? [undefined] : found).map((other) => ({ other, gone: `${name}, ${ADDRESS.kept}, has no container`, ...ADDRESS }));
    }),
  ];
}

/**
 * The hash compose gives each service as the run's files say it, by the
 * service's name, or null where compose does not say. It is the one compose
 * records on a container it makes (CONFIG_HASH_LABEL), and where the two
 * differ `compose up` makes the container anew.
 *
 * @param {(args: string[]) => Promise<{status: number, stdout: string}>} compose
 *   asks compose a command, of the files the run gives it
 * @returns {Promise<Map<string, string> | null>}
 */
async function serviceHashes(compose) {
  const { status, stdout } = await compose(["config", "--hash", "*"]);
  // One line for each service: its name, and its hash.
  const said = stdout.split("\n").filter((line) => line.trim() !== "").map((line) => /^(\S+)\s+(\S+)$/.exec(line.trim()));
  return status === 0 && said.every((line) => line !== null) ? new Map(said.map(([, service, hash]) => [service, hash])) : null;
}

/**
 * The running containers that keep what is another's no more, or that nothing
 * shows still is, or that will not be. Compose leaves each as it is, since it
 * runs as declared.
 *
 * - A container that joins another's network namespace joins the one the other
 *   has at that moment, and a container has a new one each time it is started
 *   (ADR-0091 §3).
 * - workerd looks up each name on its command line once, as it starts, and a
 *   container that is started again may have another address (ADR-0075 §23).
 *
 * Where the other is not what the run's files say, compose is about to replace
 * it, and what keeps something of it goes first: podman removes no container
 * whose network namespace another has joined, and `compose up` stops the one
 * that holds it, and fails. One that is left behind is made anew itself, and so
 * is what keeps something of it.
 *
 * One an operator added to the cluster's project is not among them.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string, after: string[]}>} services the file's (composeServices)
 * @param {Map<string, string> | null} hashes each service's, as the run's files say it (serviceHashes)
 * @param {string[]} [stopping] the ids of those that are stopped anyway, for compose to make anew
 * @returns {Array<{id: string, service: string, why: string}>} each after the ones that are the reason
 */
export function leftBehind(rows, services, hashes, stopping = []) {
  const going = new Set(stopping);
  const why = (/** @type {object} */ row, /** @type {{other: object | undefined, gone: string, kept: string}} */ { other, gone, kept }) => {
    if (other === undefined) return gone;
    const service = labelsOf(other)[SERVICE_LABEL];
    const name = `${service}, ${kept},`;
    if (!other.State.Running) return `${name} has ended`;
    if (going.has(other.Id)) return `${name} is stopped, and made anew`;
    const [first, then] = [startedAt(other), startedAt(row)];
    if (first === null || then === null || first === then) return `the engine does not say whether ${name} was started after it`;
    if (first > then) return `${name} was started after it`;
    if (hashes === null) return `compose does not say whether ${name} is what this run starts`;
    return hashes.get(service) === labelsOf(other)[CONFIG_HASH_LABEL] ? null : `${name} is not what this run starts, and is replaced`;
  };
  const behind = [];
  for (let found = true; found; ) {
    found = false;
    for (const row of rows.filter(({ Id }) => !going.has(Id))) {
      const [reason] = keptOf(row, rows, services).flatMap((one) => {
        const said = why(row, one);
        return said === null ? [] : [`${said} (${one.adr})`];
      });
      if (reason === undefined) continue;
      going.add(row.Id);
      behind.push({ id: row.Id, service: labelsOf(row)[SERVICE_LABEL], why: reason });
      found = true;
    }
  }
  return behind;
}

/** How a container that does not run ended, and whether it failed. */
function ending({ State: { Status, ExitCode, OOMKilled, Error: error } }) {
  return {
    how: [Status === "created" ? "it never started" : `exit ${ExitCode}`, OOMKilled ? "out of memory" : "", asciiText(error ?? "")].filter(Boolean).join(", "),
    failed: !ASKED_TO_END.includes(ExitCode),
  };
}

/** Print the end of a container's log, which goes with it. */
async function printLastLines(id, { exec, engine, log }) {
  const { stdout, stderr } = await exec(engine, ["logs", "--tail", String(LAST_LINES), id]);
  for (const line of `${stdout}${stderr}`.split("\n").filter(Boolean)) log(`    | ${asciiText(line)}`);
}

/**
 * Stop containers, and then ask the engine what the project has. It is asked
 * once for them all: it stops them side by side, and one that does not end when
 * it is asked to is waited for before it is killed.
 *
 * @param {string[]} ids
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {{exec: Function, engine: string, project: string}} asked
 * @returns {Promise<{rows: object[], failures: string[]}>} the containers as
 *   they are now, and why, where one of `ids` still runs or the engine does not say
 */
async function stopContainers(ids, rows, { exec, engine, project }) {
  if (ids.length === 0) return { rows, failures: [] };
  const stopped = await exec(engine, ["stop", ...ids]);
  const now = await projectContainers({ exec, engine, project });
  if ("refusal" in now) return { rows, failures: [now.refusal] };
  const running = now.rows.filter((row) => row.State.Running && ids.includes(row.Id));
  return { rows: now.rows, failures: running.length === 0 ? [] : [`${running.map((row) => labelsOf(row)[SERVICE_LABEL]).join(", ")} could not be stopped${said(stopped)}`] };
}

/** Remove a container that has ended, with its anonymous volumes: why it could not be, or null. */
async function removeContainer(id, service, { exec, engine }) {
  const removed = await exec(engine, ["rm", "--volumes", id]);
  return removed.status === 0 ? null : `${service}'s container could not be removed${said(removed)}`;
}

/** Where a container has the state its bundle declares, or null when it has none: an image's own volume there is anonymous, and goes with the container. */
function stateOf(row, project) {
  const mount = row.Mounts?.find(({ Destination }) => Destination === STATE_PATH);
  if (mount === undefined) return null;
  if (mount.Type !== "volume") return mount.Source;
  return mount.Name.startsWith(`${project}_`) ? `the volume ${mount.Name}` : null;
}

/**
 * Stop and remove each stray: a container made of a compose file of cloister's
 * for this cluster whose service the file no longer names, or that another
 * compose than Docker Compose made; and first each that joined the network
 * namespace of one. One of a service the file names, compose makes anew.
 *
 * What an operator added to the cluster's project is theirs, and is left
 * (`isCloisters`). So is a declared state, and `up` or `down` says where it is.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {string[]} services the names of the file's services
 * @param {{exec: Function, engine: string, project: string, command: "up" | "down", log: (line: string) => void}} run
 * @returns {Promise<{rows: object[], failures: string[]}>} the containers that
 *   are left, and why, for each it was to remove that is among them
 */
export async function removeStrays(rows, services, { exec, engine, project, command, log }) {
  const strays = new Map(rows.filter((row) => isCloisters(row) && !(isComposes(row) && services.includes(labelsOf(row)[SERVICE_LABEL]))).map((row) => [row.Id, row]));
  const going = rows.filter((row) => strays.has(row.Id) || (strays.has(joinedId(row)) && isCloisters(row))).sort(joinedFirst);
  for (const [which, adr, containers] of /** @type {const} */ ([
    ["of a service cluster.compose.yaml no longer names", "ADR-0071", going.filter(isComposes)],
    ["another compose than Docker Compose made", "ADR-0009", going.filter((row) => !isComposes(row))],
  ])) {
    if (containers.length > 0) log(`cloister cluster ${command}: removing each container ${which}, and what it wrote outside a declared state (${adr}):`);
    for (const row of containers) {
      const service = labelsOf(row)[SERVICE_LABEL];
      const { how, failed } = row.State.Running ? { how: "running", failed: false } : ending(row);
      const why = strays.has(row.Id) ? "" : `, in the network namespace of ${labelsOf(strays.get(joinedId(row)))[SERVICE_LABEL]}`;
      const state = strays.has(row.Id) ? stateOf(row, project) : null;
      log(`  ${service}: ${how}${why}${state === null ? "" : `; its state stays, in ${state}`}`);
      if (failed) await printLastLines(row.Id, { exec, engine, log });
    }
  }
  const { rows: now, failures } = await stopContainers(going.filter((row) => row.State.Running).map((row) => row.Id), rows, { exec, engine, project });
  const ended = new Set(now.filter((row) => !row.State.Running).map((row) => row.Id));
  const gone = new Set();
  for (const row of going.filter(({ Id }) => ended.has(Id))) {
    const failure = await removeContainer(row.Id, labelsOf(row)[SERVICE_LABEL], { exec, engine });
    if (failure === null) gone.add(row.Id);
    else failures.push(failure);
  }
  return { rows: now.filter((row) => !gone.has(row.Id)), failures };
}

/**
 * The cluster's stray networks, by the names the engine has them by, and why
 * each goes: compose made it for the project and the file no longer names it,
 * or another compose than Docker Compose made it. One that a container an
 * operator added is on is not among them, though that container has ended:
 * docker would remove it, and does not start a container again whose network is
 * gone. Where the engine does not say, `up` or `down` says so, and there are
 * none.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {string[]} networks the file's, by the same names
 * @param {{exec: Function, engine: string, project: string, command: "up" | "down", log: (line: string) => void}} run
 * @returns {Promise<Array<{network: string, why: string}>>}
 */
export async function strayNetworks(rows, networks, { exec, engine, project, command, log }) {
  const listed = [];
  for (const label of [`${PROJECT_LABEL}=${project}`, NETWORK_LABEL]) {
    const answered = await exec(engine, ["network", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"]);
    if (answered.status !== 0) {
      log(`cloister cluster ${command}: the engine does not say which networks ${project} has${said(answered)}`);
      return [];
    }
    listed.push(answered.stdout.split(/\s+/).filter(Boolean));
  }
  const [ofProject, composes] = listed;
  const operators = rows.filter((row) => !isCloisters(row)).flatMap(networksOf);
  return ofProject.filter((network) => !operators.includes(network)).sort().flatMap((network) => {
    if (!networks.includes(network)) return [{ network, why: "which cluster.compose.yaml no longer names" }];
    return composes.includes(network) ? [] : [{ network, why: "which another compose than Docker Compose made" }];
  });
}

/**
 * Remove stray networks (strayNetworks). The engine keeps one that is in use,
 * and `up` or `down` says so.
 *
 * @param {Array<{network: string, why: string}>} networks
 * @param {{exec: Function, engine: string, command: "up" | "down", log: (line: string) => void}} run
 */
export async function removeNetworks(networks, { exec, engine, command, log }) {
  for (const { network, why } of networks) {
    const removed = await exec(engine, ["network", "rm", network]);
    log(`cloister cluster ${command}: ${removed.status === 0 ? "removed" : "kept"} network ${network}, ${why}${removed.status === 0 ? "" : said(removed)}`);
  }
}

/**
 * The containers of cloister's that run on one of `networks`, each by a
 * network namespace of its own or by the one it joined.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {string[]} networks
 * @returns {Array<{id: string, service: string}>}
 */
function runningOn(rows, networks) {
  const byId = new Map(rows.map((row) => [row.Id, row]));
  const on = (/** @type {object | undefined} */ row) => row !== undefined && networksOf(row).some((network) => networks.includes(network));
  return rows
    .filter((row) => row.State.Running && isCloisters(row) && (on(row) || on(byId.get(joinedId(row)))))
    .map((row) => ({ id: row.Id, service: labelsOf(row)[SERVICE_LABEL] }));
}

/**
 * The containers of the file's services that do not run, with how each ended,
 * in the order they are removed in.
 *
 * Neither a stray (`removeStrays`), nor one an operator made with `compose run`
 * is among them.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string}>} services the file's
 * @returns {Array<{id: string, service: string, how: string, failed: boolean}>}
 */
export function endedRuns(rows, services) {
  const named = new Set(services.map(({ service }) => service));
  return rows
    .filter((row) => !row.State.Running && named.has(labelsOf(row)[SERVICE_LABEL]) && !isOneOff(row))
    .sort(joinedFirst)
    .map((row) => ({ id: row.Id, service: labelsOf(row)[SERVICE_LABEL], ...ending(row) }));
}

/**
 * Leave compose nothing of the last run but what still serves: stop each
 * container left behind (leftBehind), and each on one of the networks that go
 * (runningOn), which compose makes anew all the same, since its networks are
 * not what they were. Then remove each that does not run (endedRuns), with its
 * anonymous volumes. What the engine knows of a container goes with it, so `up`
 * says how each ended, and prints the end of the log of one that failed.
 * Compose is asked only of a cluster in which one container that runs keeps
 * something of another.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string, after: string[]}>} services the file's (composeServices)
 * @param {string[]} networks the ones that go (strayNetworks)
 * @param {{exec: Function, compose: (args: string[]) => Promise<{status: number, stdout: string}>, engine: string, project: string, log: (line: string) => void}} run
 * @returns {Promise<string[]>} why nothing may start: empty when it may
 */
export async function clearLastRun(rows, services, networks, { exec, compose, engine, project, log }) {
  const moved = runningOn(rows, networks);
  const asked = rows.some((row) => keptOf(row, rows, services).length > 0);
  const behind = leftBehind(rows, services, asked ? await serviceHashes(compose) : null, moved.map(({ id }) => id));
  if (moved.length > 0) log(`cloister cluster up: stopping what runs on a network cluster.compose.yaml no longer names (ADR-0071): ${moved.map(({ service }) => service).join(", ")}`);
  for (const { service, why } of behind) log(`cloister cluster up: stopping ${service}: ${why}`);
  const stopping = [...moved, ...behind].map(({ id }) => id);
  const { rows: now, failures } = await stopContainers(stopping, rows, { exec, engine, project });
  if (failures.length > 0) return failures;
  const ended = endedRuns(now, services);
  if (ended.length > 0) log("cloister cluster up: removing each container that does not run, and what it wrote outside a declared state, for compose to make a new one (ADR-0078 §8):");
  for (const { id, service, how, failed } of ended) {
    log(`  ${service}: ${how}`);
    if (failed && !stopping.includes(id)) await printLastLines(id, { exec, engine, log });
    const failure = await removeContainer(id, service, { exec, engine });
    if (failure !== null) return [failure];
  }
  return [];
}
