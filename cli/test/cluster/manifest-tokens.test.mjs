// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which pods hold a token for their cluster's API server (ADR-0078 §14): those of a
// bundle that declares that it calls that server, and no others. Kubernetes gives
// one to each pod whose manifest does not say otherwise, so theirs do.
//
//   node --test cli/test/cluster/manifest-tokens.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "smol-toml";

import { main as clusterMain } from "../../commands/cluster.mjs";
import { addressNotes } from "../../lib/cluster/emit-k8s.mjs";
import { WORKLOADS, podsIn } from "../../lib/cluster/manifest-pods.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { ENV, bundle, connection, declared, held, lowered, to } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, headerOf, objectIn, objectsIn } from "../fixtures/parsed.mjs";

/** A bundle that declares that it calls its cluster's API server, and the connection by which it does. */
const caller = (name, kind) => bundle(name, kind, { outside: "any" });
const toApi = (from, name = "cluster-api") => connection(from, name, { kubernetesService: { name: "kubernetes", namespace: "default", port: 443 } });

/** What `cluster k8s` makes of `bundles`, from the manifests `cluster lower` writes, each changed by its `edit`. */
async function k8s(bundles, edit = {}, connections = []) {
  const { cluster, manifests } = await declared(bundles, connections);
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  return lowered({ cluster, manifests });
}

/** What it says of the tokens their pods hold, a line each, and nothing where it takes them. */
async function saidOf(...given) {
  try {
    await k8s(...given);
    return [];
  } catch (error) {
    assert.match(error.message, /^a bundle's pods hold a token .* \(ADR-0078 §14\)\. /, "another check refuses it");
    return error.message.split("\n").filter((line) => line.startsWith('  bundle "')).map((line) => line.trimStart());
  }
}

/** The spec of a workload's pods, a Deployment's unless told otherwise. */
const pod = (docs, name = "app", kind = "Deployment") => podsIn([objectIn(docs, kind, name)])[0].spec;
/** Have the pods of `app` say this of it, or nothing. */
const saying = (value) => (docs) => {
  delete pod(docs).automountServiceAccountToken;
  if (value !== undefined) pod(docs).automountServiceAccountToken = value;
};
/** Give them a volume for each of these sources. */
const projecting = (...sources) => (docs) => { pod(docs).volumes = sources.map((source, i) => ({ name: `v${i}`, projected: { sources: [source] } })); };
const token = (more) => ({ serviceAccountToken: { path: "token", ...more } });
const secret = (type) => (docs) => {
  docs.push({ apiVersion: "v1", kind: "Secret", metadata: { name: "kept", annotations: { "kubernetes.io/service-account.name": "default" } }, ...(type === undefined ? {} : { type }) });
};
const each = (...edits) => (docs) => edits.forEach((edit) => edit(docs));

const APP = 'bundle "app" manifest app.yaml:';
const itsAccounts = (workload) => `${workload} holds its account's token (automountServiceAccountToken is not false)`;
const ITS_ACCOUNTS = itsAccounts('Deployment "app"');
const byVolume = (name) => `Deployment "app" holds a token by volume "${name}" (serviceAccountToken)`;
const BY_SECRET = 'Secret "kept" holds an account\'s token (type kubernetes.io/service-account-token)';

test("a pod holds a token for its cluster's API server where its bundle declares that it calls that server, and each other pod's manifest says that it holds none", async () => {
  const rows = /** @type {const} */ ([
    ["nothing", saying(undefined), [ITS_ACCOUNTS]],
    ["null, which the API reads as nothing", saying(null), [ITS_ACCOUNTS]],
    ["true", saying(true), [ITS_ACCOUNTS]],
    // The API takes neither of these for a boolean.
    ["a word", saying("false"), [ITS_ACCOUNTS]],
    ["a number", saying(0), [ITS_ACCOUNTS]],
    ["false", saying(false), []],
    ["a volume that brings one", projecting(token()), [byVolume("v0")]],
    ["two, and a pod that says nothing", each(saying(undefined), projecting(token(), token({ expirationSeconds: 600 }))), [ITS_ACCOUNTS, byVolume("v0"), byVolume("v1")]],
    ["a volume of other things", projecting({ configMap: { name: "settings" } }, { downwardAPI: { items: [] } }, { serviceAccountToken: null }), []],
    ["a Secret that the cluster writes one into", secret("kubernetes.io/service-account-token"), [BY_SECRET]],
    ["a Secret of its operator's", secret("Opaque"), []],
    ["a Secret of no type", secret(undefined), []],
  ]);
  for (const [what, edit, said] of rows) {
    assert.deepEqual(await saidOf([bundle("app")], { app: edit }), said.map((line) => `${APP} ${line}`), what);
    assert.deepEqual(await saidOf([caller("app")], { app: edit }, [toApi("app")]), [], `${what}, declared`);
  }
});

test("a token by a volume is held where it is for the API server: with no audience, or with that server's own name in the cluster", async () => {
  const server = [undefined, null, "", "https://kubernetes.default.svc.cluster.local", "https://kubernetes.default.svc", "kubernetes.default.svc.cluster.local"];
  const others = ["vault", "https://vault.example.com", "sts.amazonaws.com", "https://kubernetes.example.com", "https://vault.default.svc.cluster.local", "https://kubernetes.vault.svc"];
  for (const audience of server) assert.deepEqual(await saidOf([bundle("app")], { app: projecting(token({ audience })) }), [`${APP} ${byVolume("v0")}`], String(audience));
  for (const audience of others) assert.deepEqual(await saidOf([bundle("app")], { app: projecting(token({ audience })) }), [], audience);
});

test("a pod says itself that it holds no token: what its account says is not taken for it", async () => {
  const account = (value) => (docs) => docs.push({ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "app" }, automountServiceAccountToken: value });
  const as = (docs) => { pod(docs).serviceAccountName = "app"; };
  // An account that comes to say false takes the token from no pod that runs.
  assert.deepEqual(await saidOf([bundle("app")], { app: each(as, account(false), saying(undefined)) }), [`${APP} ${ITS_ACCOUNTS}`]);
  // A pod's own word is the one that counts.
  assert.deepEqual(await saidOf([bundle("app")], { app: each(as, account(true), saying(false)) }), []);
});

test("whatever runs a pod, its manifest says that it holds no token, in a kubernetes bundle and in a Knative one", async () => {
  const containers = () => [{ name: "beside", image: "example.com/beside:1", securityContext: held() }];
  const beside = ({ group, kind, path }, spec) => ({
    apiVersion: group === "" ? "v1" : `${group}/v1`, kind, metadata: { name: "beside" }, ...path.reduceRight((inner, key) => ({ [key]: inner }), spec),
  });
  // A kubernetes bundle holds no Knative Service, and those of a knative bundle are its own Service's.
  for (const workload of WORKLOADS.filter(({ group }) => group !== "serving.knative.dev")) {
    const run = (spec) => saidOf([bundle("app")], { app: (docs) => docs.push(beside(workload, { ...spec, containers: containers() })) });
    assert.deepEqual(await run({}), [`${APP} ${itsAccounts(`${workload.kind} "beside"`)}`], workload.kind);
    assert.deepEqual(await run({ automountServiceAccountToken: false }), [], workload.kind);
  }
  const unsaid = (docs) => { delete pod(docs, "app", "Service").automountServiceAccountToken; };
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: unsaid }), [`${APP} ${itsAccounts('Service "app"')}`]);
  assert.deepEqual(await saidOf([caller("app", "knative")], { app: unsaid }, [toApi("app")]), []);
});

test("cluster lower writes whether a pod holds a token, by what its bundle declares, and cluster k8s takes what it writes", async () => {
  const NONE = ["Its pod holds no token for the cluster's API server, since cluster.toml does not declare that", "this bundle calls it (ADR-0078 §14)."];
  const ONE = [
    'Its pod holds its account\'s token for the cluster\'s API server, for connection "cluster-api"', "(ADR-0078 §14). What that account may do there is for a Role bound to it to say, in a file of",
    "yours that this placement row's extraManifests lists.",
  ];
  const UNASKED = "Nothing below asks for it: Kubernetes gives it unasked, and Knative refuses a Service that asks.";
  const job = (name) => ({ ...caller(name), external: { ...caller(name).external, runs: "job" }, ports: [] });
  const quiet = [bundle("web"), bundle("fn", "knative"), { ...job("once"), external: { ...job("once").external, outside: "" } }];
  const calling = [caller("api-web"), caller("api-fn", "knative"), job("api-once")];
  const { cluster, manifests } = await declared([...quiet, ...calling], calling.map((b) => toApi(b.name)));
  const rows = /** @type {const} */ ([
    ["web", false, NONE], ["fn", false, NONE], ["once", false, NONE], ["api-web", true, ONE], ["api-fn", undefined, [...ONE, UNASKED]], ["api-once", true, ONE],
  ]);
  for (const [name, value, says] of rows) {
    const [one, ...more] = podsIn(objectsIn(manifests[name]));
    assert.deepEqual([one.spec.automountServiceAccountToken, more], [value, []], name);
    assert.ok(headerOf(manifests[name]).join("\n").includes(["", ...says, ""].join("\n")), `${name}: ${headerOf(manifests[name]).join("\n")}`);
  }
  assert.doesNotThrow(() => lowered({ cluster, manifests }));
});

test("a connection to another Service, or in another env, declares no call of the API server", async () => {
  const service = (name, namespace) => connection("app", "api", { kubernetesService: { name, namespace, port: 443 } });
  for (const other of [service("kubernetes", "ops"), service("api", "default"), to("app", "web")]) {
    const { manifests } = await declared([caller("app"), bundle("web")], [other]);
    assert.equal(pod(objectsIn(manifests.app)).automountServiceAccountToken, false, JSON.stringify(other.targets));
    assert.deepEqual(await saidOf([caller("app"), bundle("web")], { app: saying(true) }, [other]), [`${APP} ${ITS_ACCOUNTS}`]);
  }
  const both = { ...caller("app"), placements: [...caller("app").placements, { env: "local", kind: "kubernetes", manifest: "app-local.yaml" }] };
  const elsewhere = { ...toApi("app"), targets: [{ ...toApi("app").targets[0], env: "local" }, ...service("api", "ops").targets] };
  assert.deepEqual(await saidOf([both], { app: saying(true) }, [elsewhere]), [`${APP} ${ITS_ACCOUNTS}`]);
});

test("a Worker's call of the API server is its host's pods' to make, and they hold the token", async () => {
  const args = ["serve", "/etc/workerd/config.capnp"];
  const edge = { ...bundle("edge", "kubernetes", { args, outside: "any" }), tier: "hypervisor", hypervisorRationale: "a fixture", workerdServiceName: "edge-worker" };
  const inner = { name: "inner", kind: "workerd", tier: "cluster", workerdServiceName: "inner-worker", workerd: { host: "edge", env: [{ name: "API", connection: "cluster-api" }] } };
  const { cluster, manifests } = await declared([edge, inner], [toApi("inner")]);
  assert.equal(pod(objectsIn(manifests.edge), "edge").automountServiceAccountToken, true);
  assert.deepEqual(addressNotes(lowered({ cluster, manifests })).filter(({ text }) => text.includes("token")), [{
    kind: "evidenced",
    text: `"edge" ${itsAccounts('Deployment "edge"')}: connection "cluster-api", which the Worker "inner" inside "edge" declares`,
  }]);
});

test("the refusal of a token names each place at once, with what to write, and each way out it gives ends at a manifest that is taken", async () => {
  const web = (docs) => { delete pod(docs, "web").automountServiceAccountToken; };
  const app = each(saying(true), projecting(token()), secret("kubernetes.io/service-account-token"));
  await assert.rejects(k8s([bundle("app"), bundle("web")], { app, web }), new Error([
    "a bundle's pods hold a token for their cluster's API server only where cluster.toml declares that the bundle calls it (ADR-0078 §14). " +
      "Kubernetes gives each pod its account's, unless the pod says otherwise. These hold one, and their bundles declare no such call:",
    `  ${APP} ${ITS_ACCOUNTS}`,
    `  ${APP} ${byVolume("v0")}`,
    `  ${APP} ${BY_SECRET}`,
    `  bundle "web" manifest web.yaml: ${itsAccounts('Deployment "web"')}`,
    "Write this in the spec of each such pod, beside its containers: automountServiceAccountToken: false",
    "Take each such volume out.",
    "Take each such Secret out.",
    'Where a program of "app" and "web" calls that server, declare it: a connection from its bundle, with a target for env "prod" of ' +
      'kubernetesService = { name = "kubernetes", namespace = "default", port = 443 } (ADR-0069 §1), and outside = "any" in that bundle\'s ' +
      "[bundles.external] (ADR-0078 §10).",
  ].join("\n")));
  // Each line it says to write, and each thing it says to take out.
  await assert.doesNotReject(k8s([bundle("app"), bundle("web")], { app: saying(false), web: (docs) => { pod(docs, "web").automountServiceAccountToken = false; } }));
  // The connection alone is refused, with what else it needs.
  await assert.rejects(k8s([bundle("app")], { app }, [toApi("app")]), /Write outside = "any" in the \[bundles\.external\] table of "app" \(ADR-0078 §10\)$/);
  await assert.doesNotReject(k8s([caller("app"), caller("web")], { app, web }, [toApi("app"), toApi("web")]));
});

test("a token that a manifest gives its pods shows that the connection is used, and --fail-on unknown refuses one that nothing shows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-k8s-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [cluster, connections] = [{ metadata: { name: "pod-calls", version: "0.0.1" }, bundles: [caller("app")] }, [toApi("app")]];
  const { manifests } = await declared(cluster.bundles, connections);
  writeFileSync(join(dir, "cluster.toml"), stringify({ ...cluster, connections }));
  let runs = 0;
  const run = async (edit, ...flags) => {
    writeFileSync(join(dir, "app.yaml"), editYaml(manifests.app, edit));
    const said = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", ENV, "--out", join(dir, `out-${++runs}`), ...flags], { log: (line) => said.push(line), errLog: (line) => said.push(line) });
    const at = said.findIndex((line) => /^cloister cluster k8s: (unknown|evidenced):/.test(line));
    return { code, said: said.slice(at, at + (said[at + 1]?.startsWith("  ") ? 2 : 1)) };
  };
  const evidence = (said) => [`cloister cluster k8s: evidenced: "app" ${said}: connection "cluster-api"`];
  const UNKNOWN = [
    'cloister cluster k8s: unknown: connection "cluster-api" from "app" to Service "kubernetes" in namespace "default", port 443: no env, args or command value names it',
    "  nor does its manifest give a pod a token for that server. The pod that calls it holds one, so it does not say automountServiceAccountToken: false (ADR-0078 §14)",
  ];
  const naming = (docs) => { saying(false)(docs); pod(docs).containers[0].env = [{ name: "API", value: "https://kubernetes.default.svc" }]; };
  const rows = /** @type {const} */ ([
    [() => {}, 0, evidence(ITS_ACCOUNTS)],
    [saying(undefined), 0, evidence(ITS_ACCOUNTS)],
    [each(saying(false), projecting(token())), 0, evidence(byVolume("v0"))],
    [each(saying(false), secret("kubernetes.io/service-account-token")), 0, evidence(BY_SECRET)],
    [naming, 0, evidence('container "app" env API names kubernetes.default.svc:443')],
    [saying(false), EXIT_FINDINGS, UNKNOWN],
    // A token for another says nothing of it.
    [each(saying(false), projecting(token({ audience: "vault" }))), EXIT_FINDINGS, UNKNOWN],
  ]);
  for (const [edit, strict, said] of rows) {
    assert.deepEqual(await run(edit), { code: 0, said });
    assert.deepEqual(await run(edit, "--fail-on", "unknown"), { code: strict, said });
  }
});
