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
  IMAGE_LABELS, NO_SECRET, SERVED_LABEL, composeArgs, composeDrift, composeNames, composeServices, composeUp, contentTag, engineExec, engineFor, previousRecords, resolveRunImages, staleTags,
} from "../../lib/cluster/compose-up.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { GATEWAY_ARGS } from "../../lib/cluster/gateway-host.mjs";
import { gatewayDrift, generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { LOCK_SCHEMA } from "../../lib/cluster/lockfile.mjs";
import { main } from "../../commands/cluster.mjs";
import { FROM_TOML, staleConfig, staleDeclaration } from "../fixtures/cluster-copy.mjs";
import { ADDED, ANOTHERS, DOCKER_COMPOSE, container, ended, engine } from "../fixtures/container-engine.mjs";
import { headerOf } from "../fixtures/parsed.mjs";
import { sendNoSignals } from "../fixtures/stand-ins.mjs";

const hex = (c) => c.repeat(64);
const ID_A = `sha256:${hex("a")}`;
const ID_B = `sha256:${hex("b")}`;
const MANIFEST = `sha256:${hex("c")}`;

test("a compose command names the project the cluster's file names, which compose reads after COMPOSE_PROJECT_NAME (ADR-0078 §7)", () => {
  assert.equal(composeNames("name: shop\nservices: {}\n").project, "shop");
  assert.deepEqual(composeArgs("shop", "/c/cluster.compose.yaml"), ["-p", "shop", "-f", "/c/cluster.compose.yaml"]);
  // Compose names the project of a file that names none.
  for (const text of ["services: {}\n", 'name: ""\nservices: {}\n', ""]) assert.equal(composeNames(text).project, null, text);
  // It changes one it does not take, and refuses that one given with `-p`.
  for (const name of ["Shop", "my shop", "_shop", "a$$b", "${P:-shop}"]) assert.equal(composeNames(`name: "${name}"\nservices: {}\n`).project, null, name);
  assert.deepEqual(composeArgs(null, "/c/cluster.compose.yaml"), ["-f", "/c/cluster.compose.yaml"]);
});

test("every service and network the cluster's file names is read from it, a network by the name compose gives it on the engine (ADR-0071)", () => {
  // A service whose image names nothing is one the file names all the same.
  assert.deepEqual(composeNames('name: shop\nservices:\n  web:\n    image: web:1\n  db:\n    image: ""\nnetworks:\n  inside.web: {}\n  inside.web.db:\n'), {
    project: "shop", services: ["web", "db"], networks: ["shop_inside.web", "shop_inside.web.db"],
  });
});

test("the engine is the one the compose command drives", () => {
  assert.equal(engineFor(["docker", "compose"]), "docker");
  assert.equal(engineFor(["podman", "compose"]), "podman");
  assert.equal(engineFor(["docker-compose"]), "docker");
  assert.equal(engineFor(["/usr/local/bin/docker-compose"]), "docker");
  assert.equal(engineFor(["podman-compose"]), "podman");
  // The knob `cloister artifacts pull` already reads names it for both.
  assert.equal(engineFor(["docker", "compose"], { CONTAINER_CMD: "podman" }), "podman");
});

test("a local build runs under a tag made from its image ID", () => {
  assert.equal(contentTag("cloister:0.1.0", ID_A), `cloister:sha256-${hex("a")}`);
  assert.equal(contentTag("bitnami/redis:7", ID_A), `bitnami/redis:sha256-${hex("a")}`);
  assert.equal(contentTag("localhost:5000/x:dev", ID_A), `localhost:5000/x:sha256-${hex("a")}`);
});

test("the compose file's services and project are read from it", () => {
  const { project, services } = composeServices("name: shop\nservices:\n  web:\n    image: web:1\n  db:\n    image: \"db@sha256:" + hex("d") + "\"\n    user: \"0\"\n  built:\n    build: .\n");
  assert.equal(project, "shop");
  assert.deepEqual(services, [{ service: "db", image: `db@sha256:${hex("d")}`, user: "0" }, { service: "web", image: "web:1", user: null }]);
});

test("the services and project are read without a secret the file requires, and a variable in an image is refused", () => {
  // The gateway's host reads a secret from compose's environment, which
  // compose takes from the environment it runs in or the .env file beside the
  // file: cloister reads the images it resolves without it.
  const text = 'name: shop\nservices:\n  gw:\n    image: "cloister:0.1"\n    environment:\n      - "KEY=${KEY_V:?set it}"\n';
  assert.deepEqual(composeServices(text), { project: "shop", services: [{ service: "gw", image: "cloister:0.1", user: null }] });
  assert.throws(() => composeServices('services:\n  a:\n    image: "app:${TAG:-1}"\n'), /takes \$\{TAG\} from compose's environment/);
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

const recorded = (service, image, digest, by, more = {}) => container(service, { labels: { [IMAGE_LABELS.image]: image, [IMAGE_LABELS.digest]: digest, [IMAGE_LABELS.by]: by, ...more } });

test("the previous run's record is read back from its containers' labels", () => {
  const rows = [recorded("router", "cloister:0.1.0", ID_A, "id", { [SERVED_LABEL]: ID_B }), recorded("web", "web:dev", ID_B, "id"), container("tool")];
  assert.deepEqual([...previousRecords(rows)], [
    ["router", { image: "cloister:0.1.0", digest: ID_A, by: "id", served: ID_B }],
    ["web", { image: "web:dev", digest: ID_B, by: "id", served: "" }],
  ]);
});

test("a tag a local build ran under is stale once no service runs under it", () => {
  const now = [{ service: "router", image: "cloister:0.1.0", run: `cloister:sha256-${hex("b")}`, digest: ID_B, by: "id" }];
  assert.deepEqual(staleTags(now, new Map([["router", { image: "cloister:0.1.0", digest: ID_A, by: "id" }]])), [`cloister:sha256-${hex("a")}`]);
  assert.deepEqual(staleTags(now, new Map([["router", { image: "cloister:0.1.0", digest: ID_B, by: "id" }]])), []);
  // A pinned image never ran under a tag cloister made.
  assert.deepEqual(staleTags(now, new Map([["router", { image: `ghcr.io/acme/r@${MANIFEST}`, digest: MANIFEST, by: "pinned" }]])), []);
  // One service runs a pinned image now, one has left the cluster, and one ran what another runs now.
  const before = { image: "web:dev", digest: ID_A, by: "id" };
  assert.deepEqual(staleTags(
    [...now, { service: "web", image: `ghcr.io/acme/web@${MANIFEST}`, run: `ghcr.io/acme/web@${MANIFEST}`, digest: MANIFEST, by: "pinned" }],
    new Map([["web", before], ["idle", { ...before, image: "idle:dev" }], ["relay", { image: "cloister:0.1.0", digest: ID_B, by: "id" }]]),
  ), [`idle:sha256-${hex("a")}`, `web:sha256-${hex("a")}`]);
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
  const said = [];
  const errors = [];
  const code = await composeUp(
    { root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true },
    {
      exec: (bin, args) => { asked.push([bin, ...args].join(" ")); return { status: 1, stdout: "", stderr: "" }; },
      spawn: () => { started = true; },
      log: (line) => said.push(line),
      errLog: (line) => errors.push(line),
      env,
    },
  );
  return { code, asked, started, said, errors };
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
    assert.deepEqual(seen.args.slice(0, 6), ["compose", "-p", "shop", "-f", file, "-f"]);
    assert.deepEqual(seen.args.slice(7), ["up", "-d"]);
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

test("up records what the gateway serves on its container, by which compose makes it anew once that has changed, and says so (ADR-0090 §4)", async (t) => {
  const root = await clusterDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async (served, ...ran) => {
    const { exec } = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } }, containers: ran });
    const { spawn, seen } = fakeCompose(0);
    const logs = [];
    assert.equal(await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true, served }, { exec, spawn, log: (l) => logs.push(l), errLog: (l) => logs.push(l), env: {} }), 0);
    return { labels: parseYaml(seen.overrideText).services.router.labels.slice(3), says: logs.filter((line) => line.includes("gateway/")) };
  };
  const before = (...served) => recorded("router", "cloister:0.1.0", ID_A, "id", ...served.map((digest) => ({ [SERVED_LABEL]: digest })));
  const labels = [`${SERVED_LABEL}=${ID_B}`];
  const anew = (why) => `cloister cluster up: router is made anew: it reads gateway/ as it starts, and ${why} (ADR-0090 §4)`;
  const serves = { bundle: "router", digest: ID_B };
  assert.deepEqual(await run(serves, before(ID_B)), { labels, says: [] });
  assert.deepEqual(await run(serves, before(MANIFEST)), { labels, says: [anew("that has changed since")] });
  assert.deepEqual(await run(serves, before()), { labels, says: [anew("nothing says what it read")] });
  assert.deepEqual(await run(serves), { labels, says: [] }, "none has run");
  assert.deepEqual(await run({ bundle: "elsewhere", digest: ID_B }, before()), { labels: [], says: [] }, "compose does not run the gateway");
  assert.deepEqual(await run(null, before()), { labels: [], says: [] });
});

test("up says which services their image starts as root with none of its rights, and what to declare for one that needs them (ADR-0078 §11)", async (t) => {
  // Each guest's image names the user after it. One that names none starts its program as root.
  const users = { zero: "0", none: "", named: "root", grouped: "root:root", numbered: "0:0", own: "65532", byname: "memcache:memcache", pulled: "", declared: "" };
  const run = async (names) => {
    const root = await clusterDir("cloister:0.1.0", {
      extra: names.map((name) => `\n[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example.com/${name}:1"\n${name === "declared" ? "needsRoot = true\n" : ""}`).join(""),
    });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const image = (name) => [`example.com/${name}:1`, { Id: ID_A, RepoDigests: [], Config: { User: users[name] } }];
    const e = engine({
      images: { "cloister:0.1.0": { Id: ID_B, RepoDigests: [] }, ...Object.fromEntries(names.filter((name) => name !== "pulled").map(image)) },
      pulls: Object.fromEntries([image("pulled")]),
    });
    const said = [];
    const code = await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true }, {
      exec: e.exec, spawn: fakeCompose(0).spawn, log: (line) => said.push(line), errLog: (line) => said.push(line), env: {},
    });
    assert.equal(code, 0, said.join("\n"));
    return said.filter((line) => line.includes("needsRoot"));
  };
  // The bundle that needs root says so in cluster.toml.
  assert.deepEqual(await run(Object.keys(users)), [
    "cloister cluster up: grouped, named, none, numbered, pulled, zero: started as root, as the image says, with none of root's rights that " +
      "cluster.toml does not ask for. A program that changes a file's owner, or goes on as another user, needs needsRoot = true there (ADR-0078 §11)",
  ]);
  assert.deepEqual(await run(["own", "byname", "declared"]), [], "nothing is said where no image starts one so");
});

test("up starts a cluster with Docker Compose alone: another is refused by what it says it is, and nothing more is asked (ADR-0009)", async (t) => {
  const directory = async (extra) => {
    const root = await clusterDir("cloister:0.1.0", { extra });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const run = async (root, compose, answered) => {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
    const asked = [];
    const exec = (bin, args, options) => {
      asked.push({ line: [bin, ...args].join(" "), cwd: options.cwd, secret: options.env?.SHOP_RECEIPT_KEY });
      return asked.length === 1 ? answered : e.exec(bin, args);
    };
    const { spawn, seen } = fakeCompose(0);
    const errors = [];
    const env = { SHOP_RECEIPT_KEY: "not-a-secret" };
    const code = await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose, detach: true }, { exec, spawn, log: () => {}, errLog: (line) => errors.push(line), env });
    return { code, asked, errors, started: seen.bin !== undefined };
  };
  const says = (stdout, stderr = "") => ({ status: 0, stdout, stderr });
  const other = (command, is) =>
    `\`${command}\` says it is "${is}", and a cluster is started with Docker Compose: another may leave out what cluster.compose.yaml asks for. ` +
    "Set COMPOSE_CMD to a command that runs Docker Compose, or, for `podman compose`, PODMAN_COMPOSE_PROVIDER to its program (ADR-0009)";
  // What each answered when it was tried.
  const notice = (program) => `>>>> Executing external compose provider "${program}". Please see podman-compose(1) for how to disable this message. <<<<\n\n`;
  for (const [compose, answered, why] of [
    [["nerdctl", "compose"], says("nerdctl Compose version v2.4.5\n"), other("nerdctl compose", "nerdctl Compose version v2.4.5")],
    [["podman", "compose"], says("podman version 5.7.0\npodman-compose version 1.6.0\n", notice("/usr/bin/podman-compose")), other("podman compose", "podman version 5.7.0, podman-compose version 1.6.0")],
    [["docker", "compose"], { status: 1, stdout: "", stderr: "docker: unknown command: docker compose\n\nRun 'docker --help' for more information\n" },
      "`docker compose` does not say which compose it is (docker: unknown command: docker compose Run 'docker --help' for more information)"],
    [["my-compose"], { status: null, stdout: "", stderr: "", error: new Error("spawn my-compose ENOENT") }, "`my-compose` does not say which compose it is (spawn my-compose ENOENT)"],
    [["my-compose"], says(""), other("my-compose", "")],
  ]) {
    // A cluster given the workspace has more to ask of both before an image is looked for.
    const root = await directory(ON_WORKSPACE);
    assert.deepEqual(await run(root, compose, answered), {
      code: 1, started: false, errors: [`cloister cluster up: ${why}`, "cloister cluster up: nothing was started"],
      asked: [{ line: `${compose.join(" ")} version`, cwd: root, secret: NO_SECRET }],
    });
  }
  for (const [compose, answered] of [
    [["docker", "compose"], says(`${DOCKER_COMPOSE}\n`)],
    [["podman", "compose"], says(`${DOCKER_COMPOSE}\n`, notice("/usr/libexec/docker/cli-plugins/docker-compose"))],
  ]) {
    const { code, started, errors } = await run(await directory(READS_A_SECRET), compose, answered);
    assert.deepEqual({ code, started, errors }, { code: 0, started: true, errors: [] });
  }
});

test("up clears what the last run left once each image is known, and before it starts compose; it starts nothing when it cannot (ADR-0078 §8)", async (t) => {
  const root = await clusterDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async ({ images = { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } }, refusing } = {}) => {
    const e = engine({ images, containers: [container("router", { state: ended(1) })] });
    const asked = [];
    const exec = (bin, args) => {
      const what = args[0] === "compose" ? `compose ${args.at(-1)}` : args.slice(0, args[0] === "ps" ? 1 : 2).join(" ");
      asked.push(what);
      return what === refusing ? { status: 1, stdout: "", stderr: "Error: no\n" } : e.exec(bin, args);
    };
    const said = [];
    const spawn = (...started) => {
      asked.push("compose starts");
      return fakeCompose(0).spawn(...started);
    };
    const code = await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true }, { exec, spawn, log: () => {}, errLog: (line) => said.push(line), env: {} });
    return { code, asked, said };
  };
  const read = ["compose version", "image inspect", `tag ${ID_A}`, "compose config"];
  const cleared = [...read, "ps", "container inspect", "network ls", "network ls", "logs --tail", "rm --volumes"];
  const { code, asked } = await run();
  assert.deepEqual([code, asked], [0, [...cleared, "compose starts"]]);
  for (const [refusing, before, why] of [
    ["compose config", read, "compose does not read the compose file (Error: no)"],
    ["ps", [...read, "ps"], "the engine does not say which containers shop has (Error: no)"],
    ["rm --volumes", cleared, "router's container could not be removed (Error: no)"],
  ]) {
    assert.deepEqual(await run({ refusing }), { code: 1, asked: before, said: [`cloister cluster up: ${why}`, "cloister cluster up: nothing was started"] });
  }
  // A run that will start nothing clears nothing.
  const imageless = await run({ images: {} });
  assert.deepEqual([imageless.code, imageless.asked, imageless.said.at(-1)], [1, ["compose version", "image inspect"], "cloister cluster up: nothing was started"]);
});

test("before it starts compose, up removes each container the file no longer names or another compose made, each such network, and what runs on one; it starts nothing when it cannot (ADR-0071)", async (t) => {
  const root = await clusterDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  const [network] = composeNames(readFileSync(file, "utf8")).networks;
  const gone = "shop_inside.router.idle";
  const run = async ({ idle = {}, router = {}, others = [], unread = null } = {}) => {
    const e = engine({
      images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] }, [`idle:sha256-${hex("b")}`]: { Id: ID_B, RepoDigests: [] } },
      containers: [
        { ...recorded("idle", "idle:dev", ID_B, "id"), NetworkSettings: { Networks: { [gone]: {} } }, ...idle },
        container("router", { networks: [network, gone], ...router }),
        container("debug", { labels: ADDED, networks: ["shop_debug"] }),
      ],
      networks: [network, gone, "shop_debug"],
      others,
      unread,
    });
    const happened = [];
    const exec = (bin, args) => {
      if (["stop", "rm", "network"].includes(args[0]) || args[1] === "rm") happened.push(args.join(" "));
      return e.exec(bin, args);
    };
    const spawn = (...started) => {
      happened.push("compose starts");
      return fakeCompose(0).spawn(...started);
    };
    const [logs, errors] = [[], []];
    const code = await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec, spawn, log: (line) => logs.push(line), errLog: (line) => errors.push(line), env: {} });
    return { code, happened, logs, errors, left: e.left() };
  };
  const listed = ["com.docker.compose.project=shop", "com.docker.compose.network"].map((label) => `network ls --filter label=${label} --format {{.Name}}`);
  const { code, happened, logs, left } = await run();
  assert.equal(code, 0);
  assert.deepEqual(happened, [
    "stop c-idle", "rm --volumes c-idle", ...listed, "stop c-router", "rm --volumes c-router", `network rm ${gone}`, "compose starts",
    `image rm idle:sha256-${hex("b")}`,
  ]);
  assert.deepEqual(left, ["c-debug"]);
  assert.deepEqual(logs.filter((line) => /idle|stopping/.test(line)), [
    "  idle: running",
    "cloister cluster up: stopping what runs on a network cluster.compose.yaml no longer names (ADR-0071): router",
    `cloister cluster up: removed network ${gone}, which cluster.compose.yaml no longer names`,
    `cloister cluster up: removed idle:sha256-${hex("b")}, which an earlier build ran under`,
  ]);

  // What another compose started is replaced, though the file names it (ADR-0009).
  const replaced = await run({ router: { labels: ANOTHERS }, others: [network] });
  assert.deepEqual([replaced.code, replaced.left, replaced.happened.slice(0, -1)], [0, ["c-debug"], [
    "stop c-idle c-router", "rm --volumes c-idle", "rm --volumes c-router", ...listed, ...[network, gone].sort().map((name) => `network rm ${name}`), "compose starts",
  ]]);

  // No network goes while something the engine did not stop is on it, and
  // nothing of the last run goes when compose does not read the run's files.
  for (const [more, expected, why] of [
    [{ idle: { unstoppable: true } }, { happened: ["stop c-idle"], left: ["c-idle", "c-router", "c-debug"] }, "idle could not be stopped (Error response from daemon: cannot stop container: c-idle)"],
    [{ router: { unstoppable: true } }, { happened: ["stop c-idle", "rm --volumes c-idle", ...listed, "stop c-router"], left: ["c-router", "c-debug"] }, "router could not be stopped (Error response from daemon: cannot stop container: c-router)"],
    [{ unread: "required variable KEY is missing a value" }, { happened: [], left: ["c-idle", "c-router", "c-debug"] }, "compose does not read the compose file (required variable KEY is missing a value)"],
  ]) {
    const kept = await run(more);
    assert.deepEqual({ code: kept.code, happened: kept.happened, left: kept.left, errors: kept.errors }, { code: 1, ...expected, errors: [`cloister cluster up: ${why}`, "cloister cluster up: nothing was started"] });
  }
});

test("what an engine command answers is read, or dropped where it is not to be, and its words are kept", async () => {
  const command = ["-e", 'process.stdout.write("each value it reads"); process.stderr.write("why"); process.exitCode = 3;'];
  assert.deepEqual(await engineExec(process.execPath, command), { status: 3, stdout: "each value it reads", stderr: "why", error: null });
  assert.deepEqual(await engineExec(process.execPath, command, { stdout: "ignore" }), { status: 3, stdout: "", stderr: "why", error: null });
});

test("up has compose read the files it starts it with, as it starts it, and drops the answer, which holds each value", async (t) => {
  const root = await clusterDir("cloister:0.1.0", { extra: ON_WORKSPACE });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
  const read = [];
  const exec = (bin, args, options) => {
    if (args[0] === "info") return { status: 0, stdout: rootless, stderr: "" };
    if (args.at(-1) !== "config") return e.exec(bin, args);
    if (args.at(-2) !== file) read.push({ args: [bin, ...args], cwd: options.cwd, env: options.env, stdout: options.stdout });
    return { status: 0, stdout: JSON.stringify(readCompose(readFileSync(file, "utf8"), { env: options.env })), stderr: "" };
  };
  const { spawn, seen } = fakeCompose(0);
  const env = { SHOP_RECEIPT_KEY: "not-a-secret" };
  assert.equal(await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec, spawn, log: () => {}, errLog: () => {}, env }), 0);
  assert.deepEqual(read, [{ args: ["docker", ...seen.args.slice(0, -2), "config"], cwd: seen.cwd, env: seen.env, stdout: "ignore" }]);
  assert.deepEqual([seen.args.at(-2), seen.env], ["up", { ...env, CLOISTER_WORKSPACE_USER: "0:0" }]);
});

test("up asks compose what it is about to replace of the files it starts it with, as it starts it, and only where a container that runs has joined another (ADR-0091 §3)", async (t) => {
  // Its router serves a port on loopback alone, so a relay of the gateway's
  // image holds the network namespace router joins.
  const relayed = 'args = ["serve", "${CLOISTER_ADDR_http}"]\n\n[[bundles.ports]]\nname = "http"\nport = 8080\nappProtocol = "art.http"\nexpose = "cluster"\nloopbackOnly = true\n';
  const root = await clusterDir("cloister:0.1.0", { extra: `workspace = "write"\n${relayed}${READS_A_SECRET}` });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  const run = async (containers) => {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } }, containers, hashes: { "router.http": "another" } });
    const asked = [];
    const exec = (bin, args, options) => {
      if (args.at(-2) === "--hash") {
        const override = args[6];
        assert.deepEqual([bin, ...args], ["docker", "compose", "-p", "shop", "-f", file, "-f", override, "config", "--hash", "*"]);
        asked.push({ override, runs: parseYaml(readFileSync(override, "utf8")).services["router.http"].image, cwd: options.cwd, env: options.env });
      }
      if (args[0] === "info") return { status: 0, stdout: rootless, stderr: "" };
      if (args.at(-1) === "config") return { status: 0, stdout: JSON.stringify(readCompose(readFileSync(file, "utf8"), { env: options.env })), stderr: "" };
      return e.exec(bin, args);
    };
    const { spawn, seen } = fakeCompose(0);
    const env = { SHOP_RECEIPT_KEY: "not-a-secret" };
    const code = await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec, spawn, log: () => {}, errLog: () => {}, env });
    assert.deepEqual([code, seen.env], [0, { ...env, CLOISTER_WORKSPACE_USER: "0:0" }]);
    return { asked, seen, left: e.left() };
  };
  const relay = container("router.http");
  const { asked, seen, left } = await run([relay, container("router", { joins: relay.Id, state: { StartedAt: "2026-12-27T12:00:01Z" } })]);
  assert.deepEqual(asked, [{ override: seen.override, runs: `cloister:sha256-${hex("a")}`, cwd: root, env: seen.env }]);
  assert.deepEqual(left, [relay.Id]);
  assert.equal(existsSync(dirname(seen.override)), false);
  assert.deepEqual((await run([relay, container("router")])).asked, []);
});

test("a run that starts nothing leaves none of its files behind", async (t) => {
  const root = await clusterDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = mkdtempSync(join(tmpdir(), "cloister-compose-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
  const during = [];
  const exec = (bin, args) => {
    during.push(readdirSync(dir).length);
    return args[0] === "ps" ? { status: 1, stdout: "", stderr: "" } : e.exec(bin, args);
  };
  const code = await composeUp({ root, file: join(root, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true }, { exec, spawn: () => assert.fail("compose starts"), log: () => {}, errLog: () => {}, env: {}, tmpdir: dir });
  // It had its files when it was refused.
  assert.deepEqual([code, during.at(-1), readdirSync(dir)], [1, 1, []]);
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

/** A second bundle, which runs the gateway and reads a secret from compose's environment. */
const READS_A_SECRET = `
[[bundles]]
name = "gw"
kind = "external"
tier = "hypervisor"
hypervisorRationale = "runs the gateway"
workerdServiceName = "cloister"

[bundles.external]
image = "cloister:0.1.0"
args = ${JSON.stringify(GATEWAY_ARGS)}
state = "gw-data"

[[bundles.external.env]]
name = "RECEIPT_SIGNING_KEY"
secret = "SHOP_RECEIPT_KEY"

[[bundles.ports]]
name = "mcp"
port = 8787
appProtocol = "art.http"
`;
const ON_WORKSPACE = `workspace = "write"\n${READS_A_SECRET}`;

/**
 * `up -d` in a cluster whose `router` is given the workspace, and whose
 * gateway reads a secret, run with `env`: what `compose config` answers of the
 * cluster's file alone, and the engine's `info`, is `config`'s and `info`'s,
 * and an answer that is no text is a failure's words.
 */
async function upOnWorkspace(env, { config = (text, given) => JSON.stringify(readCompose(text, { env: given })), info } = {}) {
  const root = await clusterDir("cloister:0.1.0", { extra: ON_WORKSPACE });
  try {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
    const asked = [];
    const answer = (said) => (typeof said === "string" ? { status: 0, stdout: said, stderr: "" } : { status: 1, stdout: "", stderr: said.failed });
    const file = join(root, "cluster.compose.yaml");
    const exec = (bin, args, options) => {
      if (args.at(-1) === "config" && args.at(-2) === file) {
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
const CONFIG = { line: "docker compose -p shop -f ROOT/cluster.compose.yaml config", cwd: "ROOT" };
const INFO = { line: "docker info --format {{json .}}" };
const rootless = JSON.stringify({ host: { kernel: release(), security: { rootless: true } } });

test("a bundle given the workspace is started as its owner, whom the engine is asked for", async () => {
  const env = { SHOP_RECEIPT_KEY: "a-key-that-is-not-a-secret" };
  const { code, seen, lines, errors, asked } = await upOnWorkspace(env, { info: rootless });
  assert.deepEqual({ code, errors, asked }, { code: 0, errors: [], asked: [CONFIG, INFO] });
  assert.deepEqual(seen.env, { ...env, CLOISTER_WORKSPACE_USER: "0:0" });
  assert.ok(lines.includes("cloister cluster up: workspace ROOT, given to router as 0:0, who is you to a rootless engine (ADR-0078 §3)"), lines.join("\n"));
  assert.match(lines.at(-1), /^cloister cluster up: CLOISTER_WORKSPACE_USER=0:0 docker compose -p shop -f ROOT\/cluster\.compose\.yaml -f .* up -d$/);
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
      code: 1, seen: {}, errors: [`cloister cluster up: ${said}`, "cloister cluster up: nothing was started"], engineAsked: ["docker compose version"],
    });
  }
});

/** A router given the workspace, which serves a port, and a gateway that reads a secret and dials it. */
const DIALLED = `workspace = "write"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"
${READS_A_SECRET}
[[bundles.external.env]]
name = "ROUTER"
connection = "router"

[[connections]]
name = "router"
from = "gw"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "router"
port = "http"
`;

test("an up leaves the gateway running, whatever becomes of what it dials (ADR-0075 §24)", async (t) => {
  const root = await clusterDir("cloister:0.1.0", { extra: DIALLED });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  for (const [peer, left] of [[{}, ["c-gw", "c-router"]], [{ state: { StartedAt: "2026-12-27T12:00:01Z" } }, ["c-gw", "c-router"]], [{ state: ended(1) }, ["c-gw"]]]) {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } }, containers: [container("gw"), container("router", peer)], hashes: { gw: "made-gw", router: "another" } });
    const exec = (bin, args, options) => {
      if (args.at(-2) === file) return { status: 0, stdout: JSON.stringify(readCompose(readFileSync(file, "utf8"), { env: options.env })), stderr: "" };
      return args[0] === "info" ? { status: 0, stdout: rootless, stderr: "" } : e.exec(bin, args);
    };
    const lines = [];
    const code = await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec, spawn: fakeCompose(0).spawn, log: (line) => lines.push(line), errLog: () => {}, env: { SHOP_RECEIPT_KEY: "not-a-secret" } });
    assert.deepEqual({ code, left: e.left(), stopping: lines.filter((line) => line.includes("stopping")) }, { code: 0, left, stopping: [] });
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

// ADR-0090 §4: the bundle that runs the gateway is given gateway/, so each file
// of it must be what `cloister cluster generate` would write now.

test("up refuses each file of gateway/ that cluster.toml does not render now, before the engine is asked anything, and starts one generated again", async (t) => {
  const root = await clusterDir("cloister:0.1.0", { extra: READS_A_SECRET });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const up = async (deps) => {
    const errors = [];
    const code = await main(["up", "--dir", root, "-d"], { composeCmd: ["docker", "compose"], log: () => {}, errLog: (line) => errors.push(line), env: { SHOP_RECEIPT_KEY: "not-a-secret" }, ...deps });
    return { code, errors };
  };
  const untouched = { exec: () => assert.fail("the engine is asked"), spawn: () => assert.fail("compose starts") };
  const refused = (...problems) => ({ code: 1, errors: [...problems.map((problem) => `cloister cluster up: ${problem}`), "cloister cluster up: nothing was started"] });
  const file = (name) => join(root, "gateway", name);
  const config = readFileSync(file("config.capnp"), "utf8");

  writeFileSync(file("gateway.json"), "{}");
  assert.deepEqual(await up(untouched), refused(staleDeclaration(root, FROM_TOML)));
  writeFileSync(file("config.capnp"), `${config}# by hand\n`);
  assert.deepEqual(await up(untouched), refused(staleDeclaration(root, FROM_TOML), staleConfig(root, FROM_TOML)));
  await generateClusterArtifacts({ root, env: {}, warn: () => {} });
  rmSync(file("config.capnp"));
  assert.deepEqual(await up(untouched), refused(staleConfig(root, FROM_TOML)));

  await generateClusterArtifacts({ root, env: {}, warn: () => {} });
  const { exec } = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
  const { spawn, seen } = fakeCompose(0);
  assert.equal((await up({ exec, spawn })).code, 0);
  assert.deepEqual(seen.args.slice(-2), ["up", "-d"]);
  const { served } = await gatewayDrift(root);
  const { services } = parseYaml(seen.overrideText);
  assert.deepEqual([served.bundle, services.gw.labels.at(-1)], ["gw", `${SERVED_LABEL}=${served.digest}`]);
  assert.equal(services.router.labels.length, 3, "router runs no gateway");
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
    assert.equal((await composeDrift({ root, file: join(root, "cluster.compose.yaml"), env: {} })).stale, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pin cluster.lock.toml has moved since the compose file was written is refused, naming the lock", async () => {
  const root = await clusterDir("ghcr.io/acme/router:1", { files: { "cluster.lock.toml": pinning("ghcr.io/acme/router:1", ID_A) } });
  try {
    const file = join(root, "cluster.compose.yaml");
    assert.equal(parseYaml(readFileSync(file, "utf8")).services.router.image, `ghcr.io/acme/router:1@${ID_A}`);
    assert.equal((await composeDrift({ root, file, env: {} })).stale, null);
    writeFileSync(join(root, "cluster.lock.toml"), pinning("ghcr.io/acme/router:1", ID_B));
    assert.equal(
      (await composeDrift({ root, file, env: {} })).stale,
      `cluster.compose.yaml is not what cluster.toml and cluster.lock.toml render now. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
    // A lock that does not parse is named, never read as one with no pins.
    writeFileSync(join(root, "cluster.lock.toml"), "[[images]\n");
    const { stale: unparsed } = await composeDrift({ root, file, env: {} });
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
    assert.equal((await composeDrift({ root, file, env: {} })).stale, null);
    assert.equal(
      (await composeDrift({ root, file, env: { CLOISTER_DO_BIND: "/srv/cloister" } })).stale,
      `cluster.compose.yaml is not what cluster.toml renders now, with this machine's CLOISTER_DO_BIND. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
    // Generated under the bind root, the same file is refused on a machine that sets none.
    await generateClusterArtifacts({ root, env: { CLOISTER_DO_BIND: "/srv/cloister" }, warn: () => {} });
    assert.deepEqual(parseYaml(readFileSync(file, "utf8")).services.router.volumes, ["/srv/cloister/cloister-do:/data"]);
    assert.equal((await composeDrift({ root, file, env: { CLOISTER_DO_BIND: "/srv/cloister" } })).stale, null);
    assert.equal(
      (await composeDrift({ root, file, env: {} })).stale,
      `cluster.compose.yaml is not what cluster.toml renders now, with CLOISTER_DO_BIND unset on this machine. \`cloister cluster generate --dir ${root}\` writes it (ADR-0087)`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // With no state declared, the render does not read the setting, and the refusal does not name it.
  const stateless = await clusterDir();
  try {
    assert.equal((await composeDrift({ root: stateless, file: join(stateless, "cluster.compose.yaml"), env: { CLOISTER_DO_BIND: "/srv/cloister" } })).stale, null);
  } finally {
    rmSync(stateless, { recursive: true, force: true });
  }
});

/** A bundle beside `router`: a microVM by its executionMode, in every environment, unless `rows` place it. */
const guest = (name, rows = "") =>
  `\n[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example.com/${name}:1"\nexecutionMode = "microvm"\n${rows}`;
const row = (env, kind) => `\n[[bundles.placements]]\nenv = "${env}"\nkind = "${kind}"\n`;

test("up names each bundle compose does not run and why, then starts the others (ADR-0070 §2)", async () => {
  const root = await clusterDir("cloister:0.1.0", { extra: guest("vm") + guest("near", row("local", "microvm")) + guest("both", row("local", "microvm") + row("compose", "compose")) });
  try {
    const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] }, "example.com/both:1": { Id: ID_B, RepoDigests: [] } } });
    const { spawn, seen } = fakeCompose(0);
    const logs = [];
    const file = join(root, "cluster.compose.yaml");
    const code = await composeUp({ root, file, compose: ["docker", "compose"], detach: true }, { exec: e.exec, spawn, log: (l) => logs.push(l), errLog: (l) => logs.push(l), env: {} });
    assert.equal(code, 0, logs.join("\n"));
    const skipped = [
      ["vm", 'it is placed "microvm" for env "compose" (implicitly, from its executionMode)'],
      ["near", 'it has placements, and none is for env "compose"'],
    ];
    assert.deepEqual(logs.slice(0, 2), skipped.map(([name, reason]) => `cloister cluster up: skipping "${name}": ${reason}`));
    assert.deepEqual(Object.keys(parseYaml(seen.overrideText).services), ["both", "router"]);
    // The file's header says the same of each.
    assert.deepEqual(headerOf(readFileSync(file, "utf8")).filter((line) => line.startsWith("Not run: ")), skipped.map(([name, reason]) => `Not run: ${name} — ${reason}.`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("up refuses a cluster with no bundle for compose to run, before the engine is asked anything, and says what starts a microVM (ADR-0070 §2)", async () => {
  const root = await clusterDir("cloister:0.1.0", { extra: 'executionMode = "microvm"\n' });
  try {
    const refused = await upIn(root);
    assert.equal(refused.code, 1);
    assert.equal(refused.started, false);
    assert.deepEqual(refused.asked, []);
    assert.deepEqual(refused.said, ['cloister cluster up: skipping "router": it is placed "microvm" for env "compose" (implicitly, from its executionMode)']);
    assert.deepEqual(refused.errors, [
      'cloister cluster up: no bundle is placed "compose" for env "compose", so compose has nothing to run. ' +
        '`cloister cluster up --env <name>` starts the bundles placed "microvm" for that environment (ADR-0070 §2)',
      "cloister cluster up: nothing was started",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lock that is another cluster.toml's is refused, naming the difference, before the compose file is compared (ADR-0026)", async () => {
  const root = await clusterDir();
  try {
    const lock = join(root, "cluster.lock.toml");
    writeFileSync(lock, `schema = "${LOCK_SCHEMA}"\n\n[inputs.gone]\nref = "github://acme/gone/server.json@v1"\n`);
    assert.equal(
      (await composeDrift({ root, file: join(root, "cluster.compose.yaml"), env: {} })).stale,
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
      (await composeDrift({ root: dir, file, env: {} })).stale,
      `there is no cluster.toml in ${dir}. --dir names the cluster's directory`,
    );
    const refused = await upIn(dir);
    assert.equal(refused.code, 1);
    assert.equal(refused.started, false);
    assert.deepEqual(refused.asked, []);

    // `image` outside the bundle's external table is a key the schema does not define.
    writeFileSync(join(dir, "cluster.toml"), "[metadata]\nname = \"shop\"\nversion = \"0.1.0\"\n\n[[bundles]]\nname = \"router\"\nkind = \"external\"\nimage = \"cloister:0.1.0\"\n");
    const { stale: unparsed } = await composeDrift({ root: dir, file, env: {} });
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
    assert.deepEqual(stop.args, ["compose", "-p", "shop", "-f", join(root, "cluster.compose.yaml"), "stop"]);
    assert.equal(stop.options.cwd, root);
    assert.equal(stop.options.detached, true, "in a group of its own, with no terminal");
    up.end(0);
    assert.equal(await run, 143);
    assert.deepEqual(verbs(s), ["stop"], "stopped once");
    assert.equal(s.stderr.text, " Container shop-router-1  Stopped\n", "what compose stop says is passed on");
    assert.deepEqual(errors, [`cloister cluster up: SIGTERM: stopping the cluster: docker compose -p shop -f ${join(root, "cluster.compose.yaml")} stop`]);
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
      `cloister cluster up: compose has ended: stopping the cluster: docker compose -p shop -f ${join(root, "cluster.compose.yaml")} stop`,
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
      `cloister cluster up: SIGINT again: stopping the cluster: docker compose -p shop -f ${file} stop`,
      `cloister cluster up: SIGINT again: waiting for compose (pid 4242) and docker compose -p shop -f ${file} stop. A third signal kills the cluster (docker compose -p shop -f ${file} kill)`,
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
      `cloister cluster up: SIGTERM again: killing the cluster: docker compose -p shop -f ${file} kill. A fourth signal stops the wait`,
      `cloister cluster up: ended docker compose -p shop -f ${file} stop, as the cluster is killed`,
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
      `cloister cluster up: SIGINT again: killing the cluster: docker compose -p shop -f ${file} kill. A fourth signal stops the wait`,
      `cloister cluster up: ended docker compose -p shop -f ${file} stop, as the cluster is killed`,
      `cloister cluster up: SIGINT again: no longer waiting for compose (pid 4242) and docker compose -p shop -f ${file} kill`,
      `cloister cluster up: ended docker compose -p shop -f ${file} kill, as up no longer waits for it`,
      `cloister cluster up: the cluster may still be running: \`docker compose -p shop -f ${file} ps\` shows what runs`,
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
      `cloister cluster up: docker compose -p shop -f ${file} kill exited 1`,
      `cloister cluster up: the cluster may still be running: \`docker compose -p shop -f ${file} ps\` shows what runs`,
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
      `cloister cluster up: docker compose -p shop -f ${file} stop exited 1`,
      `cloister cluster up: the cluster may still be running: \`docker compose -p shop -f ${file} ps\` shows what runs`,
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
      // As the real one does, which starts no command once it is to stop.
      stop.throwIfAborted();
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
      "cloister cluster up: SIGTERM again: removing the tags an earlier run used. A third signal stops that",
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
      "cloister cluster up: SIGINT: compose has ended; removing the tags an earlier run used. A third signal stops that",
      "cloister cluster up: SIGINT again: removing the tags an earlier run used. A third signal stops that",
    ]);
    assert.ok(logs.some((l) => /removed cloister:sha256-a{64}, which an earlier build ran under/.test(l)), logs.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
