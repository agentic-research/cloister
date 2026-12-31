#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/compose-up-images.mjs — ADR-0083 §4 against a real engine. The unit
// tests (cli/test/cluster/compose-up.test.mjs) drive a fake one. This runs
// `cloister cluster up` through the engine it is given, docker or podman, and
// checks what the containers actually run:
//
//   1. a local build runs by the image ID the engine holds when `up` starts
//      it, and its container records that ID beside the labels the committed
//      compose file gives it. `up` names each service its image starts as
//      root, which keeps none of root's rights here (ADR-0078 §11);
//   2. an image written `name:tag@sha256:…`, the form §1 writes a pin in,
//      runs by its digest;
//   3. a rebuild under the same tag is what the next `up` runs. `up` prints
//      the move, and removes the tag the old build ran under;
//   4. an `up` with nothing rebuilt leaves every container as it was;
//   5. a bare name the engine does not hold is refused by name, nothing new
//      starts, and the running containers are left alone;
//   6. `--locked` refuses a local build by name, since nothing pins it, and
//      starts a cluster whose every image is pinned by digest (ADR-0083 §5);
//   7. a cluster.toml edited since `cloister cluster generate` wrote the
//      compose file is refused by name, nothing new starts, and the running
//      containers are left alone (ADR-0087);
//   8. the gateway's host reads a secret from compose's environment (ADR-0074
//      §4, amended 2026-12-09): the file names the variable and holds no
//      value, `up` without it is refused by compose and starts nothing, the
//      container is given the value from the shell or from the .env file
//      beside the compose file, and `down` takes the cluster down without it.
//      A later `up` without it leaves the container as it was, though
//      cluster.toml no longer declares its bundle;
//   9. two clusters on one engine whose bundles share a name both run, each in
//      its own project (ADR-0078 §7): a second cluster, whose one bundle is
//      named app as the first's is, starts beside the first, and its `down`
//      takes down its own and leaves the first's app as it was;
//  10. a foreground `up` stops the cluster it started on every request to stop
//      (ADR-0071, amended 2026-12-22): SIGTERM, SIGHUP or SIGQUIT sent to `up`
//      alone, and Ctrl-C or SIGTERM sent to its whole process group, as a
//      terminal or a service manager sends them. Each ends `up` by the
//      signal (SIGQUIT, whose default action writes a core, with 131), no
//      container of the cluster runs, and `up` has removed the files of its
//      run;
//  11. a relay, which runs the gateway's image, is replaced once that image has
//      been rebuilt, and with it the bundle in its network namespace
//      (ADR-0091 §3): the two run and share the new relay's, though podman
//      removes no container whose network namespace another has joined. An `up`
//      with nothing rebuilt leaves both as they were;
//  12. what cluster.toml no longer declares goes (ADR-0071). Once a connection
//      has been taken out, `up` removes the network of its two ends before it
//      starts compose, a relay's among them, and leaves the other bundles as
//      they were. Once a bundle has been given another name, `up` removes the
//      container it ran in, and then starts the new one at the same port of
//      the host's. It removes a relay its bundle no longer needs, so that the
//      bundle's name is one address, and the networks they were on. It keeps
//      the state, and leaves an operator's own container of the cluster's
//      project, and its network, as they were. So does `down --destroy`, after
//      a `generate` that no `up` followed, though it removes the state of the
//      bundles that are declared: the operator's container has ended by then,
//      and starts again;
//  13. a cluster may be named what the engine's compose runs a project under,
//      and nothing else (ADR-0078 §7). Compose is given each of some names on
//      its command line, where it refuses one it does not take, and in a file,
//      where it changes that one. Either way it runs a project of that very
//      name just where cluster.toml may give it;
//  14. a cluster that another compose than Docker Compose started (ADR-0009) is
//      taken down by `down`, and replaced by `up`, which keeps its state. The
//      check makes by hand what podman-compose makes of the file: containers
//      with the labels Docker Compose writes of the project and the service,
//      and not its hash of the service, on networks with the project's alone.
//
// Each `cloister cluster` command runs with COMPOSE_PROJECT_NAME set to a name
// no cluster here has. Compose reads it before the name a file gives, and a
// cluster's project is its name all the same (ADR-0078 §7): every scenario
// finds its containers by that.
//
// Needs the engine, and the compose it runs. Run from the repository root:
// `task smoke:compose-up-images`, or `task smoke:compose-up-images -- podman`.
// KEEP_CLUSTER=1 leaves the containers up.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { clusterNameProblem } from "../cli/lib/cluster/names.mjs";
import { engineAsked } from "./container-engine.mjs";
import { pythonImage } from "./python-image.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/cloister.mjs");
const RUNTIME = engineAsked();
const ENGINE = RUNTIME.bin;
// By its digest; the tag PINNED adds is §1's readable half.
const BASE = await pythonImage();
const PINNED = BASE.replace("@", ":3@");
// Sleeps until stopped, and stops at once on SIGTERM, so a recreate takes no grace period.
const SLEEP = "import signal, sys, time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); time.sleep(10**9)";
// Answers HTTP at the host and port it is given, and stops as SLEEP does.
const SERVE = "import http.server, signal, sys; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); http.server.HTTPServer((sys.argv[1], int(sys.argv[2])), http.server.SimpleHTTPRequestHandler).serve_forever()";
const LOCAL = "cloister-up-e2e:dev";
const ABSENT = "cloister-up-e2e-absent:dev";
const PROJECT = "up-images";

const say = (line) => console.log(`compose-up-images: ${line}`);
let failed = false;
let last = null;
const fail = (line) => { console.error(`compose-up-images: FAIL: ${line}`); failed = true; };
// On a failure, show what the last `cloister cluster` run said.
const check = (ok, line) => {
  if (ok) return say(`ok    ${line}`);
  fail(line);
  if (last) console.error(`  last \`cloister cluster\` run (exit ${last.status}):\n${`${last.stdout}${last.stderr}`.replace(/^/gm, "    | ")}`);
};

const work = mkdtempSync(join(tmpdir(), "cloister-up-images-"));
const env = { ...process.env, COMPOSE_CMD: [RUNTIME.bin, ...RUNTIME.args].join(" "), COMPOSE_PROJECT_NAME: "up-another" };
/** Runs `cloister cluster` on the cluster in `dir`. */
const on = (dir) => (...args) => (last = spawnSync(process.execPath, [CLI, "cluster", ...args, "--dir", dir], { encoding: "utf8", env }));
const cluster = on(work);
// Scenario 8's cluster, in a directory and project of its own, so its `down` is its own.
const secrets = mkdtempSync(join(tmpdir(), "cloister-up-secrets-"));
const SECRETS_PROJECT = "up-secrets";
const SECRET_VARIABLE = "UP_SECRETS_RECEIPT_KEY";
const { [SECRET_VARIABLE]: _unset, ...withoutSecret } = env;
// The cluster of scenarios 9, 10 and 14, likewise.
const stops = mkdtempSync(join(tmpdir(), "cloister-up-stops-"));
const STOPS_PROJECT = "up-stops";
const inStops = on(stops);
// And those of scenarios 11 and 12.
const relays = mkdtempSync(join(tmpdir(), "cloister-up-relays-"));
const RELAYS_PROJECT = "up-relays";
const inRelays = on(relays);
const leaves = mkdtempSync(join(tmpdir(), "cloister-up-leaves-"));
const LEAVES_PROJECT = "up-leaves";
const inLeaves = on(leaves);
const inSecrets = (extra, ...args) => (last = spawnSync(process.execPath, [CLI, "cluster", ...args, "--dir", secrets], { encoding: "utf8", env: { ...withoutSecret, ...extra } }));
const projectContainers = (project) => engine("ps", "-a", "-q", "--filter", `label=com.docker.compose.project=${project}`).split("\n").filter(Boolean);
const projectNetworks = (project) => engine("network", "ls", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Name}}").split("\n").filter(Boolean).sort();
const engine = (...args) => execFileSync(ENGINE, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryEngine = (...args) => spawnSync(ENGINE, args, { encoding: "utf8" });
/** An image ID as docker writes it. Podman writes the hex alone. */
const imageId = (id) => (id.startsWith("sha256:") ? id : `sha256:${id}`);
const short = (digest) => digest.slice(0, "sha256:".length + 12);

/** Build LOCAL, which sleeps whatever command it is given, as the gateway's image runs workerd. */
function build(variant) {
  const dockerfile = `FROM ${BASE}\nLABEL e2e.variant=${variant}\nENTRYPOINT ${JSON.stringify(["python3", "-c", SLEEP])}\n`;
  execFileSync(ENGINE, ["build", "--quiet", "--tag", LOCAL, "-"], { input: dockerfile, stdio: ["pipe", "ignore", "inherit"] });
  return imageId(engine("image", "inspect", "--format", "{{.Id}}", LOCAL));
}

/** Write cluster.toml with app running `appImage`, and generate from it unless `generate` is false. */
function declare(appImage, { generate = true } = {}) {
  writeFileSync(join(work, "cluster.toml"), [
    "[metadata]", `name = "${PROJECT}"`, 'version = "0.1.0"', "",
    "[[bundles]]", 'name = "app"', 'kind = "external"', 'tier = "cluster"', "",
    // Its own command too: the base image's default exits at once, and app runs it once it is pinned.
    "[bundles.external]", `image = "${appImage}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP])}`, "",
    "[[bundles]]", 'name = "pinned"', 'kind = "external"', 'tier = "cluster"', "",
    "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP])}`, "",
  ].join("\n"));
  if (!generate) return;
  const r = cluster("generate");
  if (r.status !== 0) throw new Error(`cluster generate failed:\n${r.stdout}${r.stderr}`);
}

const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves true once `done()` holds, polling every half second, or false after `ms`. */
async function within(ms, done) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await after(500)) if (done()) return true;
  return done();
}
const runningIn = (project) => engine("ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "status=running").split("\n").filter(Boolean);

/**
 * Start a foreground `cloister cluster up` on scenario 9's cluster, leading a
 * process group of its own as a terminal's job does, wait until its container
 * runs, send `signal` to `up` alone or to the whole group, and say how it ended.
 */
async function stopUp(signal, { group }) {
  const runTmp = mkdtempSync(join(tmpdir(), "cloister-up-stops-tmp-"));
  const child = spawn(process.execPath, [CLI, "cluster", "up", "--dir", stops], { env: { ...env, TMPDIR: runTmp }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const said = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { said.stdout += d; });
  child.stderr.on("data", (d) => { said.stderr += d; });
  let exited = null;
  // `close`, not `exit`: what up said is whole once its streams have closed.
  const exit = new Promise((resolve) => child.on("close", (code, sig) => { exited = { code, signal: sig }; resolve(exited); }));
  try {
    if (!(await within(60_000, () => exited !== null || runningIn(STOPS_PROJECT).length === 1))) throw new Error("the cluster did not start within 60s");
    if (exited) throw new Error(`up ended before it was stopped (exit ${exited.code})`);
    process.kill(group ? -child.pid : child.pid, signal);
    if (!(await within(60_000, () => exited !== null))) throw new Error(`up did not end within 60s of ${signal}`);
    const ended = await exit;
    return { ...ended, left: readdirSync(runTmp).filter((name) => name.startsWith("cloister-up-")) };
  } finally {
    // Only what this run started, and only if it is still there.
    if (exited === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") fail(`could not end up's process group: ${error.message}`);
      }
    }
    // What this up said, however it ended, for a failure to show.
    last = { status: exited?.code ?? null, stdout: said.stdout, stderr: said.stderr };
    rmSync(runTmp, { recursive: true, force: true });
  }
}

/** The service's one container, running or not: its ID, its image ID, its labels, its network mode, its networks and whether it runs. */
function running(service, project = PROJECT) {
  const ids = engine("ps", "-a", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=com.docker.compose.service=${service}`)
    .split("\n").filter(Boolean);
  if (ids.length !== 1) {
    fail(`expected one ${service} container, found ${ids.length}`);
    return null;
  }
  const [row] = JSON.parse(engine("container", "inspect", ids[0]));
  return {
    id: row.Id, image: imageId(row.Image), labels: row.Config.Labels ?? {}, network: row.HostConfig?.NetworkMode,
    networks: Object.keys(row.NetworkSettings?.Networks ?? {}), up: row.State?.Running === true,
  };
}

/** The services the project has a container of, running or not, by name. */
const services = (project) => {
  const ids = projectContainers(project);
  return ids.length === 0 ? [] : JSON.parse(engine("container", "inspect", ...ids)).map((row) => row.Config.Labels["com.docker.compose.service"]).sort();
};

/** A port of the host's loopback that nothing listens on. */
const freePort = () => new Promise((found, refused) => {
  const server = createServer().once("error", refused).listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => found(port));
  });
});

try {
  engine("pull", "--quiet", BASE);
  tryEngine("image", "rm", "--force", ABSENT);
  const baseDigest = BASE.slice(BASE.indexOf("@") + 1);
  const baseId = imageId(engine("image", "inspect", "--format", "{{.Id}}", BASE));

  // 1 and 2: the first run.
  const first = build("a");
  declare(LOCAL);
  let r = cluster("up", "-d");
  check(r.status === 0, `up starts the cluster (exit ${r.status})${r.status === 0 ? "" : `\n${r.stdout}${r.stderr}`}`);
  check(r.stdout.includes(`app: ${LOCAL} runs as ${short(first)} (image ID)`), `up names the local build's ID, ${short(first)}`);
  check(r.stdout.includes("cloister cluster up: app, pinned: started as root, as the image says, with none of root's rights"), "up says which services their image starts as root");
  let app = running("app");
  check(app?.up && app.image === first, `app runs the ID the engine held when up started it (${app?.image})`);
  check(app?.labels["cloister.image.digest"] === first && app?.labels["cloister.image"] === LOCAL && app?.labels["cloister.image.by"] === "id",
    `app's container records the declared image, its ID and how it was resolved (${JSON.stringify(app?.labels)})`);
  check(app?.labels["cloister.bundle"] === "app", "the committed file's own labels are kept beside the record");
  const pinned = running("pinned");
  check(pinned?.up && pinned.image === baseId, `an image written name:tag@sha256 runs by its digest (${pinned?.image})`);
  check(pinned?.labels["cloister.image.digest"] === baseDigest && pinned?.labels["cloister.image.by"] === "pinned", "pinned's container records the digest it ran");

  // 3: a rebuild under the same tag.
  const second = build("b");
  check(second !== first, "the rebuild is a different image");
  r = cluster("up", "-d");
  check(r.status === 0, `up after a rebuild (exit ${r.status})`);
  check(r.stdout.includes(`app: ${LOCAL} runs as ${short(second)} (image ID, moved from ${short(first)})`), "up prints the move");
  app = running("app");
  check(app?.up && app.image === second, "app now runs the rebuild");
  const oldTag = `${LOCAL.split(":")[0]}:${first.replace(":", "-")}`;
  check(r.stdout.includes(`removed ${oldTag}`) && tryEngine("image", "inspect", oldTag).status !== 0, `the tag the old build ran under is gone (${oldTag})`);

  // 4: nothing rebuilt.
  const before = { app: running("app")?.id, pinned: running("pinned")?.id };
  r = cluster("up", "-d");
  check(r.status === 0 && !r.stdout.includes("moved from"), "an up with nothing rebuilt reports no move");
  const after = { app: running("app"), pinned: running("pinned") };
  check(after.app?.up && after.app.id === before.app && after.pinned?.up && after.pinned.id === before.pinned,
    `and leaves every container as it was, running (${JSON.stringify({ before, after: { app: after.app?.id, pinned: after.pinned?.id } })})`);

  // 5: a bare name the engine does not hold.
  declare(ABSENT);
  r = cluster("up", "-d");
  check(r.status === 1, `up refuses a bare name the engine does not hold (exit ${r.status})`);
  check(r.stderr.includes(`image ${ABSENT} (service app) is not on this machine`) && r.stderr.includes("nothing was started"), "the refusal names the image");
  check(tryEngine("image", "inspect", ABSENT).status !== 0, "and nothing was pulled for it");
  const left = running("app");
  check(left?.up && left.id === before.app, "the running containers are left alone");

  // 6: --locked starts only what a digest pins.
  declare(LOCAL);
  r = cluster("up", "-d", "--locked");
  check(r.status === 1 && r.stderr.includes(`image ${LOCAL} (service app) is not pinned by digest`) && r.stderr.includes("nothing was started"),
    `up --locked refuses a local build by name (exit ${r.status})`);
  const still = running("app");
  check(still?.up && still.id === before.app, "and leaves the running containers alone");
  declare(PINNED);
  r = cluster("up", "-d", "--locked");
  check(r.status === 0, `up --locked starts a cluster whose every image is pinned by digest (exit ${r.status})`);
  app = running("app");
  check(app?.up && app.image === baseId && app.labels["cloister.image.by"] === "pinned", "and app runs the pinned digest");

  // 7: cluster.toml edited, and the compose file not generated again.
  declare(LOCAL, { generate: false });
  r = cluster("up", "-d");
  check(r.status === 1 && r.stderr.includes("cluster.compose.yaml is not what cluster.toml renders now") && r.stderr.includes("nothing was started"),
    `up refuses a compose file cluster.toml no longer renders (exit ${r.status})`);
  const unchanged = running("app");
  check(unchanged?.up && unchanged.id === app?.id, "and leaves the running containers alone");

  // 8: the gateway's host reads a secret from compose's environment.
  const declareSecret = (host) => {
    writeFileSync(join(secrets, "cluster.toml"), [
      "[metadata]", `name = "${SECRETS_PROJECT}"`, 'version = "0.1.0"', "",
      "[[bundles]]", `name = "${host}"`, 'kind = "external"', 'tier = "hypervisor"', 'hypervisorRationale = "runs the gateway"', 'workerdServiceName = "cloister"', "",
      // The local build sleeps; its args are the image's own, as the gateway's host declares none.
      "[bundles.external]", `image = "${LOCAL}"`, 'state = "gw-data"', "",
      "[[bundles.external.env]]", 'name = "RECEIPT_SIGNING_KEY"', `secret = "${SECRET_VARIABLE}"`, "",
      "[[bundles.ports]]", 'name = "mcp"', "port = 8787", 'appProtocol = "art.http"', "",
    ].join("\n"));
    const generated = inSecrets({}, "generate");
    check(generated.status === 0, `generate writes the gateway's host, ${host}, reading a secret (exit ${generated.status})`);
  };
  declareSecret("gw");
  const environment = parseYaml(readFileSync(join(secrets, "cluster.compose.yaml"), "utf8")).services?.gw?.environment ?? [];
  check(environment.some((entry) => entry.startsWith(`RECEIPT_SIGNING_KEY=\${${SECRET_VARIABLE}:?`)), "the compose file names the variable that holds the secret");
  r = inSecrets({}, "up", "-d");
  check(r.status !== 0 && r.stderr.includes(`required variable ${SECRET_VARIABLE} is missing a value`),
    `up without the variable is refused by compose, naming it (exit ${r.status})`);
  check(projectContainers(SECRETS_PROJECT).length === 0, "and nothing was started");
  // A `$` in the value is itself: compose does not read a variable's value again.
  const shellValue = "from the shell $HOME";
  r = inSecrets({ [SECRET_VARIABLE]: shellValue }, "up", "-d");
  check(r.status === 0, `up with the variable set starts the gateway's host (exit ${r.status})`);
  const gwEnv = () => {
    const ids = projectContainers(SECRETS_PROJECT);
    return ids.length === 1 ? JSON.parse(engine("container", "inspect", ids[0]))[0].Config.Env ?? [] : [];
  };
  check(gwEnv().includes(`RECEIPT_SIGNING_KEY=${shellValue}`), "its container is given the value, as set");
  writeFileSync(join(secrets, ".env"), `${SECRET_VARIABLE}=from-the-dotenv-file\n`);
  r = inSecrets({}, "up", "-d");
  check(r.status === 0 && gwEnv().includes("RECEIPT_SIGNING_KEY=from-the-dotenv-file"), `or from the .env file beside the compose file (exit ${r.status})`);
  rmSync(join(secrets, ".env"));
  const keyed = running("gw", SECRETS_PROJECT);
  declareSecret("door");
  r = inSecrets({}, "up", "-d");
  const keyless = running("gw", SECRETS_PROJECT);
  check(r.status !== 0 && r.stderr.includes(`required variable ${SECRET_VARIABLE} is missing a value`) && keyless?.up && keyless.id === keyed?.id,
    `up without the variable leaves gw as it was, though its bundle is now door (exit ${r.status})`);
  r = inSecrets({}, "down", "--destroy");
  check(r.status === 0 && r.stdout.includes("compose is given no secret to take the cluster down"), `down takes it down without the variable (exit ${r.status})`);
  check(projectContainers(SECRETS_PROJECT).length === 0, "and nothing of it is left running");

  // 9: a second cluster whose one bundle is named app, as scenario 1's is,
  // which still runs. Compose names each container within its project.
  writeFileSync(join(stops, "cluster.toml"), [
    "[metadata]", `name = "${STOPS_PROJECT}"`, 'version = "0.1.0"', "",
    "[[bundles]]", 'name = "app"', 'kind = "external"', 'tier = "cluster"', "",
    "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP])}`, 'state = "app-data"', "",
  ].join("\n"));
  r = inStops("generate");
  check(r.status === 0, `generate writes a second cluster, whose bundle is named app too (exit ${r.status})`);
  const firstApp = running("app");
  r = inStops("up", "-d");
  const besideIt = running("app");
  check(r.status === 0 && runningIn(STOPS_PROJECT).length === 1 && besideIt?.up && besideIt.id === firstApp?.id,
    `it starts beside the first, whose app runs as it was (exit ${r.status})`);
  r = inStops("down");
  const afterDown = running("app");
  check(r.status === 0 && projectContainers(STOPS_PROJECT).length === 0 && afterDown?.up && afterDown.id === firstApp?.id,
    `and its down takes down its own alone (exit ${r.status})`);

  // 10: a foreground `up` on the second cluster stops what it started on every
  // request to stop.
  // `up` ends by the signal that stopped it, and with 131 for SIGQUIT, whose
  // default action writes a core (`endWith`, cli/lib/child-processes.mjs).
  for (const [signal, group] of [["SIGTERM", false], ["SIGHUP", false], ["SIGQUIT", false], ["SIGINT", true], ["SIGTERM", true]]) {
    const to = group ? "its process group" : "up alone";
    const ending = signal === "SIGQUIT" ? { code: 131, signal: null } : { code: null, signal };
    try {
      const ended = await stopUp(signal, { group });
      check(ended.code === ending.code && ended.signal === ending.signal,
        `${signal} sent to ${to} ends up ${ending.signal === null ? `with ${ending.code}` : `by ${signal}`} (exit ${ended.code}, signal ${ended.signal})`);
      check(runningIn(STOPS_PROJECT).length === 0, `and no container of the cluster runs (${signal} to ${to})`);
      check(ended.left.length === 0, `and up removed its run's files (${signal} to ${to}: ${ended.left.join(", ")})`);
    } catch (error) {
      fail(`${signal} sent to ${to}: ${error.message}`);
      if (last) console.error(`  up said:\n${`${last.stdout}${last.stderr}`.replace(/^/gm, "    | ")}`);
      // What did not start or end in time would not for the next signal either.
      break;
    }
  }
  r = inStops("down");
  check(r.status === 0 && projectContainers(STOPS_PROJECT).length === 0, `down removes the stopped cluster (exit ${r.status})`);

  // 11: the gateway's image rebuilt under a relay, whose namespace tool joins.
  writeFileSync(join(relays, "cluster.toml"), [
    "[metadata]", `name = "${RELAYS_PROJECT}"`, 'version = "0.1.0"', "",
    "[[bundles]]", 'name = "gw"', 'kind = "external"', 'tier = "hypervisor"', 'hypervisorRationale = "runs the gateway"', 'workerdServiceName = "cloister"', "",
    "[bundles.external]", `image = "${LOCAL}"`, 'state = "gw-data"', "",
    "[[bundles.ports]]", 'name = "mcp"', "port = 8787", 'appProtocol = "art.http"', "",
    "[[bundles]]", 'name = "tool"', 'kind = "external"', 'tier = "cluster"', "",
    "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP, "${CLOISTER_ADDR_http}"])}`, "",
    "[[bundles.ports]]", 'name = "http"', "port = 8080", 'appProtocol = "art.http"', 'expose = "cluster"', "loopbackOnly = true", "",
  ].join("\n"));
  r = inRelays("generate");
  check(r.status === 0, `generate writes a cluster with a relay (exit ${r.status})`);
  const pair = () => ({ relay: running("tool.http", RELAYS_PROJECT), tool: running("tool", RELAYS_PROJECT) });
  /** Whether the two run, tool in the relay's network namespace. */
  const together = ({ relay, tool }) => relay?.up && tool?.up && tool.network === `container:${relay.id}`;
  r = inRelays("up", "-d");
  const made = pair();
  check(r.status === 0 && together(made), `up starts tool in the network namespace of its relay (exit ${r.status}, ${made.tool?.network})`);
  const rebuilt = build("c");
  r = inRelays("up", "-d");
  const remade = pair();
  check(r.status === 0 && together(remade) && remade.relay.id !== made.relay?.id && remade.relay.image === rebuilt,
    `once the relay's image is rebuilt, up replaces the two together (exit ${r.status}, the relay runs ${remade.relay?.image}, tool is on ${remade.tool?.network})`);
  check(r.stdout.includes("stopping tool: tool.http, whose network namespace it joined, is not what this run starts, and is replaced"), "and says why it stopped tool");
  r = inRelays("up", "-d");
  const kept = pair();
  check(r.status === 0 && kept.relay?.up && kept.tool?.up && kept.relay.id === remade.relay?.id && kept.tool.id === remade.tool?.id,
    `and an up with nothing rebuilt leaves both as they were (exit ${r.status})`);

  // 12: caller's connection to tool is taken out and declared again, tool's
  // port needs no relay once it is not `loopbackOnly`, and the bundle named
  // `other`, which publishes a port of the host's, is renamed, and then leaves.
  const hostPort = await freePort();
  const declareLeaving = ({ loopbackOnly, other, connected = true }) => {
    writeFileSync(join(leaves, "cluster.toml"), [
      "[metadata]", `name = "${LEAVES_PROJECT}"`, 'version = "0.1.0"', "",
      "[[bundles]]", 'name = "gw"', 'kind = "external"', 'tier = "hypervisor"', 'hypervisorRationale = "runs the gateway"', 'workerdServiceName = "cloister"', "",
      "[bundles.external]", `image = "${LOCAL}"`, 'state = "gw-data"', "",
      "[[bundles.ports]]", 'name = "mcp"', "port = 8787", 'appProtocol = "art.http"', "",
      "[[bundles]]", 'name = "caller"', 'kind = "external"', 'tier = "cluster"', "",
      "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP])}`, "",
      ...(connected ? ["[[bundles.external.env]]", 'name = "TOOL"', 'connection = "tool-edge"', ""] : []),
      "[[bundles]]", 'name = "tool"', 'kind = "external"', 'tier = "cluster"', "",
      "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SERVE, "${CLOISTER_HOST_http}", "${CLOISTER_PORT_http}"])}`, "",
      "[[bundles.ports]]", 'name = "http"', "port = 8080", 'appProtocol = "art.http"', 'expose = "cluster"', ...(loopbackOnly ? ["loopbackOnly = true"] : []), "",
      ...(other === null ? [] : [
        "[[bundles]]", `name = "${other}"`, 'kind = "external"', 'tier = "cluster"', "",
        "[bundles.external]", `image = "${PINNED}"`, `args = ${JSON.stringify(["python3", "-c", SLEEP])}`, 'state = "other-data"', "",
        "[[bundles.ports]]", 'name = "web"', `port = ${hostPort}`, 'appProtocol = "art.http"', 'expose = "edge"', "",
      ]),
      ...(connected ? [
        "[[connections]]", 'name = "tool-edge"', 'from = "caller"', 'appProtocol = "art.http"', "",
        "[[connections.targets]]", 'env = "compose"', 'bundle = "tool"', 'port = "http"', "",
      ] : []),
    ].join("\n"));
    const generated = inLeaves("generate");
    if (generated.status !== 0) throw new Error(`cluster generate failed:\n${generated.stdout}${generated.stderr}`);
  };
  /** The networks the generated file names, as compose names each on the engine. */
  const namedNetworks = (dir = leaves, of = LEAVES_PROJECT) => Object.keys(parseYaml(readFileSync(join(dir, "cluster.compose.yaml"), "utf8")).networks).map((name) => `${of}_${name}`);

  declareLeaving({ loopbackOnly: true, other: "before" });
  r = inLeaves("up", "-d");
  const leaver = running("before", LEAVES_PROJECT);
  check(r.status === 0 && `${services(LEAVES_PROJECT)}` === "before,caller,gw,tool,tool.http", `up starts a cluster with a relay and a published port (exit ${r.status}, ${services(LEAVES_PROJECT)})`);
  // An operator's own service, in the cluster's project and on a network of
  // the cluster's that goes.
  const theirs = leaver?.networks[0];
  writeFileSync(join(leaves, "debug.yaml"), JSON.stringify({
    services: { debug: { image: PINNED, command: ["python3", "-c", SLEEP], networks: ["of-the-cluster"] } },
    networks: { "of-the-cluster": { external: true, name: theirs } },
  }));
  engine(...RUNTIME.args, "-p", LEAVES_PROJECT, "-f", join(leaves, "debug.yaml"), "up", "-d");
  const debug = running("debug", LEAVES_PROJECT);

  const [joined, alone] = [["caller", "tool", "tool.http"], ["before", "gw"]];
  const idsOf = (names) => names.map((service) => running(service, LEAVES_PROJECT)).map((one) => (one?.up ? one.id : null));
  const [joinedWere, aloneWere, networksWere] = [idsOf(joined), idsOf(alone), namedNetworks()];
  declareLeaving({ loopbackOnly: true, other: "before", connected: false });
  const goes = networksWere.filter((network) => !namedNetworks().includes(network));
  r = inLeaves("up", "-d");
  const saidUp = r.stdout.split("\n");
  const lineOf = (text) => saidUp.findIndex((line) => line.startsWith(`cloister cluster up: ${text}`));
  const started = saidUp.findIndex((line) => line.endsWith(" up -d"));
  check(r.status === 0 && goes.length === 1 && lineOf(`removed network ${goes[0]},`) !== -1 && lineOf(`removed network ${goes[0]},`) < started,
    `once caller's connection to tool is taken out, up removes their network before it starts compose (exit ${r.status}, ${goes})`);
  const stopping = "stopping what runs on a network cluster.compose.yaml no longer names (ADR-0071): ";
  const stopped = saidUp[lineOf(stopping)]?.split(stopping)[1].split(", ").sort();
  check(`${stopped}` === `${joined}`, `and first stops what ran on it, the relay and tool in its namespace among them (${stopped})`);
  const [joinedAre, aloneAre] = [idsOf(joined), idsOf(alone)];
  check(joinedAre.every((id, i) => id !== null && id !== joinedWere[i]) && `${aloneAre}` === `${aloneWere}`, `which run anew, and the others as they were (${JSON.stringify({ joinedWere, joinedAre, aloneWere, aloneAre })})`);
  check(`${projectNetworks(LEAVES_PROJECT)}` === `${namedNetworks().sort()}`, `on the networks the file names, and no other is left (${projectNetworks(LEAVES_PROJECT)})`);

  declareLeaving({ loopbackOnly: false, other: "after" });
  r = inLeaves("up", "-d");
  check(r.status === 0 && running("after", LEAVES_PROJECT)?.up, `up starts a bundle under another name, at the port of the host's its container had (exit ${r.status})`);
  check(`${services(LEAVES_PROJECT)}` === "after,caller,debug,gw,tool", `and leaves no container of a service the file no longer names (${services(LEAVES_PROJECT)})`);
  for (const line of [`  before: running; its state stays, in the volume ${LEAVES_PROJECT}_other-data`, "  tool: running, in the network namespace of tool.http", "  tool.http: running"]) {
    check(r.stdout.split("\n").includes(line), `and says so: ${line.trim()}`);
  }
  const debugNow = running("debug", LEAVES_PROJECT);
  check(debugNow?.up && debugNow.id === debug?.id, "an operator's own container runs as it was");
  check(`${projectNetworks(LEAVES_PROJECT)}` === `${[...namedNetworks(), theirs].sort()}`, `the networks left are those the file names, and the one it is on (${projectNetworks(LEAVES_PROJECT)})`);
  const asked = tryEngine("exec", running("caller", LEAVES_PROJECT)?.id ?? "", "python3", "-c", [
    "import socket, time, urllib.request",
    "for _ in range(60):",
    "    try: status = urllib.request.urlopen('http://tool:8080/', timeout=3).status; break",
    "    except OSError as error: status = error; time.sleep(0.5)",
    "print(len({address[4][0] for address in socket.getaddrinfo('tool', 8080)}), status)",
  ].join("\n"));
  check(asked.stdout.trim() === "1 200", `and tool answers its caller, at one address (${`${asked.stdout}${asked.stderr}`.trim()})`);

  declareLeaving({ loopbackOnly: false, other: null });
  if (debug) engine("stop", debug.id);
  r = inLeaves("down", "--destroy");
  check(r.status === 0 && `${services(LEAVES_PROJECT)}` === "debug", `down leaves no container of the cluster's, one the file no longer names among them (exit ${r.status}, ${services(LEAVES_PROJECT)})`);
  check(`${projectNetworks(LEAVES_PROJECT)}` === theirs, `nor a network but the one the operator's is on (${projectNetworks(LEAVES_PROJECT)})`);
  const statesLeft = ["gw-data", "other-data"].filter((state) => tryEngine("volume", "inspect", `${LEAVES_PROJECT}_${state}`).status === 0);
  check(`${statesLeft}` === "other-data" && r.stdout.includes(`  after: running; its state stays, in the volume ${LEAVES_PROJECT}_other-data`), `and keeps the state of the bundle that has left, says where, and removes gw's, which --destroy asks (${statesLeft} kept)`);
  const again = tryEngine("start", debug?.id ?? "");
  check(again.status === 0 && running("debug", LEAVES_PROJECT)?.up, `and the operator's container, which had ended, starts again (exit ${again.status}${again.stderr.trim() === "" ? "" : `, ${again.stderr.trim()}`})`);

  // 13: which names the engine's compose takes for a project.
  const { COMPOSE_PROJECT_NAME: _another, ...unnamed } = env;
  const named = join(work, "named.yaml");
  // How compose ended does not say: podman reads `-p -shop` as asking for its
  // own help, prints that and ends well.
  /** The project compose reads the file as, or null when it prints none. */
  const project = (...args) => {
    const { status, stdout } = spawnSync(RUNTIME.bin, [...RUNTIME.args, ...args, "-f", named, "config", "--format", "json"], { encoding: "utf8", env: unnamed });
    return status === 0 && stdout.startsWith("{") ? JSON.parse(stdout).name : null;
  };
  const said = (name) => (name === null ? "no project" : JSON.stringify(name));
  for (const name of ["shop", "my_shop", "my-shop", "shop-", "shop_", "0shop", "x".repeat(70), "Shop", "my shop", "a.b", "caf\u00e9", "-shop", "_shop"]) {
    writeFileSync(named, `name: ${JSON.stringify(name)}\nservices:\n  app:\n    image: app\n`);
    const [given, written] = [project("-p", name), project()];
    const may = clusterNameProblem(name) === null;
    check((given === name) === may && (written === name) === may,
      `a cluster may ${may ? "" : "not "}be named ${JSON.stringify(name)}: given it with -p, compose runs ${said(given)}, and in a file, ${said(written)}`);
  }

  // 14: the second cluster, as podman-compose 1.0.6 and 1.6.0 start it.
  const [ofProject, state] = [["--label", `com.docker.compose.project=${STOPS_PROJECT}`], `${STOPS_PROJECT}_app-data`];
  const [network] = namedNetworks(stops, STOPS_PROJECT);
  const byAnother = () => {
    engine("network", "create", ...ofProject, network);
    return engine("run", "-d", ...ofProject, "--label", "com.docker.compose.service=app", "--label", "cloister.bundle=app", "--network", network, "-v", `${state}:/data`, PINNED, "python3", "-c", SLEEP);
  };
  const inApp = (id, script) => tryEngine("exec", id ?? "", "python3", "-c", script).stdout.trim();
  inApp(byAnother(), "open('/data/kept', 'w').write('kept')");
  r = inStops("down");
  check(r.status === 0 && projectContainers(STOPS_PROJECT).length === 0 && projectNetworks(STOPS_PROJECT).length === 0,
    `down takes down what another compose started, its network with it (exit ${r.status}, ${projectNetworks(STOPS_PROJECT)})`);
  const its = byAnother();
  r = inStops("up", "-d");
  const replaced = running("app", STOPS_PROJECT);
  check(r.status === 0 && replaced?.up && replaced.id !== its && `${replaced.networks}` === network, `and up replaces it, on a network of the same name (exit ${r.status}, ${replaced?.networks})`);
  for (const line of [`  app: running; its state stays, in the volume ${state}`, `cloister cluster up: removed network ${network}, which another compose than Docker Compose made`]) {
    check(r.stdout.split("\n").includes(line), `and says so: ${line.trim()}`);
  }
  check(inApp(replaced?.id, "print(open('/data/kept').read())") === "kept", "and keeps its state");
  r = inStops("down", "--destroy");
  check(r.status === 0 && projectContainers(STOPS_PROJECT).length === 0 && tryEngine("volume", "inspect", state).status !== 0, `which down --destroy removes (exit ${r.status})`);
} catch (error) {
  fail(error.message);
} finally {
  if (process.env.KEEP_CLUSTER === "1") {
    say(`left up: ${work}, ${secrets}, ${stops}, ${relays} and ${leaves}`);
  } else {
    cluster("down");
    if (projectContainers(SECRETS_PROJECT).length > 0) inSecrets({}, "down", "--destroy");
    rmSync(secrets, { recursive: true, force: true });
    if (projectContainers(STOPS_PROJECT).length > 0) inStops("down");
    tryEngine("volume", "rm", `${STOPS_PROJECT}_app-data`);
    rmSync(stops, { recursive: true, force: true });
    if (projectContainers(RELAYS_PROJECT).length > 0) inRelays("down", "--destroy");
    rmSync(relays, { recursive: true, force: true });
    if (projectContainers(LEAVES_PROJECT).length > 0) {
      tryEngine(...RUNTIME.args, "-p", LEAVES_PROJECT, "-f", join(leaves, "debug.yaml"), "down");
      inLeaves("down", "--destroy");
      tryEngine("volume", "rm", `${LEAVES_PROJECT}_other-data`);
    }
    rmSync(leaves, { recursive: true, force: true });
    for (const row of tryEngine("image", "ls", "--format", "{{.Repository}}:{{.Tag}}", LOCAL.split(":")[0]).stdout.split("\n").filter(Boolean)) {
      tryEngine("image", "rm", row);
    }
    rmSync(work, { recursive: true, force: true });
  }
}

if (failed) process.exit(1);
say("PASS: cluster up starts only what cluster.toml renders (ADR-0087), runs each image by the content address it resolved when it started it (ADR-0083 §4), gives the gateway's host a secret from compose's environment alone (ADR-0074 §4), runs two clusters whose bundles share a name side by side, each under a name compose takes as it is written (ADR-0078 §7), stops what it started on every request to stop, and leaves nothing running that cluster.toml no longer declares (ADR-0071) or another compose made (ADR-0009)");
