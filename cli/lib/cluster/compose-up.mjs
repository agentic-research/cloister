// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/compose-up.mjs — `cloister cluster up` without --env: the
// compose run, with every image resolved when it starts (ADR-0083 §4).
//
// A run starts the cluster cluster.toml declares. The committed
// cluster.compose.yaml must be what `cloister cluster generate` would write
// now (`composeDrift`, ADR-0087), and is then started as it is, with one
// override file beside it. The override names each service's image by a content
// address and records that address on the container. Nothing else in the
// committed file changes, and the first file keeps the cluster root as the
// project directory, so relative paths and `.env` mean what they meant.
//
// Compose runs the bundles placed `compose` for env "compose" (ADR-0070 §2).
// `up` names each other one, and why compose does not run it, as `up --env`
// does, and refuses a cluster that has none for compose to run.
//
// The compose is Docker Compose, which podman and docker each run, and which CI
// starts a cluster with. Another may read the same file and leave out what it
// asks for, so `up` first asks the one it is given what it is
// (`composeProblem`, ADR-0009).
//
// Each image, in order:
//   1. One the compose file writes by digest (cluster.toml's own, or the
//      lock's pin) runs as written, pulled by that digest when it is missing.
//   2. One the engine holds runs by its image ID, under a tag made from the
//      ID, so a rebuild while compose starts cannot change what runs. ko
//      (`ko.local/…:<digest>`) and Tilt (`:tilt-<hash>`) tag local builds the
//      same way. The ID is a content address in docker's classic image store
//      and in its containerd one, where a local build also has a digest, so
//      one rule serves both.
//   3. One that names a registry and is not held is pulled, with the engine's
//      own credentials, and then runs as 2.
//   4. A bare name the engine does not hold is refused by name, and never
//      pulled. Docker would fetch Docker Hub's `library/<name>`, an image
//      anyone could publish.
// The emitter writes `pull_policy: never`, so compose itself pulls nothing.
//
// The record lives on the container, in labels, so `up` keeps no state file
// (the microVM `up` keeps none either):
//   - `cloister.image`: the image as the compose file names it;
//   - `cloister.image.digest`: the content address that ran;
//   - `cloister.image.by`: `pinned` (the compose file's digest) or `id` (the
//     engine's image ID);
//   - `cloister.gateway.digest`, on the gateway's: the digest of what it serves
//     (ADR-0090 §4).
// None changes between runs of the same image and the same gateway/, so the
// record makes compose recreate a container only where what it runs has changed.
// The next `up` reads them back, prints each digest that moved, and removes
// the tag the previous local build ran under.
//
// Before it starts compose, it clears what the last run left: a container that
// does not run is removed, and compose makes a new one (`clearLastRun`,
// ADR-0078 §8). So is one that runs in the network namespace of a container
// that is made anew (ADR-0091 §3), one of a service the file no longer names,
// and one on a network it no longer names, which goes too (ADR-0071). So is what
// another compose made of the file, which Docker Compose does not take for its
// own (ADR-0009). Compose has read the run's files by then: what it refuses,
// such as a secret it is not given, it refuses while the last run is as it was.
//
// A bundle given the operator's workspace runs as the workspace's owner, whom
// `up` gives compose by CLOISTER_WORKSPACE_USER where the operator has not
// (`workspaceRun`, ADR-0078 §3).
//
// `up` hears a request to stop from its first check until it has removed the
// run's files, and stops what it started (`composeUp`, ADR-0071).

import { spawn as nodeSpawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { StopRequested, listenForStop, runInGroup, stopHeard } from "../child-processes.mjs";
import { isSha256Digest, parseImageRef } from "../oci-artifact.mjs";
import { signalStatus } from "../stop-signals.mjs";
import { readYaml } from "../yaml-text.mjs";
import { SERVICE_LABEL, clearLastRun, jsonOf, labelsOf, projectContainers, removeNetworks, removeStrays, said, strayNetworks } from "./compose-containers.mjs";
import { ComposeMap, composeText, literalText, quoted, readCompose, withoutSecrets } from "./compose-file.mjs";
import { composeView } from "./compose-placement.mjs";
import { startsAsRoot, withoutRoot } from "./compose-privileges.mjs";
import { COMPOSE_ENV } from "./connections.mjs";
import { generatedCompose } from "./emit-compose.mjs";
import { clusterNameProblem } from "./names.mjs";
import { readResolvedCluster, rendersNow } from "./cluster-lock.mjs";
import { ociPins } from "../oci-artifact.mjs";
import { stateName } from "./state.mjs";
import { WORKSPACE_USER_VARIABLE } from "./workspace.mjs";
import { chosenUser, workspaceServices, workspaceUser } from "./workspace-user.mjs";

/** The labels a run records on each container. */
export const IMAGE_LABELS = Object.freeze({
  image: "cloister.image",
  digest: "cloister.image.digest",
  by: "cloister.image.by",
});
/**
 * And on the gateway's, the digest of what it serves (`servedDigest`). It reads
 * that as it starts, from a directory of the host's, whose files no compose
 * looks at. So an edit to a route alone would leave it running with what it had
 * read, but for this (ADR-0090 §4, amended 2027-01-01).
 */
export const SERVED_LABEL = "cloister.gateway.digest";

/**
 * The container engine whose image store compose starts from. `CONTAINER_CMD`
 * names it when set, as it does for `cloister artifacts pull`. Otherwise it is
 * the engine the compose command drives: `docker compose` → docker,
 * `docker-compose` → docker.
 */
export function engineFor(compose, env = {}) {
  if (env.CONTAINER_CMD) return env.CONTAINER_CMD;
  const name = basename(compose[0]);
  return name.endsWith("-compose") ? name.slice(0, -"-compose".length) : compose[0];
}

/** What Docker Compose says it is, before its version. */
const DOCKER_COMPOSE = "Docker Compose version ";

/**
 * Why `up` starts no cluster with the compose that `command` runs, by what it
 * answered when it was asked its version; null for Docker Compose.
 *
 * What another makes of a compose file is known once a cluster has run with it,
 * and CI runs one with Docker Compose alone. The others that were tried do not
 * start a bundle in its relay's network namespace (ADR-0091): nerdctl's refuses
 * the file, podman-compose 1.6.0 fails with the rest of the cluster running, and
 * its 1.0.6 ends as if it had started everything (ADR-0009).
 *
 * @param {string} command
 * @param {{status: number | null, stdout: string, stderr: string, error?: Error | null}} answered
 * @returns {string | null}
 */
export function composeProblem(command, answered) {
  if (answered.status !== 0) return `\`${command}\` does not say which compose it is${said(answered)}`;
  const lines = answered.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.some((line) => line.startsWith(DOCKER_COMPOSE))) return null;
  return `\`${command}\` says it is ${JSON.stringify(lines.join(", "))}, and a cluster is started with Docker Compose: ` +
    "another may leave out what cluster.compose.yaml asks for. Set COMPOSE_CMD to a command that runs Docker Compose, " +
    "or, for `podman compose`, PODMAN_COMPOSE_PROVIDER to its program (ADR-0009)";
}

/**
 * The tag a local build runs under: its image ID, so the tag names exactly one
 * set of bytes. `cloister:0.1.0` with ID `sha256:ab…` runs as
 * `cloister:sha256-ab…`.
 */
export function contentTag(ref, id) {
  const { registry, repository } = parseImageRef(ref);
  return `${registry ? `${registry}/` : ""}${repository}:${id.replace(":", "-")}`;
}

/** An image ID as a content address. Podman prints the hex alone. */
function imageId(raw) {
  const id = typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? `sha256:${raw}` : raw;
  return isSha256Digest(id) ? id : null;
}

/**
 * Run an engine command to its end, in a process group of its own, and
 * collect what it writes. It runs without blocking, so `up` hears a stop
 * while a pull takes minutes, and `stop` ends it (../child-processes.mjs). A
 * program that cannot be started, or that a signal ended, is a failed result.
 * With `stdout: "ignore"` what it answers is dropped, unread.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{stop?: AbortSignal, cwd?: string, env?: Record<string, string | undefined>, stdout?: "capture" | "ignore"}} [options]
 * @returns {Promise<{status: number | null, stdout: string, stderr: string, error: Error | null}>}
 * @throws the stop's reason when `stop` is aborted, once the command has ended
 */
export async function engineExec(bin, args, { stop, cwd, env, stdout = "capture" } = {}) {
  try {
    const r = await runInGroup(bin, args, { spawn: nodeSpawn, cwd, env, stdout, stderr: "capture", stop });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.signal ? new Error(`ended by ${r.signal}`) : null };
  } catch (error) {
    stop?.throwIfAborted();
    return { status: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * What the engine holds under `ref`: its image ID, and the user it starts its
 * program as, empty where it names none. Null, with the engine's words, when it
 * holds nothing by that name or cannot be asked.
 */
export async function inspectImage(exec, engine, ref) {
  const r = await exec(engine, ["image", "inspect", ref]);
  if (r.status !== 0) return { held: null, said: said(r) };
  let rows;
  try {
    rows = JSON.parse(r.stdout);
  } catch (error) {
    return { held: null, said: ` (its image inspect output is not JSON: ${error.message})` };
  }
  const row = Array.isArray(rows) ? rows[0] : null;
  const id = imageId(row?.Id ?? row?.ID);
  if (!id) return { held: null, said: ` (it reported no sha256 image ID for ${ref})` };
  return { held: { id, user: row.Config?.User ?? "" }, said: "" };
}

/**
 * What cluster.compose.yaml names, as compose reads it: the project, the
 * services, and the networks by the names the engine has them by, which
 * compose makes of the project's and the file's.
 *
 * The project is null for a file that names none, and for one whose name
 * compose would run another project for (`clusterNameProblem`), as a file
 * written before cluster.toml was held to that may have.
 *
 * @returns {{project: string | null, services: string[], networks: string[]}}
 */
export function composeNames(text) {
  const { name, services, networks } = readYaml(text) ?? {};
  const project = typeof name === "string" && clusterNameProblem(name) === null ? name : null;
  return {
    project,
    services: Object.keys(services ?? {}),
    networks: Object.keys(networks ?? {}).map((network) => `${project}_${network}`),
  };
}

/**
 * What each compose command about a cluster begins with: the cluster's
 * project, and its file. Compose takes a project's name from
 * COMPOSE_PROJECT_NAME, in its environment or in a `.env` file beside the
 * file, before the one the file gives. A cluster's project is its name, and
 * the containers cloister reads are that project's (ADR-0078 §7).
 *
 * @param {string | null} project the file's (composeNames)
 * @param {string} file
 */
export const composeArgs = (project, file) => [...(project === null ? [] : ["-p", project]), "-f", file];

/**
 * The services cluster.compose.yaml starts, with each one's image and the user
 * the file names for it, null where that is the image's, and its project name,
 * as compose reads them.
 *
 * Only those are read, and the file writes no variable in any: an image is
 * held to that (`literalText`), and a cluster's name holds no `$`
 * (`clusterNameProblem`). A variable the file requires holds a secret of the
 * gateway's host, in its environment (emit-compose.mjs), and compose, which
 * reads the environment it runs in and the `.env` file beside it, refuses to
 * start the service without it.
 *
 * @returns {{project: string|null, services: Array<{service: string, image: string, user: string | null}>}}
 */
export function composeServices(text) {
  const doc = readYaml(text) ?? {};
  const services = Object.entries(doc.services ?? {})
    .map(([service, spec]) => ({ service, image: typeof spec?.image === "string" ? literalText(spec.image) : "", user: spec?.user ?? null }))
    .filter(({ image }) => image !== "")
    .sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
  return { project: composeNames(text).project, services };
}

/** An image by its digest alone, for asking the engine about it: `name@sha256:…`. */
function byDigest(image) {
  const { registry, repository, digest } = parseImageRef(image);
  return `${registry ? `${registry}/` : ""}${repository}@${digest}`;
}

/**
 * Resolve every image a run is about to start (ADR-0083 §4).
 *
 * The emitter writes `pull_policy: never`, so compose starts only what the
 * engine already holds, and cloister fetches what it may:
 *   - an image written by digest is pulled by that digest when it is missing,
 *     since a digest names exactly one set of bytes;
 *   - an image that names a registry is pulled by its tag, with the engine's
 *     own credentials, and then runs by its image ID, as a held one does;
 *   - a bare name is never pulled.
 *
 * Every image is inspected before anything changes. A bare name the engine
 * does not hold is refused by name, and then nothing is pulled or tagged for
 * any service. Pulls come next, and last each local build is tagged by its ID.
 *
 * `asRoot` is each service its image starts as root, where the file names no
 * user for it (`withoutRoot`).
 *
 * @returns {{resolved: Array<{service, image, run, digest, by}>, failures: string[], asRoot: string[]}}
 */
export async function resolveRunImages(services, { exec, engine }) {
  const failures = [];
  const plan = [];
  for (const { service, image, user } of services) {
    const ref = parseImageRef(image);
    const asked = ref.digest ? byDigest(image) : image;
    const { held, said: why } = await inspectImage(exec, engine, asked);
    if (held || ref.digest || ref.registry) {
      plan.push({ service, image, user, ref, asked, held });
      continue;
    }
    const hub = ref.repository.includes("/") ? ref.repository : `library/${ref.repository}`;
    failures.push(
      `image ${image} (service ${service}) is not on this machine${why}. It is a bare name, so cloister ` +
      `does not pull it: ${engine} would fetch Docker Hub's ${hub}, an image anyone could publish. ` +
      `Build it here, or name the registry it comes from (ADR-0083 §4)`,
    );
  }
  if (failures.length > 0) return { resolved: [], failures, asRoot: [] };

  const pulled = new Map();
  for (const step of plan) {
    if (step.held) continue;
    if (!pulled.has(step.asked)) {
      const pull = await exec(engine, ["pull", "--quiet", step.asked]);
      pulled.set(step.asked, pull.status === 0 ? await inspectImage(exec, engine, step.asked) : { held: null, said: said(pull) });
    }
    const after = pulled.get(step.asked);
    if (after.held) step.held = after.held;
    else failures.push(`image ${step.image} (service ${step.service}) could not be pulled as ${step.asked}${after.said}`);
  }
  if (failures.length > 0) return { resolved: [], failures, asRoot: [] };

  const resolved = [];
  for (const { service, image, ref, held } of plan) {
    if (ref.digest) {
      resolved.push({ service, image, run: image, digest: ref.digest, by: "pinned" });
      continue;
    }
    const tag = contentTag(image, held.id);
    const r = await exec(engine, ["tag", held.id, tag]);
    if (r.status !== 0) {
      failures.push(`image ${image} (service ${service}) could not be tagged ${tag}${said(r)}`);
      continue;
    }
    resolved.push({ service, image, run: tag, digest: held.id, by: "id" });
  }
  if (failures.length > 0) return { resolved: [], failures, asRoot: [] };
  return { resolved, failures, asRoot: plan.filter(({ user, held }) => user === null && startsAsRoot(held.user)).map(({ service }) => service) };
}

/**
 * What the previous run recorded on each service's container, from its
 * labels.
 *
 * @param {object[]} rows the project's containers (projectContainers)
 * @returns {Map<string, {image: string, digest: string, by: string, served: string}>}
 */
export function previousRecords(rows) {
  const records = new Map();
  for (const row of rows) {
    const labels = labelsOf(row);
    const service = labels[SERVICE_LABEL];
    const digest = labels[IMAGE_LABELS.digest];
    if (typeof service === "string" && isSha256Digest(digest)) {
      records.set(service, { image: labels[IMAGE_LABELS.image] ?? "", digest, by: labels[IMAGE_LABELS.by] ?? "", served: labels[SERVED_LABEL] ?? "" });
    }
  }
  return records;
}

/**
 * The override that names each image by its content address and records it, and
 * what the gateway's container serves (`gatewayDrift`). Compose makes a container
 * anew when a label of its service has changed.
 */
export function runOverride(resolved, served = null) {
  const services = new ComposeMap();
  for (const r of resolved) {
    const serves = served?.bundle === r.service ? [`${SERVED_LABEL}=${served.digest}`] : [];
    services.set(r.service, new ComposeMap()
      .set("image", r.run)
      .set("labels", [`${IMAGE_LABELS.image}=${r.image}`, `${IMAGE_LABELS.digest}=${r.digest}`, `${IMAGE_LABELS.by}=${r.by}`, ...serves].map(quoted)));
  }
  return composeText([
    "Written by `cloister cluster up` for one run, and removed when it ends (ADR-0083 §4).",
    "Each image is named by the content address that runs, and recorded on its container.",
  ], new ComposeMap().set("services", services));
}

const short = (digest) => digest.slice(0, "sha256:".length + 12);
const HOW = Object.freeze({ pinned: "pinned", id: "image ID" });

/** One line per service: what it runs, how that was resolved, and what moved. */
export function describeRun(resolved, previous) {
  return resolved.map((r) => {
    const before = previous.get(r.service);
    const moved = before && before.digest !== r.digest ? `, moved from ${short(before.digest)}` : "";
    return `  ${r.service}: ${r.image} runs as ${short(r.digest)} (${HOW[r.by]}${moved})`;
  });
}

/**
 * The tags local builds ran under in the last run that no service runs under
 * now. Each is removed once no container of the cluster uses it; the image
 * goes with it when nothing else names it, as `docker image prune` would.
 */
export function staleTags(resolved, previous) {
  const current = new Set(resolved.map((r) => r.run));
  const ranUnder = [...previous.values()].filter(({ image, by }) => by === "id" && image !== "").map(({ image, digest }) => contentTag(image, digest));
  return [...new Set(ranUnder)].filter((tag) => !current.has(tag)).sort();
}

/**
 * What cluster.toml says of the compose file `up` is about to start.
 *
 * `stale` is why the file is not the cluster its directory declares, or null.
 * `up` starts what cluster.toml declares, and the committed
 * cluster.compose.yaml is that only while it is what `cloister cluster
 * generate` would write now: from cluster.toml, the pins of the
 * cluster.lock.toml beside it, and this machine's CLOISTER_DO_BIND, through
 * `generatedCompose`, the function generate writes it with. A file written
 * before an edit to either, or edited by hand, is refused by name before
 * anything starts (ADR-0087). `up` does not regenerate it: generate also
 * rewrites cluster.toml in canonical form, and starting a cluster is no
 * reason to rewrite the operator's file. Only the compose file is compared,
 * since it is what a run reads. When a bundle declares state, the refusal
 * says whether this machine sets CLOISTER_DO_BIND, since the render keeps the
 * state under it when it does and in a named volume when it does not.
 *
 * `skipped` is each bundle that has a container and that compose does not run,
 * with the reason the file's header gives (`composeView`).
 *
 * @param {{root: string, file: string, env?: Record<string, string | undefined>}} run
 * @returns {Promise<{stale: string | null, skipped: Array<{name: string, reason: string}>}>}
 */
export async function composeDrift({ root, file, env = process.env }) {
  let cluster;
  let lock;
  let rendered;
  try {
    ({ cluster, lock } = await readResolvedCluster(root));
    rendered = generatedCompose(cluster, ociPins(lock ?? {}), { env, warn: () => {} });
  } catch (error) {
    return { stale: error.message, skipped: [] };
  }
  const { skipped } = composeView(cluster);
  if (readFileSync(file, "utf8") === rendered) return { stale: null, skipped };
  const stateful = (cluster.bundles ?? []).some((bundle) => stateName(bundle) !== "");
  const machine = !stateful ? "" : env.CLOISTER_DO_BIND
    ? ", with this machine's CLOISTER_DO_BIND"
    : ", with CLOISTER_DO_BIND unset on this machine";
  const stale = `cluster.compose.yaml is not what ${rendersNow(lock)}${machine}. ` +
    `\`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`;
  return { stale, skipped };
}

/**
 * What `--locked` refuses before anything starts (ADR-0083 §5), one sentence
 * each: a service whose image carries no digest. A locked run starts only a
 * digest cluster.toml writes or cluster.lock.toml pins. The compose file is
 * what they render (`composeDrift`, which every run passes first), so a digest
 * it names is one of theirs, and an image with none is one nothing pins.
 * It asks no registry what a tag names today. A locked run must not depend on
 * that, and whether a pinned tag has moved is `cluster resolve`'s question.
 *
 * @param {Array<{service: string, image: string}>} services
 * @returns {string[]}
 */
export function lockedProblems(services) {
  return services
    .filter(({ image }) => !parseImageRef(image).digest)
    .map(({ service, image }) =>
      `image ${image} (service ${service}) is not pinned by digest. --locked starts only a digest ` +
      `cluster.toml writes or cluster.lock.toml pins: \`cloister cluster resolve\` pins one that names a ` +
      `registry, and a local build has no pin (ADR-0083 §5)`);
}

/**
 * What a compose command that needs no secret is given for each variable the
 * compose file requires (`withoutSecrets`): `version`, the `config` whose
 * answer `up` reads values from, `stop` and `kill`.
 */
export const NO_SECRET = "given by cloister cluster up in the secret's place";

/**
 * Who the bundles given the workspace are to run as, or why nothing starts
 * (workspace-user.mjs); null when the file gives no bundle one.
 *
 * Compose is asked where the workspace is and whether the operator has chosen,
 * since it reads both from a `.env` file beside the compose file too. Then the
 * engine is asked what its containers' users are to this machine.
 *
 * @param {string} text  the compose file
 * @param {{root: string, config: () => any, info: () => any}} asked  what each command answers, as `engineExec` gives it
 * @returns {Promise<{ user?: string, says: string } | { refusal: string } | null>}
 */
async function workspaceRun(text, { root, config, info }) {
  if (workspaceServices(readYaml(text)?.services).length === 0) return null;
  const read = await config();
  if (read.status !== 0) return { refusal: `compose does not read the compose file${said(read)}` };
  let services;
  try {
    services = workspaceServices(readCompose(read.stdout).services).map((given) => ({ ...given, source: resolve(root, given.source) }));
  } catch (error) {
    return { refusal: `what compose reads in the compose file is not one: ${error.message}` };
  }
  if (services.length === 0) return { refusal: "compose reads no bundle given the workspace in the compose file, which gives one" };
  if (services[0].user !== "") return { says: chosenUser(services) };
  const about = await info();
  if (about.status !== 0) return { refusal: `the engine does not say what its containers' users are to this machine${said(about)}` };
  return workspaceUser({ services, info: jsonOf(about.stdout), kernel: release(), uid: process.getuid(), stat: statSync });
}

/**
 * `cloister cluster up` without --env: check, resolve, record and start, and
 * stop what was started when a stop is asked for (ADR-0071 §1).
 *
 * A stop is asked for by a stop signal (STOP_SIGNALS) or by a standard stream
 * that can no longer be written (`listenForStop`). `up` hears both from its
 * first check until it has removed the run's files:
 *   - before compose starts, the engine command that is running is stopped,
 *     nothing starts, and `up` ends with the stop's status;
 *   - while a foreground compose runs, SIGINT is the terminal's Ctrl-C, which
 *     compose hears too and stops the cluster on. Any other request can have
 *     reached `up` alone, so `up` runs `compose stop` itself, at once. It never
 *     signals compose, which takes a second signal as a request to kill. Once
 *     compose has ended after a stop, or a signal has ended it, `up` runs
 *     `compose stop` if it has not, so nothing is left running;
 *   - `up -d` leaves what it starts running, as compose does, so a stop waits
 *     for compose to end.
 * A repeated signal escalates (ADR-0071 §4), and each says what `up` waits
 * for. In the foreground the second runs `compose stop` if it has not, the
 * third runs `compose kill`, and the fourth stops the wait; with `-d` the
 * third stops it. A wait that stops ends what `up` runs itself, and leaves
 * compose and what it runs, and `up` ends with status 1, saying what may
 * still run.
 *
 * Compose stays in the terminal's process group, so its Ctrl-C, its keys and
 * its colours are its own. What `up` runs itself (the engine's commands,
 * `compose stop` and `compose kill`) runs in a group of its own with no
 * terminal (../child-processes.mjs), and its output is passed on while `up`
 * can write it.
 *
 * @param {{root: string, file: string, compose: string[], detach: boolean, locked?: boolean, served?: {bundle: string, digest: string} | null}} run
 *   `served` is what the gateway is to serve (`gatewayDrift`)
 * @param {{log?: (line: string) => void, errLog?: (line: string) => void,
 *          exec?: (bin: string, args: string[], options?: {stop?: AbortSignal, cwd?: string, env?: Record<string, string | undefined>, stdout?: "capture" | "ignore"}) => any,
 *          spawn?: Function, env?: Record<string, string | undefined>, tmpdir?: string,
 *          signals?: {on: Function, off: Function},
 *          stdout?: {on: Function, off: Function, write: (text: string) => unknown},
 *          stderr?: {on: Function, off: Function, write: (text: string) => unknown}}} [deps]
 * @returns {Promise<number>} 1 when the compose file is not what cluster.toml
 *   renders, no bundle is placed for compose to run, a locked image has no
 *   digest, the compose is not Docker Compose, an image cannot be resolved, no
 *   user can be chosen for a bundle given the workspace, compose does not read
 *   the run's files, what the last run left cannot be cleared, or the cluster
 *   could not be stopped, was killed, or was no longer waited for;
 *   after a stop, the stop's status (128 plus the signal's number, 141 for
 *   output nobody reads, 1 for an error stream that cannot be written);
 *   otherwise compose's status, or 128 plus the number of the signal that
 *   ended it
 */
export async function composeUp({ root, file, compose, detach, locked = false, served = null }, deps = {}) {
  const env = deps.env ?? process.env;
  const spawnImpl = deps.spawn ?? nodeSpawn;
  const out = deps.stdout ?? process.stdout;
  const err = deps.stderr ?? process.stderr;
  const engine = engineFor(compose, env);
  // What can no longer be written is not written to.
  const broken = { out: false, err: false };
  const outFailed = () => { broken.out = true; };
  const errFailed = () => { broken.err = true; };
  out.on("error", outFailed);
  err.on("error", errFailed);
  const log = (/** @type {string} */ line) => { if (!broken.out) (deps.log ?? console.log)(line); };
  const errLog = (/** @type {string} */ line) => { if (!broken.err) (deps.errLog ?? console.error)(line); };

  /** How far the run has got, which decides what a stop does. */
  let phase = /** @type {"check" | "compose" | "cleanup"} */ ("check");
  /** @type {StopRequested | null} */
  let first = null;
  // Ends the engine command that runs: on the first stop before compose
  // starts, and on a third signal while the run's files are removed.
  let engineStop = new AbortController();
  /** @type {{pid?: number, unref?: () => void} | null} */
  let child = null;
  let composeEnded = false;
  /** @type {Promise<boolean> | null} */
  let stopping = null;
  let stopDone = false;
  /** @type {Promise<boolean> | null} */
  let killing = null;
  let killDone = false;
  // Nothing `up` runs itself outlives it: the kill ends its `compose stop`,
  // and the end of the wait ends its `compose kill`.
  const ownStop = new AbortController();
  const ownKill = new AbortController();
  let abandoned = false;
  /** Resolved when `up` no longer waits for compose. */
  let giveUp = () => {};
  /** @type {Promise<null>} */
  const givenUp = new Promise((resolve) => { giveUp = () => resolve(null); });
  /** @type {{env: Record<string, string | undefined>, required: string[]}} */
  let quiet = { env, required: [] };
  /** The directory of the run's files, once it has any. */
  let runDir = /** @type {string | null} */ (null);
  /** What each compose command of the run begins with, once the cluster's file has been read. */
  let ofCluster = composeArgs(null, file);

  const shown = (/** @type {string} */ verb) => [...compose, ...ofCluster, verb].join(" ");
  const composeShown = () => `compose (pid ${child?.pid ?? "unknown"})`;
  const waitingFor = () => [
    composeEnded ? null : composeShown(),
    stopping && !stopDone ? shown("stop") : null,
    killing && !killDone ? shown("kill") : null,
  ].filter(Boolean).join(" and ") || "nothing";
  const mayRun = () => `the cluster may still be running: \`${shown("ps")}\` shows what runs`;
  const removing = "removing the tags an earlier run used. A third signal stops that";
  /** What ending each of `up`'s own commands early means. */
  const endedAs = { stop: "as the cluster is killed", kill: "as up no longer waits for it" };

  /**
   * Run `compose <verb>`, which starts nothing, and say whether it did what
   * it was asked. `stop` ends it, with the processes it started.
   *
   * @param {"stop" | "kill"} verb
   * @param {AbortSignal} stop
   */
  const composeRun = async (verb, stop) => {
    try {
      const r = await runInGroup(compose[0], [...compose.slice(1), ...ofCluster, verb], {
        spawn: spawnImpl,
        cwd: root,
        env: quiet.env,
        stdout: (text) => { if (!broken.out) out.write(text); },
        stderr: (text) => { if (!broken.err) err.write(text); },
        stop,
      });
      if (r.status === 0) return true;
      errLog(`cloister cluster up: ${shown(verb)} ${r.signal ? `was ended by ${r.signal}` : `exited ${r.status}`}`);
    } catch (error) {
      errLog(stop.aborted
        ? `cloister cluster up: ended ${shown(verb)}, ${endedAs[verb]}`
        : `cloister cluster up: ${shown(verb)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  };
  /** @param {string} why */
  const stopCluster = (why) => {
    if (stopping) return;
    errLog(`cloister cluster up: ${why}: stopping the cluster: ${shown("stop")}`);
    if (quiet.required.length > 0) {
      errLog(`  (compose is given no secret to stop it: ${quiet.required.join(", ")} set to ${JSON.stringify(NO_SECRET)})`);
    }
    stopping = composeRun("stop", ownStop.signal).then((done) => { stopDone = true; return done; });
  };
  /**
   * Stop waiting for compose, which keeps running, as does what it runs.
   *
   * @param {string | null} line  what `up` says of it
   * @param {StopRequested} reason
   */
  const abandon = (line, reason) => {
    if (abandoned) return;
    abandoned = true;
    if (line) errLog(line);
    ownStop.abort(reason);
    ownKill.abort(reason);
    // A process the command's loop still holds keeps the command running.
    child?.unref?.();
    giveUp();
  };
  /** @param {string} signal */
  const killCluster = (signal) => {
    errLog(`cloister cluster up: ${signal} again: killing the cluster: ${shown("kill")}. A fourth signal stops the wait`);
    const reason = new StopRequested(signal);
    // What `compose stop` waits for is killed now.
    ownStop.abort(reason);
    killing = composeRun("kill", ownKill.signal).then((done) => { killDone = true; return done; });
    // A kill that failed leaves nothing more `up` can do.
    void killing.then((killed) => { if (!killed) abandon(null, reason); });
  };

  const listening = listenForStop({
    signals: deps.signals ?? process,
    streams: [out, err],
    onStop: (stop) => {
      first = stop;
      const why = stopHeard(stop);
      if (phase === "check") {
        errLog(`cloister cluster up: ${why}: stopping; nothing was started`);
        engineStop.abort(stop);
      } else if (phase === "compose" && detach) {
        errLog(`cloister cluster up: ${why}: waiting for ${composeShown()} to end. What \`up -d\` has started keeps running, as compose leaves it`);
      } else if (phase === "compose" && stop.signal === "SIGINT") {
        errLog(`cloister cluster up: SIGINT: compose stops the cluster on Ctrl-C; waiting for ${composeShown()}`);
      } else if (phase === "compose") {
        stopCluster(why);
      } else {
        // Compose has ended, and its status is the run's: what is left is
        // removing what an earlier run used.
        errLog(`cloister cluster up: ${why}: compose has ended; ${removing}`);
      }
    },
    onSignalAgain: (signal, count) => {
      const again = count === 1 ? signal : `${signal} again`;
      if (phase === "compose" && !abandoned) {
        if (detach && count >= 3) {
          abandon(`cloister cluster up: ${again}: no longer waiting for ${composeShown()}; what it starts keeps running`, new StopRequested(signal));
        } else if (detach) {
          errLog(`cloister cluster up: ${again}: waiting for ${composeShown()}. A third signal stops the wait`);
        } else if (killing) {
          abandon(`cloister cluster up: ${again}: no longer waiting for ${waitingFor()}`, new StopRequested(signal));
        } else if (count >= 3) {
          killCluster(signal);
        } else {
          stopCluster(again);
          errLog(`cloister cluster up: ${again}: waiting for ${waitingFor()}. A third signal kills the cluster (${shown("kill")})`);
        }
      } else if (phase === "cleanup" && count >= 3) {
        engineStop.abort(new StopRequested(signal));
      } else if (phase === "cleanup") {
        errLog(`cloister cluster up: ${again}: ${removing}`);
      } else {
        errLog(`cloister cluster up: ${again}: still stopping`);
      }
    },
  });

  try {
    const declared = await composeDrift({ root, file, env });
    if (declared.stale !== null) {
      errLog(`cloister cluster up: ${declared.stale}`);
      errLog("cloister cluster up: nothing was started");
      return 1;
    }
    for (const { name, reason } of declared.skipped) log(`cloister cluster up: skipping "${name}": ${reason}`);
    const text = readFileSync(file, "utf8");
    const { project, services } = composeServices(text);
    if (services.length === 0) {
      errLog(
        `cloister cluster up: no bundle is placed "compose" for env "${COMPOSE_ENV}", so compose has nothing to run. ` +
          "`cloister cluster up --env <name>` starts the bundles placed \"microvm\" for that environment (ADR-0070 §2)",
      );
      errLog("cloister cluster up: nothing was started");
      return 1;
    }
    const named = composeNames(text);
    ofCluster = composeArgs(project, file);
    if (locked) {
      const problems = lockedProblems(services);
      if (problems.length > 0) {
        for (const problem of problems) errLog(`cloister cluster up: ${problem}`);
        errLog("cloister cluster up: nothing was started");
        return 1;
      }
    }
    // How the cluster is stopped is known before anything starts.
    try {
      quiet = withoutSecrets(text, env, NO_SECRET);
    } catch (error) {
      errLog(`cloister cluster up: ${error instanceof Error ? error.message : String(error)}`);
      errLog("cloister cluster up: nothing was started");
      return 1;
    }

    const exec = deps.exec ?? engineExec;
    const query = (/** @type {string} */ bin, /** @type {string[]} */ args, more = {}) => exec(bin, args, { stop: engineStop.signal, ...more });
    let previous, resolved, failures, asRoot, workspace, override;
    /** The user of the bundles given the workspace, for compose to read. */
    let as = {};
    const asked = { exec: query, engine, project, command: /** @type {const} */ ("up"), log };
    try {
      const problem = composeProblem(compose.join(" "), await query(compose[0], [...compose.slice(1), "version"], { cwd: root, env: quiet.env }));
      failures = problem === null ? [] : [problem];
      if (failures.length === 0) {
        workspace = await workspaceRun(text, {
          root,
          // It is given no secret, since its answer holds each value it reads.
          config: () => query(compose[0], [...compose.slice(1), ...ofCluster, "config"], { cwd: root, env: quiet.env }),
          info: () => query(engine, ["info", "--format", "{{json .}}"]),
        });
        if (workspace !== null && "refusal" in workspace) failures = [workspace.refusal];
      }
      if (failures.length === 0) {
        ({ resolved, failures, asRoot } = await resolveRunImages(services, { exec: query, engine }));
      }
      if (failures.length === 0) {
        runDir = mkdtempSync(join(deps.tmpdir ?? tmpdir(), "cloister-up-"));
        override = join(runDir, "images.compose.yaml");
        writeFileSync(override, runOverride(resolved, served), { mode: 0o600 });
        as = workspace?.user === undefined ? {} : { [WORKSPACE_USER_VARIABLE]: workspace.user };
        const given = { ...env, ...as };
        /** Ask compose of the files it is started with, in the environment it is started in. */
        const ofFiles = (/** @type {string[]} */ args, more = {}) => query(compose[0], [...compose.slice(1), ...ofCluster, "-f", override, ...args], { cwd: root, env: given, ...more });
        // Given the run's environment, secrets included, it answers with each
        // value it reads, so its answer is dropped: it reads the files, or says
        // why it does not.
        const read = await ofFiles(["config"], { stdout: "ignore" });
        const last = read.status === 0 ? await projectContainers(asked) : { refusal: `compose does not read the compose file${said(read)}` };
        if ("refusal" in last) {
          failures = [last.refusal];
        } else {
          previous = previousRecords(last.rows);
          let rows;
          ({ rows, failures } = await removeStrays(last.rows, named.services, asked));
          if (failures.length === 0) {
            const going = await strayNetworks(rows, named.networks, asked);
            // It asks for the hash of each service, which is of every value
            // compose reads, and holds none.
            failures = await clearLastRun(rows, services, going.map(({ network }) => network), { ...asked, compose: ofFiles });
            if (failures.length === 0) await removeNetworks(going, asked);
          }
        }
      }
    } catch (error) {
      if (first) return first.exitCode;
      throw error;
    }
    if (first) return first.exitCode;
    if (failures.length > 0) {
      for (const failure of failures) errLog(`cloister cluster up: ${failure}`);
      errLog("cloister cluster up: nothing was started");
      return 1;
    }

    let status;
    try {
      const upArgs = [...ofCluster, "-f", override, "up", ...(detach ? ["-d"] : [])];
      log("cloister cluster up: images, resolved now (ADR-0083 §4):");
      for (const line of describeRun(resolved, previous)) log(line);
      const ran = served === null ? undefined : previous.get(served.bundle);
      if (ran !== undefined && ran.served !== served.digest) {
        log(`cloister cluster up: ${served.bundle} is made anew: it reads gateway/ as it starts, and ${ran.served === "" ? "nothing says what it read" : "that has changed since"} (ADR-0090 §4)`);
      }
      if (asRoot.length > 0) log(`cloister cluster up: ${withoutRoot(asRoot)}`);
      if (workspace) log(`cloister cluster up: ${workspace.says} (ADR-0078 §3)`);
      log(`cloister cluster up: ${[...Object.entries(as).map(([name, value]) => `${name}=${value}`), ...compose, ...upArgs].join(" ")}`);

      // Started, and the phase moved on, with no wait between: a stop is
      // heard on either side of the start, never in between.
      /** @type {Promise<{status: number | null, signal: string | null, error: Error | null}>} */
      const ended = new Promise((done) => {
        const end = (/** @type {{status: number | null, signal: string | null, error: Error | null}} */ how) => {
          composeEnded = true;
          done(how);
        };
        try {
          child = spawnImpl(compose[0], [...compose.slice(1), ...upArgs], { cwd: root, stdio: "inherit", env: { ...env, ...as } });
        } catch (error) {
          end({ status: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) });
          return;
        }
        phase = "compose";
        const started = /** @type {{on: Function}} */ (child);
        started.on("error", (/** @type {Error} */ error) => end({ status: null, signal: null, error }));
        started.on("close", (/** @type {number | null} */ code, /** @type {string | null} */ signal) => end({ status: code, signal: signal ?? null, error: null }));
      });

      const outcome = await Promise.race([ended, givenUp]);
      // A foreground compose that ended after a stop, or that a signal ended,
      // may have left the cluster running: `compose stop` stops what it left.
      if (outcome && !detach && !outcome.error && (first || outcome.signal) && !killing) {
        stopCluster(first ? "compose has ended" : `compose was ended by ${outcome.signal}`);
      }
      // Each ends, once `up` stops waiting, by its group.
      const stopped = stopping ? await Promise.race([stopping, givenUp]) : true;
      const killed = killing ? await killing : null;
      if (stopping) await stopping;
      if (killed) {
        errLog(`cloister cluster up: killed the cluster${composeEnded ? "" : `; ${composeShown()} has not ended`}`);
        status = 1;
      } else if (abandoned) {
        // `up -d` said what keeps running when it stopped waiting.
        if (!detach) errLog(`cloister cluster up: ${mayRun()}`);
        status = 1;
      } else if (stopped === false) {
        errLog(`cloister cluster up: ${mayRun()}`);
        status = 1;
      } else if (first) {
        status = first.exitCode;
      } else if (outcome?.error) {
        errLog(`cloister cluster up: ${outcome.error.message}`);
        status = 1;
      } else if (outcome?.signal) {
        status = signalStatus(outcome.signal);
      } else {
        status = outcome?.status ?? 1;
      }
    } finally {
      phase = "cleanup";
      engineStop = new AbortController();
    }

    const stale = staleTags(resolved, previous);
    for (const [i, tag] of stale.entries()) {
      let r;
      try {
        r = await query(engine, ["image", "rm", tag]);
      } catch (error) {
        // A third signal stops the removal, and the tags left are named.
        if (!engineStop.signal.aborted) throw error;
        errLog(`cloister cluster up: kept ${stale.slice(i).join(", ")}, which an earlier build ran under`);
        break;
      }
      if (r.status === 0) log(`cloister cluster up: removed ${tag}, which an earlier build ran under`);
      else log(`cloister cluster up: kept ${tag}${said(r)}`);
    }
    return status;
  } finally {
    if (runDir !== null) rmSync(runDir, { recursive: true, force: true });
    listening.release();
    out.off("error", outFailed);
    err.off("error", errFailed);
  }
}
