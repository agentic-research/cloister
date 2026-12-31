// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What an operator is told of a service of the vault's that is used, by the
// callers it admits, or by a backend or an input that names it (ADR-0092), and
// has no credential
// (cli/lib/cluster/vault-credentials.mjs; ADR-0058, amended 2026-12-29): read
// from each cluster this repository ships, and from its own changed one way at
// a time.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { clusterDirectories } from "../../../lint/lib/clusters.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { servicesWithNoCredential } from "../../lib/cluster/vault-credentials.mjs";
import { bundleIn, editToml, named } from "../fixtures/parsed.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOST = "cloister-router";
const read = (directory) => readFileSync(join(REPO, directory, "cluster.toml"), "utf8");

/** What the operator of this repository's cluster, changed by each of `changes`, is told. */
const told = async (...changes) =>
  servicesWithNoCredential(await parseTomlToCluster(editToml(read("."), (doc) => changes.forEach((change) => change(doc)))));
const service = (doc, name) => named(doc.gateway.vaultProxyServices, name, "vault services");
/** The change that has the service `name` admit a caller. */
const admitting = (name) => (doc) => { service(doc, name).defaultAllowedSubs = ["sha256:a-peer"]; };
/** The change that declares `name` as a secret of the gateway's host. */
const given = (name) => (doc) => { bundleIn(doc, HOST).external.env.push({ name, secret: "held-by-the-placement" }); };
/** The change that declares the backend `name`, whose requests the service `vaultService` makes. */
const asking = (name, vaultService) => (doc) => {
  const { mcp } = doc.routes.find(({ kind }) => kind === "mcp");
  (mcp.backends ??= []).push({ name, handlesPrefix: `${name}_`, kind: "mcpProxy", mcpProxy: { vaultService, dynamicTools: true } });
};
/** The change that declares the input `name`, whose backends' requests the service `vaultService` makes. */
const bringing = (name, vaultService) => (doc) => { doc.inputs[name] = { ref: `https://${name}.example/server.json`, vaultService }; };
/** What is said of the service `name`, used as `uses` says, which lacks its credential for the reason `why`. */
const said = (name, why, uses = "admits callers") => `vault service "${name}" ${uses} and has no credential, so the vault refuses each of its calls: ${why} (ADR-0058)`;
const undeclared = (binding) => `"${HOST}" declares no env row ${binding}, the secret that holds its key`;

test("nothing is said of a cluster this repository ships: none of its services is used", async () => {
  const directories = clusterDirectories(REPO);
  assert.ok(directories.length > 1, directories.join(", "));
  for (const directory of directories) assert.deepEqual(servicesWithNoCredential(await parseTomlToCluster(read(directory))), [], directory);
});

test("a service that admits callers is said to have no credential until the gateway's host declares the binding it names", async () => {
  assert.deepEqual(await told(admitting("anthropic")), [said("anthropic", undeclared("ANTHROPIC_API_KEY"))]);
  assert.deepEqual(await told(admitting("anthropic"), given("OPENAI_API_KEY")), [said("anthropic", undeclared("ANTHROPIC_API_KEY"))]);
  assert.deepEqual(await told(admitting("anthropic"), given("ANTHROPIC_API_KEY")), []);
});

test("a service that admits callers and names no binding is told so, whatever the host declares", async () => {
  const unnamed = (doc) => { delete service(doc, "openai").credentialBinding; };
  const none = said("openai", "it names no credentialBinding, the binding that holds its key");
  assert.deepEqual(await told(admitting("openai"), unnamed), [none]);
  assert.deepEqual(await told(admitting("openai"), unnamed, given("OPENAI_API_KEY")), [none]);
});

test("a service that makes a backend's requests is said to have no credential until then too, with who else it is used by", async () => {
  const lacking = undeclared("OPENAI_API_KEY");
  assert.deepEqual(await told(asking("tickets", "openai")), [said("openai", lacking, 'makes the requests of backend "tickets"')]);
  assert.deepEqual(await told(asking("tickets", "openai"), asking("issues", "openai"), admitting("openai")), [
    said("openai", lacking, 'admits callers and makes the requests of backends "tickets", "issues",'),
  ]);
  assert.deepEqual(await told(asking("tickets", "openai"), given("OPENAI_API_KEY")), []);
});

test("so is one that makes the requests of an input's backends, which the lock has, by the input's name", async () => {
  const lacking = undeclared("OPENAI_API_KEY");
  assert.deepEqual(await told(bringing("linear", "openai")), [said("openai", lacking, 'makes the requests of input "linear"')]);
  assert.deepEqual(await told(bringing("linear", "openai"), bringing("sentry", "openai"), asking("tickets", "openai")), [
    said("openai", lacking, 'makes the requests of backend "tickets" and inputs "linear", "sentry"'),
  ]);
  assert.deepEqual(await told(bringing("linear", "openai"), given("OPENAI_API_KEY")), []);
});

test("each such service is said, in the declaration's order", async () => {
  assert.deepEqual(await told(admitting("openai"), admitting("anthropic")), [
    said("anthropic", undeclared("ANTHROPIC_API_KEY")), said("openai", undeclared("OPENAI_API_KEY")),
  ]);
});

test("of a cluster no bundle of which runs the gateway, only a service that names no binding is said", async () => {
  const cluster = await parseTomlToCluster(editToml(read("."), (doc) => {
    admitting("anthropic")(doc);
    admitting("openai")(doc);
    delete service(doc, "openai").credentialBinding;
  }));
  const elsewhere = { ...cluster, bundles: cluster.bundles.filter(({ name }) => name !== HOST) };
  assert.deepEqual(servicesWithNoCredential(elsewhere), [said("openai", "it names no credentialBinding, the binding that holds its key")]);
});
