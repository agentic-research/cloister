// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a manifest starts its bundle with is what cluster.toml declares, in every
// environment (ADR-0074 §4). `cluster lower` never overwrites a manifest, so
// `cluster k8s` holds one that exists to the declaration as it is now. What
// differs is refused by its field, what no manifest shows is said, and what a
// manifest adds is its operator's. An address of a connection is held to it,
// wherever the bundle's text names one (ADR-0078 §5).
//
// Run with:
//   node --test cli/test/cluster/manifest-starts.test.mjs

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify as stringifyToml } from "smol-toml";
import { stringify } from "yaml";

import { ExternalBundleSchema } from "../../../src/generated/cluster.zod.ts";
import { main } from "../../commands/cluster.mjs";
import { CLUSTER, ENV, HTTP, bundle, declared, held, lowered, parsed, to, toService } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, named, objectIn } from "../fixtures/parsed.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
const KINDS = ["kubernetes", "knative"];

/** One of each thing that a bundle is started with. */
const START = Object.freeze({
  image: `example.com/app@${A}`,
  entryPoint: "/bin/start-app",
  args: ["serve", "--verbosely"],
  env: [
    { name: "LEVEL", value: "debugging" },
    { name: "PASSWORD", secret: "app-db", secretKey: "password" },
    { name: "SHOP_URL", connection: "shop", path: "/v1" },
  ],
  limits: { cpu: "250m", memory: "64Mi" },
});
/** What is said names none of these: an argument or a variable may hold what is not to be printed. */
const UNSAID = ["start-app", "verbosely", "debugging", "not-a-secret", "elsewhere"];

const RULE = "a workload is started with what its bundle declares, in every environment (ADR-0074 §4). These are not:";
const WRITE = "Write each in its manifest as cluster.toml has it, or correct cluster.toml, which says it for every environment. " +
  "A manifest that `cloister cluster lower` wrote is written anew once it is removed.";
/** What precedes the names that cluster.toml has for what differs by environment. */
const BY_NAME = "What differs by environment has a name in cluster.toml: a secret, in a row of its bundle's placement (ADR-0074 §4), and an " +
  "address, by its connection (ADR-0078 §5). For these that is:";
/** What a note says to write where a manifest does not show that it has what cluster.toml has. */
const AS_DECLARED = "write it in the manifest as cluster.toml has it, or in cluster.toml, which says it for every environment (ADR-0074 §4)";

/** Bundle "app", which dials "shop", beside "audit". */
function declaration(kind, external = {}) {
  const app = bundle("app", kind, { ...structuredClone(START), ...external });
  return { app, external: app.external, placement: app.placements[0], bundles: [app, bundle("shop"), bundle("audit")], connections: [to("app", "shop")] };
}

/**
 * What `cluster k8s` says of what "app" is started with, where `cluster lower`
 * wrote its manifest for one declaration, `later` changed that declaration, and
 * `edit` changed the manifest, which then runs `workload`.
 *
 * @returns {Promise<{differs: string[], write: string[], notes: Array<[kind: string, text: string, more: string]>}>}
 *   each difference that is refused, what else it says to write, and each note, less the workload's name
 */
async function said({ kind = "kubernetes", external, first, edit, later, files = {}, workload = kind === "knative" ? 'Service "app"' : 'Deployment "app"' } = {}) {
  const before = declaration(kind, external);
  first?.(before);
  const { manifests } = await declared(before.bundles, before.connections);
  const now = structuredClone(before);
  // The clone's bundle is the one in its list, as the first's is.
  later?.(Object.assign(now, { app: now.bundles[0], external: now.bundles[0].external, placement: now.bundles[0].placements[0] }));
  const cluster = await parsed(now.bundles, now.connections);
  if (edit) manifests.app = editYaml(manifests.app, edit);
  Object.assign(manifests, files);
  const less = (text, where) => {
    for (const value of UNSAID) assert.ok(!text.includes(value), `${JSON.stringify(value)} is printed: ${text}`);
    assert.ok(text.startsWith(where), text);
    return text.slice(where.length);
  };
  try {
    const { startNotes } = lowered({ cluster, manifests });
    return { differs: [], write: [], notes: startNotes.map(({ kind: says, text, more }) => {
      const told = less(text, '"app": ');
      return [says, told.startsWith(workload) ? told.slice(workload.length) : told, less(more, "")];
    }) };
  } catch (error) {
    const [rule, ...lines] = error.message.split("\n");
    if (rule !== RULE) throw error;
    const at = lines.indexOf(WRITE);
    assert.notEqual(at, -1, error.message);
    return { differs: lines.slice(0, at).map((line) => less(line, `  bundle "app" manifest app.yaml: ${workload}`)), write: lines.slice(at + 1), notes: [] };
  }
}
const NOTHING = { differs: [], write: [], notes: [] };
const IT = ' container "app"';
/** A case is refused for what `expected` lists and nothing else. Returns what it says to write beside that. */
async function refused(what, expected, options) {
  const { differs, write, notes } = await said(options);
  assert.deepEqual([differs, notes], [[expected].flat(), []], what);
  return write;
}
/** A case is refused for nothing, and one thing is said of it. */
async function noted(what, expected, options) {
  const { differs, notes } = await said(options);
  assert.deepEqual([differs, notes], [[], [expected]], what);
}

const podIn = (docs) => docs.find((o) => Array.isArray(o.spec?.template?.spec?.containers)).spec.template.spec;
const appIn = (docs) => named(podIn(docs).containers, "app", "containers");
/** A container that is not the bundle's. */
const beside = (name, fields = {}) => ({ name, image: "example.com/beside:1", securityContext: held(), ...fields });
const stating = (fields) => (docs) => { Object.assign(appIn(docs), fields); };
const limited = (limits) => stating({ resources: { limits } });
/** The manifest that gives variable `name` its value as `source` says. */
const giving = (name, source) => (docs) => {
  const row = named(appIn(docs).env, name, "env rows");
  for (const key of ["value", "valueFrom"]) delete row[key];
  Object.assign(row, source);
};
const fromSecret = (name, key) => ({ valueFrom: { secretKeyRef: { name, key } } });
const fromConfigMap = (name, key) => ({ valueFrom: { configMapKeyRef: { name, key } } });
const FROM_THE_POD = { valueFrom: { fieldRef: { fieldPath: "metadata.name" } } };

test("a manifest that starts its bundle as cluster.toml declares passes, and nothing is said of it", async () => {
  for (const kind of KINDS) assert.deepEqual(await said({ kind }), NOTHING, kind);
});

// ── The declaration, after its manifest was written ───────────────────────

/** The fields of a table the schema declares. */
function fieldsOf(schema) {
  let { def } = schema._zod;
  while (def.type === "lazy") ({ def } = def.getter()._zod);
  return Object.keys(def.shape);
}
const DIFFERS = `${IT}: its command and arguments differ`;
const notGiven = (declares) => (kind) =>
  new RegExp(`^bundle "app" declares ${declares}, and its "${kind}" placement for env "${ENV}" does not give it one: `);
/**
 * Each field of a bundle, declared anew once its manifest was written, and what
 * is said then: `refused` or `noted` as what its manifest starts it with, or
 * refused `elsewhere`, by the parser or by another rule of `cluster k8s`.
 * One that is none of these is not a manifest's to state, as its row says.
 */
const DECLARED_LATER = {
  image: { value: `example.com/app@${B}`, refused: `${IT} image: it runs example.com/app@${A}, and the bundle example.com/app@${B} (ADR-0083 §1)` },
  entryPoint: { value: "/bin/start-elsewhere", refused: DIFFERS },
  args: { value: [...START.args, "--elsewhere"], refused: DIFFERS },
  env: { value: [...START.env, { name: "REGION", value: "elsewhere" }], refused: `${IT} env REGION: the bundle sets it, and the workload does not` },
  limits: { value: { cpu: "1", memory: "64Mi" }, refused: `${IT}: the bundle's cpu limit is "1" (1000 millicores), and the workload's is "250m" (250 millicores)` },
  // Knative runs no job, and what a job exposes nobody can depend on: the parser says both.
  runs: { value: "job", kinds: ["kubernetes"], first: ({ app }) => { app.ports = []; }, refused: ": the bundle runs as a job, to completion, and the workload as a service, until stopped" },
  needsRoot: {
    value: true,
    noted: /^its program needs root \(needsRoot, ADR-0078 §11\), and \w+ "app" container "app" does not say that it starts as user 0 \(runAsUser\), and drops CHOWN, .*, SETUID \(capabilities\)$/,
  },
  // The policies say where a bundle calls, and are written anew each time.
  outside: { value: "any" },
  // Which kind of host runs it where a placement does not say, and why.
  executionMode: { value: "microvm" },
  executionModeRationale: { value: "it is not a guest yet" },
  // No placement on a Kubernetes cluster gives a bundle this.
  workspace: { value: "read", elsewhere: notGiven('workspace = "read"') },
  // Nor this on Knative. On Kubernetes a claim does, which the manifest has (manifest-state.test.mjs).
  state: { value: "kept", elsewhere: (kind) => (kind === "kubernetes" ? /^a bundle is given its state at \/data, .*\n  bundle "app" manifest app\.yaml: Deployment "app" container "app" has nothing at \/data, / : notGiven('state = "kept"')(kind)) },
  // Retired: nothing declares one.
  ipcSocket: { value: "/run/app.sock", elsewhere: () => /^cluster\.toml sets ipcSocket, which is retired: / },
  httpPort: { value: 8080, elsewhere: () => /^cluster\.toml sets httpPort, which is retired: / },
};

test("each field that a bundle declares once its manifest was written is refused by its name, or is not the manifest's to state", async () => {
  assert.deepEqual(Object.keys(DECLARED_LATER).sort(), fieldsOf(ExternalBundleSchema).sort());
  for (const [field, { value, kinds = KINDS, first, ...says }] of Object.entries(DECLARED_LATER)) {
    for (const kind of kinds) {
      const what = `${kind} ${field}`;
      const later = ({ external }) => { external[field] = value; };
      if (says.elsewhere) {
        await assert.rejects(said({ kind, first, later }), ({ message }) => { assert.match(message.replace(/^toml-to-cluster: /, ""), says.elsewhere(kind), what); return true; });
        continue;
      }
      const { differs, notes } = await said({ kind, first, later });
      assert.deepEqual(differs, says.refused ? [says.refused] : [], what);
      assert.equal(notes.length, says.noted ? 1 : 0, what);
      for (const [level, text] of notes) { assert.equal(level, "evidenced"); assert.match(text, says.noted, what); }
    }
  }
});

test("each part of a start that cluster.toml gains, loses or changes is told at once, with what to write", async () => {
  const { differs, write } = await said({
    later: ({ external, connections }) => {
      external.args = ["serve"];
      external.limits = { memory: "128Mi" };
      external.env = [{ name: "LEVEL", value: "elsewhere" }, { name: "SHOP_URL", connection: "shop" }, { name: "AUDIT_URL", connection: "audit" }];
      connections.push(to("app", "audit"));
    },
  });
  assert.deepEqual(differs, [
    DIFFERS,
    `${IT} env LEVEL: its text differs`,
    `${IT} env SHOP_URL: the path after the address differs`,
    `${IT} env AUDIT_URL: the bundle sets it, and the workload does not`,
    `${IT}: the bundle's memory limit is "128Mi" (134217728 bytes), and the workload's is "64Mi" (67108864 bytes)`,
  ]);
  assert.deepEqual(write, []);
});

// ── The manifest, beside one declaration ──────────────────────────────────

const LEVELS = (data) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "levels", namespace: "app" }, data });
/** `cluster.toml` lists one more file of the bundle's, which holds `object`. */
const listing = (object) => ({ first: ({ placement }) => { placement.extraManifests = ["more.yaml"]; }, files: { more: stringify(object) } });

test("a start is held by what it does, whichever way its manifest writes it", async () => {
  const WITH_WORD = (value) => (docs) => { appIn(docs).env.unshift({ name: "WORD", value }); };
  for (const [what, options] of Object.entries({
    "an argument that stands in the command": { edit: stating({ command: [START.entryPoint, "serve"], args: ["--verbosely"] }) },
    "an argument that kubelet fills in": { edit: (docs) => { WITH_WORD("serve")(docs); stating({ args: ["$(WORD)", "--verbosely"] })(docs); } },
    "a variable that kubelet fills in": { edit: (docs) => { WITH_WORD("debug")(docs); giving("LEVEL", { value: "$(WORD)ging" })(docs); } },
    "a variable from a ConfigMap that is listed": { edit: giving("LEVEL", fromConfigMap("levels", "app")), ...listing(LEVELS({ app: "debugging" })) },
    "every variable of a ConfigMap that is listed": {
      edit: (docs) => { const app = appIn(docs); app.env = app.env.filter(({ name }) => name !== "LEVEL"); app.envFrom = [{ configMapRef: { name: "levels" } }]; },
      ...listing(LEVELS({ LEVEL: "debugging" })),
    },
    "another name of the same Service": { edit: giving("SHOP_URL", { value: "http://shop.shop:8080/v1" }) },
    "limits of the same number": { edit: limited({ cpu: "0.25", memory: "65536Ki" }) },
    "a limit given as a number": { edit: limited({ cpu: 0.25, memory: 67108864 }) },
    "the same digest from another registry": { edit: stating({ image: `mirror.example.com/apps/app:latest@${A}` }) },
  })) for (const kind of KINDS) assert.deepEqual(await said({ kind, ...options }), NOTHING, `${kind}: ${what}`);
});

test("what a manifest adds is its operator's: a variable, a limit, and another container", async () => {
  for (const [what, options] of Object.entries({
    "a variable": { external: { env: [] }, edit: stating({ env: [{ name: "EXTRA", value: "elsewhere" }] }) },
    limits: { external: { limits: {} }, edit: limited({ cpu: "1", memory: "1Gi" }) },
    "a container that runs first": { edit: (docs) => { podIn(docs).initContainers = [beside("first", { env: [{ name: "LEVEL", value: "elsewhere" }] })]; } },
    "a container beside it, where its placement names its own": {
      first: ({ placement }) => { placement.container = "app"; }, edit: (docs) => { podIn(docs).containers.unshift(beside("proxy", { env: [{ name: "LEVEL", value: "elsewhere" }] })); },
    },
  })) for (const kind of KINDS) assert.deepEqual(await said({ kind, ...options }), NOTHING, `${kind}: ${what}`);
});

test("a command or arguments that cluster.toml does not declare are said, since they take the place of the image's own", async () => {
  const command = ["/bin/start-elsewhere"];
  const args = ["--elsewhere"];
  const OWN = "and the bundle runs the image's entrypoint";
  for (const [what, external, edit, reason] of [
    ["a command", { entryPoint: "" }, { command }, `the workload sets its command, ${OWN}`],
    ["a command and arguments", { entryPoint: "", args: [] }, { command, args }, `the workload sets its command, ${OWN}`],
    ["arguments", { entryPoint: "", args: [] }, { args }, "the workload passes arguments to the image's entrypoint, and the bundle runs it with the image's own"],
  ]) for (const kind of KINDS) {
    await noted(`${kind}: ${what}`, ["unknown", `${IT}: ${reason}, which these inputs do not show`, AS_DECLARED], { kind, external, edit: stating(edit) });
  }
  // A command that is declared by itself may be followed by the image's own arguments, or by none.
  await noted("arguments after a command", ["unknown", `${IT}: the bundle sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it`, AS_DECLARED],
    { external: { args: [] }, edit: stating({ args }) });
});

test("what a manifest states otherwise, or leaves out, is refused by its field", async () => {
  const SAYS_TEXT = `${IT} env PASSWORD: the bundle reads it from a secret, and the workload sets it as text`;
  for (const [what, expected, edit] of [
    ["other arguments", DIFFERS, stating({ args: ["serve", "--elsewhere"] })],
    ["one argument more", DIFFERS, stating({ args: [...START.args, "--elsewhere"] })],
    ["another command", DIFFERS, stating({ command: ["/bin/start-elsewhere"] })],
    ["no arguments", `${IT}: the bundle declares its arguments, and the workload states none`, stating({ args: undefined })],
    ["no command", `${IT}: the bundle declares its command, and the workload states none`, stating({ command: [] })],
    ["neither", `${IT}: the bundle declares its command and arguments, and the workload states none`, stating({ command: undefined, args: null })],
    ["another text", `${IT} env LEVEL: its text differs`, giving("LEVEL", { value: "elsewhere" })],
    ["no text", `${IT} env LEVEL: its text differs`, giving("LEVEL", {})],
    ["a number", `${IT} env LEVEL: the workload gives it a number, and Kubernetes takes text alone: write it in quotes`, giving("LEVEL", { value: 3 })],
    ["a truth value", `${IT} env LEVEL: the workload gives it a value that is not text, and Kubernetes takes text alone: write it in quotes`, giving("LEVEL", { value: true })],
    ["no such variable", `${IT} env LEVEL: the bundle sets it, and the workload does not`, (docs) => { appIn(docs).env.shift(); }],
    ["a secret as text", SAYS_TEXT, giving("PASSWORD", { value: "not-a-secret" })],
    ["a secret from a ConfigMap", SAYS_TEXT, giving("PASSWORD", fromConfigMap("app-db", "password"))],
    ["a secret from the pod", SAYS_TEXT, giving("PASSWORD", FROM_THE_POD)],
    ["no limits", ["cpu", "memory"].map((field) => `${IT}: the bundle's ${field} limit is "${START.limits[field]}", and the workload states none`), stating({ resources: undefined })],
    ["a limit that is null", `${IT}: the bundle's cpu limit is "250m", and the workload states none`, limited({ cpu: null, memory: "64Mi" })],
    ["another digest", `${IT} image: it runs example.com/app@${B}, and the bundle example.com/app@${A} (ADR-0083 §1)`, stating({ image: `example.com/app@${B}` })],
    ["another digest, from another registry", `${IT} image: it runs mirror.example.com/app@${B}, and the bundle example.com/app@${A} (ADR-0083 §1)`, stating({ image: `mirror.example.com/app@${B}` })],
  ]) for (const kind of KINDS) assert.deepEqual(await refused(`${kind}: ${what}`, expected, { kind, edit }), [], what);
});

/** The manifest whose LEVEL comes after each other variable, with `before` right before it. */
const levelLast = (value, ...before) => (docs) => { const { env } = appIn(docs); const level = env.shift(); env.push(...before, level); giving("LEVEL", { value })(docs); };

test("what no manifest shows is said, with what to write", async () => {
  const expands = (name, what) => `kubelet expands $(${name}) in ${what}, and no manifest here shows what ${name} holds`;
  for (const [what, text, more, edit] of [
    ["an argument", `${IT}: ${expands("MODE", "its arguments")}, so what it is started with is not known`, AS_DECLARED, stating({ args: ["$(MODE)", "--verbosely"] })],
    ["a command", `${IT}: ${expands("SHELL", "its command")}, so what it is started with is not known`, AS_DECLARED, stating({ command: ["$(SHELL)"] })],
    ["a variable", `${IT} env LEVEL: ${expands("PASSWORD", "it")}`, AS_DECLARED, levelLast("$(PASSWORD)")],
    ["a variable with one in it that is not shown", `${IT} env LEVEL: ${expands("WORD", "it")}`, AS_DECLARED, levelLast("$(WORD)", { name: "WORD", value: "$(PASSWORD)!" })],
    ["a variable from the pod", `${IT} env LEVEL: it is taken from a field of its pod, or a resource of its container, and no manifest shows what that holds`, AS_DECLARED, giving("LEVEL", FROM_THE_POD)],
    ["a limit that is no quantity", /^ container "app": the workload's memory limit "64MB" is not a quantity in the grammar Kubernetes publishes/, AS_DECLARED, limited({ cpu: "250m", memory: "64MB" })],
    ["an image by a tag", `${IT} image: the workload's image gives no digest, and a reference is not compared across placements: a registry path is per environment`,
      `it runs example.com/app:1, and the bundle example.com/app@${A}. Write the bundle's, by its digest once one is pinned (ADR-0083 §5)`, stating({ image: "example.com/app:1" })],
    ["no image", `${IT} image: these inputs do not show its image`,
      `it runs none, and the bundle example.com/app@${A}. Write the bundle's, by its digest once one is pinned (ADR-0083 §5)`, stating({ image: undefined })],
  ]) for (const kind of KINDS) {
    const { differs, notes } = await said({ kind, edit });
    assert.deepEqual([differs, notes.length], [[], 1], `${kind}: ${what}`);
    const [[level, told, write]] = notes;
    if (text instanceof RegExp) assert.match(told, text, what);
    else assert.equal(told, text, what);
    assert.deepEqual([level, write], ["unknown", more], what);
  }
  for (const kind of KINDS) {
    await noted(`${kind}: an image that cluster.toml does not decide`,
      ["unknown", `${IT} image: cluster.toml writes no image for the bundle, and no input that runs in it has one in cluster.lock.toml`,
        `it runs example.com/app@${A}, and the bundle names none. Write one in cluster.toml, for every environment (image, ADR-0083 §1)`],
      { kind, later: ({ external }) => { external.image = ""; } });
  }
});

// ── Secrets ───────────────────────────────────────────────────────────────

/** The rows that a refusal says to write, read as TOML. */
const rowsIn = ([lead, ...rows]) => {
  assert.equal(lead, BY_NAME);
  const where = `  bundle "app", [[bundles.placements.secrets]] of its placement for env "${ENV}": `;
  return rows.map((row) => {
    assert.ok(row.startsWith(where), row);
    return { ...parse(`row = { ${row.slice(where.length)} }`).row };
  });
};

const unsaid = (what) => `, and no [[bundles.placements.secrets]] row says ${what} in "${ENV}"`;

test("a variable is read from the Secret that cluster.toml gives it, and one it does not is refused with the row to write", async () => {
  for (const [what, name, source, says, row] of [
    ["another Secret", "PASSWORD", fromSecret("prod-db", "password"), `it reads another secret${unsaid("its secret goes by another name")}`, { secret: "prod-db", secretKey: "password" }],
    ["another key", "PASSWORD", fromSecret("app-db", "current"), `it reads another key or version of its secret${unsaid("another is read")}`, { secret: "app-db", secretKey: "current" }],
    ["text that a Secret holds", "LEVEL", fromSecret("levels", "app"), `the bundle sets it as text, the workload reads it from a secret${unsaid("it is read from one")}`, { secret: "levels", secretKey: "app" }],
    ["an address that a Secret holds", "SHOP_URL", fromSecret("urls", "shop"), `the bundle binds it to connection "shop", the workload reads it from a secret${unsaid("it is read from one")}`, { secret: "urls", secretKey: "shop" }],
  ]) for (const kind of KINDS) {
    const edit = giving(name, source);
    const rows = rowsIn(await refused(`${kind}: ${what}`, `${IT} env ${name}: ${says}`, { kind, edit }));
    assert.deepEqual(rows, [{ variable: name, ...row }], what);
    // The row, as it is told, is what the manifest then has to agree with.
    const written = ({ placement }) => { placement.secrets = rows; };
    assert.deepEqual(await said({ kind, edit, first: written }), NOTHING, `${kind}: ${what}, once it is declared`);
    const other = giving(name, fromSecret(row.secret, "elsewhere"));
    assert.deepEqual((await said({ kind, edit: other, first: written })).differs, [`${IT} env ${name}: it reads another key or version of its secret than its placement here names`], what);
  }
});

test("two variables read from Secrets that cluster.toml does not name are told what to write, with a row each", async () => {
  const { differs, write } = await said({ edit: (docs) => { giving("LEVEL", fromSecret("levels", "app"))(docs); giving("PASSWORD", fromSecret("prod-db", "password"))(docs); } });
  assert.equal(differs.length, 2);
  assert.deepEqual(rowsIn(write), [
    { variable: "LEVEL", secret: "levels", secretKey: "app" },
    { variable: "PASSWORD", secret: "prod-db", secretKey: "password" },
  ]);
});

test("a variable that a Secret read as a whole gives is read from that Secret, under its own name", async () => {
  const whole = (docs) => { const app = appIn(docs); app.env = app.env.filter(({ name }) => name === "SHOP_URL"); app.envFrom = [{ secretRef: { name: "start" } }]; };
  const { first, files } = listing({ apiVersion: "v1", kind: "Secret", metadata: { name: "start", namespace: "app" }, stringData: { LEVEL: "debugging", PASSWORD: "not-a-secret" } });
  for (const kind of KINDS) {
    const rows = rowsIn(await refused(kind, [
      `${IT} env LEVEL: the bundle sets it as text, the workload reads it from a secret${unsaid("it is read from one")}`,
      `${IT} env PASSWORD: it reads another secret${unsaid("its secret goes by another name")}`,
    ], { kind, first, files, edit: whole }));
    assert.deepEqual(rows, ["LEVEL", "PASSWORD"].map((variable) => ({ variable, secret: "start", secretKey: variable })));
    const written = (was) => { first(was); was.placement.secrets = rows; };
    assert.deepEqual(await said({ kind, first: written, files, edit: whole }), NOTHING, `${kind}: once it is declared`);
  }
});

// ── Connections ───────────────────────────────────────────────────────────

const AT = (name) => `http://${name}.${name}.svc.cluster.local:8080`;
const NO_ADDRESS = (name, connection, at = AT(connection)) => `${IT} env ${name}: the bundle binds it to connection "${connection}", and its text has no address of that, which is ${at}`;

test("a variable bound to a connection holds that connection's address, and what cluster.toml says follows it", async () => {
  const AUDIT = ({ external, connections }) => { external.env.push({ name: "AUDIT_URL", connection: "audit" }); connections.push(to("app", "audit")); };
  const urls = (shop, audit) => (docs) => { giving("SHOP_URL", { value: shop })(docs); giving("AUDIT_URL", { value: audit })(docs); };
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, first: AUDIT, edit: urls(`${AT("shop")}/v1`, AT("audit")) }), NOTHING, kind);
    // Each address is one that a connection of the bundle's reaches, and neither is its variable's.
    await refused(`${kind}: swapped`, [NO_ADDRESS("SHOP_URL", "shop"), NO_ADDRESS("AUDIT_URL", "audit")], { kind, first: AUDIT, edit: urls(`${AT("audit")}/v1`, AT("shop")) });
    await refused(`${kind}: outside the cluster`, NO_ADDRESS("SHOP_URL", "shop"), { kind, edit: giving("SHOP_URL", { value: "https://shop.example.com/v1" }) });
    for (const path of ["", "/", "/v2", "/v1/", "/v1?elsewhere"]) {
      await refused(`${kind}: ${path}`, `${IT} env SHOP_URL: the path after the address differs`, { kind, edit: giving("SHOP_URL", { value: `${AT("shop")}${path}` }) });
    }
  }
  // A Service that cloister does not place is held the same.
  const THEIRS = ({ external, connections }) => { external.env[2].connection = "ledger"; connections.push(toService("app", "ledger", "billing")); };
  assert.deepEqual(await said({ first: THEIRS }), NOTHING);
  await refused("a placed bundle in its place", NO_ADDRESS("SHOP_URL", "ledger", "http://ledger.billing.svc.cluster.local:8080"), { first: THEIRS, edit: giving("SHOP_URL", { value: `${AT("shop")}/v1` }) });
});

test("the address that is said is the one of its target's Services that presents the port", async () => {
  // The first Service of the target's file presents another port of the same pods.
  const shop = editYaml((await declared([bundle("shop")])).manifests.shop, (docs) => {
    const { spec, ...service } = structuredClone(objectIn(docs, "Service", "shop"));
    docs.unshift({ ...service, metadata: { ...service.metadata, name: "shop-admin" }, spec: { ...spec, ports: [{ name: "admin", port: 9090 }] } });
  });
  for (const kind of KINDS) {
    await refused(kind, NO_ADDRESS("SHOP_URL", "shop"), { kind, files: { shop }, edit: giving("SHOP_URL", { value: "https://shop.example.com/v1" }) });
  }
});

test("an address in a Secret that cluster.toml names and a listed file holds is held as text is", async () => {
  const secret = (url) => ({ apiVersion: "v1", kind: "Secret", metadata: { name: "urls", namespace: "app" }, stringData: { shop: url } });
  const inSecret = (url) => {
    const { first, files } = listing(secret(url));
    return { files, first: (was) => { first(was); was.placement.secrets = [{ variable: "SHOP_URL", secret: "urls", secretKey: "shop" }]; } };
  };
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, ...inSecret(`${AT("shop")}/v1`) }), NOTHING, kind);
    await refused(`${kind}: a host outside`, NO_ADDRESS("SHOP_URL", "shop"), { kind, ...inSecret("https://shop.example.com/v1") });
    await refused(`${kind}: another path`, `${IT} env SHOP_URL: the path after the address differs`, { kind, ...inSecret(`${AT("shop")}/v2`) });
    // A URL with a password in it is where a Secret is for: its address and path are held, and nothing is said of the rest.
    assert.deepEqual(await said({ kind, ...inSecret("http://me:not-a-secret@shop.shop.svc:8080/v1") }), NOTHING, kind);
  }
});

test("where a connection's address is not one URL, what follows it is said not to be compared", async () => {
  const write = (path) => `write it as one URL, the address and then ${path}, or read it from a Secret that its placement names ([[bundles.placements.secrets]])`;
  const NOT_ONE = "its text is not one URL, so what follows the address in it is not compared";
  const bare = ({ external }) => { delete external.env[2].path; };
  for (const [what, value, text, first, more] of [
    ["a host and port", "shop.shop.svc:8080", NOT_ONE, undefined, '"/v1"'],
    ["two addresses", `${AT("shop")},${AT("shop")}/v1`, NOT_ONE, bare, "nothing"],
    ["a password that kubelet fills in", "http://me:$(PASSWORD)@shop.shop.svc:8080/v1", "kubelet expands $(PASSWORD) in it, and no manifest here shows what PASSWORD holds", undefined, '"/v1"'],
  ]) for (const kind of KINDS) await noted(`${kind}: ${what}`, ["unknown", `${IT} env SHOP_URL: ${text}`, write(more)], { kind, first, edit: giving("SHOP_URL", { value }) });
  // An address of its own that is not shown may be anywhere.
  await noted("an address that is not shown", ["unknown", `${IT} env SHOP_URL: kubelet expands $(PASSWORD) in it, and no manifest here shows what PASSWORD holds`, AS_DECLARED],
    { edit: giving("SHOP_URL", { value: "$(PASSWORD)/v1" }) });
});

// ── An address inside a text (ADR-0078 §5) ────────────────────────────────

const token = (form, name) => `\${CLOISTER_CONNECTION_${form}_${name}}`;
/** One change of a declaration after another. */
const both = (...changes) => (was) => { for (const change of changes) change(was); };
/** "app" also dials "db", whose protocol has no URL form. */
const DIALS_DB = ({ bundles, connections }) => {
  bundles.push({ ...bundle("db"), ports: [{ ...HTTP, name: "sql", port: 3306, appProtocol: "art.mysql" }] });
  connections.push({ ...to("app", "db", "db", "sql"), appProtocol: "art.mysql" });
};
/** "app" is declared to be started with one more argument, and with a text in LEVEL. */
const startedWith = (arg, value) => ({ external }) => { external.args = ["serve", arg]; external.env[0].value = value; };
/** Its manifest gives it these. */
const givenBy = (arg, value) => (docs) => { stating({ args: ["serve", arg] })(docs); giving("LEVEL", { value })(docs); };
/** What a refusal says cluster.toml has in place of an address of connection `name`. */
const instead = (form, name) => [BY_NAME, `  bundle "app", connection "${name}": ${token(form, name)}`];
const DB = "db.db.svc.cluster.local";
const SHOP = "shop.shop.svc.cluster.local";

test("an address inside a text is held to the connection that the bundle's text names there, whichever way the manifest writes it", async () => {
  for (const [form, name, word, at, taken, others] of [
    ["HOST", "db", "host", DB, [DB, `${DB}.`, "db.db.svc", "DB.db.svc"], [[SHOP, "shop"], ["db.example.com"], ["db"]]],
    ["PORT", "db", "port", "3306", ["3306"], [["3307"], ["8080"]]],
    ["ADDR", "db", "address", `${DB}:3306`, [`${DB}:3306`, `${DB}.:3306`, "db.db:3306"], [[`${SHOP}:8080`, "shop"], ["db.example.com:3306"]]],
    ["URL", "shop", "address", `http://${SHOP}:8080`, [`http://${SHOP}:8080`, `http://${SHOP}.:8080`, "http://shop.shop:8080"], [["https://shop.example.com"]]],
  ]) for (const kind of KINDS) {
    const texts = (given) => [`--at=${given};`, `app@tcp(${given})/orders`];
    const first = both(DIALS_DB, startedWith(...texts(token(form, name))));
    assert.deepEqual(await said({ kind, first }), NOTHING, `${kind} ${form}: as it was lowered`);
    for (const given of taken) assert.deepEqual(await said({ kind, first, edit: givenBy(...texts(given)) }), NOTHING, `${kind} ${form}: ${given}`);
    const OFF = `it is given another ${word} for connection "${name}" than the one dialled in "${ENV}", ${at}`;
    for (const [given, other] of others) {
      const write = await refused(`${kind} ${form}: ${given}`, [`${IT}: ${OFF}`, `${IT} env LEVEL: ${OFF}`], { kind, first, edit: givenBy(...texts(given)) });
      assert.deepEqual(write, other === undefined ? [] : instead(form, other), `${kind} ${form}: ${given}`);
    }
  }
});

test("two addresses in one text that stand in each other's place are told apart", async () => {
  const first = both(DIALS_DB, startedWith(`${token("HOST", "shop")},${token("HOST", "db")}`, token("ADDR", "db")));
  assert.deepEqual(await said({ first, edit: givenBy("shop.shop.svc,db.db.svc", "db.db.svc:3306") }), NOTHING);
  await refused("swapped", `${IT}: it is given another host for connection "shop" than the one dialled in "${ENV}", ${SHOP}`, { first, edit: givenBy("db.db.svc,shop.shop.svc", "db.db.svc:3306") });
});

test("two addresses with nothing between them are each held, and are taken as `cluster lower` writes them", async () => {
  const first = both(DIALS_DB, startedWith(`${token("HOST", "db")}${token("PORT", "db")}`, `${token("PORT", "db")}${token("PORT", "shop")}`));
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, first }), NOTHING, kind);
    await refused(kind, `${IT}: it is given another port for connection "db" than the one dialled in "${ENV}", 3306`, { kind, first, edit: givenBy(`${DB}3307`, "33068080") });
  }
});

test("what stands around an address is compared as any text is", async () => {
  const first = both(DIALS_DB, startedWith(`--at=${token("ADDR", "db")}`, `app@tcp(${token("ADDR", "db")})/orders`));
  assert.deepEqual(await refused("around", [DIFFERS, `${IT} env LEVEL: its text differs`], { first, edit: givenBy("--to=db.db.svc:3306", "app@tcp(db.db.svc:3306)/other") }), []);
  assert.deepEqual(await refused("no port", [DIFFERS, `${IT} env LEVEL: its text differs`], { first, edit: givenBy("--at=db.db.svc", "app@tcp(db.db.svc)/orders") }), []);
});

test("where its program listens is compared as any text is", async () => {
  const first = startedWith("--listen=${CLOISTER_ADDR_http}", "port ${CLOISTER_PORT_http}");
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, first, edit: givenBy("--listen=0.0.0.0:8080", "port 8080") }), NOTHING, kind);
    assert.deepEqual(await refused(kind, [DIFFERS, `${IT} env LEVEL: its text differs`], { kind, first, edit: givenBy("--listen=0.0.0.0:9090", "port 9090") }), []);
  }
});

test("where a text differs and the manifest's has an address of a connection, the refusal says how cluster.toml names it, and that is taken", async () => {
  /** A Knative Service is dialled on 80, which a URL need not state. */
  const KNATIVE_SHOP = ({ bundles }) => { bundles[1] = bundle("shop", "knative"); };
  for (const [text, form, name, declares, shop] of [
    ["http://shop.shop.svc:8080/v1", "URL", "shop", `${token("URL", "shop")}/v1`],
    ["http://shop.shop.svc/v1", "URL", "shop", `${token("URL", "shop")}/v1`, KNATIVE_SHOP],
    ["http://me@shop.shop.svc:8080/v1", "ADDR", "shop", `http://me@${token("ADDR", "shop")}/v1`],
    ["http://me@shop.shop.svc/v1", "HOST", "shop", `http://me@${token("HOST", "shop")}/v1`, KNATIVE_SHOP],
    ["shop.shop.svc:8080", "ADDR", "shop", token("ADDR", "shop")],
    [`${SHOP}.:8080`, "ADDR", "shop", token("ADDR", "shop")],
    ["ws://shop.shop.svc:8080/live", "ADDR", "shop", `ws://${token("ADDR", "shop")}/live`],
    ["mysql://db.db.svc:3306/orders", "ADDR", "db", `mysql://${token("ADDR", "db")}/orders`],
    ["http://db.db.svc:3306/health", "ADDR", "db", `http://${token("ADDR", "db")}/health`],
    ["db.db.svc", "HOST", "db", token("HOST", "db")],
  ]) for (const kind of KINDS) {
    const first = (written) => both(DIALS_DB, ...(shop === undefined ? [] : [shop]), startedWith(`--at=${written}`, written));
    const edit = givenBy(`--at=${text}`, text);
    const LEVEL = `${IT} env LEVEL: its text differs`;
    // In an argument alone, in a variable alone, and once for both.
    for (const [differs, manifest] of [
      [[DIFFERS], givenBy(`--at=${text}`, "another:1")], [[LEVEL], givenBy("--at=another:1", text)], [[DIFFERS, LEVEL], edit],
    ]) assert.deepEqual(await refused(`${kind}: ${text}`, differs, { kind, first: first("another:1"), edit: manifest }), instead(form, name), `${kind}: ${text}`);
    assert.deepEqual(await said({ kind, first: first(declares), edit }), NOTHING, `${kind}: ${text}, once it is named`);
  }
  // One that stands in an argument as the bundle has it is what the bundle has there.
  const literal = `--at=${SHOP}:8080`;
  assert.deepEqual(await refused("as declared", DIFFERS, { first: startedWith(literal, "a"), edit: givenBy(literal, "a"), later: ({ external }) => { external.args = ["sell", literal]; } }), []);
  // A text that names the connection already says no more of it.
  assert.deepEqual(await refused("named", `${IT} env LEVEL: its text differs`, { first: both(DIALS_DB, startedWith("a", `${token("URL", "shop")}/v1`)), edit: givenBy("a", "http://shop.shop.svc:8080/v2") }), []);
  // Nor does one that a Secret is to hold.
  assert.deepEqual(await refused("a secret as text", `${IT} env PASSWORD: the bundle reads it from a secret, and the workload sets it as text`, { edit: giving("PASSWORD", { value: `${AT("shop")}/v1` }) }), []);
});

test("the address of a protocol that has no URL form is its program's to read, and is its connection's", async () => {
  const inSecret = (dsn) => {
    const { first, files } = listing({ apiVersion: "v1", kind: "Secret", metadata: { name: "dsn", namespace: "app" }, stringData: { app: dsn } });
    return { files, first: both(first, DIALS_DB, ({ external, placement }) => {
      external.env.push({ name: "DSN", connection: "db" });
      placement.secrets = [{ variable: "DSN", secret: "dsn", secretKey: "app" }];
    }) };
  };
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, ...inSecret("app@tcp(db.db.svc:3306)/orders") }), NOTHING, kind);
    await refused(`${kind}: another's`, NO_ADDRESS("DSN", "db", `${DB}:3306`), { kind, ...inSecret("app@tcp(shop.shop.svc:8080)/orders") });
  }
});

// ── A Worker's host ───────────────────────────────────────────────────────

test("a Worker's host is started with its args and then the address of each binding, which is its connection's", async () => {
  const first = ({ app, external, connections }) => {
    app.workerdServiceName = "site";
    Object.assign(external, { entryPoint: "", args: ["serve", "/site/config.capnp"], env: [{ name: "SHOP", connection: "shop" }, { name: "AUDIT", connection: "audit" }] });
    connections.push(to("app", "audit"));
  };
  /** The arguments that give the two addresses, changed. */
  const addressed = (change) => (docs) => { const app = appIn(docs); app.args = [...app.args.slice(0, 2), ...change(...app.args.slice(2))]; };
  const at = (name) => `${name}.${name}.svc.cluster.local:8080`;
  const gives = (binding, what) => `${IT} binding ${binding}: the workload gives workerd ${what}`;
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, first }), NOTHING, kind);
    await refused(`${kind}: one is not given`, gives("SHOP", `no address for external service "site.SHOP", which is at ${at("shop")}`), { kind, first, edit: addressed((_shop, audit) => [audit]) });
    await refused(`${kind}: each other's`, [
      gives("SHOP", `another address for external service "site.SHOP" than ${at("shop")}`),
      gives("AUDIT", `another address for external service "site.AUDIT" than ${at("audit")}`),
    ], { kind, first, edit: addressed((shop, audit) => [shop.replace("shop.shop", "audit.audit"), audit.replace("audit.audit", "shop.shop")]) });
    // Of two addresses for one service, workerd takes the last.
    const another = (audit) => audit.replace("site.AUDIT", "site.SHOP");
    assert.deepEqual(await said({ kind, first, edit: addressed((shop, audit) => [another(audit), shop, audit]) }), NOTHING, `${kind}: the last is its own`);
    await refused(`${kind}: the last is another's`, gives("SHOP", `another address for external service "site.SHOP" than ${at("shop")}`),
      { kind, first, edit: addressed((shop, audit) => [shop, audit, another(audit)]) });
    await refused(`${kind}: one that no binding has`, `${IT}: it gives an address to the external service "site.AUDIT", which no binding of the bundle's Workers declares. ` +
      "A config generated from cluster.toml defines no service of that name, and workerd stops at such a flag before it serves (ADR-0075 §14)",
    { kind, first, later: ({ external }) => { external.env = external.env.filter(({ name }) => name !== "AUDIT"); } });
    await refused(`${kind}: one more argument`, `${IT}: after the bundle's args it passes an argument that is no address workerd gives an external service, and a placement appends only those (ADR-0075 §14)`,
      { kind, first, edit: addressed((shop, audit) => [shop, audit, "--elsewhere"]) });
    // Which of its arguments are addresses is not read where it is started otherwise.
    assert.deepEqual(await refused(`${kind}: another config`, `${IT}: its arguments differ`, { kind, first, edit: (docs) => { appIn(docs).args[1] = "/elsewhere.capnp"; } }), []);
  }
});

// ── Which workload, and which container ───────────────────────────────────

const deployed = (docs) => objectIn(docs, "Deployment", "app");
const UNHELD = "so what it starts is not held to cluster.toml";

test("a manifest's only workload is its bundle's, whatever it is called, and of several the one that its placement names", async () => {
  const renamed = { edit: (docs) => { deployed(docs).metadata.name = "release-app"; }, workload: 'Deployment "release-app"' };
  assert.deepEqual(await said(renamed), NOTHING);
  await refused("renamed", DIFFERS, { ...renamed, later: ({ external }) => { external.args = ["serve"]; } });
  const two = (docs) => {
    const other = structuredClone(deployed(docs));
    other.metadata.name = "app-replica";
    other.spec.template.spec.containers[0].args = ["serve", "--elsewhere"];
    deployed(docs).metadata.name = "app-primary";
    docs.push(other);
  };
  await noted("two", ["unknown", `its manifest runs Deployment "app-primary", Deployment "app-replica", and none is named "app", ${UNHELD}`,
    `say which is the bundle in its placement for env "${ENV}": name = "<its name>", and container = "<its name>" where that runs several`], { edit: two });
  const called = (name) => ({ edit: two, first: ({ placement }) => { placement.name = name; }, workload: `Deployment "${name}"` });
  assert.deepEqual(await said(called("app-primary")), NOTHING);
  await refused("the other", DIFFERS, called("app-replica"));
  await noted("two of one name", ["unknown", `its manifest runs Deployment "app", StatefulSet "app", and more than one is named "app", ${UNHELD}`, "give the one that is the bundle a name of its own"],
    { edit: (docs) => { docs.push({ ...structuredClone(deployed(docs)), kind: "StatefulSet" }); } });
  await noted("none", ["unknown", `its manifest has no workload that cloister reads, ${UNHELD}`,
    "a program that another controller runs is a Service cloister does not place: name it where a bundle calls it (kubernetesService, ADR-0069 §1)"],
  { first: ({ app }) => { app.ports = []; }, edit: (docs) => { docs[docs.indexOf(deployed(docs))] = LEVELS({ app: "debugging" }); } });
});

test("a workload's container that is the bundle is its only one, or the one that its placement names, or on Knative the one it serves", async () => {
  const two = (docs) => { podIn(docs).containers.unshift(beside("proxy")); };
  const names = (container) => ({ edit: two, first: ({ placement }) => { placement.container = container; } });
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, ...names("app") }), NOTHING, kind);
    await refused(`${kind}: one it does not run`, `: its placement for env "${ENV}" says container "web" is the bundle, and its containers are "proxy", "app"`, { kind, ...names("web") });
  }
  await noted("none named", ["unknown", ` runs containers "proxy", "app", and nothing says which is the bundle, ${UNHELD}`, `say which in its placement for env "${ENV}": container = "<its name>"`], { edit: two });
  assert.deepEqual(await said({ kind: "knative", edit: two }), NOTHING);
  await refused("one that Knative does not serve", `: its placement for env "${ENV}" says container "proxy" is the bundle, and Knative serves container "app"`, { kind: "knative", ...names("proxy") });
});

test("the Knative Services of two bundles in one file are each held to their own bundle", async () => {
  const bundles = [bundle("app", "knative", { args: ["serve"] }), bundle("shop", "knative", { args: ["sell"] })];
  const { manifests } = await declared(bundles);
  for (const { placements } of bundles) placements[0].manifest = "app.yaml";
  const cluster = await parsed(bundles);
  const stack = (edit = () => {}) => editYaml(`${manifests.app}---\n${manifests.shop}`, (docs) => {
    for (const { metadata } of docs) metadata.namespace = "stack";
    edit(objectIn(docs, "Service", "shop"));
  });
  assert.deepEqual(lowered({ cluster, manifests: { app: stack() } }).startNotes, []);
  assert.throws(() => lowered({ cluster, manifests: { app: stack((shop) => { shop.spec.template.spec.containers[0].args = ["elsewhere"]; }) } }), ({ message }) => {
    assert.deepEqual(message.split("\n").slice(0, 3), [RULE, '  bundle "shop" manifest app.yaml: Service "shop" container "shop": its arguments differ', WRITE]);
    return true;
  });
  // A bundle whose Service has another name there says so in its placement.
  const another = stack((shop) => { shop.metadata.name = "shop-eu"; });
  assert.throws(() => lowered({ cluster, manifests: { app: another } }), /, and none is \(found: "app", "shop-eu"\): say which is the bundle's in its placement, name = "<its name>"$/);
  bundles[1].placements[0].name = "shop-eu";
  assert.deepEqual(lowered({ cluster: await parsed(bundles), manifests: { app: another } }).startNotes, []);
});

test("a workload runs until it is stopped unless it is a Job or a CronJob, or a Pod that is not always started again", async () => {
  const JOB = ({ app, external }) => { app.ports = []; external.runs = "job"; };
  const running = (change) => (docs) => {
    const at = docs.findIndex((o) => Array.isArray(o.spec?.template?.spec?.containers));
    docs[at] = change(docs[at]);
  };
  const as = (kind, apiVersion = "apps/v1") => running((workload) => ({ ...workload, apiVersion, kind }));
  const pod = (restartPolicy) => running(({ metadata, spec: { template } }) => ({ apiVersion: "v1", kind: "Pod", metadata: { ...metadata, labels: template.metadata.labels }, spec: { ...template.spec, restartPolicy } }));
  const hourly = running(({ metadata, spec }) => ({ apiVersion: "batch/v1", kind: "CronJob", metadata, spec: { schedule: "0 * * * *", jobTemplate: { spec } } }));
  const [A_JOB, A_SERVICE] = ["a job, to completion", "a service, until stopped"];
  for (const [what, workload, first, edit, off] of [
    ["a Job", "Job", JOB, undefined],
    ["a CronJob", "CronJob", JOB, hourly],
    ["a Pod that ends", "Pod", JOB, pod("Never")],
    ["a Pod that is started again where it fails", "Pod", JOB, pod("OnFailure")],
    ["a Pod for a job", "Pod", JOB, pod("Always"), [A_JOB, A_SERVICE]],
    ["a Pod for a job, which says nothing of it", "Pod", JOB, pod(undefined), [A_JOB, A_SERVICE]],
    ["a StatefulSet", "StatefulSet", undefined, as("StatefulSet")],
    ["a DaemonSet", "DaemonSet", undefined, as("DaemonSet")],
    ["a Pod", "Pod", undefined, pod(undefined)],
    ["a Pod for a service, which ends", "Pod", undefined, pod("Never"), [A_SERVICE, A_JOB]],
    // By their kind alone: neither template says whether its pods are started again.
    ["a Job for a service", "Job", undefined, as("Job", "batch/v1"), [A_SERVICE, A_JOB]],
    ["a CronJob for a service", "CronJob", undefined, hourly, [A_SERVICE, A_JOB]],
  ]) {
    const options = { first, edit, workload: `${workload} "app"` };
    if (off === undefined) assert.deepEqual(await said(options), NOTHING, what);
    else await refused(what, `: the bundle runs as ${off[0]}, and the workload as ${off[1]}`, options);
  }
});

// ── What no file here holds, and what a manifest withholds ────────────────

test("a variable that an object read as a whole may set, or that a key not shown gives, is said with the object alone", async () => {
  const whole = (docs) => { const app = appIn(docs); app.env = app.env.filter(({ name }) => name !== "LEVEL"); app.envFrom = [{ configMapRef: { name: "levels" } }]; };
  for (const kind of KINDS) {
    assert.deepEqual(await said({ kind, edit: whole }), NOTHING, kind);
    assert.deepEqual(await said({ kind, edit: giving("LEVEL", fromConfigMap("levels", "app")) }), NOTHING, kind);
    // What the object does hold, where a file here has it, is read.
    await refused(`${kind}: it does not hold it`, `${IT} env LEVEL: the bundle sets it, and the workload does not`, { kind, edit: whole, ...listing(LEVELS({ OTHER: "debugging" })) });
    await refused(`${kind}: it holds another`, `${IT} env LEVEL: its text differs`, { kind, edit: whole, ...listing(LEVELS({ LEVEL: "elsewhere" })) });
  }
});

test("a manifest that gives a program less than the root its bundle needs is said, with the securityContext that gives it that", async () => {
  const later = ({ external }) => { external.needsRoot = true; };
  const RIGHTS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"];
  const GIVES = "to give it that: securityContext: ";
  for (const kind of KINDS) {
    const { differs, notes } = await said({ kind, later });
    assert.deepEqual([differs, notes.length], [[], 1], kind);
    const [[level, , more]] = notes;
    assert.equal(level, "evidenced");
    assert.ok(more.startsWith(GIVES), more);
    assert.deepEqual(await said({ kind, later, edit: stating({ securityContext: JSON.parse(more.slice(GIVES.length)) }) }), NOTHING, `${kind}: once that is written`);
  }
  const NO_USER = "does not say that it starts as user 0 (runAsUser)";
  const context = (fields, capabilities = { drop: ["ALL"], add: RIGHTS }) => ({ ...held(), capabilities, ...fields });
  for (const [what, ofThePod, own, lacks] of [
    ["the user of its pod", { runAsUser: 0 }, context(), null],
    ["another user of its own", { runAsUser: 0 }, context({ runAsUser: 1000 }), NO_USER],
    ["no user", {}, context(), NO_USER],
    ["one right less", { runAsUser: 0 }, context({}, { drop: ["ALL"], add: RIGHTS.slice(1) }), "drops CHOWN (capabilities)"],
    ["one right dropped by its name", { runAsUser: 0 }, context({}, { drop: ["AUDIT_WRITE", "MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT", "KILL"] }), "drops KILL (capabilities)"],
    ["none of root's dropped", { runAsUser: 0 }, context({}, { drop: ["AUDIT_WRITE", "MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT"] }), null],
  ]) {
    const { differs, notes } = await said({ later, edit: (docs) => { podIn(docs).securityContext = ofThePod; appIn(docs).securityContext = own; } });
    assert.deepEqual([differs, notes.map(([, text]) => text)],
      [[], lacks === null ? [] : [`its program needs root (needsRoot, ADR-0078 §11), and Deployment "app"${IT} ${lacks}`]], what);
  }
});

// ── The command ───────────────────────────────────────────────────────────

test("`cluster k8s` prints each note, which --fail-on unknown refuses, and writes nothing where a manifest starts its bundle otherwise", async (t) => {
  const dir = testDirectory(t, "manifest-starts");
  const write = ({ bundles, connections }) => writeFileSync(join(dir, "cluster.toml"), stringifyToml({ metadata: { name: CLUSTER, version: "0.0.1" }, bundles, connections }));
  const was = declaration("kubernetes");
  write(was);
  const run = async (...args) => {
    const lines = { log: [], errLog: [] };
    const status = await main([...args.slice(0, 1), "--dir", dir, "--env", ENV, ...args.slice(1)], { log: (line) => lines.log.push(line), errLog: (line) => lines.errLog.push(line) });
    return { status, ...lines };
  };
  assert.equal((await run("lower")).status, 0);
  let runs = 0;
  /** `cluster k8s` into a directory of its own: how it ended, what it said, and whether it wrote anything. */
  const k8s = async (...flags) => {
    const out = join(dir, `out-${++runs}`);
    const { status, log, errLog } = await run("k8s", "--out", out, ...flags);
    return { status, said: [...log, ...errLog], wrote: existsSync(out) };
  };
  const STRICT = ["--fail-on", "unknown"];
  const lowered = await k8s(...STRICT);
  assert.deepEqual([lowered.status, lowered.wrote], [0, true], lowered.said.join("\n"));

  const manifest = join(dir, "app.yaml");
  writeFileSync(manifest, editYaml(readFileSync(manifest, "utf8"), stating({ args: ["$(MODE)", "--verbosely"] })));
  const NOTE = [`cloister cluster k8s: unknown: "app": Deployment "app"${IT}: kubelet expands $(MODE) in its arguments, and no manifest here shows what MODE holds, so what it is started with is not known`, `  ${AS_DECLARED}`];
  const noted = await k8s();
  assert.deepEqual([noted.status, noted.wrote], [0, true]);
  assert.deepEqual(noted.said.slice(noted.said.indexOf(NOTE[0])).slice(0, 2), NOTE);
  assert.deepEqual(await k8s(...STRICT), { status: 3, said: [...NOTE, "cloister cluster k8s: 1 unknown (--fail-on unknown); nothing was written"], wrote: false });

  was.external.limits.cpu = "1";
  write(was);
  const { status, said: refusal, wrote } = await k8s();
  assert.deepEqual([status, wrote], [1, false]);
  assert.deepEqual(refusal.join("\n").split("\n"), [
    `cloister cluster k8s: ${RULE}`,
    `  bundle "app" manifest app.yaml: Deployment "app"${IT}: the bundle's cpu limit is "1" (1000 millicores), and the workload's is "250m" (250 millicores)`,
    WRITE,
  ]);
});
