// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/compose-containers.mjs — what the last run of a compose
// cluster left, and what `cloister cluster up` clears of it before it starts
// compose.
//
// A run starts from its bundle's image and the state its bundle declares, on
// every placement (ADR-0078 §4, §8). Compose starts a container that has ended
// again as it was left, with what its program wrote in it. So `up` removes
// each container that does not run, and compose, finding none, makes a new
// one. A declared state is in a named volume, or a directory of the host's,
// and stays.
//
// A container that runs is left running, but for one in a network namespace
// its bundle no longer has, or will not have once compose has made the
// container that holds it anew (`leftBehind`, ADR-0091 §3).

import { asciiText } from "../printed-text.mjs";
import { signalStatus } from "../stop-signals.mjs";

/** Compose's own labels, which every implementation here writes: a container's project, and its service. */
const PROJECT_LABEL = "com.docker.compose.project";
export const SERVICE_LABEL = "com.docker.compose.service";
/** Compose's own label on a container `compose run` made: it is its operator's, not its service's. */
const ONE_OFF_LABEL = "com.docker.compose.oneoff";
/** Compose's own label on a container: the hash of its service, as compose's files said it when the container was made. */
const CONFIG_HASH_LABEL = "com.docker.compose.config-hash";

/** How many lines `up` prints of the log of a container that failed, since its log goes with it. */
const LAST_LINES = 10;

/** How a program ends that was asked to and has no more to say: by itself, or by the signal it was asked with. */
const ASKED_TO_END = [0, signalStatus("SIGTERM")];

export const labelsOf = (row) => row?.Config?.Labels ?? {};

/** The engine's last words, for a refusal: its stderr, trimmed to a line or two. */
export function said(result) {
  const text = String(result.stderr || result.error?.message || "").trim().split("\n").slice(-2).join(" ");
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
/** Whether a service's container runs in the network namespace of another. */
const runsInAnothers = (row) => row.State.Running && joinedId(row) !== null && !isOneOff(row);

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
 * The running containers left in a network namespace that is not their
 * bundle's now (ADR-0091 §3), or that nothing shows is, or that will not be.
 * A container that joins another's joins the one the other has at that moment,
 * and a container has a new one each time it is started. Compose leaves it
 * there, since it runs as declared.
 *
 * Where the container that holds the namespace is not what the run's files say,
 * compose is about to replace it, and podman removes no container whose
 * namespace another has joined: `compose up` stops the one that holds it, and
 * fails. So the one that joined goes first, on every engine alike. One of a
 * service the files do not name is not replaced.
 *
 * One an operator made with `compose run` is not among them.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Map<string, string> | null} hashes each service's, as the run's files say it (serviceHashes)
 * @returns {Array<{id: string, service: string, why: string}>}
 */
export function leftBehind(rows, hashes) {
  const byId = new Map(rows.map((row) => [row.Id, row]));
  return rows.filter(runsInAnothers).flatMap((row) => {
    const left = (/** @type {string} */ why) => [{ id: row.Id, service: labelsOf(row)[SERVICE_LABEL], why }];
    const joined = byId.get(joinedId(row));
    if (joined === undefined) return left("the container whose network namespace it joined is gone");
    const holder = labelsOf(joined)[SERVICE_LABEL];
    const name = `${holder}, whose network namespace it joined,`;
    if (!joined.State.Running) return left(`${name} has ended`);
    const [first, then] = [startedAt(joined), startedAt(row)];
    if (first === null || then === null || first === then) return left(`the engine does not say whether ${name} was started after it`);
    if (first > then) return left(`${name} was started after it`);
    if (hashes === null) return left(`compose does not say whether ${name} is what this run starts`);
    return !hashes.has(holder) || hashes.get(holder) === labelsOf(joined)[CONFIG_HASH_LABEL] ? [] : left(`${name} is not what this run starts, and is replaced`);
  });
}

/**
 * The containers of the file's services that do not run, with how each ended.
 * One that joined another's network namespace comes before that one, which
 * podman does not remove while another depends on it.
 *
 * Neither a container of a service the file does not name, which compose says
 * it leaves, nor one an operator made with `compose run` is among them.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string}>} services the file's
 * @returns {Array<{id: string, service: string, how: string, failed: boolean}>}
 */
export function endedRuns(rows, services) {
  const named = new Set(services.map(({ service }) => service));
  return rows
    .filter((row) => !row.State.Running && named.has(labelsOf(row)[SERVICE_LABEL]) && !isOneOff(row))
    .sort((a, b) => Number(joinedId(a) === null) - Number(joinedId(b) === null))
    .map((row) => {
      const { Status, ExitCode, OOMKilled, Error: error } = row.State;
      return {
        id: row.Id,
        service: labelsOf(row)[SERVICE_LABEL],
        how: [Status === "created" ? "it never started" : `exit ${ExitCode}`, OOMKilled ? "out of memory" : "", asciiText(error ?? "")].filter(Boolean).join(", "),
        failed: !ASKED_TO_END.includes(ExitCode),
      };
    });
}

/**
 * Leave compose nothing of the last run but what still serves: stop each
 * container left behind (leftBehind), and remove each that does not run
 * (endedRuns), with its anonymous volumes. What the engine knows of a
 * container goes with it, so `up` says how each ended, and prints the end of
 * the log of one that failed. Compose is asked only of a cluster in which one
 * container runs in the network namespace of another.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @param {Array<{service: string}>} services the file's
 * @param {{exec: Function, compose: (args: string[]) => Promise<{status: number, stdout: string}>, engine: string, project: string, log: (line: string) => void}} run
 * @returns {Promise<string[]>} why nothing may start: empty when it may
 */
export async function clearLastRun(rows, services, { exec, compose, engine, project, log }) {
  const left = leftBehind(rows, rows.some(runsInAnothers) ? await serviceHashes(compose) : null);
  for (const { id, service, why } of left) {
    log(`cloister cluster up: stopping ${service}: ${why} (ADR-0091 §3)`);
    const stopped = await exec(engine, ["stop", id]);
    if (stopped.status !== 0) return [`${service} could not be stopped${said(stopped)}`];
  }
  // What was just stopped has ended since the rows were read.
  const now = left.length === 0 ? { rows } : await projectContainers({ exec, engine, project });
  if ("refusal" in now) return [now.refusal];
  const ended = endedRuns(now.rows, services);
  if (ended.length > 0) log("cloister cluster up: removing each container that does not run, and what it wrote outside a declared state, for compose to make a new one (ADR-0078 §8):");
  for (const { id, service, how, failed } of ended) {
    log(`  ${service}: ${how}`);
    if (failed && !left.some((stopped) => stopped.id === id)) {
      const { stdout, stderr } = await exec(engine, ["logs", "--tail", String(LAST_LINES), id]);
      for (const line of `${stdout}${stderr}`.split("\n").filter(Boolean)) log(`    | ${asciiText(line)}`);
    }
    const removed = await exec(engine, ["rm", "--volumes", id]);
    if (removed.status !== 0) return [`${service}'s container could not be removed${said(removed)}`];
  }
  return [];
}
