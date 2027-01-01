// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A placement's manifest is one file or several: `manifest` and the files its
// row lists in `extraManifests` (ADR-0070 §2, amendment of 2026-12-08).
//
// Run with:
//   node --test cli/test/cluster/extra-manifests.test.mjs
//
// The address check once read one file per bundle. A ConfigMap or a Secret
// kept in a file of its own was outside it, so a container that takes its
// address from one was reported as naming nothing, and the address was held
// to nothing. These hold what a listed file changes: it is read with the
// manifest, held to the same rules, and copied in the order it is applied.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import { parseTomlToCluster, checkableBundle } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { addressNotes, KUBECTL_READS, lockedManifestProblems, lowerK8s, nodePortReader } from "../../lib/cluster/emit-k8s.mjs";
import { manifestFiles, placementManifests } from "../../lib/cluster/connections.mjs";
import { emitK8sDir, lowerDir, main as clusterMain } from "../../commands/cluster.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { held } from "../fixtures/kubernetes-cluster.mjs";
import { admittedFrom, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

// ── the cluster: `web` calls `api`, both placed kubernetes ────────────────

const HEAD = `[metadata]
name = "extra-manifests"
version = "0.0.1"

`;

const list = (paths) => `[${paths.map((p) => JSON.stringify(p)).join(", ")}]`;

/** One external bundle and its placement row, for env "local" unless given another. */
function bundle(name, { env = "local", kind = "kubernetes", manifest = `${name}.yaml`, extra = null, port = null, row = "" } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/${name}:1"
${port === null ? "" : `
[[bundles.ports]]
name = "http"
port = ${port}
appProtocol = "art.http"
expose = "cluster"
`}
[[bundles.placements]]
env = "${env}"
kind = "${kind}"
${manifest === null ? "" : `manifest = "${manifest}"\n`}${extra === null ? "" : `extraManifests = ${list(extra)}\n`}${row}`;
}

const CONNECTION = `
[[connections]]
from = "web"
name = "api"
appProtocol = "art.http"

[[connections.targets]]
env = "local"
bundle = "api"
port = "http"
`;

/** The cluster, with `web`'s and `api`'s placement rows as given. */
const toml = ({ web = { extra: ["web-config.yaml"] }, api = {} } = {}) =>
  HEAD + bundle("api", { port: 8080, ...api }) + bundle("web", web) + CONNECTION;

// ── the objects, written as data and serialised by the YAML library ───────

const yamlOf = (...objects) => objects.map((o) => stringify(o)).join("---\n");

const deployment = (name, { env = [], image = `example.com/${name}:1`, namespace } = {}) => ({
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name, ...(namespace ? { namespace } : {}) },
  spec: {
    selector: { matchLabels: { app: name } },
    template: { metadata: { labels: { app: name } }, spec: { automountServiceAccountToken: false, containers: [{ name, image, securityContext: held(), ...(env.length ? { env } : {}) }] } },
  },
});
const service = (name, { port = 8080, appProtocol = "art.http", spec = {} } = {}) => ({
  apiVersion: "v1",
  kind: "Service",
  metadata: { name },
  spec: { selector: { app: name }, ports: [{ name: "http", port, appProtocol }], ...spec },
});
const configMap = (name, data, namespace) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name, ...(namespace ? { namespace } : {}) }, data });
const secret = (name, stringData) => ({ apiVersion: "v1", kind: "Secret", metadata: { name }, stringData });
const namespaceOf = (name, labels = { team: "web" }) => ({ apiVersion: "v1", kind: "Namespace", metadata: { name, labels } });

const fromConfigMap = (variable, name, key) => ({ name: variable, valueFrom: { configMapKeyRef: { name, key } } });
const fromSecret = (variable, name, key) => ({ name: variable, valueFrom: { secretKeyRef: { name, key } } });

const API_URL = "http://api.api.svc.cluster.local:8080";
const API = yamlOf(deployment("api"), service("api"));
/** `web` reads its one address from a ConfigMap that is not in its own file. */
const WEB = yamlOf(deployment("web", { env: [fromConfigMap("API_URL", "web-config", "api-url")] }));
const WEB_CONFIG = yamlOf(configMap("web-config", { "api-url": API_URL }));
const FILES = Object.freeze({ "api.yaml": API, "web.yaml": WEB, "web-config.yaml": WEB_CONFIG });

async function lower(clusterToml = toml(), files = FILES) {
  const cluster = await parseTomlToCluster(clusterToml);
  return lowerK8s({
    cluster,
    env: "local",
    readManifest: (path) => {
      if (!Object.hasOwn(files, path)) throw new Error(`ENOENT: no such file, open '${path}'`);
      return files[path];
    },
  });
}

/** The promise rejects, and the pattern matches the error's message: the whole of it, when anchored. */
const refuses = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.match(error.message, pattern);
  return true;
});

const pathsOf = (lowered, name) => lowered.files.map((f) => f.path).filter((p) => p.startsWith(`${name}/`));
const contentOf = (lowered, path) => lowered.files.find((f) => f.path === path).content;
const kinds = (lowered) => addressNotes(lowered).map((n) => n.kind);

// ── read ──────────────────────────────────────────────────────────────────

const EVIDENCED = { bundle: "web", container: "web", address: "api.api.svc.cluster.local:8080", to: "api", connections: ["api"] };

test("a ConfigMap kept in a file of its own is read when the placement row lists the file", async () => {
  const listed = await lower();
  assert.deepEqual(listed.references, [{ ...EVIDENCED, where: 'env API_URL (ConfigMap "web-config" key "api-url")' }]);
  assert.deepEqual([listed.unread, listed.unreferenced], [[], []]);
  assert.deepEqual(kinds(listed), ["evidenced"]);

  // The same files on disk, and a row that does not list the ConfigMap's:
  // the reference resolves to nothing, and the connection is named by nothing.
  const unlisted = await lower(toml({ web: {} }));
  assert.deepEqual(unlisted.references, []);
  assert.deepEqual(unlisted.unread, [{ bundle: "web", container: "web", where: "env API_URL", kind: "ConfigMap", name: "web-config", variable: "API_URL", key: "api-url", namespace: "web" }]);
  assert.deepEqual(unlisted.unreferenced, [{ name: "api", from: "web", to: "api" }]);
  assert.deepEqual(kinds(unlisted), ["unknown", "unknown"]);
});

test("a Secret kept in a file of its own is read the same way, and its value is never part of a message", async () => {
  const web = yamlOf(deployment("web", { env: [fromSecret("API_URL", "web-env", "api-url"), fromSecret("DSN", "web-env", "dsn")] }));
  const files = (dsn) => ({ ...FILES, "web.yaml": web, "web-env.yaml": yamlOf(secret("web-env", { "api-url": API_URL, dsn })) });
  const row = { web: { extra: ["web-env.yaml"] } };
  const good = await lower(toml(row), files("app:s3cret-value@tcp(api.api.svc.cluster.local:8080)/db"));
  assert.deepEqual(good.references.map((r) => [r.where, r.to, r.connections]), [
    ['env API_URL (Secret "web-env" key "api-url")', "api", ["api"]],
    ['env DSN (Secret "web-env" key "dsn")', "api", ["api"]],
  ]);
  assert.deepEqual(good.unread, []);
  for (const note of addressNotes(good)) assert.ok(!`${note.text}${note.more ?? ""}`.includes("s3cret-value"));

  // What it holds is held to the declarations, as if it were written in the pod.
  await assert.rejects(lower(toml(row), files("app:s3cret-value@tcp(api.api.svc.cluster.local:3306)/db")), (error) => {
    assert.match(
      error.message,
      /^bundle "web" manifest web\.yaml: container "web" env DSN \(Secret "web-env" key "dsn"\) names api\.api\.svc\.cluster\.local:3306 \(bundle "api"\), but the declared connection "api" reaches port 8080$/,
    );
    assert.ok(!error.message.includes("s3cret-value"));
    return true;
  });
});

test("an address in an extra file that names a bundle with no declared connection fails the build", async () => {
  const files = { ...FILES, "api-config.yaml": yamlOf(configMap("api-config", { peer: "http://web.web.svc:80" })), "api.yaml": yamlOf(deployment("api", { env: [fromConfigMap("PEER", "api-config", "peer")] }), service("api")), "web.yaml": yamlOf(deployment("web", { env: [fromConfigMap("API_URL", "web-config", "api-url")] }), service("web", { port: 80 })) };
  const withWebPort = HEAD + bundle("api", { port: 8080, extra: ["api-config.yaml"] }) + bundle("web", { port: 80, extra: ["web-config.yaml"] }) + CONNECTION;
  await refuses(
    lower(withWebPort, files),
    /^bundle "api" manifest api\.yaml: container "api" env PEER \(ConfigMap "api-config" key "peer"\) names web\.web\.svc:80 \(bundle "web"\), but cluster\.toml declares no connection from "api" to "web" for env "local"$/,
  );
});

test("a workload in an extra file is read too, and a message about it names that file", async () => {
  const job = { apiVersion: "batch/v1", kind: "Job", metadata: { name: "migrate" }, spec: { template: { spec: { restartPolicy: "Never", automountServiceAccountToken: false, containers: [{ name: "migrate", image: "example.com/migrate:1", args: ["--api=api.api.svc:8080"], securityContext: held() }] } } } };
  const row = { web: { extra: ["web-config.yaml", "web-migrate.yaml"] } };
  const good = await lower(toml(row), { ...FILES, "web-migrate.yaml": yamlOf(job) });
  // In the order the files are applied in, which is the order they are read in.
  assert.deepEqual(good.references.map((r) => [r.container, r.where, r.to]), [["migrate", "args", "api"], ["web", 'env API_URL (ConfigMap "web-config" key "api-url")', "api"]]);
  job.spec.template.spec.containers[0].args = ["--api=api.api.svc:9090"];
  await refuses(
    lower(toml(row), { ...FILES, "web-migrate.yaml": yamlOf(job) }),
    /^bundle "web" manifest web-migrate\.yaml: container "migrate" args names api\.api\.svc:9090 \(bundle "api"\), but the declared connection "api" reaches port 8080$/,
  );
});

test("a ConfigMap two files of one manifest define differently is not read, and both files are named", async () => {
  const web = yamlOf(deployment("web", { env: [fromConfigMap("API_URL", "web-config", "api-url")] }), configMap("web-config", { "api-url": "http://api.api.svc:9090" }));
  const differ = await lower(toml(), { ...FILES, "web.yaml": web });
  assert.deepEqual(differ.unread, [{
    bundle: "web", container: "web", where: "env API_URL", kind: "ConfigMap", name: "web-config",
    variable: "API_URL", key: "api-url", namespace: "web", definedIn: ["web-config.yaml", "web.yaml"],
  }]);
  assert.deepEqual(addressNotes(differ).map((n) => n.text)[0],
    '"web" container "web" env API_URL comes from key "api-url" of ConfigMap "web-config", which is defined more than once with different values (web-config.yaml, web.yaml); not read');
});

// ── checked: every rule reads the files as one ────────────────────────────

/** What `cluster k8s` says of api's two files where no Service presents its declared port, and `lack` is why. */
const presentsNone = (lack) => new Error(
  `bundle "api" manifest api-service.yaml, api.yaml: no Service presents port "http" of bundle "api", which cluster.toml declares with expose "cluster". ` +
    `${lack}. A Service presents it with a TCP port that has name "http", port 8080 and appProtocol "art.http"`,
);

test("the Service may be in a file of its own, and is held to the declared port there", async () => {
  const split = { ...FILES, "api.yaml": yamlOf(deployment("api")), "api-service.yaml": yamlOf(service("api")) };
  const row = { api: { extra: ["api-service.yaml"] } };
  const lowered = await lower(toml(row), split);
  // The policy selects the Service's pods, and admits the declared caller.
  const admits = objectIn(objectsIn(contentOf(lowered, "api/20-networkpolicy.yaml")), "NetworkPolicy", "cloister-admits-api");
  assert.deepEqual(admits.spec.podSelector, { matchLabels: { app: "api" } });
  assert.deepEqual(admittedFrom(contentOf(lowered, "api/20-networkpolicy.yaml")), ["web"]);
  await assert.rejects(
    lower(toml(row), { ...split, "api-service.yaml": yamlOf(service("api", { appProtocol: "art.grpc" })) }),
    presentsNone('Service "api" (api-service.yaml) port "http" has appProtocol "art.grpc"'),
  );
});

test("the Services of a bundle's files are read together, and a refusal says which files it is of", async () => {
  const row = { api: { extra: ["api-service.yaml"] } };
  // The two of one name are one object, and kubectl leaves the later one.
  await refuses(
    lower(toml(row), { ...FILES, "api-service.yaml": yamlOf(service("api")) }),
    /^bundle "api" manifest api\.yaml: Service "api" is defined twice, in api-service\.yaml too, and the one applied last replaces the other\. Leave one$/,
  );
  await lower(toml(row), { ...FILES, "api-service.yaml": yamlOf(service("api-more")) });
  await assert.rejects(
    lower(toml(row), { ...FILES, "api.yaml": yamlOf(deployment("api")), "api-service.yaml": yamlOf(configMap("api-config", {})) }),
    presentsNone("The manifest holds no core v1 Service"),
  );
  await assert.rejects(
    lower(toml(row), { ...FILES, "api.yaml": yamlOf(deployment("api"), service("api", { port: 80 })), "api-service.yaml": yamlOf(service("api-more", { appProtocol: "http" })) }),
    presentsNone('Service "api-more" (api-service.yaml) port "http" has appProtocol "http", and Service "api" (api.yaml) port "http" has port 80'),
  );
});

test("an object in an extra file is held to the bundle's namespace, and the refusal names its file", async () => {
  await refuses(
    lower(toml(), { ...FILES, "web-config.yaml": yamlOf(configMap("web-config", { "api-url": API_URL }, "elsewhere")) }),
    /^bundle "web" manifest web-config\.yaml: ConfigMap "web-config" is in namespace "elsewhere", but bundle "web"'s objects must be in namespace "web" or declare none$/,
  );
  await refuses(
    lower(toml({ web: { extra: ["web-config.yaml", "web-namespace.yaml"] } }), { ...FILES, "web-namespace.yaml": yamlOf(namespaceOf("frontend")) }),
    /^bundle "web" manifest web-namespace\.yaml: declares Namespace "frontend", but bundle "web" lives in namespace "web" \(one namespace per bundle, named after it\)$/,
  );
  // Stating the bundle's own namespace is the same as stating none.
  const stated = await lower(toml(), { ...FILES, "web-config.yaml": yamlOf(configMap("web-config", { "api-url": API_URL }, "web")) });
  assert.deepEqual(stated.unread, []);
});

test("a Knative Service in an extra file of a kubernetes placement is refused, naming the file", async () => {
  const ksvc = { apiVersion: "serving.knative.dev/v1", kind: "Service", metadata: { name: "web" }, spec: { template: { spec: { containers: [{ image: "example.com/web:1" }] } } } };
  await refuses(
    lower(toml(), { ...FILES, "web-config.yaml": yamlOf(ksvc) }),
    /^bundle "web" manifest web-config\.yaml: Knative Service "web" \(serving\.knative\.dev\/v1\) cannot be a "kubernetes" placement\./,
  );
});

test("a file that cannot be read or parsed is refused with the bundle that names it", async () => {
  const { "web-config.yaml": _, ...withoutIt } = FILES;
  await refuses(lower(toml(), withoutIt), /^bundle "web" manifest web-config\.yaml cannot be read: ENOENT: no such file, open 'web-config\.yaml'$/);
  await refuses(lower(toml(), { ...FILES, "web-config.yaml": "kind: [unclosed\n" }), /^bundle "web" manifest web-config\.yaml: line 2, column 1: YAML parse error /);
  await refuses(
    lower(toml(), { ...FILES, "web-config.yaml": "just: text\n" }),
    /^bundle "web" manifest web-config\.yaml: line 1: every document, and every item of a list, must be a Kubernetes object with an apiVersion and a kind$/,
  );
});

// ── copied: unchanged, under names that keep the order they are applied in ─

test("each file is copied unchanged, numbered in the order kubectl applies it: the extra files, then the manifest", async () => {
  const lowered = await lower();
  assert.deepEqual(pathsOf(lowered, "web"), ["web/00-namespace.yaml", "web/10-1-web-config.yaml", "web/10-2-web.yaml", "web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  assert.equal(contentOf(lowered, "web/10-1-web-config.yaml"), WEB_CONFIG);
  assert.equal(contentOf(lowered, "web/10-2-web.yaml"), WEB);
  // A bundle with one file keeps the name it always had.
  assert.deepEqual(pathsOf(lowered, "api"), ["api/00-namespace.yaml", "api/10-api.yaml", "api/20-networkpolicy.yaml", "api/20-resourcequota.yaml"]);
  assert.equal(contentOf(lowered, "api/10-api.yaml"), API);
  assert.deepEqual(lowered.applies, [{ bundle: "api", namespace: "api" }, { bundle: "web", namespace: "web" }]);
});

test("the extra files keep the order the row writes them in, and two of one basename do not collide", async () => {
  const extra = ["b/config.yaml", "a/config.yaml", "z.yaml"];
  const files = { ...FILES, "b/config.yaml": WEB_CONFIG, "a/config.yaml": yamlOf(configMap("other", {})), "z.yaml": yamlOf(configMap("last", {})) };
  const lowered = await lower(toml({ web: { extra } }), files);
  assert.deepEqual(pathsOf(lowered, "web"), ["web/00-namespace.yaml", "web/10-1-config.yaml", "web/10-2-config.yaml", "web/10-3-z.yaml", "web/10-4-web.yaml", "web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  assert.equal(contentOf(lowered, "web/10-1-config.yaml"), files["b/config.yaml"]);
  assert.equal(contentOf(lowered, "web/10-2-config.yaml"), files["a/config.yaml"]);
});

test("name order is apply order for any number of files: the numbers are padded to one width", async () => {
  for (const count of [1, 2, 9, 10, 11, 100]) {
    const extra = Array.from({ length: count - 1 }, (_, i) => `extra-${i}.yaml`);
    const files = { ...FILES, "web.yaml": yamlOf(deployment("web")), ...Object.fromEntries(extra.map((path, i) => [path, yamlOf(configMap(`c${i}`, {}))])) };
    const paths = pathsOf(await lower(toml({ web: { extra } }) , files), "web");
    // What `kubectl apply -f <directory>` does with them: by name.
    assert.deepEqual([...paths].sort(), paths, `${count} files`);
    const copies = paths.slice(1, -2).map((p) => p.replace(/^web\/10-(\d+-)?/, ""));
    assert.deepEqual(copies, [...extra, "web.yaml"], `${count} files`);
    assert.equal(paths[0], "web/00-namespace.yaml");
    assert.deepEqual(paths.slice(-2), ["web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  }
  const eleven = pathsOf(await lower(toml({ web: { extra: Array.from({ length: 10 }, (_, i) => `e${i}.yaml`) } }), { ...FILES, "web.yaml": yamlOf(deployment("web")), ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`e${i}.yaml`, yamlOf(configMap(`c${i}`, {}))])) }), "web");
  assert.deepEqual([eleven[1], eleven[10], eleven[11]], ["web/10-01-e0.yaml", "web/10-10-e9.yaml", "web/10-11-web.yaml"]);
});

test("a file that declares the bundle's Namespace is applied first, wherever the row lists it, and none is added", async () => {
  const namespace = yamlOf(namespaceOf("web"));
  // Listed last, and still first: kubectl refuses an object whose namespace does not exist yet.
  const inExtra = await lower(toml({ web: { extra: ["web-config.yaml", "web-namespace.yaml"] } }), { ...FILES, "web-namespace.yaml": namespace });
  assert.deepEqual(pathsOf(inExtra, "web"), ["web/10-1-web-namespace.yaml", "web/10-2-web-config.yaml", "web/10-3-web.yaml", "web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  assert.equal(contentOf(inExtra, "web/10-1-web-namespace.yaml"), namespace);
  // The manifest is last in the row's order, and first here when it is the one that declares it.
  const inManifest = await lower(toml(), { ...FILES, "web.yaml": yamlOf(namespaceOf("web"), ...[deployment("web", { env: [fromConfigMap("API_URL", "web-config", "api-url")] })]) });
  assert.deepEqual(pathsOf(inManifest, "web"), ["web/10-1-web.yaml", "web/10-2-web-config.yaml", "web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  assert.deepEqual(inManifest.references.map((r) => r.to), ["api"], "the ConfigMap is read wherever its file falls in the order");
});

// `kubectl apply -f <directory>` reads the files there whose names end
// `.json`, `.yaml` or `.yml`, and skips every other without a word. A copy
// under the operator's own file name could therefore be left out of the
// apply: the workload itself, where `manifest` is called `rendered`.
test("every copy has a name kubectl reads in a directory, whatever the operator's file is called", async () => {
  assert.deepEqual([...KUBECTL_READS], [".json", ".yaml", ".yml"]);
  const read = (path) => KUBECTL_READS.some((suffix) => path.endsWith(suffix));
  const named = async (manifest, extra) => {
    const files = { "api.yaml": API, [manifest]: WEB, ...Object.fromEntries(extra.map((path) => [path, WEB_CONFIG])) };
    const lowered = await lower(toml({ web: { manifest, extra: extra.length ? extra : null } }), files);
    for (const path of lowered.files.map((f) => f.path)) assert.ok(read(path), `kubectl would skip ${path}`);
    // Only the name is cloister's. What is in each copy is the operator's file.
    for (const path of [manifest, ...extra]) assert.ok(lowered.files.some((f) => f.content === files[path]), `${path} was not copied unchanged`);
    return pathsOf(lowered, "web").filter((p) => p.startsWith("web/10-"));
  };
  // One file: a name kubectl reads is kept, and any other gains `.yaml`.
  assert.deepEqual(await named("web.yaml", []), ["web/10-web.yaml"]);
  assert.deepEqual(await named("web.yml", []), ["web/10-web.yml"]);
  assert.deepEqual(await named("web.json", []), ["web/10-web.json"]);
  assert.deepEqual(await named("deploy/rendered", []), ["web/10-rendered.yaml"]);
  assert.deepEqual(await named("web.yaml.out", []), ["web/10-web.yaml.out.yaml"]);
  // kubectl compares the ending exactly, so another case is another ending.
  assert.deepEqual(await named("web.YAML", []), ["web/10-web.YAML.yaml"]);
  assert.deepEqual(await named("web.yamlx", []), ["web/10-web.yamlx.yaml"]);
  // A name that is only an ending still ends with it once it is prefixed.
  assert.deepEqual(await named(".yaml", []), ["web/10-.yaml"]);
  // Several files: each one by itself.
  assert.deepEqual(await named("out/web", ["out/config", "web-config.yaml", "more.txt"]), [
    "web/10-1-config.yaml", "web/10-2-web-config.yaml", "web/10-3-more.txt.yaml", "web/10-4-web.yaml",
  ]);
});

// ── the other readers of a manifest ───────────────────────────────────────

test("--locked reads the images of every file, and names the file a container is in", async () => {
  const job = { apiVersion: "batch/v1", kind: "Job", metadata: { name: "migrate" }, spec: { template: { spec: { restartPolicy: "Never", automountServiceAccountToken: false, containers: [{ name: "migrate", image: "example.com/migrate:1", securityContext: held() }] } } } };
  const lowered = await lower(toml({ web: { extra: ["web-config.yaml", "web-migrate.yaml"] } }), { ...FILES, "web-migrate.yaml": yamlOf(job) });
  assert.deepEqual(lowered.images.map((m) => [m.bundle, m.path, m.images.map((i) => i.image)]), [
    ["api", "api.yaml", ["example.com/api:1"]],
    ["web", "web-config.yaml", []],
    ["web", "web-migrate.yaml", ["example.com/migrate:1"]],
    ["web", "web.yaml", ["example.com/web:1"]],
  ]);
  const problems = lockedManifestProblems({ manifests: lowered.images, decided: new Map() });
  assert.deepEqual(problems.map((p) => p.split(":")[0]), ["api.yaml", "web-migrate.yaml", "web.yaml"]);
  assert.match(problems[1], /^web-migrate\.yaml: Job "migrate" container "migrate" runs example\.com\/migrate:1, which is not pinned by digest\./);
});

test("the node port a microvm bundle dials is read from whichever file holds the Service", async () => {
  const nodePort = service("api", { spec: { type: "NodePort" } });
  nodePort.spec.ports[0].nodePort = 30080;
  const files = { ...FILES, "api.yaml": yamlOf(deployment("api")), "api-service.yaml": yamlOf(nodePort) };
  const read = async (clusterToml) => {
    const cluster = await parseTomlToCluster(clusterToml);
    return nodePortReader({ cluster, env: "local", readManifest: (path) => files[path] });
  };
  assert.equal((await read(toml({ api: { extra: ["api-service.yaml"] } })))("api", "http"), 30080);
  // A row that names no manifest has no Service to read, and says so.
  const unnamed = await read(toml({ api: { manifest: null } }));
  assert.throws(
    () => unnamed("api", "http"),
    /^Error: bundle "api" is placed "kubernetes" for env "local" and names no manifest, so the node port a microvm bundle dials it on cannot be read\. Add `manifest = "api\.yaml"` to that placement row$/,
  );
});

test("a knative placement's extra files are read and copied the same way", async () => {
  const ksvc = (name, env = []) => ({
    apiVersion: "serving.knative.dev/v1",
    kind: "Service",
    metadata: { name, namespace: "platform", labels: { "networking.knative.dev/visibility": "cluster-local" } },
    spec: { template: { spec: { automountServiceAccountToken: false, containers: [{ name: "app", image: `example.com/${name}:1`, securityContext: held(), ...(env.length ? { env } : {}), ports: [{ containerPort: 8080 }] }] } } },
  });
  const clusterToml = HEAD + bundle("api", { kind: "knative", port: 80 }) + bundle("web", { kind: "knative", extra: ["web-config.yaml", "platform.yaml"] }) + CONNECTION;
  const files = {
    "api.yaml": yamlOf(ksvc("api")),
    "web.yaml": yamlOf(ksvc("web", [fromConfigMap("API_URL", "web-config", "api-url")])),
    "web-config.yaml": yamlOf(configMap("web-config", { "api-url": "http://api.platform.svc" }, "platform")),
    "platform.yaml": yamlOf(namespaceOf("platform")),
  };
  const lowered = await lower(clusterToml, files);
  assert.deepEqual(lowered.references.map((r) => [r.bundle, r.where, r.to, r.connections]), [["web", 'env API_URL (ConfigMap "web-config" key "api-url")', "api", ["api"]]]);
  assert.deepEqual(lowered.unread, []);
  // `web` lists the file that declares the namespace its Service states, so
  // none is written for it. `api` lists none, and gets one.
  assert.deepEqual(lowered.files.map((f) => f.path), [
    "api/00-namespace.yaml", "api/10-api.yaml", "api/20-networkpolicy.yaml",
    "web/10-1-platform.yaml", "web/10-2-web-config.yaml", "web/10-3-web.yaml", "web/20-networkpolicy.yaml",
  ]);
  assert.equal(contentOf(lowered, "web/10-2-web-config.yaml"), files["web-config.yaml"]);
  // The refusal about the bundle's one Knative Service names every file read for it.
  await refuses(
    lower(clusterToml, { ...files, "web.yaml": yamlOf(configMap("not-a-service", {}, "platform")) }),
    /^bundle "web" manifest platform\.yaml, web-config\.yaml, web\.yaml: bundle "web" is placed "knative" and must declare exactly one Knative Service \(serving\.knative\.dev; found 0\)$/,
  );
});

// ── the declaration ───────────────────────────────────────────────────────

test("placementManifests is the extra files in the order written, then the manifest", async () => {
  const cluster = await parseTomlToCluster(toml({ web: { extra: ["b.yaml", "a.yaml"] }, api: { manifest: null } }));
  const [api, web] = cluster.bundles.map(checkableBundle);
  assert.deepEqual(placementManifests(web, "local"), ["b.yaml", "a.yaml", "web.yaml"]);
  assert.deepEqual(manifestFiles(web, "local", "cloister cluster k8s"), ["b.yaml", "a.yaml", "web.yaml"]);
  assert.deepEqual(placementManifests(web, "prod"), [], "an env with no row names no file");
  assert.deepEqual(placementManifests(api, "local"), []);
  assert.throws(() => manifestFiles(api, "local", "cloister cluster k8s"), /bundle "api" is placed "kubernetes" for env "local" and names no manifest\. `cloister cluster k8s` works from a manifest/);
});

const MICROVM = `entryPoint = "/bin/web"\nexecutionMode = "microvm"\n`;
const refusals = [
  ["on a microvm placement",
    HEAD + bundle("web", { kind: "microvm", manifest: null, extra: ["web-config.yaml"] }).replace('image = "example.com/web:1"\n', () => `image = "example.com/web:1"\n${MICROVM}`),
    /^bundle "web" placement env "local": kind "microvm" takes no extraManifests\. It lists files that `cluster k8s` reads beside the manifest, and is for the kinds it reads one of: kubernetes, knative$/],
  ["on a compose placement",
    HEAD + bundle("web", { env: "compose", kind: "compose", manifest: null, extra: ["web-config.yaml"] }),
    /^bundle "web" placement env "compose": kind "compose" takes no extraManifests\. /],
  ["on a Cloud Run placement, whose files Terraform reads",
    HEAD + bundle("web", { kind: "cloudRun", manifest: "web.tf", extra: ["web-config.tf"] }),
    /^bundle "web" placement env "local": kind "cloudRun" takes no extraManifests\. /],
  ["with no manifest",
    toml({ web: { manifest: null, extra: ["web-config.yaml"] } }),
    /^bundle "web" placement env "local": extraManifests lists files that are part of the placement's manifest, and the row names no `manifest`\. Name one of them as `manifest`: it is the file `cluster lower` writes when it does not exist$/],
  ["an absolute path",
    toml({ web: { extra: ["/etc/web-config.yaml"] } }),
    /^bundle "web" placement env "local": extraManifests entry "\/etc\/web-config\.yaml" is absolute; it must be relative to the cluster directory$/],
  ["a path that leaves the cluster directory",
    toml({ web: { extra: ["../web-config.yaml"] } }),
    /^bundle "web" placement env "local": extraManifests entry "\.\.\/web-config\.yaml" has a "\.\." segment; it must be relative to the cluster directory$/],
  ["a second spelling of a path",
    toml({ web: { extra: ["./web-config.yaml"] } }),
    /^bundle "web" placement env "local": extraManifests entry "\.\/web-config\.yaml" has a "\." segment; it must be relative to the cluster directory$/],
  ["an empty entry",
    toml({ web: { extra: [""] } }),
    /^bundle "web" placement env "local": extraManifests entry "" has a "" segment; it must be relative to the cluster directory$/],
  ["the manifest listed again",
    toml({ web: { extra: ["web-config.yaml", "web.yaml"] } }),
    /^bundle "web" placement env "local": "web\.yaml" is named more than once, in `manifest` and extraManifests together\. A file is part of a placement's manifest once$/],
  ["one file listed twice",
    toml({ web: { extra: ["web-config.yaml", "web-config.yaml"] } }),
    /^bundle "web" placement env "local": "web-config\.yaml" is named more than once, in `manifest` and extraManifests together\./],
];

for (const [label, clusterToml, pattern] of refusals) {
  test(`extraManifests is refused when cluster.toml is parsed: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(clusterToml), (error) => {
      assert.match(error.message, pattern);
      return true;
    });
  });
}

test("extraManifests that is not a list of strings is refused by the schema", async () => {
  const notAList = toml().replace('extraManifests = ["web-config.yaml"]', 'extraManifests = "web-config.yaml"');
  assert.notEqual(notAList, toml());
  // The schema's own words follow each path; the path is what is held here.
  await refuses(parseTomlToCluster(notAList), /^cluster schema validation failed:\n {2}- bundles\.1\.placements\.0\.extraManifests: /);
  await refuses(
    parseTomlToCluster(toml().replace('extraManifests = ["web-config.yaml"]', "extraManifests = [1]")),
    /^cluster schema validation failed:\n {2}- bundles\.1\.placements\.0\.extraManifests\.0: /,
  );
  // And a key that is not this one is not read as it.
  await refuses(
    parseTomlToCluster(toml().replace("extraManifests = ", "extraManifest = ")),
    /^cluster\.toml declares "bundles\[1\]\.placements\[0\]\.extraManifest", which the cluster\.toml schema does not define/,
  );
});

test("extraManifests round-trips through cluster-to-toml, and a row without any does not gain the key", async () => {
  const cluster = await parseTomlToCluster(toml({ web: { extra: ["web-config.yaml", "k8s/web-env.yaml"] } }));
  assert.deepEqual(cluster.bundles.map((b) => b.placements[0].extraManifests), [[], ["web-config.yaml", "k8s/web-env.yaml"]]);
  const canonical = clusterToToml(cluster);
  assert.deepEqual(await parseTomlToCluster(canonical), cluster);
  assert.equal(canonical.match(/extraManifests/g).length, 1, canonical);
  assert.match(canonical, /extraManifests = \[ "web-config\.yaml", "k8s\/web-env\.yaml" \]/);
});

// ── the commands ──────────────────────────────────────────────────────────

/** A cluster directory holding `files`, and what the CLI prints when run in it. */
async function inDir(files, run) {
  const root = mkdtempSync(join(tmpdir(), "cloister-extra-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const out = [];
    const err = [];
    const k8s = (...flags) => clusterMain(["k8s", "--dir", root, "--env", "local", "--out", join(root, "out"), ...flags], { log: (l) => out.push(l), errLog: (l) => err.push(l) });
    return await run({ root, out, err, k8s });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("`cluster k8s --fail-on unknown` refuses the ConfigMap it cannot read, and passes once the row lists its file", async () => {
  await inDir({ ...FILES, "cluster.toml": toml({ web: {} }) }, async ({ root, out, err, k8s }) => {
    assert.equal(await k8s("--fail-on", "unknown"), EXIT_FINDINGS);
    assert.deepEqual(err, [
      'cloister cluster k8s: unknown: "web" container "web" env API_URL comes from key "api-url" of ConfigMap "web-config", which no manifest read here defines in namespace "web"; not read',
      'cloister cluster k8s: unknown: connection "api" from "web" to "api": no env, args or command value names it',
      "cloister cluster k8s: 2 unknown (--fail-on unknown); nothing was written",
    ]);
    assert.ok(!existsSync(join(root, "out")));

    writeFileSync(join(root, "cluster.toml"), toml());
    err.length = 0;
    assert.equal(await k8s("--fail-on", "unknown"), 0);
    assert.deepEqual(err, []);
    assert.deepEqual(out.map((l) => l.replace(root, "<dir>")), [
      "cloister cluster k8s: wrote <dir>/out/api/00-namespace.yaml",
      "cloister cluster k8s: wrote <dir>/out/api/10-api.yaml",
      "cloister cluster k8s: wrote <dir>/out/api/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <dir>/out/api/20-resourcequota.yaml",
      "cloister cluster k8s: wrote <dir>/out/web/00-namespace.yaml",
      "cloister cluster k8s: wrote <dir>/out/web/10-1-web-config.yaml",
      "cloister cluster k8s: wrote <dir>/out/web/10-2-web.yaml",
      "cloister cluster k8s: wrote <dir>/out/web/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <dir>/out/web/20-resourcequota.yaml",
      "cloister cluster k8s: wrote <dir>/out/apply.sh",
      "cloister cluster k8s: wrote <dir>/out/leftovers.sh",
      "cloister cluster k8s: wrote <dir>/out/kind.conf",
      "  kubectl apply -n api -f <dir>/out/api",
      "  kubectl apply -n web -f <dir>/out/web",
      "  all of them, in that order: sh <dir>/out/apply.sh [arguments for each kubectl apply]",
      "  the bundles left on the cluster that have no directory here: sh <dir>/out/leftovers.sh [arguments for kubectl get]",
      "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
      "    kind create cluster --name cloister --config <dir>/out/kind.conf",
      "    sh <dir>/out/apply.sh --context kind-cloister",
      'cloister cluster k8s: evidenced: "web" container "web" env API_URL (ConfigMap "web-config" key "api-url") names api.api.svc.cluster.local:8080: connection "api"',
    ]);
    assert.deepEqual(readdirSync(join(root, "out/web")).sort(), ["00-namespace.yaml", "10-1-web-config.yaml", "10-2-web.yaml", "20-networkpolicy.yaml", "20-resourcequota.yaml"]);
    assert.equal(readFileSync(join(root, "out/web/10-1-web-config.yaml"), "utf8"), WEB_CONFIG);
  });
});

test("adding a file to a row changes the copies' names, and the files of the run before are refused, not left to be applied", async () => {
  await inDir({ ...FILES, "cluster.toml": toml({ web: {} }) }, async ({ root, err, k8s }) => {
    assert.equal(await k8s(), 0);
    assert.ok(existsSync(join(root, "out/web/10-web.yaml")));
    writeFileSync(join(root, "cluster.toml"), toml());
    assert.equal(await k8s(), 2);
    assert.match(err.at(-1), /out holds files this run would not write \(web\/10-web\.yaml\); kubectl would apply them too\. Remove them or choose an empty --out\.$/);
  });
});

test("`cluster lower` writes `manifest` and never an extra file, which `cluster k8s` then asks for by name", async () => {
  const web = bundle("web", { extra: ["web-env.yaml"] }).replace(
    "\n[[bundles.placements]]",
    '\n[[bundles.external.env]]\nname = "API_URL"\nconnection = "api"\nsecret = "web-env"\nsecretKey = "api-url"\n\n[[bundles.placements]]',
  );
  await inDir({ "cluster.toml": HEAD + bundle("api", { port: 8080 }) + web + CONNECTION }, async ({ root, out, err, k8s }) => {
    assert.deepEqual(await lowerDir({ root, env: "local" }), { written: ["api.yaml", "web.yaml"], kept: [], undescribed: [], kinds: ["kubernetes"] });
    assert.deepEqual(readdirSync(root).sort(), ["api.yaml", "cluster.toml", "web.yaml"]);
    // What lowering wrote reads the Secret the env row names.
    const lowered = objectIn(objectsIn(readFileSync(join(root, "web.yaml"), "utf8")), "Deployment", "web");
    const apiUrl = named(named(lowered.spec.template.spec.containers, "web", "containers").env, "API_URL", "env rows");
    assert.deepEqual(apiUrl.valueFrom, { secretKeyRef: { name: "web-env", key: "api-url" } });

    assert.equal(await k8s(), 1);
    assert.match(err.at(-1), /^cloister cluster k8s: bundle "web" manifest web-env\.yaml cannot be read: ENOENT: no such file or directory, open '.*web-env\.yaml'$/);

    // The operator's file, beside the lowered one: the edge is now observed,
    // where a Secret outside every file read leaves it only declared.
    writeFileSync(join(root, "web-env.yaml"), yamlOf(secret("web-env", { "api-url": API_URL })));
    err.length = 0;
    assert.equal(await k8s("--fail-on", "unknown"), 0);
    assert.deepEqual(err, []);
    // Past the files it wrote and the indented lines on how to apply them.
    assert.deepEqual(out.filter((l) => !l.startsWith("cloister cluster k8s: wrote ") && !l.startsWith("  ")), [
      'cloister cluster k8s: evidenced: "web" container "web" env API_URL (Secret "web-env" key "api-url") names api.api.svc.cluster.local:8080: connection "api"',
    ]);
    // Lowering again leaves both files alone.
    assert.deepEqual(await lowerDir({ root, env: "local" }), { written: [], kept: ["api.yaml", "web.yaml"], undescribed: [], kinds: ["kubernetes"] });
  });
});

test("emitK8sDir returns each copied file, for a caller that applies them", async () => {
  await inDir({ ...FILES, "cluster.toml": toml() }, async ({ root }) => {
    const written = await emitK8sDir({ root, env: "local", out: join(root, "out") });
    assert.deepEqual(written.files.filter((f) => f.startsWith("web/")), ["web/00-namespace.yaml", "web/10-1-web-config.yaml", "web/10-2-web.yaml", "web/20-networkpolicy.yaml", "web/20-resourcequota.yaml"]);
  });
});
