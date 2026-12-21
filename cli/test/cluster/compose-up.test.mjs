// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0083 §4: `cloister cluster up` resolves each compose image when it
// starts it, records it on the container, and prints a digest that moved.
// Against a fake engine; dev/compose-up-images.mjs runs the same against a
// real one.
//
// Run with: node --test cli/test/cluster/compose-up.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import {
  IMAGE_LABELS, composeDrift, composeServices, composeUp, contentTag, engineFor, previousRecords, resolveRunImages, staleTags,
} from "../../lib/cluster/compose-up.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { main } from "../../commands/cluster.mjs";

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

test("each image is resolved by what the engine holds, pinned by digest or ID", () => {
  // The API image came from a registry and carries its digest, as a local
  // build also does in docker's containerd image store. Both run by their ID.
  const e = engine({
    images: {
      [`ghcr.io/acme/db@${MANIFEST}`]: { Id: ID_B, RepoDigests: [`ghcr.io/acme/db@${MANIFEST}`] },
      "cloister:0.1.0": { Id: ID_A, RepoDigests: [] },
      "ghcr.io/acme/api:1.4": { Id: ID_B, RepoDigests: [`ghcr.io/acme/api@${MANIFEST}`] },
    },
  });
  const { resolved, failures } = resolveRunImages([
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

test("an image that names a registry and is not held is pulled with the engine's credentials", () => {
  const e = engine({ pulls: { "ghcr.io/acme/api:1.4": { Id: ID_B, RepoDigests: [`ghcr.io/acme/api@${MANIFEST}`] } } });
  const { resolved, failures } = resolveRunImages([{ service: "api", image: "ghcr.io/acme/api:1.4" }], { exec: e.exec, engine: "docker" });
  assert.deepEqual(failures, []);
  assert.deepEqual(resolved, [{ service: "api", image: "ghcr.io/acme/api:1.4", run: `ghcr.io/acme/api:sha256-${hex("b")}`, digest: ID_B, by: "id" }]);
  assert.ok(e.calls.includes("docker pull --quiet ghcr.io/acme/api:1.4"));

  const denied = engine();
  const refused = resolveRunImages([{ service: "api", image: "ghcr.io/acme/api:1.4" }], { exec: denied.exec, engine: "docker" });
  assert.deepEqual(refused.resolved, []);
  assert.match(refused.failures[0], /image ghcr\.io\/acme\/api:1\.4 \(service api\) could not be pulled as ghcr\.io\/acme\/api:1\.4 \(.*pull access denied/);
});

test("an image written by digest that is not held is pulled by that digest alone", () => {
  // Compose pulls nothing (the emitter writes pull_policy: never), and a digest names one set of bytes.
  const pinned = `ghcr.io/acme/db:1@${MANIFEST}`;
  const e = engine({ pulls: { [`ghcr.io/acme/db@${MANIFEST}`]: { Id: ID_B, RepoDigests: [`ghcr.io/acme/db@${MANIFEST}`] } } });
  const { resolved, failures } = resolveRunImages([{ service: "db", image: pinned }], { exec: e.exec, engine: "docker" });
  assert.deepEqual(failures, []);
  assert.deepEqual(resolved, [{ service: "db", image: pinned, run: pinned, digest: MANIFEST, by: "pinned" }]);
  assert.ok(e.calls.includes(`docker pull --quiet ghcr.io/acme/db@${MANIFEST}`), e.calls.join("\n"));
});

test("a bare name that is not held is refused, and nothing is pulled or tagged for any service", () => {
  const e = engine({ images: { "cloister:0.1.0": { Id: ID_A, RepoDigests: [] } } });
  const { resolved, failures } = resolveRunImages([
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

test("podman's bare-hex image ID is read as a sha256 content address", () => {
  const e = engine({ images: { "cloister:0.1.0": { Id: hex("a"), RepoDigests: [] } } });
  const { resolved } = resolveRunImages([{ service: "router", image: "cloister:0.1.0" }], { exec: e.exec, engine: "podman" });
  assert.equal(resolved[0].digest, ID_A);
});

const recorded = (service, image, digest, by) => ({
  Id: `c-${service}`,
  Config: { Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service, [IMAGE_LABELS.image]: image, [IMAGE_LABELS.digest]: digest, [IMAGE_LABELS.by]: by } },
});

test("the previous run's record is read back from its containers' labels", () => {
  const e = engine({ containers: [recorded("router", "cloister:0.1.0", ID_A, "id")] });
  const records = previousRecords({ exec: e.exec, engine: "docker", project: "shop" });
  assert.deepEqual([...records], [["router", { image: "cloister:0.1.0", digest: ID_A, by: "id" }]]);
  assert.ok(e.calls.includes("docker ps -a -q --filter label=com.docker.compose.project=shop"));
  assert.equal(previousRecords({ exec: e.exec, engine: "docker", project: null }).size, 0);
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
const pinning = (ref, digest) => `schema = "cloister/lockfile/v1"\n\n[[images]]\nref = "${ref}"\ndigest = "${digest}"\n`;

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
    Object.assign(seen, { bin, args, cwd: opts.cwd });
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
    assert.ok(unparsed.startsWith(`${join(root, "cluster.lock.toml")}: `), unparsed);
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

test("a directory with no cluster.toml, or one that does not parse, is refused by name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-compose-up-"));
  try {
    const file = join(dir, "cluster.compose.yaml");
    writeFileSync(file, COMPOSE);
    assert.equal(
      await composeDrift({ root: dir, file, env: {} }),
      `${dir} has no cluster.toml. \`up\` starts the cluster a cluster.toml declares, from the cluster.compose.yaml \`cloister cluster generate\` writes from it`,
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
