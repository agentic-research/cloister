// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0083 §4: `cloister cluster up` resolves each compose image when it
// starts it, records it on the container, and prints a digest that moved.
// Against a fake engine; dev/compose-up-images.mjs runs the same against a
// real one.
//
// Run with: node --test cli/test/cluster/compose-up.test.mjs

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import {
  IMAGE_LABELS, NO_SECRET, composeDrift, composeServices, composeUp, contentTag, engineFor, leftBehind, previousRecords, projectContainers, resolveRunImages, staleTags,
} from "../../lib/cluster/compose-up.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { LOCK_SCHEMA } from "../../lib/cluster/lockfile.mjs";
import { main } from "../../commands/cluster.mjs";
import { sendNoSignals } from "../fixtures/stand-ins.mjs";

const hex = (c) => c.repeat(64);
const ID_A = `sha256:${hex("a")}`;
const ID_B = `sha256:${hex("b")}`;
const MANIFEST = `sha256:${hex("c")}`;

/**
 * An engine that holds `images` (ref → inspect row), can pull `pulls`
 * (ref → the row it then holds), and has `containers` (inspect rows). It
 * records every command it is asked to run.
 */
function engine({ images = {}, pulls = {}, containers = [] } = {}) {
  const held = new Map(Object.entries(images));
  const calls = [];
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const no = (stderr) => ({ status: 1, stdout: "", stderr });
  const exec = (bin, args) => {
    calls.push([bin, ...args].join(" "));
    if (args[0] === "image" && args[1] === "inspect") {
      const row = held.get(args[2]);
      return row ? ok(JSON.stringify([row])) : no(`Error: No such image: ${args[2]}`);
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
    if (args[0] === "ps") return ok(containers.map((c) => c.Id).join("\n"));
    if (args[0] === "container" && args[1] === "inspect") return ok(JSON.stringify(containers));
    if (args[0] === "stop") return containers.some((c) => c.Id === args[1] && !c.unstoppable) ? ok(args[1]) : no(`Error response from daemon: cannot stop container: ${args[1]}`);
    return no(`unexpected: ${args.join(" ")}`);
  };
  return { exec, calls, held };
}

test("the engine is the one the compose command drives", () => {
  assert.equal(engineFor(["docker", "compose"]), "docker");
  assert.equal(engineFor(["podman", "compose"]), "podman");
  assert.equal(engineFor(["nerdctl", "compose"]), "nerdctl");
  assert.equal(engineFor(["docker-compose"]), "docker");
  assert.equal(engineFor(["/usr/local/bin/docker-compose"]), "docker");
  assert.equal(engineFor(["podman-compose"]), "podman");
  // The knob `cloister artifacts pull` already reads names it for both.
  assert.equal(engineFor(["docker", "compose"], { CONTAINER_CMD: "nerdctl" }), "nerdctl");
});

test("a local build runs under a tag made from its image ID", () => {
  assert.equal(contentTag("cloister:0.1.0", ID_A), `cloister:sha256-${hex("a")}`);
  assert.equal(contentTag("bitnami/redis:7", ID_A), `bitnami/redis:sha256-${hex("a")}`);
  assert.equal(contentTag("localhost:5000/x:dev", ID_A), `localhost:5000/x:sha256-${hex("a")}`);
});

test("the compose file's services and project are read from it", () => {
  const { project, services } = composeServices("name: shop\nservices:\n  web:\n    image: web:1\n  db:\n    image: \"db@sha256:" + hex("d") + "\"\n  built:\n    build: .\n");
  assert.equal(project, "shop");
  assert.deepEqual(services, [{ service: "db", image: `db@sha256:${hex("d")}` }, { service: "web", image: "web:1" }]);
});

test("the services and project are read without a secret the file requires, and a variable in either is refused", () => {
  // The gateway's host reads a secret from compose's environment, which
  // compose takes from the environment it runs in or the .env file beside the
  // file: cloister reads the images it resolves without it.
  const text = 'name: "a$$b"\nservices:\n  gw:\n    image: "cloister:0.1"\n    environment:\n      - "KEY=${KEY_V:?set it}"\n';
  assert.deepEqual(composeServices(text), { project: "a$b", services: [{ service: "gw", image: "cloister:0.1" }] });
  assert.throws(() => composeServices('services:\n  a:\n    image: "app:${TAG:-1}"\n'), /takes \$\{TAG\} from compose's environment/);
  assert.throws(() => composeServices('name: "${P:?x}"\nservices: {}\n'), /takes \$\{P\} from compose's environment/);
});

test("each image is resolved by what the engine holds, pinned by digest or ID", async () => {
  // The API image came from a registry and carries its digest, as a local
  // build also does in docker's containerd image store. Both run by their ID.
  const e = engine({
    images: {
      [`ghcr.io/acme/db@${MANIFEST}`]: { Id: ID_B, RepoDigests: [`ghcr.io/acme/db@${MANIFEST}`] },
      "cloister:0.1.0": { Id: ID_A, RepoDigests: [] },
      "ghcr.io/acme/api:1.4": { Id: ID_B, RepoDigests: [`ghcr.io/acme/api@${MANIFEST}`] },
    },
  });
  const { resolved, failures } = await resolveRunImages([
    { service: "db", image: `ghcr.io/acme/db@${MANIFEST}` },
    { service: "router", image: "cloister:0.1.0" },
    { service: "api", image: "ghcr.io/acme/api:1.4" },
  ], { exec: e.exec, engine: "docker" });
  assert.deepEqual(failures, []);
  assert.deepEqual(resolved, [
    { service: "db", image: `ghcr.io/acme/db@${MANIFEST}`, run: `ghcr.io/acme/db@${MANIFEST}`, digest: MANIFEST, by: "pinned" },
    { service: "router", image: "cloister:0.1.0", run: `cloister:sha256-${hex("a")}`, digest: ID_A, by: "id" },
    { service: "api", image: "ghcr.io/acme/api:1.4", run: `ghcr.io/acme/api:sha256-${hex("b")}`, digest: ID_B, by: "id" },
  ]);
  // What the engine holds is never pulled again.
  assert.ok(!e.calls.some((c) => c.startsWith("docker pull")), e.calls.join("\n"));
  assert.ok(e.calls.includes(`docker tag ${ID_A} cloister:sha256-${hex("a")}`));
});

test("an image that names a registry and is not held is pulled with the engine's credentials", async () => {
  const e = engine({ pulls: { "ghcr.io/acme/api:1.4": { Id: ID_B, RepoDigests: [`ghcr.io/acme/api@${MANIFEST}`] } } });
  const { resolved, failures } = await resolveRunImages([{ service: "api", image: "ghcr.io/acme/api:1.4" }], { exec: e.exec, engine: "docker" });
  assert.deepEqual(failures, []);
  assert.deepEqual(resolved, [{ service: "api", image: "ghcr.io/acme/api:1.4", run: `ghcr.io/acme/api:sha256-${hex("b")}`, digest: ID_B, by: "id" }]);
  assert.ok(e.calls.includes("docker pull --quiet ghcr.io/acme/api:1.4"));

  const denied = engine();
  const refused = await resolveRunImages([{ service: "api", image: "ghcr.io/acme/api:1.4" }], { exec: denied.exec, engine: "docker" });
  assert.deepEqual(refused.resolved, []);
  assert.match(refused.failures[0], /image ghcr\.io\/acme\/api:1\.4 \(service api\) could not be pulled as ghcr\.io\/acme\/api:1\.4 \(.*pull access denied/);
});

test("an image written by digest that is not held is pulled by that digest alone", async () => {
  // Compose pulls nothing (the emitter writes pull_policy: never), and a digest names one set of bytes.
  const pinned = `ghcr.io/acme/db:1@${MANIFEST}`;
  const e = engine({ pulls: { [`ghcr.io/acme/db@${MANIFEST}`]: { Id: ID_B, RepoDigests: [`ghcr.io/acme/db@${MANIFEST}`] } } });
  const { resolved, failures } = await resolveRunImages([{ service: "db", image: pinned }], { exec: e.exec, engine: "docker" });
  assert.deepEqual(failures, []);
  assert.deepEqual(resolved, [{ service: "db", image: pinned, run: pinned, digest: MANIFEST, by: "pinned" }]);
  assert.ok(e.calls.includes(`docker pull --quiet ghcr.io/acme/db@${MANIFEST}`), e.calls.join("\n"));
});

test("a bare name that is not held is refused, and nothing is pulled or tagged for any service", async () => {
  const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
  const { resolved, failures } = await resolveRunImages([
    { service: "router", image: "cloister:0.1.0" },
    { service: "mache", image: "mache:0.8.0" },
    { service: "cache", image: "bitnami/redis:7" },
    { service: "api", image: "ghcr.io/acme/api:1.4" },
  ], { exec: e.exec, engine: "docker" });
  assert.deepEqual(resolved, []);
  assert.equal(failures.length, 2, failures.join("\n"));
  assert.match(failures[0], /image mache:0\.8\.0 \(service mache\) is not on this machine \(Error: No such image: mache:0\.8\.0\)\. It is a bare name, so cloister does not pull it: docker would fetch Docker Hub's library\/mache/);
  assert.match(failures[1], /Docker Hub's bitnami\/redis, an image anyone could publish/);
  assert.ok(!e.calls.some((c) => / (pull|tag) /.test(c)), e.calls.join("\n"));
});

test("podman's bare-hex image ID is read as a sha256 content address", async () => {
  const e = engine({ images: { "cloister:0.1.0": { Id: hex("a"), RepoDigests: [] } } });
  const { resolved } = await resolveRunImages([{ service: "router", image: "cloister:0.1.0" }], { exec: e.exec, engine: "podman" });
  assert.equal(resolved[0].digest, ID_A);
});

const recorded = (service, image, digest, by) => ({
  Id: `c-${service}`,
  Config: { Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service, [IMAGE_LABELS.image]: image, [IMAGE_LABELS.digest]: digest, [IMAGE_LABELS.by]: by } },
});

test("the previous run's record is read back from its containers' labels", async () => {
  const e = engine({ containers: [recorded("router", "cloister:0.1.0", ID_A, "id")] });
  const records = previousRecords(await projectContainers({ exec: e.exec, engine: "docker", project: "shop" }));
  assert.deepEqual([...records], [["router", { image: "cloister:0.1.0", digest: ID_A, by: "id" }]]);
  assert.ok(e.calls.includes("docker ps -a -q --filter label=com.docker.compose.project=shop"));
});

test("containers the engine cannot be asked of, or answers of in no JSON, are none", async () => {
  const answers = (...each) => async () => each.shift() ?? { status: 1, stdout: "", stderr: "" };
  const of = (exec, project = "shop") => projectContainers({ exec, engine: "docker", project });
  const said = (stdout) => ({ status: 0, stdout, stderr: "" });
  for (const [what, exec] of [["no ps", answers()], ["no container", answers(said("\n"))], ["no inspect", answers(said("c1\n"))], ["no JSON", answers(said("c1\n"), said("Error"))], ["no list", answers(said("c1\n"), said("{}"))]]) {
    assert.deepEqual(await of(exec), [], what);
  }
  assert.deepEqual(await of(() => assert.fail("a file that names no project asks nothing"), null), []);
});

/** A container of `service`, started at `at`, which joined the network namespace of the one with the id `joins`. */
const container = (service, at, { joins, running = true, ...more } = {}) => ({
  ...recorded(service, "cloister:0.1.0", ID_A, "id"),
  State: { Running: running, StartedAt: at },
  HostConfig: { NetworkMode: joins === undefined ? "shop_edge-router-tool" : `container:${joins}` },
  ...more,
});

test("a container is left behind when the one whose network namespace it joined has ended, or was started after it (ADR-0091 §3)", () => {
  const joined = (relay, tool, more) => leftBehind([container("tool", tool, { joins: "c-tool.http", ...more?.tool }), container("tool.http", relay, more?.relay)]);
  const left = [{ id: "c-tool", service: "tool", joined: "tool.http" }];
  // Times as the engine writes them, to the nanosecond, with no trailing zero.
  for (const [relay, tool] of [
    ["2026-12-27T12:00:00Z", "2026-12-27T12:00:01Z"],
    ["2026-12-27T12:00:00.1Z", "2026-12-27T12:00:00.100000001Z"],
    ["2026-12-27T12:00:00.12Z", "2026-12-27T12:00:00.2Z"],
    ["2026-12-27T13:00:00.5+01:00", "2026-12-27T12:00:00.6Z"],
  ]) {
    assert.deepEqual(joined(relay, tool), [], `${relay}, then ${tool}`);
    assert.deepEqual(joined(tool, relay), left, `${tool}, after ${relay}`);
  }
  const [first, then] = ["2026-12-27T12:00:00Z", "2026-12-27T12:00:01Z"];
  assert.deepEqual(joined(first, then, { relay: { running: false } }), left, "the relay has ended");
  // Compose starts one that has ended, in the order the two are started in.
  assert.deepEqual(joined(then, first, { tool: { running: false } }), []);
  // One on networks of its own joined no container, and one whose holder is
  // gone is made again by compose, since its declaration names another.
  assert.deepEqual(leftBehind([container("router", first), container("tool", first, { joins: "c-gone" })]), []);
});

test("up stops a container left behind before it starts compose, and starts nothing when it cannot be stopped (ADR-0091 §3)", async (t) => {
  const root = await clusterDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async (more, images = { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } }) => {
    const e = engine({
      images,
      containers: [container("tool", "2026-12-27T12:00:00Z", { joins: "c-tool.http", ...more }), container("tool.http", "2026-12-27T12:00:01Z"), container("router", "2026-12-27T12:00:00Z")],
    });
    const said = [];
    const spawn = (bin, args, opts) => {
      e.calls.push("compose starts");
      return fakeCompose(0).spawn(bin, args, opts);
    };
    const code = await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true }, { exec: e.exec, spawn, log: (l) => said.push(l), errLog: (l) => said.push(l), env: {} });
    return { code, said, calls: e.calls.filter((call) => /^docker stop |^compose/.test(call)) };
  };
  const { code, said, calls } = await run();
  assert.equal(code, 0);
  assert.deepEqual(calls, ["docker stop c-tool", "compose starts"]);
  assert.ok(said.includes("cloister cluster up: stopping tool, for compose to start again: tool.http was started, or ended, since tool joined its network namespace (ADR-0091 §3)"), said.join("\n"));
  const refused = await run({ unstoppable: true });
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.calls, ["docker stop c-tool"]);
  assert.deepEqual(refused.said.slice(-2), ["cloister cluster up: tool could not be stopped (Error response from daemon: cannot stop container: c-tool)", "cloister cluster up: nothing was started"]);
  // A run that will start nothing stops nothing.
  const imageless = await run({}, {});
  assert.deepEqual([imageless.code, imageless.calls, imageless.said.at(-1)], [1, [], "cloister cluster up: nothing was started"]);
});

test("only a moved local build's old tag is stale", () => {
  const now = [{ service: "router", image: "cloister:0.1.0", run: `cloister:sha256-${hex("b")}`, digest: ID_B, by: "id" }];
  assert.deepEqual(staleTags(now, new Map([["router", { image: "cloister:0.1.0", digest: ID_A, by: "id" }]])), [`cloister:sha256-${hex("a")}`]);
  assert.deepEqual(staleTags(now, new Map([["router", { image: "cloister:0.1.0", digest: ID_B, by: "id" }]])), []);
  // A pinned image never ran under a tag cloister made.
  assert.deepEqual(staleTags(now, new Map([["router", { image: `ghcr.io/acme/r@${MANIFEST}`, digest: MANIFEST, by: "pinned" }]])), []);
});

const COMPOSE = "name: shop\nservices:\n  router:\n    image: cloister:0.1.0\n    labels:\n      - \"cloister.bundle=router\"\n";

/** cluster.toml for one bundle, router, running `image`, with `extra` lines in its external table. */
const declaration = (image, extra = "") =>
  `[metadata]\nname = "shop"\nversion = "0.1.0"\n\n[[bundles]]\nname = "router"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "${image}"\n${extra}`;

/**
 * A cluster directory as `cloister cluster generate` leaves it: cluster.toml
 * declaring `image` (and `extra`), the other `files`, and what generate writes
 * from them with the machine settings in `env`.
 */
async function clusterDir(image = "cloister:0.1.0", { files = {}, extra = "", env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-compose-up-"));
  writeFileSync(join(dir, "cluster.toml"), declaration(image, extra));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  await generateClusterArtifacts({ root: dir, env, warn: () => {} });
  return dir;
}

/** cluster.lock.toml pinning `ref` at `digest`. */
const pinning = (ref, digest) => `schema = "cloister/lockfile/v2"\n\n[[images]]\nref = "${ref}"\ndigest = "${digest}"\n`;

/** `up` in `root` with `env`, against an engine and a compose that record whether they were asked anything. */
async function upIn(root, env = {}) {
  const asked = [];
  let started = false;
  const errors = [];
  const code = await composeUp(
    { root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true },
    {
      exec: (bin, args) => { asked.push([bin, ...args].join(" ")); return { status: 1, stdout: "", stderr: "" }; },
      spawn: () => { started = true; },
      log: () => {},
      errLog: (line) => errors.push(line),
      env,
    },
  );
  return { code, asked, started, errors };
}

/** A compose that exits `status`, keeping what it was started with and the override it read. */
function fakeCompose(status = 0) {
  const seen = {};
  const spawn = (bin, args, opts) => {
    Object.assign(seen, { bin, args, cwd: opts.cwd, env: opts.env });
    const override = args[args.indexOf("-f", args.indexOf("-f") + 1) + 1];
    seen.override = override;
    seen.overrideText = readFileSync(override, "utf8");
    return { on: (event, cb) => { if (event === "close") queueMicrotask(() => cb(status)); } };
  };
  return { spawn, seen };
}

test("up starts the committed file with an override that pins and records each image, then cleans up", async () => {
  const root = await clusterDir();
  try {
    const e = engine({
      images: { "cloister:0.1.0": { Id: ID_B, RepoDigests: [] }, [`cloister:sha256-${hex("a")}`]: { Id: ID_A, RepoDigests: [] } },
      containers: [recorded("router", "cloister:0.1.0", ID_A, "id")],
    });
    const { spawn, seen } = fakeCompose(0);
    const logs = [];
    const file = join(root, "cluster.compose.yaml");
    const code = await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec: e.exec, spawn, log: (l) => logs.push(l), errLog: (l) => logs.push(l), env: {} });
    assert.equal(code, 0);
    // The committed file first, so the cluster root stays the project directory.
    assert.deepEqual(seen.args.slice(0, 4), ["compose", "-f", file, "-f"]);
    assert.deepEqual(seen.args.slice(5), ["up", "-d"]);
    assert.equal(seen.cwd, root);
    const override = parseYaml(seen.overrideText);
    assert.deepEqual(override.services.router, {
      image: `cloister:sha256-${hex("b")}`,
      labels: [`${IMAGE_LABELS.image}=cloister:0.1.0`, `${IMAGE_LABELS.digest}=${ID_B}`, `${IMAGE_LABELS.by}=id`],
    });
    assert.ok(logs.some((l) => l === `  router: cloister:0.1.0 runs as sha256:${"b".repeat(12)} (image ID, moved from sha256:${"a".repeat(12)})`), logs.join("\n"));
    // The run's directory goes when the run ends, and so does the old build's tag.
    assert.equal(existsSync(dirname(seen.override)), false);
    assert.ok(e.calls.includes(`docker image rm cloister:sha256-${hex("a")}`), e.calls.join("\n"));
    assert.ok(logs.some((l) => /removed cloister:sha256-a{64}, which an earlier build ran under/.test(l)), logs.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("up refuses before compose starts when an image cannot be resolved", async () => {
  const root = await clusterDir();
  try {
    const e = engine();
    let started = false;
    const errors = [];
    const code = await composeUp(
      { root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: false },
      { exec: e.exec, spawn: () => { started = true; }, log: () => {}, errLog: (l) => errors.push(l), env: {} },
    );
    assert.equal(code, 1);
    assert.equal(started, false);
    assert.match(errors.join("\n"), /image cloister:0\.1\.0 \(service router\) is not on this machine/);
    assert.match(errors.at(-1), /nothing was started/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const ON_WORKSPACE = `workspace = "write"

[[bundles]]
name = "gw"
kind = "external"
tier = "hypervisor"
hypervisorRationale = "runs the gateway"
workerdServiceName = "cloister"

[bundles.external]
image = "cloister:0.1.0"
state = "gw-data"

[[bundles.external.env]]
name = "RECEIPT_SIGNING_KEY"
secret = "SHOP_RECEIPT_KEY"

[[bundles.ports]]
name = "mcp"
port = 8787
appProtocol = "art.http"
`;

/**
 * `up -d` in a cluster whose `router` is given the workspace, and whose
 * gateway reads a secret, run with `env`: what `compose config` and the
 * engine's `info` answer is `config`'s and `info`'s, and an answer that is no
 * text is a failure's words.
 */
async function upOnWorkspace(env, { config = (text, given) => JSON.stringify(readCompose(text, { env: given })), info } = {}) {
  const root = await clusterDir("cloister:0.1.0", { extra: ON_WORKSPACE });
  try {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
    const asked = [];
    const answer = (said) => (typeof said === "string" ? { status: 0, stdout: said, stderr: "" } : { status: 1, stdout: "", stderr: said.failed });
    const file = join(root, "cluster.compose.yaml");
    const exec = (bin, args, options) => {
      if (args.at(-1) === "config") {
        // Its answer holds each value compose reads, so it is given no secret.
        assert.equal(options.env.SHOP_RECEIPT_KEY, NO_SECRET);
        asked.push({ line: [bin, ...args].join(" "), cwd: options.cwd });
        return answer(config(readFileSync(file, "utf8"), options.env));
      }
      if (args[0] === "info") {
        asked.push({ line: [bin, ...args].join(" ") });
        return answer(info);
      }
      return e.exec(bin, args);
    };
    const { spawn, seen } = fakeCompose(0);
    const lines = [];
    const errors = [];
    const code = await composeUp(
      { root, file, compose: ["docker", "compose"], detach: true },
      { exec, spawn, log: (l) => lines.push(l.replaceAll(root, "ROOT")), errLog: (l) => errors.push(l.replaceAll(root, "ROOT")), env },
    );
    return { code, seen, lines, errors, asked: asked.map((a) => JSON.parse(JSON.stringify(a).replaceAll(root, "ROOT"))), engineAsked: e.calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const CONFIG = { line: "docker compose -f ROOT/cluster.compose.yaml config", cwd: "ROOT" };
const INFO = { line: "docker info --format {{json .}}" };
const rootless = JSON.stringify({ host: { kernel: release(), security: { rootless: true } } });

test("a bundle given the workspace is started as its owner, whom the engine is asked for", async () => {
  const env = { SHOP_RECEIPT_KEY: "a-key-that-is-not-a-secret" };
  const { code, seen, lines, errors, asked } = await upOnWorkspace(env, { info: rootless });
  assert.deepEqual({ code, errors, asked }, { code: 0, errors: [], asked: [CONFIG, INFO] });
  assert.deepEqual(seen.env, { ...env, CLOISTER_WORKSPACE_USER: "0:0" });
  assert.ok(lines.includes("cloister cluster up: workspace ROOT, given to router as 0:0, who is you to a rootless engine (ADR-0078 §3)"), lines.join("\n"));
  assert.match(lines.at(-1), /^cloister cluster up: CLOISTER_WORKSPACE_USER=0:0 docker compose -f ROOT\/cluster\.compose\.yaml -f .* up -d$/);
});

test("an operator who has set the user has chosen, and the engine is not asked", async () => {
  const { code, seen, lines, asked } = await upOnWorkspace({ CLOISTER_WORKSPACE_USER: "5:6", CLOISTER_WORKSPACE: "./src" }, { info: { failed: "not asked" } });
  assert.deepEqual({ code, asked }, { code: 0, asked: [CONFIG] });
  assert.deepEqual(seen.env, { CLOISTER_WORKSPACE_USER: "5:6", CLOISTER_WORKSPACE: "./src" });
  assert.ok(lines.includes("cloister cluster up: workspace ROOT/src, given to router as 5:6, as CLOISTER_WORKSPACE_USER says (ADR-0078 §3)"), lines.join("\n"));
  // Set beside the compose file, compose alone knows of it.
  const beside = await upOnWorkspace({}, { config: (text, given) => JSON.stringify(readCompose(text, { env: { ...given, CLOISTER_WORKSPACE_USER: "7:8" } })) });
  assert.deepEqual({ code: beside.code, asked: beside.asked, env: beside.seen.env }, { code: 0, asked: [CONFIG], env: {} });
});

test("where no user can be chosen for the workspace nothing starts, and no image is looked for", async () => {
  for (const [answers, said] of [
    [{ config: () => ({ failed: "yaml: line 4: no" }) }, "compose does not read the compose file (yaml: line 4: no)"],
    [{ config: () => "services: {}" }, "compose reads no bundle given the workspace in the compose file, which gives one"],
    [{ info: { failed: "Cannot connect to the Docker daemon" } }, "the engine does not say what its containers' users are to this machine (Cannot connect to the Docker daemon)"],
    ...["{}", "not JSON"].map((info) => [
      { info },
      "workspace ROOT, given to router: the engine does not say what its containers' users are to this machine. Set CLOISTER_WORKSPACE_USER to the user to run as (ADR-0078 §3)",
    ]),
  ]) {
    const { code, seen, errors, engineAsked } = await upOnWorkspace({}, answers);
    assert.deepEqual({ code, seen, errors, engineAsked }, {
      code: 1, seen: {}, errors: [`cloister cluster up: ${said}`, "cloister cluster up: nothing was started"], engineAsked: [],
    });
  }
});

test("`cloister cluster up` without --env goes through the resolution", async () => {
  const root = await clusterDir();
  try {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
    const { spawn, seen } = fakeCompose(0);
    const code = await main(["up", "--dir", root, "-d"], { spawn, exec: e.exec, composeCmd: ["docker", "compose"], log: () => {}, errLog: () => {}, env: {} });
    assert.equal(code, 0);
    assert.equal(parseYaml(seen.overrideText).services.router.image, `cloister:sha256-${hex("a")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ADR-0087: `up` starts the cluster cluster.toml declares, so the compose file
// it starts must be what `cloister cluster generate` would write now. Each way
// one stops being that is refused before the engine is asked anything.

test("up refuses a compose file cluster.toml no longer renders, and starts one generated again", async () => {
  const root = await clusterDir();
  try {
    writeFileSync(join(root, "cluster.toml"), declaration("cloister:0.2.0"));
    const refused = await upIn(root);
    assert.equal(refused.code, 1);
    assert.equal(refused.started, false);
    assert.deepEqual(refused.asked, [], "the refusal is decided from the files alone");
    assert.deepEqual(refused.errors, [
      `cloister cluster up: cluster.compose.yaml is not what cluster.toml renders now. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
      "cloister cluster up: nothing was started",
    ]);

    await generateClusterArtifacts({ root, env: {}, warn: () => {} });
    assert.equal(await composeDrift({ root, file: join(root, "cluster.compose.yaml"), env: {} }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pin cluster.lock.toml has moved since the compose file was written is refused, naming the lock", async () => {
  const root = await clusterDir("ghcr.io/acme/router:1", { files: { "cluster.lock.toml": pinning("ghcr.io/acme/router:1", ID_A) } });
  try {
    const file = join(root, "cluster.compose.yaml");
    assert.equal(parseYaml(readFileSync(file, "utf8")).services.router.image, `ghcr.io/acme/router:1@${ID_A}`);
    assert.equal(await composeDrift({ root, file, env: {} }), null);
    writeFileSync(join(root, "cluster.lock.toml"), pinning("ghcr.io/acme/router:1", ID_B));
    assert.equal(
      await composeDrift({ root, file, env: {} }),
      `cluster.compose.yaml is not what cluster.toml and cluster.lock.toml render now. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
    // A lock that does not parse is named, never read as one with no pins.
    writeFileSync(join(root, "cluster.lock.toml"), "[[images]\n");
    const unparsed = await composeDrift({ root, file, env: {} });
    assert.ok(unparsed.startsWith(`${join(root, "cluster.lock.toml")} is not read: it is not TOML: `), unparsed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a compose file edited by hand is refused, so up starts only what cluster.toml declares", async () => {
  const root = await clusterDir();
  try {
    const file = join(root, "cluster.compose.yaml");
    const written = readFileSync(file, "utf8");
    // lint-allow-rawparse: a hand edit is an edit of the file's bytes, and the drift check compares bytes, so the
    // test makes one: a parse and a write would change the rest of the file too. The assertion below fails on an
    // edit that matched nothing.
    const edited = written.replace("    pull_policy: never\n", "    pull_policy: never\n    privileged: true\n");
    assert.notEqual(edited, written);
    assert.equal(parseYaml(edited).services.router.privileged, true);
    writeFileSync(file, edited);
    const refused = await upIn(root);
    assert.equal(refused.code, 1);
    assert.equal(refused.started, false);
    assert.deepEqual(refused.asked, []);
    assert.match(refused.errors[0], /^cloister cluster up: cluster\.compose\.yaml is not what cluster\.toml renders now\. `cloister cluster generate --dir /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declared state is kept where this machine's CLOISTER_DO_BIND says, so the refusal names it", async () => {
  const state = 'state = "cloister-do"\n';
  // Generated with no bind root, the state is a named volume; this machine now names one.
  const root = await clusterDir("cloister:0.1.0", { extra: state });
  try {
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(parseYaml(readFileSync(file, "utf8")).services.router.volumes, ["cloister-do:/data"]);
    assert.equal(await composeDrift({ root, file, env: {} }), null);
    assert.equal(
      await composeDrift({ root, file, env: { CLOISTER_DO_BIND: "/srv/cloister" } }),
      `cluster.compose.yaml is not what cluster.toml renders now, with this machine's CLOISTER_DO_BIND. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
    // Generated under the bind root, the same file is refused on a machine that sets none.
    await generateClusterArtifacts({ root, env: { CLOISTER_DO_BIND: "/srv/cloister" }, warn: () => {} });
    assert.deepEqual(parseYaml(readFileSync(file, "utf8")).services.router.volumes, ["/srv/cloister/cloister-do:/data"]);
    assert.equal(await composeDrift({ root, file, env: { CLOISTER_DO_BIND: "/srv/cloister" } }), null);
    assert.equal(
      await composeDrift({ root, file, env: {} }),
      `cluster.compose.yaml is not what cluster.toml renders now, with CLOISTER_DO_BIND unset on this machine. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // With no state declared, the render does not read the setting, and the refusal does not name it.
  const stateless = await clusterDir();
  try {
    assert.equal(await composeDrift({ root: stateless, file: join(stateless, "cluster.compose.yaml"), env: { CLOISTER_DO_BIND: "/srv/cloister" } }), null);
  } finally {
    rmSync(stateless, { recursive: true, force: true });
  }
});

test("a lock that is another cluster.toml's is refused, naming the difference, before the compose file is compared (ADR-0026)", async () => {
  const root = await clusterDir();
  try {
    const lock = join(root, "cluster.lock.toml");
    writeFileSync(lock, `schema = "${LOCK_SCHEMA}"\n\n[inputs.gone]\nref = "github://acme/gone/server.json@v1"\n`);
    assert.equal(
      await composeDrift({ root, file: join(root, "cluster.compose.yaml"), env: {} }),
      `${lock} is not the lock of its cluster.toml:\n  - input "gone": the lock has it, and cluster.toml does not declare it\n` +
        `\`cloister cluster resolve --dir ${root}\` writes the lock of cluster.toml as it is now (ADR-0026).`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a directory with no cluster.toml, or one that does not parse, is refused by name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-compose-up-"));
  try {
    const file = join(dir, "cluster.compose.yaml");
    writeFileSync(file, COMPOSE);
    assert.equal(
      await composeDrift({ root: dir, file, env: {} }),
      `there is no cluster.toml in ${dir}. --dir names the cluster's directory`,
    );
    const refused = await upIn(dir);
    assert.equal(refused.code, 1);
    assert.equal(refused.started, false);
    assert.deepEqual(refused.asked, []);

    // `image` outside the bundle's external table is a key the schema does not define.
    writeFileSync(join(dir, "cluster.toml"), "[metadata]\nname = \"shop\"\nversion = \"0.1.0\"\n\n[[bundles]]\nname = \"router\"\nkind = \"external\"\nimage = \"cloister:0.1.0\"\n");
    const unparsed = await composeDrift({ root: dir, file, env: {} });
    assert.ok(unparsed.startsWith(`${join(dir, "cluster.toml")}: `), unparsed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ADR-0071 §1: a foreground `up` stops what it started on every way it can
// be asked to stop. cli/test/cluster/compose-up-process.test.mjs sends real
// signals to a real `cloister cluster up`.

/**
 * A terminal and a compose for `up` to run in: `signals` delivers a stop
 * signal as the system does, `stdout` and `stderr` keep what is written and
 * fail as a closed one does, and `spawn` starts compose. Its `up` ends when
 * the test says (`end`); its `stop` and `kill` end at once with the status
 * `fail` gives them, or 0, after writing what `says` gives them, unless `hold`
 * names them. What `up` runs itself has no id, as a program the system did not
 * start has none, so stopping it asks the stand-in, never a process group.
 */
function stage({ hold = [], fail = {}, says = {} } = {}) {
  const stream = () => Object.assign(new EventEmitter(), {
    text: "",
    write(/** @type {string} */ text) { this.text += text; return true; },
  });
  const terminal = { signals: new EventEmitter(), stdout: stream(), stderr: stream() };
  /** What `up` ran itself, in order. */
  const ran = [];
  const held = new Map();
  let started;
  const upStarted = new Promise((resolve) => { started = resolve; });
  const output = () => Object.assign(new EventEmitter(), { setEncoding() {} });
  const spawn = (bin, args, options) => {
    if (!options.detached) {
      // Compose's `up`, in the terminal's group, as the terminal sees it.
      const up = Object.assign(new EventEmitter(), {
        pid: 4242,
        unrefed: false,
        unref() { up.unrefed = true; },
        end(code = 0, signal = null) { up.emit("close", code, signal); },
      });
      started(up);
      return up;
    }
    const verb = args.at(-1);
    const own = Object.assign(new EventEmitter(), {
      pid: undefined, exitCode: null, signalCode: null, stdout: output(), stderr: output(),
      /** @type {string[]} */
      signals: [],
      kill(signal) { own.signals.push(signal); own.end(null, signal); return true; },
      end(code = 0, signal = null) {
        if (own.exitCode !== null || own.signalCode !== null) return;
        own.exitCode = code;
        own.signalCode = signal;
        own.emit("exit", code, signal);
        own.emit("close", code, signal);
      },
    });
    ran.push({ verb, bin, args, options });
    if (hold.includes(verb)) held.set(verb, own);
    else {
      queueMicrotask(() => {
        for (const [name, text] of Object.entries(says[verb] ?? {})) own[name].emit("data", text);
        own.end(fail[verb] ?? 0);
      });
    }
    return own;
  };
  return { ...terminal, spawn, ran, held, upStarted };
}

/** `up` started in `root`, from the stage `s`, against `exec`. */
function upOn(root, s, { detach = false, exec, tmp } = {}) {
  const errors = [];
  const logs = [];
  const run = composeUp(
    { root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach },
    {
      exec, spawn: s.spawn, signals: s.signals, stdout: s.stdout, stderr: s.stderr,
      log: (line) => logs.push(line), errLog: (line) => errors.push(line), env: {}, ...(tmp ? { tmpdir: tmp } : {}),
    },
  );
  return { run, errors, logs };
}

/** An engine that holds the image the cluster runs. */
const holding = () => engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });

const verbs = (s) => s.ran.map((r) => r.verb);

/** Deliver `signal` `times` times, each once what the one before started has run. */
async function deliver(s, signal, times) {
  for (let i = 0; i < times; i += 1) {
    s.signals.emit(signal);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("a stop while an engine command runs stops that command, starts nothing, and ends up with the stop's status", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  const tmp = mkdtempSync(join(tmpdir(), "cloister-compose-up-run-"));
  try {
    const s = stage();
    const e = holding();
    /** @type {AbortSignal | undefined} */
    let given;
    // The engine is slow to answer `ps`, and a stop is asked for meanwhile.
    const exec = (bin, args, { stop } = {}) => {
      if (args[0] !== "ps") return e.exec(bin, args);
      given = stop;
      queueMicrotask(() => s.signals.emit("SIGTERM"));
      return new Promise((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
    };
    let composeStarted = false;
    void s.upStarted.then(() => { composeStarted = true; });
    const { run, errors } = upOn(root, s, { exec, tmp });
    assert.equal(await run, 143);
    assert.equal(given?.aborted, true, "the engine command was stopped");
    assert.equal(composeStarted, false);
    assert.deepEqual(s.ran, []);
    assert.deepEqual(errors, ["cloister cluster up: SIGTERM: stopping; nothing was started"]);
    assert.deepEqual(readdirSync(tmp), [], "no run directory was made");
    assert.equal(s.signals.listenerCount("SIGTERM"), 0, "up stopped listening");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("SIGTERM while compose runs stops the cluster with compose stop at once, never signalling compose, and up ends with 143", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ says: { stop: { stderr: " Container shop-router-1  Stopped\n" } } });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    s.signals.emit("SIGTERM");
    // At once: SIGTERM may have reached `up` alone, and compose would wait for ever.
    assert.deepEqual(verbs(s), ["stop"]);
    const [stop] = s.ran;
    assert.equal(stop.bin, "docker");
    assert.deepEqual(stop.args, ["compose", "-f", join(root, "cluster.compose.yaml"), "stop"]);
    assert.equal(stop.options.cwd, root);
    assert.equal(stop.options.detached, true, "in a group of its own, with no terminal");
    up.end(0);
    assert.equal(await run, 143);
    assert.deepEqual(verbs(s), ["stop"], "stopped once");
    assert.equal(s.stderr.text, " Container shop-router-1  Stopped\n", "what compose stop says is passed on");
    assert.deepEqual(errors, [`cloister cluster up: SIGTERM: stopping the cluster: docker compose -f ${join(root, "cluster.compose.yaml")} stop`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SIGHUP and SIGQUIT stop the cluster as SIGTERM does, and up ends with 128 plus the signal's number", async (t) => {
  sendNoSignals(t);
  for (const [signal, status] of [["SIGHUP", 129], ["SIGQUIT", 131]]) {
    const root = await clusterDir();
    try {
      const s = stage();
      const { run } = upOn(root, s, { exec: holding().exec });
      const up = await s.upStarted;
      s.signals.emit(signal);
      assert.deepEqual(verbs(s), ["stop"], signal);
      up.end(0);
      assert.equal(await run, status, signal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Ctrl-C, which compose hears too, is left to compose; up stops what it left once it ends, and ends with 130", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage();
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    s.signals.emit("SIGINT");
    assert.deepEqual(s.ran, [], "compose stops the cluster on Ctrl-C itself");
    up.end(130);
    assert.equal(await run, 130);
    assert.deepEqual(verbs(s), ["stop"]);
    assert.deepEqual(errors, [
      "cloister cluster up: SIGINT: compose stops the cluster on Ctrl-C; waiting for compose (pid 4242)",
      `cloister cluster up: compose has ended: stopping the cluster: docker compose -f ${join(root, "cluster.compose.yaml")} stop`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second signal stops the cluster when compose has not, and says what up waits for", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ hold: ["stop"] });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    s.signals.emit("SIGINT");
    s.signals.emit("SIGINT");
    assert.deepEqual(verbs(s), ["stop"]);
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(errors.slice(1), [
      `cloister cluster up: SIGINT again: stopping the cluster: docker compose -f ${file} stop`,
      `cloister cluster up: SIGINT again: waiting for compose (pid 4242) and docker compose -f ${file} stop. A third signal kills the cluster (docker compose -f ${file} kill)`,
    ]);
    up.end(0);
    s.held.get("stop").end(0);
    assert.equal(await run, 130);
    assert.deepEqual(verbs(s), ["stop"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a third signal kills the cluster and ends up's own stop; up waits for compose, then ends with 1", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ hold: ["stop"] });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    await deliver(s, "SIGTERM", 3);
    assert.deepEqual(verbs(s), ["stop", "kill"]);
    assert.deepEqual(s.held.get("stop").signals, ["SIGTERM"], "up's own stop was ended with its group");
    // Compose ends once what it ran is killed.
    up.end(0);
    assert.equal(await run, 1);
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(errors.slice(2), [
      `cloister cluster up: SIGTERM again: killing the cluster: docker compose -f ${file} kill. A fourth signal stops the wait`,
      `cloister cluster up: ended docker compose -f ${file} stop, as the cluster is killed`,
      "cloister cluster up: killed the cluster",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a fourth signal stops the wait: up ends its kill, leaves compose, and ends with 1, saying what may still run", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ hold: ["stop", "kill"] });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    await deliver(s, "SIGINT", 4);
    assert.equal(await run, 1);
    assert.deepEqual(verbs(s), ["stop", "kill"]);
    assert.deepEqual(s.held.get("kill").signals, ["SIGTERM"], "up's own kill was ended with its group");
    assert.equal(up.unrefed, true, "up does not wait for compose to end");
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(errors.slice(-5), [
      `cloister cluster up: SIGINT again: killing the cluster: docker compose -f ${file} kill. A fourth signal stops the wait`,
      `cloister cluster up: ended docker compose -f ${file} stop, as the cluster is killed`,
      `cloister cluster up: SIGINT again: no longer waiting for compose (pid 4242) and docker compose -f ${file} kill`,
      `cloister cluster up: ended docker compose -f ${file} kill, as up no longer waits for it`,
      `cloister cluster up: the cluster may still be running: \`docker compose -f ${file} ps\` shows what runs`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a kill that fails stops the wait, and up ends with 1, saying what may still run", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ hold: ["stop"], fail: { kill: 1 } });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    await deliver(s, "SIGTERM", 3);
    assert.equal(await run, 1);
    assert.equal(up.unrefed, true);
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(errors.slice(-2), [
      `cloister cluster up: docker compose -f ${file} kill exited 1`,
      `cloister cluster up: the cluster may still be running: \`docker compose -f ${file} ps\` shows what runs`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a compose that a signal ended is followed by compose stop, and up ends with 128 plus its number", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage();
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    (await s.upStarted).end(null, "SIGKILL");
    assert.equal(await run, 137);
    assert.deepEqual(verbs(s), ["stop"]);
    assert.match(errors.join("\n"), /compose was ended by SIGKILL: stopping the cluster/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a compose that ends by itself is left as it left the cluster, and up ends with its status", async (t) => {
  sendNoSignals(t);
  for (const status of [0, 3]) {
    const root = await clusterDir();
    try {
      const s = stage();
      const { run } = upOn(root, s, { exec: holding().exec });
      (await s.upStarted).end(status);
      assert.equal(await run, status);
      assert.deepEqual(s.ran, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a stop of up -d waits for compose, and starts no stop of its own; a third signal stops the wait", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage();
    const waited = upOn(root, s, { detach: true, exec: holding().exec });
    const up = await s.upStarted;
    s.signals.emit("SIGTERM");
    up.end(0);
    assert.equal(await waited.run, 143);
    assert.deepEqual(s.ran, []);
    assert.deepEqual(waited.errors, [
      "cloister cluster up: SIGTERM: waiting for compose (pid 4242) to end. What `up -d` has started keeps running, as compose leaves it",
    ]);

    const t2 = stage();
    const gaveUp = upOn(root, t2, { detach: true, exec: holding().exec });
    const detached = await t2.upStarted;
    await deliver(t2, "SIGTERM", 3);
    assert.equal(await gaveUp.run, 1);
    assert.deepEqual(t2.ran, []);
    assert.equal(detached.unrefed, true, "up does not wait for compose to end");
    assert.deepEqual(gaveUp.errors.slice(1), [
      "cloister cluster up: SIGTERM again: waiting for compose (pid 4242). A third signal stops the wait",
      "cloister cluster up: SIGTERM again: no longer waiting for compose (pid 4242); what it starts keeps running",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop that fails ends up with 1, and says how to see what may still run", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ fail: { stop: 1 } });
    const { run, errors } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    s.signals.emit("SIGTERM");
    up.end(0);
    assert.equal(await run, 1);
    const file = join(root, "cluster.compose.yaml");
    assert.deepEqual(errors.slice(1), [
      `cloister cluster up: docker compose -f ${file} stop exited 1`,
      `cloister cluster up: the cluster may still be running: \`docker compose -f ${file} ps\` shows what runs`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output nobody reads stops the cluster at once, nothing more is written there, and up ends with 141", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage({ says: { stop: { stdout: "shop-router-1\n" } } });
    const { run, errors, logs } = upOn(root, s, { exec: holding().exec });
    const up = await s.upStarted;
    const logged = logs.length;
    s.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    assert.deepEqual(verbs(s), ["stop"]);
    up.end(0);
    assert.equal(await run, 141);
    assert.equal(s.stdout.text, "", "what compose stop wrote to the closed output is dropped");
    assert.equal(logs.length, logged);
    assert.match(errors[0], /^cloister cluster up: output cannot be written \(EPIPE\): stopping the cluster: /);
    assert.equal(s.stdout.listenerCount("error"), 0, "up stopped listening");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a third signal while the run's files are removed stops the removal, naming the tags kept", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage();
    const e = engine({
      images: { "cloister:0.1.0": { Id: ID_B, RepoDigests: [] } },
      containers: [recorded("router", "cloister:0.1.0", ID_A, "id")],
    });
    let removing;
    const removalAsked = new Promise((resolve) => { removing = resolve; });
    const exec = (bin, args, { stop } = {}) => {
      if (args[0] !== "image" || args[1] !== "rm") return e.exec(bin, args);
      removing();
      return new Promise((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
    };
    const { run, errors } = upOn(root, s, { detach: true, exec });
    const up = await s.upStarted;
    s.signals.emit("SIGTERM");
    up.end(0);
    await removalAsked;
    s.signals.emit("SIGTERM");
    s.signals.emit("SIGTERM");
    assert.equal(await run, 143);
    assert.deepEqual(errors.slice(1), [
      "cloister cluster up: SIGTERM again: removing the tags an earlier build ran under. A third signal stops that",
      `cloister cluster up: kept cloister:sha256-${hex("a")}, which an earlier build ran under`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop once compose has ended waits for the run's files to be removed, says so, and leaves compose's status", async (t) => {
  sendNoSignals(t);
  const root = await clusterDir();
  try {
    const s = stage();
    const e = engine({
      images: { "cloister:0.1.0": { Id: ID_B, RepoDigests: [] } },
      containers: [recorded("router", "cloister:0.1.0", ID_A, "id")],
    });
    let removing;
    const removalAsked = new Promise((resolve) => { removing = resolve; });
    let removed;
    const exec = (bin, args, opts) => {
      if (args[0] !== "image" || args[1] !== "rm") return e.exec(bin, args, opts);
      removing();
      return new Promise((resolve) => { removed = () => resolve({ status: 0, stdout: "", stderr: "", error: null }); });
    };
    const { run, errors, logs } = upOn(root, s, { exec });
    const up = await s.upStarted;
    up.end(3);
    await removalAsked;
    s.signals.emit("SIGINT");
    await deliver(s, "SIGINT", 1);
    removed();
    assert.equal(await run, 3, "compose's status is the run's");
    assert.deepEqual(verbs(s), [], "nothing is stopped: compose has ended");
    assert.deepEqual(errors, [
      "cloister cluster up: SIGINT: compose has ended; removing the tags an earlier build ran under. A third signal stops that",
      "cloister cluster up: SIGINT again: removing the tags an earlier build ran under. A third signal stops that",
    ]);
    assert.ok(logs.some((l) => /removed cloister:sha256-a{64}, which an earlier build ran under/.test(l)), logs.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
