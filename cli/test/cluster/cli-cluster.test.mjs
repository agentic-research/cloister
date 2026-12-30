// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister cluster up|down` — and the scaffold that depends on it.
//
// Why this verb exists: `task cluster:up` worked in THIS repo and nowhere else.
// A scaffolded cluster shipped cluster.toml + cloister.capnp +
// cluster.compose.yaml and NO Taskfile, so both the recipe README and the CLI's
// own next-steps told operators to run `task cluster:up` in a directory where
// `task` reports "No Taskfile found". Measured, not inferred.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  parseArgs, clusterComposePath, resolveComposeCmd, main, ClusterUsageError,
} from "../../commands/cluster.mjs";
import { main as cliMain } from "../../index.mjs";
import { SHARED_FILES } from "../../commands/init.mjs";
import { NOT_READ_BY_DOWN } from "../../lib/cluster/compose-down.mjs";
import { GATEWAY_DECLARATION } from "../../lib/cluster/emit-gateway.mjs";
import { readLock } from "../../lib/cluster/lockfile.mjs";
import { engine } from "../fixtures/container-engine.mjs";
import { bundleIn, editToml, named } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function clusterDir(t) {
  const d = mkdtempSync(join(tmpdir(), "cluster-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, "cluster.compose.yaml"), "services: {}\n");
  return d;
}

/** This repository's cluster: its declaration, and the lock, which holds the backends its inputs bring. */
function generationDir(t) {
  const d = mkdtempSync(join(tmpdir(), "cluster-generate-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  for (const file of ["cluster.toml", "cluster.lock.toml"]) copyFileSync(join(ROOT, file), join(d, file));
  return d;
}

function generatedBodies(root) {
  return Object.fromEntries([
    "cluster.toml",
    "gateway/gateway.json",
    "gateway/config.capnp",
    "cluster.compose.yaml",
  ].map((file) => [file, readFileSync(join(root, file), "utf8")]));
}

test("generate and up say what the cluster lacks, up before it starts anything; --check does not", async (t) => {
  const root = generationDir(t);
  const events = [];
  const run = (...argv) => main([...argv, "--dir", root], {
    log: () => {},
    errLog: (line) => events.push(line),
    env: {},
    composeCmd: ["docker", "compose"],
    exec: (...asked) => { events.push(["exec", ...asked]); return { status: 1, stdout: "", stderr: "no engine here" }; },
    spawn: () => assert.fail("no engine answers, so nothing is started"),
  });
  const LEASE = "the gateway refuses every request that needs a lease (";
  // This repository's cluster declares one input that runs in no bundle.
  const UNPLACED = 'input "canonical-hours" runs in no bundle: ';
  // Said once a service of its vault's admits a caller.
  const UNKEYED = 'vault service "anthropic" admits callers and has no credential';
  /** Which of these `command` said in `lines`, in order. */
  const said = (command, lines = events) => lines.flatMap((line) => [LEASE, UNPLACED, UNKEYED].filter((start) => String(line).startsWith(`cloister cluster ${command}: ${start}`)));

  assert.equal(await run("generate"), 0);
  assert.deepEqual(said("generate"), [LEASE, UNPLACED]);
  events.length = 0;
  assert.equal(await run("generate", "--check"), 0);
  assert.deepEqual(said("generate"), [], "--check says whether the files are current");

  events.length = 0;
  assert.equal(await run("up"), 1);
  assert.deepEqual(said("up"), [LEASE, UNPLACED]);
  assert.deepEqual(said("up", events.slice(0, 2)), [LEASE, UNPLACED], "before the engine is asked for anything");

  // Given the authority's key, neither says that it lacks one. A service of
  // the vault's that admits a caller has no credential yet.
  const toml = join(root, "cluster.toml");
  writeFileSync(toml, editToml(readFileSync(toml, "utf8"), (doc) => {
    bundleIn(doc, "cloister-router").external.env.push({ name: "INTERLACE_ROOT_PUBKEY", value: randomBytes(32).toString("base64") });
    named(doc.gateway.vaultProxyServices, "anthropic").defaultAllowedSubs = ["sha256:a-peer"];
  }));
  events.length = 0;
  assert.equal(await run("generate"), 0);
  assert.deepEqual(said("generate"), [UNPLACED, UNKEYED]);
  events.length = 0;
  assert.equal(await run("up"), 1);
  assert.deepEqual(said("up"), [UNPLACED, UNKEYED]);
});

test("generate makes what a cluster directory runs from, from cluster.toml, and is byte-idempotent", async (t) => {
  const root = generationDir(t);
  const logs = [];

  assert.equal(
    await main(["generate", "--dir", root], { log: (line) => logs.push(line), errLog: () => {} }),
    0,
  );
  const first = generatedBodies(root);
  assert.ok(first["cluster.toml"].length > 0, "canonical cluster.toml must be retained");
  assert.ok(Array.isArray(JSON.parse(first["gateway/gateway.json"]).routes), "the gateway's declaration holds its routes");
  // The config the gateway's image serves, which imports the image's code (ADR-0090 §2).
  assert.match(readFileSync(join(root, "gateway/config.capnp"), "utf8"), /^using Code = import "\/cloister\/code\.capnp";$/m);
  assert.ok(Object.keys(parseYaml(first["cluster.compose.yaml"]).services).length > 0, "the compose file runs the cluster's services");
  // src/generated/cluster.ts is this repository's own file, written by
  // gen/cluster-ts.mjs (ADR-0087), and nothing a cluster runs reads it.
  assert.equal(existsSync(join(root, "src")), false, "generate writes nothing a cluster directory does not run from");

  assert.equal(
    await main(["generate", "--dir", root], { log: (line) => logs.push(line), errLog: () => {} }),
    0,
  );
  assert.deepEqual(generatedBodies(root), first, "a second generation must be byte-identical");
  assert.ok(logs.some((line) => /generated/i.test(line)), "the command should name what it did");
});

test("generate --check reports drift without writing any projection", async (t) => {
  const root = generationDir(t);
  assert.equal(await main(["generate", "--dir", root], { log: () => {}, errLog: () => {} }), 0);
  writeFileSync(join(root, "cluster.compose.yaml"), "services:\n  drift: {}\n");
  const before = generatedBodies(root);
  const errors = [];

  assert.equal(
    await main(["generate", "--check", "--dir", root], {
      log: () => {},
      errLog: (line) => errors.push(line),
    }),
    1,
  );
  assert.deepEqual(generatedBodies(root), before, "--check must not repair or rewrite drift");
  assert.ok(errors.some((line) => line.includes("cluster.compose.yaml")));
});

test("the installed dispatcher keeps cluster output on its injected streams", async (t) => {
  const root = generationDir(t);
  // A file only an older cloister read, which generate warns of (ADR-0090).
  writeFileSync(join(root, "cloister.capnp"), "");
  let stdout = "";
  let stderr = "";

  const status = await cliMain(["cluster", "generate", "--dir", root], {
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    env: {},
  });

  assert.equal(status, 0, stderr);
  assert.match(stdout, /cloister cluster generate: generated gateway\/gateway\.json/);
  assert.match(stderr, /cloister\.capnp is no longer read/);
});

test("resolve materializes lockfile pins from the selected cluster.toml", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cluster-resolve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "server.json");
  writeFileSync(input, '{"name":"fixture","remotes":[{"type":"streamable-http"}]}\n');
  writeFileSync(join(root, "cluster.toml"), [
    "[metadata]",
    'name = "fixture"',
    'version = "0.1.0"',
    "",
    "[inputs.fixture]",
    `ref = ${JSON.stringify(pathToFileURL(input).href)}`,
    "",
  ].join("\n"));

  const errors = [];
  const status = await main(["resolve", "--dir", root], {
    log: () => {},
    errLog: (line) => errors.push(line),
  });
  assert.equal(status, 0, errors.join("\n"));
  const lock = readLock(join(root, "cluster.lock.toml"));
  assert.match(lock.inputs.fixture.sha256, /^sha256:[0-9a-f]{64}$/);
});

test("generate renders the backends of the inputs cluster.toml declares: it refuses a lock of any others, and resolve writes the one it takes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cluster-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = join(root, "cluster.lock.toml");
  const input = (name) => {
    const server = join(root, `${name}.json`);
    const groups = [{ name, advertisedPrefix: `${name}_`, upstreamNames: [`${name}_write`] }];
    writeFileSync(server, JSON.stringify({ name, remotes: [{ type: "streamable-http" }], _meta: { "art.cloister/v1": { groups } } }));
    return ["", `[inputs.${name}]`, `ref = ${JSON.stringify(pathToFileURL(server).href)}`, `urlBinding = "${name.toUpperCase()}_MCP_URL"`];
  };
  const declare = (...inputs) => writeFileSync(join(root, "cluster.toml"), [
    "[metadata]", 'name = "fixture"', 'version = "0.1.0"', "",
    "[[routes]]", 'kind = "mcp"', 'path = "/mcp"',
    ...inputs.flatMap(input), "",
  ].join("\n"));
  const run = async (sub) => {
    const errors = [];
    return { status: await main([sub, "--dir", root], { log: () => {}, errLog: (line) => errors.push(line) }), errors };
  };
  const refused = (...lines) => ({ status: 2, errors: [`cloister cluster generate: ${lines.join("\n")}`] });
  const writes = `\`cloister cluster resolve --dir ${root}\` writes`;
  /** What the gateway's declaration names: each backend, and each tool it lists. */
  const served = () => JSON.parse(readFileSync(join(root, GATEWAY_DECLARATION), "utf8")).routes[0].kind.mcp.backends
    .map(({ name, kind }) => [name, kind.mcpProxy.claims]);

  declare("alpha", "beta");
  assert.deepEqual(await run("generate"), refused(
    `there is no ${lock}, and cluster.toml declares inputs (alpha, beta): the lock records each one's server.json by digest, ` +
    `and the backends it declares. ${writes} it (ADR-0026).`,
  ));
  assert.equal(existsSync(join(root, GATEWAY_DECLARATION)), false, "nothing is written");
  assert.deepEqual(await run("resolve"), { status: 0, errors: [] });
  assert.deepEqual(await run("generate"), { status: 0, errors: [] });
  assert.deepEqual(served(), [["alpha", ["alpha_write"]], ["beta", ["beta_write"]]]);

  // One removed and one added: the lock has the first's backend and none of the second's.
  declare("beta", "gamma");
  assert.deepEqual(await run("generate"), refused(
    `${lock} is not the lock of its cluster.toml:`,
    '  - input "gamma": the lock has no row for it',
    '  - input "alpha": the lock has it, and cluster.toml does not declare it',
    `${writes} the lock of cluster.toml as it is now (ADR-0026).`,
  ));
  assert.deepEqual(served(), [["alpha", ["alpha_write"]], ["beta", ["beta_write"]]], "what was rendered is left as it was");
  assert.deepEqual(await run("resolve"), { status: 0, errors: [] });
  assert.deepEqual(await run("generate"), { status: 0, errors: [] });
  assert.deepEqual(served(), [["beta", ["beta_write"]], ["gamma", ["gamma_write"]]]);
});

test("a directory with no compose file is refused BEFORE spawning anything", (t) => {
  // compose's own "file not found" reads as a compose problem and sends people
  // to the wrong docs. This names what is missing and how to get one.
  const empty = mkdtempSync(join(tmpdir(), "not-a-cluster-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.throws(() => clusterComposePath(empty), ClusterUsageError);
  assert.throws(() => clusterComposePath(empty), /cloister init --recipe/);
});

test("down PRESERVES volumes unless --destroy is passed", async (t) => {
  // DO SQLite state lives in those volumes, so removing them is unrecoverable.
  // A routine-looking verb must not do it by default.
  const d = clusterDir(t);
  let seen = null;
  const fake = (_bin, argv) => {
    seen = argv;
    return { on: (e, cb) => { if (e === "close") queueMicrotask(() => cb(0)); } };
  };
  await main(["down", "--dir", d], { spawn: fake, composeCmd: ["docker", "compose"], log: () => {} });
  assert.ok(!seen.includes("-v"), `default down must not pass -v; got ${seen.join(" ")}`);

  await main(["down", "--dir", d, "--destroy"], { spawn: fake, composeCmd: ["docker", "compose"], log: () => {} });
  assert.ok(seen.includes("-v"), "--destroy must opt in explicitly");
});

test("down takes down the project the cluster's file names, whatever COMPOSE_PROJECT_NAME says (ADR-0078 §7)", async (t) => {
  const d = clusterDir(t);
  const file = join(d, "cluster.compose.yaml");
  const down = async (text) => {
    writeFileSync(file, text);
    let seen = null;
    const fake = (bin, argv) => {
      seen = [bin, ...argv];
      return { on: (e, cb) => { if (e === "close") queueMicrotask(() => cb(0)); } };
    };
    const lines = [];
    assert.equal(await main(["down", "--dir", d], { spawn: fake, exec: engine().exec, composeCmd: ["docker", "compose"], log: (l) => lines.push(l), env: { COMPOSE_PROJECT_NAME: "another" } }), 0);
    assert.equal(lines[0], `cloister cluster down: ${seen.join(" ")}`);
    return seen;
  };
  assert.deepEqual(await down("name: shop\nservices: {}\n"), ["docker", "compose", "-p", "shop", "-f", file, "down"]);
  assert.deepEqual(await down("services: {}\n"), ["docker", "compose", "-f", file, "down"]);
});

test("down gives compose no secret: each variable the file requires is set to a text that says so", async (t) => {
  // Compose reads the whole file before it takes anything down and refuses
  // while a variable the file requires is unset, so without this `down` would
  // need the gateway host's secrets.
  const d = clusterDir(t);
  writeFileSync(join(d, "cluster.compose.yaml"), 'services:\n  gw:\n    image: "cloister:0.1"\n    environment:\n      - "KEY=${KEY_V:?set it}"\n      - "OTHER=${OTHER_V:?set it}"\n');
  let options = null;
  const fake = (_bin, _argv, opts) => {
    options = opts;
    return { on: (e, cb) => { if (e === "close") queueMicrotask(() => cb(0)); } };
  };
  const lines = [];
  const status = await main(["down", "--dir", d], { spawn: fake, composeCmd: ["docker", "compose"], log: (l) => lines.push(l), env: { KEY_V: "the real one", PATH: "/bin" } });
  assert.equal(status, 0);
  assert.equal(options.env.KEY_V, NOT_READ_BY_DOWN, "a value the caller set is not given to compose either");
  assert.equal(options.env.OTHER_V, NOT_READ_BY_DOWN);
  assert.equal(options.env.PATH, "/bin");
  assert.ok(lines.some((l) => l.includes("KEY_V, OTHER_V")), lines.join("\n"));

  // A file that requires a variable anywhere but a service's environment is
  // refused, since what compose builds from it would depend on the value.
  writeFileSync(join(d, "cluster.compose.yaml"), 'services:\n  gw:\n    image: "${IMG:?set it}"\n');
  const errors = [];
  options = null;
  assert.equal(await main(["down", "--dir", d], { spawn: fake, composeCmd: ["docker", "compose"], log: () => {}, errLog: (l) => errors.push(l) }), 1);
  assert.equal(options, null, "nothing is started");
  assert.match(errors.join("\n"), /\$\{IMG:\?…\} is written at services\.gw\.image/);
});

test("down reports a compose that a signal ended as a shell does, 128 plus the signal's number", async (t) => {
  const d = clusterDir(t);
  const ending = (code, signal) => () => ({ on: (e, cb) => { if (e === "close") queueMicrotask(() => cb(code, signal)); } });
  assert.equal(await main(["down", "--dir", d], { spawn: ending(null, "SIGTERM"), composeCmd: ["docker", "compose"], log: () => {} }), 143);
  assert.equal(await main(["down", "--dir", d], { spawn: ending(null, "SIGKILL"), composeCmd: ["docker", "compose"], log: () => {} }), 137);
  assert.equal(await main(["down", "--dir", d], { spawn: ending(3, null), composeCmd: ["docker", "compose"], log: () => {} }), 3);
  assert.equal(await main(["down", "--dir", d], { spawn: ending(0, null), composeCmd: ["docker", "compose"], log: () => {} }), 0);
});

test("COMPOSE_CMD overrides runtime detection", () => {
  assert.deepEqual(
    resolveComposeCmd({ env: { COMPOSE_CMD: "podman compose" } }),
    ["podman", "compose"],
  );
});

test("the compose runtime is podman's where PATH holds a program of that name, and else docker's", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "compose-runtime-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const env = { PATH: bin };
  writeFileSync(join(bin, "docker"), "#!/bin/sh\n", { mode: 0o755 });
  // A directory of the name is no program, nor is a file no one may execute.
  mkdirSync(join(bin, "podman"));
  assert.deepEqual(resolveComposeCmd({ env }), ["docker", "compose"]);
  rmSync(join(bin, "podman"), { recursive: true });
  writeFileSync(join(bin, "podman"), "#!/bin/sh\n", { mode: 0o644 });
  assert.deepEqual(resolveComposeCmd({ env }), ["docker", "compose"]);
  chmodSync(join(bin, "podman"), 0o755);
  assert.deepEqual(resolveComposeCmd({ env }), ["podman", "compose"]);
});

test("no compose runtime at all names what to install", () => {
  assert.throws(
    () => resolveComposeCmd({ env: {} }),
    { message: "no compose-capable runtime found (tried podman, docker). Install one, with Docker Compose, or set COMPOSE_CMD to the command that runs Docker Compose here." },
  );
});

test("parseArgs: --dir is present from the start, for the many-cloisters case", () => {
  assert.equal(parseArgs(["up", "--dir", "/x"]).dir, "/x");
  assert.equal(parseArgs(["up"]).dir, ".", "defaults to cwd");
  assert.throws(() => parseArgs(["up", "--dir"]), /--dir requires a value/);
  assert.throws(() => parseArgs(["up", "--bogus"]), /unknown option/);
});

test("each subcommand accepts its own flags only, as declared", () => {
  // The shared hand parser took every subcommand's flags for every other, and
  // ignored the ones that did not apply: `generate --destroy` ran a generate.
  assert.throws(() => parseArgs(["generate", "--destroy"]), /unknown option "--destroy" for `cloister cluster generate`/);
  assert.throws(() => parseArgs(["down", "--json"]), /unknown option "--json" for `cloister cluster down`/);
  assert.throws(() => parseArgs(["k8s"]), /--out is required/);
  assert.equal(parseArgs(["up", "-d"]).detach, true, "-d is --detach");
  // `up` without --env is the compose path: env stays null, not undefined.
  assert.equal(parseArgs(["up"]).env, null);
  assert.equal(parseArgs(["lower"]).env, "local", "lower's --env defaults to local, by its declaration");
  assert.equal(parseArgs(["k8s", "--out", "o"]).env, "local", "so does k8s's");
});

test("up --env refuses --detach before anything starts", async () => {
  const errors = [];
  const code = await main(["up", "--env", "local", "--detach"], {
    log: () => {},
    errLog: (line) => errors.push(line),
    clusterUp: () => assert.fail("nothing is started"),
  });
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /--detach is a compose option; `up --env` runs in the foreground/);
});

test("`cloister cluster` with no subcommand names the subcommands, and exits 2", async () => {
  const errors = [];
  assert.equal(await main([], { log: () => assert.fail("not on stdout"), errLog: (line) => errors.push(line) }), 2);
  assert.match(errors.join("\n"), /Usage: cloister cluster <command>[\s\S]*cloister cluster up \.\.\./);
});

// ── the scaffold must actually be runnable ────────────────────────────────

test("PROPERTY: every scaffold ships the Taskfile, and it delegates to the CLI", () => {
  // The regression: a scaffold whose README said `task cluster:up` into a
  // directory with no Taskfile. Asserting SHARED_FILES exists is not enough —
  // the file has to be a door onto the CLI rather than a second implementation
  // of compose, which is the whole reason it is one file and not four.
  for (const f of SHARED_FILES) {
    const p = resolve(ROOT, "recipes/_shared", f);
    assert.ok(existsSync(p), `recipes/_shared/${f} must exist — every scaffold ships it`);
  }
  // lint-allow-rawparse: the property is "which COMMANDS does this declare",
  // and the answer lives in command strings a YAML parse would hand back
  // verbatim anyway. Parsing would let the assertion pass while a second
  // compose implementation sat in a `cmds:` entry the pattern stopped matching
  // — the opposite of what checking the text does here.
  const taskfile = readFileSync(resolve(ROOT, "recipes/_shared/Taskfile.yml"), "utf8");
  // lint-allow-rawparse: the property IS "does this file invoke the CLI", which
  // is a textual fact about the commands it declares.
  assert.match(taskfile, /cluster up --dir \./, "up must delegate to the CLI verb");
  assert.match(taskfile, /cluster down --dir \./, "down must delegate too");
  assert.match(taskfile, /artifacts pull --dir \./, "and so must pull");
  assert.doesNotMatch(
    taskfile, /nerdctl|podman|docker compose/,
    "runtime detection belongs in the CLI — a copy here is the drift this replaced",
  );
});

test("PROPERTY: _shared is not offered as a recipe", async () => {
  // It has no cluster.toml, so listRecipes already excludes it — asserted
  // because the exclusion is incidental to that filter rather than explicit,
  // and someone adding a cluster.toml to _shared would make it selectable.
  const { listRecipes } = await import("../../commands/init.mjs");
  const names = listRecipes(resolve(ROOT, "recipes"));
  assert.ok(names.length > 0, "there must be recipes to list");
  assert.ok(!names.includes("_shared"), `_shared must not be selectable; got ${names.join(", ")}`);
});
