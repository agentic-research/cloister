// SPDX-License-Identifier: AGPL-3.0-or-later
//
// docs/reference/tenancy-model.md declares two clusters. Each is rendered here
// from the page, with what the page says it leaves out and nothing more, so a
// declaration it shows is one `cloister cluster generate` takes.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { resolveClusterInputs } from "../../lib/cluster/resolve-inputs.mjs";
import { codeBlocks } from "../../../lint/lib/markdown.mjs";
import { bundleIn, editToml } from "../fixtures/parsed.mjs";
import { parse as parseToml } from "smol-toml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const PAGE = read("docs/reference/tenancy-model.md");
const COMMIT = "1".repeat(40);
const IMAGE = `sha256:${"e".repeat(64)}`;

/** The page's clusters, in its order: a bundle for each tenant, then one bundle that runs an instance for each. */
const [A_BUNDLE_EACH, AN_INSTANCE_EACH] = codeBlocks(PAGE, "toml").filter((text) => "bundles" in parseToml(text));

/** The tool's server.json at any commit, and a registry that has its image. */
async function web(asked) {
  const { hostname } = new URL(asked);
  if (hostname === "raw.githubusercontent.com") {
    return new Response(JSON.stringify({
      name: "art.agentic-research/rosary",
      version: "0.8.1",
      remotes: [{ type: "streamable-http" }],
      packages: [{ registryType: "oci", identifier: "ghcr.io/agentic-research/rosary", version: "0.8.1" }],
      _meta: { "art.cloister/v1": { groups: [{ name: "rosary", advertisedPrefix: "rsry_", upstreamNames: ["rsry_status"] }] } },
    }));
  }
  assert.equal(hostname, "ghcr.io", `the resolver asked ${asked}`);
  return new Response(null, { headers: { "docker-content-digest": IMAGE } });
}

/** `text`, a cluster the page shows, resolved and rendered in a directory of its own. */
async function rendered(t, text, change = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "tenancy-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { gateway, bundles } = parseToml(read("recipes/multi-tenant-smoke/cluster.toml"));
  const router = bundles.find(({ name }) => name === "cloister-router");
  writeFileSync(join(dir, "cluster.toml"), editToml(text, (document) => {
    document.metadata ??= { name: "tenants", version: "0.1.0" };
    document.gateway = gateway;
    for (const bundle of document.bundles) {
      if (bundle.name === router.name) {
        const { env } = bundle.external;
        Object.assign(bundle, router, { external: { ...router.external, env } });
      } else {
        Object.assign(bundle.external, { executionMode: "process", executionModeRationale: "A sample (cloister-ca2582)." });
        bundle.external.image &&= bundle.external.image.replace("<digest>", () => "a".repeat(64));
      }
    }
    for (const input of Object.values(document.inputs ?? {})) input.ref = input.ref.replace("<SHA>", () => COMMIT);
    change(document);
  }));
  await resolveClusterInputs({ root: dir, fetchImpl: web, log: () => {}, errLog: () => {} });
  const { cluster } = await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  return { document: parseToml(readFileSync(join(dir, "cluster.toml"), "utf8")), cluster, services: readCompose(readFileSync(join(dir, "cluster.compose.yaml"), "utf8")).services };
}

/** Where the router's workerd is told each tenant's binding is. */
const dialled = ({ command }) => command.filter((word) => word.startsWith("--external-addr=")).map((word) => word.slice("--external-addr=cloister.".length));
const strengths = (cluster) => clusterGraph(cluster, "compose").edges.map(({ name, strength }) => [name, strength]);

test("the page's bundle for each tenant: each runs rosary as this repository's cluster runs it, at an address of its own", async (t) => {
  const { document, cluster, services } = await rendered(t, A_BUNDLE_EACH);
  assert.deepEqual(Object.keys(services), ["cloister-router", "alice", "bob"]);
  assert.deepEqual(dialled(services["cloister-router"]), ["T_ALICE=alice:8383", "T_BOB=bob:8383"]);
  assert.deepEqual(strengths(cluster), [["t-alice", "capability"], ["t-bob", "capability"]]);

  // How it starts is rosary's, so it is what the root declares: a command its
  // image does not take would leave a reader's tenants with no tools.
  const rosary = bundleIn(parseToml(read("cluster.toml")), "rosary");
  const started = ({ external: { args, httpPort, env }, ports }) => ({ args, httpPort, env, ports });
  for (const tenant of ["alice", "bob"]) {
    assert.deepEqual(started(bundleIn(document, tenant)), started(rosary), tenant);
    assert.equal(services[tenant].image, `ghcr.io/agentic-research/rosary@${IMAGE}`);
  }
});

test("the page's one bundle with an instance for each tenant: each is reached at its own name, and one that serves a unix socket at a socket of its own", async (t) => {
  const byName = await rendered(t, AN_INSTANCE_EACH);
  assert.deepEqual(Object.keys(byName.services), ["cloister-router", "notes-alice", "notes-bob"]);
  assert.deepEqual(dialled(byName.services["cloister-router"]), ["T_ALICE=notes-alice:8080", "T_BOB=notes-bob:8080"]);
  assert.deepEqual(strengths(byName.cluster), [["notes-alice", "capability"], ["notes-bob", "capability"]]);

  // What the page says to declare for a socket in place of the number.
  const socket = "/run/cloister-uds/notes/notes.sock";
  const { cluster, services } = await rendered(t, AN_INSTANCE_EACH, (document) => {
    const { external, ports: [port] } = bundleIn(document, "notes");
    delete external.httpPort;
    external.ipcSocket = socket;
    delete port.port;
    port.socket = socket;
  });
  assert.deepEqual(dialled(services["cloister-router"]), [
    "T_ALICE=unix:/run/cloister-uds/notes/alice/notes.sock",
    "T_BOB=unix:/run/cloister-uds/notes/bob/notes.sock",
  ]);
  for (const tenant of ["alice", "bob"]) {
    assert.ok(services[`notes-${tenant}`].environment.includes(`TENANT_SOCKET=/run/cloister-uds/notes/${tenant}/notes.sock`), tenant);
  }
  assert.deepEqual(strengths(cluster), [["notes-alice", "capability"], ["notes-bob", "capability"]]);
});

test("the page's refusal of two tenants behind one binding is the one an operator reads", async (t) => {
  const both = (document) => {
    for (const row of document.routes[0].tenantDispatch.tenants) row.binding = "T_ALICE";
  };
  const [shown] = codeBlocks(PAGE, "").filter((text) => text.startsWith("cluster.toml: "));
  await assert.rejects(rendered(t, AN_INSTANCE_EACH, both), ({ message }) => {
    assert.equal(message.slice(message.indexOf("cluster.toml: ")), shown);
    return true;
  });
});
