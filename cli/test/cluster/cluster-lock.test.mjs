// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A lock is its cluster.toml's (ADR-0026, amended 2026-12-27): what
// `cloister cluster resolve` writes for it. Each test here has the resolver
// write a lock, changes the cluster.toml, and asks both: what the reader says
// of the lock (`lockDifferences`), and what the resolver would write now.
//
// The commands that hold a lock to its cluster.toml are run in
// lock-reading.test.mjs, beside the refusals of a lock no writer writes.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { clusterLock, lockDifferences } from "../../lib/cluster/cluster-lock.mjs";
import { lockText, readLock } from "../../lib/cluster/lockfile.mjs";
import { ResolutionFailedError, resolveClusterInputs, serverJsonDigest } from "../../lib/cluster/resolve-inputs.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterTomls } from "../../../lint/dev-escape.mjs";
import { trackedFiles } from "../../../lint/lib/tracked-files.mjs";
import { editToml } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const COMMIT = "1".repeat(40);
const OTHER = "2".repeat(40);
const IMAGE = `sha256:${"e".repeat(64)}`;
const SOCKET = "/run/cloister-uds/other.sock";

const ref = (tool, commit = COMMIT) => `github://acme/${tool}/server.json@${commit}`;
const url = (tool, commit = COMMIT) => `https://raw.githubusercontent.com/acme/${tool}/${commit}/server.json`;

/** A tool's server.json: one group of its tools, and its image. */
const serverJson = (tool) => JSON.stringify({
  name: `io.github.acme/${tool}`,
  version: "1.0.0",
  remotes: [{ type: "streamable-http" }],
  packages: [{ registryType: "oci", identifier: `ghcr.io/acme/${tool}`, version: "v1" }],
  _meta: { "art.cloister/v1": { groups: [{ name: tool, advertisedPrefix: `${tool}_`, upstreamNames: [`${tool}_run`] }] } },
});

/** What the resolver asks: each tool's server.json, the same at every commit, and a registry with every image but by-hand's. */
async function web(asked) {
  const { hostname, pathname } = new URL(asked);
  if (hostname === "raw.githubusercontent.com") return new Response(serverJson(pathname.split("/")[2]));
  if (hostname !== "ghcr.io") throw new Error(`the resolver asked ${asked}`);
  return pathname.includes("/by-hand/")
    ? new Response(null, { status: 404 })
    : new Response(null, { headers: { "docker-content-digest": IMAGE } });
}

/** A cluster directory: one input for each way the resolver writes a row, and its lock, as the resolver wrote it. */
async function resolvedCluster(t) {
  // The resolver says on standard error that by-hand's image is pinned by its tag.
  t.mock.method(process.stderr, "write", () => true);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cluster-lock-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = join(dir, "local.json");
  writeFileSync(local, serverJson("local"));
  const text = `[metadata]
name = "held"
version = "0.1.0"

[[bundles]]
name = "api"
kind = "external"
tier = "cluster"

[bundles.external]
image = "api:dev"

[inputs.tools]
ref = "${ref("tools")}"
version = "1.0.0"
urlBinding = "TOOLS_URL"
serviceBinding = "TOOLS"

[inputs.socket]
ref = "${ref("socket")}"
version = "1.0.0"

[inputs.socket.connection]
transport = "uds"
socketPath = "/run/cloister-uds/socket.sock"

[inputs.by-hand]
ref = "${ref("by-hand")}"
version = "1.0.0"
serviceBinding = "BY_HAND"
mutableTagReason = "published by hand"

[inputs.local]
ref = "${ref("local")}"
version = "1.0.0"
from = "${pathToFileURL(local).href}"
serviceBinding = "LOCAL"

[inputs.asked]
ref = "${ref("asked")}"
version = "1.0.0"
vaultService = "tickets"
${["tickets", "issues"].map((name) => `
[[gateway.vaultProxyServices]]
name = "${name}"
upstreamBaseUrl = "https://${name}.example/mcp"
credentialBinding = "${name.toUpperCase()}_TOKEN"
injection = "authorizationBearer"
`).join("")}`;
  const path = join(dir, "cluster.lock.toml");
  /** The lock the resolver writes for `declaration`, or null when it refuses to write one. */
  const written = async (declaration) => {
    const root = mkdtempSync(join(dir, "asked-"));
    writeFileSync(join(root, "cluster.toml"), declaration);
    try {
      await resolveClusterInputs({ root, fetchImpl: web, log: () => {}, errLog: () => {} });
    } catch (error) {
      if (error instanceof ResolutionFailedError) return null;
      throw error;
    }
    return readFileSync(join(root, "cluster.lock.toml"), "utf8");
  };
  writeFileSync(join(dir, "cluster.toml"), text);
  writeFileSync(path, await written(text));
  return { dir, path, local, text, lock: readLock(path), written };
}

/** The declaration with its inputs changed. */
const withInputs = (text, change) => editToml(text, (doc) => change(doc.inputs));

test("a lock the resolver wrote is its cluster.toml's", async (t) => {
  const { path, text, lock } = await resolvedCluster(t);
  const cluster = await parseTomlToCluster(text);
  assert.deepEqual(Object.keys(lock.inputs), ["tools", "socket", "by-hand", "local", "asked"]);
  assert.deepEqual(lock.generatedBackends.map((row) => [row.input, row.kind]), [
    ["tools", undefined], ["socket", "udsForward"], ["by-hand", undefined], ["local", undefined], ["asked", undefined],
  ]);
  assert.deepEqual(lockDifferences(cluster, lock), []);
  assert.deepEqual(clusterLock(cluster, path), lock);
});

test("each lock this repository ships is the lock of the cluster.toml beside it", async () => {
  const locks = trackedFiles(ROOT).filter((file) => basename(file) === "cluster.lock.toml");
  const declarations = clusterTomls(ROOT);
  assert.deepEqual(locks.filter((file) => !declarations.includes(join(dirname(file), "cluster.toml"))), [], "a lock with no cluster.toml beside it");
  const resolved = [];
  for (const file of declarations) {
    const cluster = await parseTomlToCluster(readFileSync(join(ROOT, file), "utf8"));
    const lock = clusterLock(cluster, join(ROOT, dirname(file), "cluster.lock.toml"));
    assert.equal(lock !== null, locks.includes(join(dirname(file), "cluster.lock.toml")), file);
    if (cluster.inputs.length > 0) resolved.push(file);
  }
  assert.ok(resolved.includes("cluster.toml") && resolved.includes("recipes/rosary-dev/cluster.toml"), resolved.join(", "));
});

test("a change to any key an input takes is seen exactly when the resolver writes another lock for it", async (t) => {
  const { text, lock, local, written } = await resolvedCluster(t);
  const digest = serverJsonDigest(Buffer.from(serverJson("tools")));
  const none = `sha256:${"0".repeat(64)}`;
  const binding = (input, field, now, was) => `input "${input}": its backends' ${field} is "${now}", and the lock's is "${was}"`;
  // Each change of the key, and what is said of the lock it was not written for.
  const changes = {
    ref: [
      [(inputs) => { inputs.tools.ref = ref("tools", OTHER); }, [`input "tools": its ref is "${ref("tools", OTHER)}", and the lock's is "${ref("tools")}"`]],
      // One with a `from` is read from there, and its ref is recorded all the same.
      [(inputs) => { inputs.local.ref = ref("local", OTHER); }, [`input "local": its ref is "${ref("local", OTHER)}", and the lock's is "${ref("local")}"`]],
    ],
    version: [
      [(inputs) => { inputs.tools.version = "2.0.0"; }, ['input "tools": its version is "2.0.0", and the lock\'s is "1.0.0"']],
      // One that is not declared is not checked, and the lock records what the document states.
      [(inputs) => { delete inputs.tools.version; }, []],
    ],
    digest: [
      [(inputs) => { inputs.tools.digest = digest; }, []],
      [(inputs) => { inputs.tools.digest = digest.slice("sha256:".length); }, []],
      [(inputs) => { inputs.tools.digest = none; }, [`input "tools": its digest is "${none}", and the lock's is "${digest}"`]],
    ],
    from: [
      [(inputs) => { inputs.tools.from = pathToFileURL(local).href; }, [`input "tools": its server.json is read from "${pathToFileURL(local).href}", and the lock's was read from "${url("tools")}"`]],
      [(inputs) => { delete inputs.local.from; }, [`input "local": its server.json is read from "${url("local")}", and the lock's was read from "${pathToFileURL(local).href}"`]],
    ],
    provides: [[(inputs) => { inputs.tools.provides = ["cloister/held/v1"]; }, []]],
    requires: [[(inputs) => { inputs.tools.provides = ["cloister/held/v1"]; inputs.socket.requires = ["cloister/held/v1"]; }, []]],
    urlBinding: [
      [(inputs) => { inputs.tools.urlBinding = "OTHER_URL"; }, [binding("tools", "urlBinding", "OTHER_URL", "TOOLS_URL")]],
      [(inputs) => { delete inputs.tools.urlBinding; }, [binding("tools", "urlBinding", "", "TOOLS_URL")]],
      [(inputs) => { inputs.local.urlBinding = "LOCAL_URL"; }, [binding("local", "urlBinding", "LOCAL_URL", "")]],
    ],
    serviceBinding: [
      [(inputs) => { inputs.tools.serviceBinding = "OTHER"; }, [binding("tools", "serviceBinding", "OTHER", "TOOLS")]],
    ],
    vaultService: [
      [(inputs) => { inputs.asked.vaultService = "issues"; }, [binding("asked", "vaultService", "issues", "tickets")]],
      [(inputs) => { delete inputs.asked.vaultService; }, [binding("asked", "vaultService", "", "tickets")]],
      [(inputs) => { delete inputs.asked.vaultService; inputs.asked.serviceBinding = "ASKED"; }, [
        binding("asked", "vaultService", "", "tickets"), binding("asked", "serviceBinding", "ASKED", ""),
      ]],
      [(inputs) => { delete inputs.local.serviceBinding; inputs.local.vaultService = "tickets"; }, [binding("local", "vaultService", "tickets", "")]],
    ],
    tenancy: [[(inputs) => { inputs.tools.tenancy = { host: "api" }; }, []]],
    connection: [
      [(inputs) => { inputs.socket.connection.socketPath = SOCKET; }, [binding("socket", "socketPath", SOCKET, "/run/cloister-uds/socket.sock")]],
      [(inputs) => { inputs.local.connection = { transport: "uds", socketPath: SOCKET }; }, [
        binding("local", "kind", "udsForward", "mcpProxy"), binding("local", "socketPath", SOCKET, ""),
      ]],
      [(inputs) => { delete inputs.socket.connection; }, [binding("socket", "kind", "mcpProxy", "udsForward")]],
    ],
    mutableTagReason: [
      [(inputs) => { inputs.tools.mutableTagReason = "its registry answers, so nothing is pinned by its tag"; }, []],
      [(inputs) => { inputs["by-hand"].mutableTagReason = "published by hand, still"; }, []],
      [(inputs) => { delete inputs["by-hand"].mutableTagReason; }, ['input "by-hand": the lock pins ghcr.io/acme/by-hand:v1 by no digest, and it states no mutableTagReason']],
    ],
  };
  const schema = JSON.parse(readFileSync(new URL("../../../schema/cluster.toml.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(schema.$defs.InputSpecByName.properties).sort(), "every key an input takes, by the published schema");

  const base = await written(text);
  for (const [key, cases] of Object.entries(changes)) {
    for (const [change, said] of cases) {
      const changed = withInputs(text, change);
      assert.deepEqual(lockDifferences(await parseTomlToCluster(changed), lock), said, `${key}: ${change}`);
      assert.equal(await written(changed) === base, said.length === 0, `${key}: ${change}: whether the resolver writes the same lock`);
    }
  }
});

test("the lock's inputs are the declared ones: one added, removed or renamed is named, and so is a backend of none", async (t) => {
  const { text, lock } = await resolvedCluster(t);
  const said = async (change, of = lock) => lockDifferences(await parseTomlToCluster(withInputs(text, change)), of);
  assert.deepEqual(await said((inputs) => { delete inputs.tools; }), ['input "tools": the lock has it, and cluster.toml does not declare it']);
  assert.deepEqual(await said((inputs) => { inputs.more = { ref: ref("more") }; }), ['input "more": the lock has no row for it']);
  assert.deepEqual(await said((inputs) => { inputs.renamed = inputs.tools; delete inputs.tools; }), [
    'input "renamed": the lock has no row for it',
    'input "tools": the lock has it, and cluster.toml does not declare it',
  ]);
  // An input's row and its backends are each of another cluster.toml when either is there alone.
  const { tools, ...others } = lock.inputs;
  assert.equal(tools.resolved, "1.0.0");
  const ofOthers = lock.generatedBackends.filter((row) => row.input !== "tools");
  for (const alone of [{ ...lock, inputs: others }, { ...lock, generatedBackends: ofOthers }]) {
    assert.deepEqual(await said((inputs) => { delete inputs.tools; }, alone), ['input "tools": the lock has it, and cluster.toml does not declare it']);
  }
  // A name every object has is no row of the lock's.
  assert.deepEqual(await said((inputs) => { inputs.constructor = inputs.tools; delete inputs.tools; }, { ...lock, inputs: others, generatedBackends: ofOthers }), [
    'input "constructor": the lock has no row for it',
  ]);
  assert.deepEqual(await said(() => {}, { ...lock, generatedBackends: lock.generatedBackends.map((row) => (row.input === "tools" ? { ...row, input: undefined } : row)) }), [
    'backend "tools": the lock names no input for it',
  ]);
  assert.deepEqual(await said(() => {}, {}), ["tools", "socket", "by-hand", "local", "asked"].map((name) => `input "${name}": the lock has no row for it`));
});

test("a lock gives an input's backends no vault service but the one cluster.toml names for the input", async (t) => {
  const { text, lock } = await resolvedCluster(t);
  const cluster = await parseTomlToCluster(text);
  const written = lock.generatedBackends.filter((row) => row.vaultService !== undefined);
  assert.deepEqual(written.map(({ input, vaultService }) => [input, vaultService]), [["asked", "tickets"]]);
  for (const [input, service, now] of [["asked", "issues", "tickets"], ["asked", undefined, "tickets"], ["tools", "tickets", ""], ["socket", "tickets", ""]]) {
    const generatedBackends = lock.generatedBackends.map((row) => (row.input === input ? { ...row, vaultService: service } : row));
    assert.deepEqual(lockDifferences(cluster, { ...lock, generatedBackends }), [
      `input "${input}": its backends' vaultService is "${now}", and the lock's is "${service ?? ""}"`,
    ]);
  }
});

test("a server.json that is a file on this machine is read again, and one that is not there is known by the lock's digest", async (t) => {
  const { text, lock, local } = await resolvedCluster(t);
  const cluster = await parseTomlToCluster(text);
  const was = lock.inputs.local.sha256;
  const edited = serverJson("local").replace("local_run", "local_walk");
  writeFileSync(local, edited);
  assert.deepEqual(lockDifferences(cluster, lock), [`input "local": ${local} is ${serverJsonDigest(Buffer.from(edited))}, and the lock's server.json is "${was}"`]);
  rmSync(local);
  assert.deepEqual(lockDifferences(cluster, lock), []);
});

test("a ref the resolver refuses is said in its words, and no credential in one is repeated", async (t) => {
  const { text, lock } = await resolvedCluster(t);
  const said = async (change, of = lock) => lockDifferences(await parseTomlToCluster(withInputs(text, change)), of);
  const held = "https://acme:not-a-secret@tools.example/server.json";
  const [refusal, ...more] = await said((inputs) => { inputs.tools.ref = held; });
  assert.deepEqual(more, []);
  assert.match(refusal, /^input "tools": its ref is refused: it names a username or password/);
  assert.ok(!refusal.includes("not-a-secret"), refusal);
  // Beside a `from`, the ref is not read; the lock records it all the same.
  assert.deepEqual(await said((inputs) => { inputs.local.ref = held; }), [`input "local": its ref is one that is refused, and the lock's is "${ref("local")}"`]);
  const row = (fields) => ({ ...lock, inputs: { ...lock.inputs, tools: { ...lock.inputs.tools, ...fields } } });
  assert.deepEqual(await said(() => {}, row({ ref: held })), [`input "tools": its ref is "${ref("tools")}", and the lock's is one that is refused`]);
  assert.deepEqual(await said(() => {}, row({ fetchedFrom: held })), [`input "tools": its server.json is read from "${url("tools")}", and the lock's was read from one that is refused`]);
  // A row that leaves one out records none.
  assert.deepEqual(await said(() => {}, row({ ref: undefined, resolved: undefined })), [
    `input "tools": its ref is "${ref("tools")}", and the lock's is none`,
    'input "tools": its version is "1.0.0", and the lock\'s is ""',
  ]);
});

test("an image the lock pins by its tag needs its input's reason, the input's own image or one a bundle runs", async (t) => {
  const { text, lock } = await resolvedCluster(t);
  const cluster = await parseTomlToCluster(text);
  const byTag = (name) => ({ bundle: name, identifier: `ghcr.io/acme/${name}`, version: "v1", unresolved: "absent" });
  const tools = { ...lock.inputs.tools, ociBundles: [byTag("api"), { bundle: "web", identifier: "ghcr.io/acme/web", digest: IMAGE }, byTag("jobs")] };
  assert.deepEqual(lockDifferences(cluster, { ...lock, inputs: { ...lock.inputs, tools } }), [
    'input "tools": the lock pins ghcr.io/acme/api:v1, ghcr.io/acme/jobs:v1 by no digest, and it states no mutableTagReason',
  ]);
  const { "by-hand": stated } = lock.inputs;
  assert.deepEqual(lockDifferences(cluster, { ...lock, inputs: { ...lock.inputs, "by-hand": { ...stated, ociBundles: [byTag("api")] } } }), []);
});

test("a lock that is another cluster.toml's is refused with each difference and the command that writes it", async (t) => {
  const { dir, path, text } = await resolvedCluster(t);
  const changed = await parseTomlToCluster(withInputs(text, (inputs) => { delete inputs.tools; inputs.local.version = "2.0.0"; }));
  assert.throws(() => clusterLock(changed, path), {
    message: `${path} is not the lock of its cluster.toml:\n` +
      '  - input "local": its version is "2.0.0", and the lock\'s is "1.0.0"\n' +
      '  - input "tools": the lock has it, and cluster.toml does not declare it\n' +
      `\`cloister cluster resolve --dir ${dir}\` writes the lock of cluster.toml as it is now (ADR-0026).`,
  });
});

test("a cluster.toml that declares an input has a lock; one that declares none needs none", async (t) => {
  const { dir, text } = await resolvedCluster(t);
  const path = join(dir, "none", "cluster.lock.toml");
  const none = await parseTomlToCluster(editToml(text, (doc) => { delete doc.inputs; }));
  assert.equal(clusterLock(none, path), null);
  const writes = `\`cloister cluster resolve --dir ${join(dir, "none")}\` writes it (ADR-0026).`;
  assert.throws(() => clusterLock({ ...none, inputs: [{ name: "tools", ref: ref("tools") }] }, path), {
    message: `there is no ${path}, and cluster.toml declares an input (tools): the lock records each one's server.json by digest, and the backends it declares. ${writes}`,
  });
  const declared = await parseTomlToCluster(text);
  assert.throws(() => clusterLock(declared, path), {
    message: `there is no ${path}, and cluster.toml declares inputs (tools, socket, by-hand, local, asked): the lock records each one's server.json by digest, and the backends it declares. ${writes}`,
  });
});

test("the lock of a cluster.toml with nothing left to resolve is written again, and one that never had a lock gets none", async (t) => {
  const { dir, path, text } = await resolvedCluster(t);
  const said = [];
  const resolved = () => resolveClusterInputs({ root: dir, fetchImpl: web, log: (line) => said.push(line), errLog: (line) => said.push(line) });
  // The digest an operator records for a local build is one no resolve finds.
  const built = `sha256:${"b".repeat(64)}`;
  writeFileSync(path, lockText({ ...readLock(path), localBuilds: [{ ref: "api:dev", digest: built }] }));
  const bare = editToml(text, (doc) => { delete doc.inputs; });
  writeFileSync(join(dir, "cluster.toml"), bare);
  const cluster = await parseTomlToCluster(bare);
  assert.throws(() => clusterLock(cluster, path), /is not the lock of its cluster\.toml/);

  await resolved();
  const { inputs = {}, generatedBackends = [], localBuilds } = clusterLock(cluster, path);
  assert.deepEqual(structuredClone({ inputs, generatedBackends, localBuilds }), { inputs: {}, generatedBackends: [], localBuilds: [{ ref: "api:dev", digest: built }] });

  rmSync(path);
  said.length = 0;
  assert.deepEqual(await resolved(), { lockfilePath: path, resolvedCount: 0 });
  assert.equal(readLock(path), null, "no lock is written");
  assert.deepEqual(said, [`cloister cluster resolve: no [inputs.*] declared in ${join(dir, "cluster.toml")} — nothing to resolve`]);
});
