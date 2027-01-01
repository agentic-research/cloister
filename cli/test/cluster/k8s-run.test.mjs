// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the output of `cluster k8s` is run, written beside it (ADR-0070 §4,
// amendment of 2026-12-08): apply.sh, which applies every directory in the
// namespace on its line, leftovers.sh, which lists the bundles left on the
// cluster that have none (ADR-0071), and kind.conf, a kind cluster they can be
// applied to.
//
// Run with:
//   node --test cli/test/cluster/k8s-run.test.mjs
//
// Each script is run here by the shell, against a kubectl that only records
// what it is given and prints what the test says is there, so nothing here needs
// a cluster. The kind job in CI creates its clusters from kind.conf, applies
// with apply.sh and lists with leftovers.sh (dev/lowered-kind.sh);
// cli/test/cluster/lower.test.mjs holds that script to the three.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  APPLY_SCRIPT,
  KIND_CLUSTER,
  KIND_CONFIG,
  LEFTOVERS_SCRIPT,
  applyScript,
  commentValue,
  kindConfig,
  kindContext,
  runFiles,
  runLines,
} from "../../lib/cluster/k8s-run.mjs";
import { KUBECTL_READS } from "../../lib/cluster/emit-k8s.mjs";
import { emitK8sDir, main as clusterMain, writeUnder } from "../../commands/cluster.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { labelValueProblem } from "../../lib/cluster/k8s-policies.mjs";
import { held } from "../fixtures/kubernetes-cluster.mjs";
import { bundleIn, editToml, editYaml, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Two bundles placed kubernetes, orders → dolt (tools/dolt-grpc-demo).
const DEMO = join(ROOT, "tools/dolt-grpc-demo/k8s");

/** A scratch directory for `run`, removed afterwards. */
async function scratch(run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-k8s-run-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── a kubectl that records what it is given ───────────────────────────────
//
// Each call is written as the number of its arguments and then each
// argument, every one followed by a NUL, so an argument may hold any
// character but NUL and none is split or joined. It exits $KUBECTL_FAIL_CODE
// when one of its arguments is exactly $KUBECTL_FAIL_ON, and else prints
// $KUBECTL_FOUND.

const STUB = `#!/bin/sh
{ printf '%s\\0' "$#"; for a in "$@"; do printf '%s\\0' "$a"; done; } >> "$KUBECTL_LOG"
for a in "$@"; do
  if [ -n "\${KUBECTL_FAIL_ON:-}" ] && [ "$a" = "$KUBECTL_FAIL_ON" ]; then exit "\${KUBECTL_FAIL_CODE:-1}"; fi
done
printf '%s' "\${KUBECTL_FOUND:-}"
`;

/** Each call recorded in `log`, as the list of its arguments. */
function recorded(log) {
  if (!existsSync(log)) return [];
  const parts = readFileSync(log, "utf8").split("\0");
  const calls = [];
  for (let i = 0; i < parts.length - 1;) {
    const count = Number(parts[i]);
    calls.push(parts.slice(i + 1, i + 1 + count));
    i += 1 + count;
  }
  return calls;
}

/** A runner with the recording kubectl first on PATH. */
function withKubectl(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "kubectl"), STUB, { mode: 0o755 });
  const log = join(dir, "kubectl.log");
  return (command, args, { cwd, fail = null, found = "" }) => {
    rmSync(log, { force: true });
    const r = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        KUBECTL_LOG: log,
        KUBECTL_FOUND: found,
        ...(fail === null ? {} : { KUBECTL_FAIL_ON: fail.on, KUBECTL_FAIL_CODE: String(fail.code) }),
      },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: recorded(log) };
  };
}

// Three directories: two in a namespace each, and one applied in the
// namespace kubectl is using (a Knative Service that states none).
const APPLIES = [
  { bundle: "server", namespace: "server" },
  { bundle: "web", namespace: "platform" },
  { bundle: "loose", namespace: "" },
];

/** What APPLIES is written for, and the node ports published on the host: none. */
const NONE = { bridged: [], published: [] };
const SHOP = { cluster: "shop", env: "prod", applies: APPLIES, ...NONE };

/** The calls the script makes for APPLIES, with each directory as `at` names it. */
const expectedCalls = (at, lead = []) => [
  ["apply", ...lead, "-n", "server", "-f", `${at}/server`],
  ["apply", ...lead, "-n", "platform", "-f", `${at}/web`],
  ["apply", ...lead, "-f", `${at}/loose`],
];

// ── apply.sh ──────────────────────────────────────────────────────────────

test("apply.sh applies each directory beside it, in order, in its namespace, from any working directory", async () => {
  await scratch(async (dir) => {
    // A path with a space and a quote in it, which the shell must not split.
    const out = join(dir, "it's out", "k8s");
    for (const bundle of ["server", "web", "loose"]) mkdirSync(join(out, bundle), { recursive: true });
    writeUnder(out, runFiles(SHOP));
    const run = withKubectl(dir);
    const ways = [
      { how: "by its full path, from elsewhere", command: "sh", args: [join(out, APPLY_SCRIPT)], cwd: dir, at: out },
      { how: "by a relative path", command: "sh", args: [join("k8s", APPLY_SCRIPT)], cwd: dirname(out), at: "k8s" },
      { how: "by name, from its directory", command: "sh", args: [APPLY_SCRIPT], cwd: out, at: "." },
      { how: "as a program", command: `./${APPLY_SCRIPT}`, args: [], cwd: out, at: "." },
    ];
    for (const { how, command, args, cwd, at } of ways) {
      const r = run(command, args, { cwd });
      assert.equal(r.status, 0, `${how}: ${r.stderr}`);
      assert.deepEqual(r.calls, expectedCalls(at), how);
      // Whatever it was started by, each -f names the directory beside it.
      for (const [call, { bundle }] of r.calls.map((c, i) => [c, APPLIES[i]])) {
        assert.equal(resolve(cwd, call.at(-1)), join(out, bundle), `${how}: ${bundle}`);
      }
    }
  });
});

test("apply.sh gives its arguments to every apply, ahead of the namespace on the line", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "k8s");
    writeUnder(out, runFiles(SHOP));
    const run = withKubectl(dir);
    // kubectl takes the last -n it is given, so the script's stands.
    const lead = ["--context", kindContext(KIND_CLUSTER), "-n", "elsewhere", "--field-manager", "it's mine"];
    const r = run("sh", [APPLY_SCRIPT, ...lead], { cwd: out });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, expectedCalls(".", lead));
  });
});

test("apply.sh stops at the first apply that fails, with its status", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "k8s");
    writeUnder(out, runFiles(SHOP));
    const r = withKubectl(dir)("sh", [APPLY_SCRIPT], { cwd: out, fail: { on: "./web", code: 7 } });
    assert.equal(r.status, 7);
    assert.deepEqual(r.calls, expectedCalls(".").slice(0, 2), "nothing after the apply that failed was run");
  });
});

test("a namespace or a directory the shell would read as code reaches kubectl as itself", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "k8s");
    // Not a name cluster.toml can give a directory (the parser holds a bundle
    // to a DNS label), but the script quotes every word all the same.
    const odd = { bundle: "it's $(touch pwned)", namespace: "`touch pwned`; x y" };
    writeUnder(out, [{ path: APPLY_SCRIPT, content: applyScript([odd]) }]);
    const r = withKubectl(dir)("sh", [APPLY_SCRIPT], { cwd: out });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, [["apply", "-n", odd.namespace, "-f", `./${odd.bundle}`]]);
    assert.ok(!existsSync(join(out, "pwned")), "a word was run as a command");
  });
});

test("each script is created executable, and one already there keeps the mode it has", async () => {
  await scratch(async (dir) => {
    const script = join(dir, APPLY_SCRIPT);
    const files = runFiles(SHOP);
    writeUnder(dir, files);
    for (const name of [APPLY_SCRIPT, LEFTOVERS_SCRIPT]) assert.notEqual(statSync(join(dir, name)).mode & 0o100, 0, `the owner cannot run ${name}`);
    assert.equal(statSync(join(dir, KIND_CONFIG)).mode & 0o111, 0, "the kind config is executable");
    chmodSync(script, 0o640);
    writeUnder(dir, files);
    assert.equal(statSync(script).mode & 0o777, 0o640);
  });
});

// ── leftovers.sh ──────────────────────────────────────────────────────────

/** Run the leftovers.sh written for APPLIES, on a cluster where kubectl finds `found`: one `<bundle>/<namespace>` for each policy. */
const leftovers = (found, { args = [], fail = null } = {}) => scratch((dir) => {
  writeUnder(dir, runFiles(SHOP));
  return withKubectl(dir)("sh", [LEFTOVERS_SCRIPT, ...args], { cwd: dir, fail, found: found.map((at) => `${at}\n`).join("") });
});

test("leftovers.sh lists each bundle on the cluster that has no directory, or has one in another namespace, once", async () => {
  // A bundle on Kubernetes has three policies, and one on Knative has one.
  const three = (at) => [at, at, at];
  const declared = [...three("server/server"), "web/platform", "loose/default"];
  assert.deepEqual([(await leftovers(declared)).stdout, (await leftovers(declared)).status], ["", 0]);

  const r = await leftovers([...three("cart/cart"), "loose/default", "server/platform", ...three("server/server"), "web/old", "web/platform"]);
  assert.deepEqual([r.status, r.stderr], [0, ""]);
  assert.deepEqual(r.stdout.split("\n"), [
    'bundle "cart" in namespace "cart"',
    // Declared, and applied in a namespace of its own now.
    'bundle "server" in namespace "platform"',
    'bundle "web" in namespace "old"',
    "",
  ]);
});

test("leftovers.sh asks for the policies `cluster k8s` writes of this cluster and env, and for no other's", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const { applies, files } = await emitK8sDir({ root: DEMO, env: "local", out });
    const r = withKubectl(dir)("sh", [join(out, LEFTOVERS_SCRIPT), "--context", "kind-cloister"], { cwd: dir, found: "dolt/dolt\n" });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
    const [[...call], ...more] = r.calls;
    assert.deepEqual(more, []);
    // The caller's arguments come first, so the script's own stand.
    assert.deepEqual(call.splice(0, 5), ["get", "networkpolicies", "--context", "kind-cloister", "--all-namespaces"]);
    const [l, selector, ...output] = call;
    assert.equal(l, "-l");
    // A line for each policy, "<bundle>/<namespace>". kubectl reads a dot in a label's name as a step unless it is escaped.
    assert.deepEqual(output, ["-o", 'jsonpath={range .items[*]}{.metadata.labels.cloister\\.art/bundle}{"/"}{.metadata.namespace}{"\\n"}{end}']);

    const policies = files.filter((path) => path.endsWith("/20-networkpolicy.yaml")).flatMap((path) => objectsIn(readFileSync(join(out, path), "utf8")));
    const selects = (labels) => selector.split(",").every((term) => { const [key, value] = term.split("="); return labels[key] === value; });
    assert.equal(policies.length, 3 * applies.length);
    for (const { metadata: { labels } } of policies) {
      assert.ok(selects(labels));
      assert.ok(!selects({ ...labels, "cloister.art/cluster": "another" }));
      assert.ok(!selects({ ...labels, "cloister.art/env": "prod" }));
    }
    const printed = policies.map(({ metadata }) => `${metadata.labels["cloister.art/bundle"]}/${metadata.namespace}`);
    assert.deepEqual([...new Set(printed)], applies.map(({ bundle, namespace }) => `${bundle}/${namespace}`));
  });
});

test("leftovers.sh fails where kubectl does, with its status, and where there is no policy at all", async () => {
  const failed = await leftovers(["cart/cart"], { fail: { on: "--all-namespaces", code: 7 } });
  assert.deepEqual([failed.status, failed.stdout], [7, ""]);
  const nothing = await leftovers([]);
  assert.deepEqual([nothing.status, nothing.stdout, nothing.stderr], [1, "",
    'leftovers.sh: kubectl found no NetworkPolicy of cluster "shop", env "prod". Apply the directories beside this file, or point kubectl at the cluster they are applied to\n']);
});

test("a cluster's name, or an env, that is no label's value on Kubernetes is refused before anything is written", async () => {
  // What the API server of Kubernetes 1.37.0 says of each, tried on 2026-12-30: it takes the first three.
  const held = [
    ["Shop_2.prod-eu", null], ["7", null], ["a".repeat(63), null],
    ["my prod", 'contains " " (allowed: letters, digits, hyphen, underscore, dot)'],
    ["a/b", 'contains "/" (allowed: letters, digits, hyphen, underscore, dot)'],
    ["caf\u00e9", 'contains "\u00e9" (allowed: letters, digits, hyphen, underscore, dot)'],
    ["-shop", 'starts with "-", not a letter or a digit'],
    ["_shop", 'starts with "_", not a letter or a digit'],
    ["shop_", 'ends with "_", not a letter or a digit'],
    ["shop.", 'ends with ".", not a letter or a digit'],
    ["a".repeat(64), "is 64 characters long (at most 63)"],
  ];
  for (const [value, problem] of held) assert.equal(labelValueProblem(value), problem, JSON.stringify(value));

  await scratch(async (dir) => {
    const out = join(dir, "out");
    const declare = (change) => {
      writeFileSync(join(dir, "cluster.toml"), editToml(BRIDGED_TOML, change));
      writeFileSync(join(dir, "published.yaml"), PUBLISHED);
    };
    const why = "Each NetworkPolicy has the cluster's name and the env as labels, by which its bundles are found on a Kubernetes cluster. Give it another name in cluster.toml";
    declare((doc) => { doc.metadata.name = "shop_"; });
    await assert.rejects(emitK8sDir({ root: dir, env: "local", out }), new Error(`cluster "shop_" is no value Kubernetes takes for a label: it ends with "_", not a letter or a digit. ${why}`));
    declare((doc) => { for (const row of [...doc.bundles.flatMap((b) => b.placements), ...doc.connections.flatMap((c) => c.targets)]) row.env = "my prod"; });
    await assert.rejects(emitK8sDir({ root: dir, env: "my prod", out }), new Error(`env "my prod" is no value Kubernetes takes for a label: it contains " " (allowed: letters, digits, hyphen, underscore, dot). ${why}`));
    assert.ok(!existsSync(out));
  });
});

// ── kind.conf ─────────────────────────────────────────────────────────────

/** The comment lines a kind config opens with, and the YAML after them. */
function split(text) {
  const lines = text.split("\n");
  const end = lines.findIndex((line) => !line.startsWith("#"));
  // The comment, one empty line, then the config.
  assert.equal(lines[end], "");
  return { comments: lines.slice(0, end), body: lines.slice(end + 1) };
}

const BRIDGED = [
  { connection: "orders-db", from: "orders", to: "dolt", port: "mysql", hostPort: 30306 },
  { connection: "cache", from: "web", to: "redis", port: "redis", hostPort: 30079 },
  // A second connection to the node port above: kind refuses a port mapped twice.
  { connection: "reports-db", from: "reports", to: "dolt", port: "mysql", hostPort: 30306 },
];

/** The node ports two Services state for a port with expose = "edge", one of them a port a microvm bundle dials too. */
const PUBLISHED_PORTS = [{ bundle: "dolt", port: "mysql", hostPort: 30306 }, { bundle: "web", port: "http", hostPort: 30081 }];

test("kind.conf is one control-plane node, in kind's own fields, and names no cluster", () => {
  const text = kindConfig(NONE);
  assert.deepEqual(parseYaml(text), { kind: "Cluster", apiVersion: "kind.x-k8s.io/v1alpha4", nodes: [{ role: "control-plane" }] });
  const { comments, body } = split(text);
  assert.equal(body[0], "kind: Cluster");
  const none = comments.indexOf("# None here: no microvm bundle dials a bundle placed in the cluster, and no");
  assert.equal(comments[none + 1], '# Service states a node port for a port with expose = "edge".');
  // The commands it shows meet the cluster and the context the printed lines name.
  assert.ok(comments.includes(`#   kind create cluster --name ${KIND_CLUSTER} --config ${KIND_CONFIG}`));
  assert.ok(comments.includes(`#   sh ${APPLY_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`));
});

test("kind.conf publishes each node port once, on host loopback, in port order", () => {
  const text = kindConfig({ bridged: BRIDGED, published: PUBLISHED_PORTS });
  const mapping = (port) => ({ containerPort: port, hostPort: port, listenAddress: "127.0.0.1", protocol: "TCP" });
  assert.deepEqual(parseYaml(text), {
    kind: "Cluster",
    apiVersion: "kind.x-k8s.io/v1alpha4",
    nodes: [{ role: "control-plane", extraPortMappings: [mapping(30079), mapping(30081), mapping(30306)] }],
  });
  // What each is for is said under it: a connection, or a port with expose = "edge".
  const { comments } = split(text);
  const listed = comments.filter((line) => /^# {3}\d/.test(line));
  assert.deepEqual(listed, [
    '#   30079  connection "cache": "web" to "redis" port "redis"',
    '#   30081  port "http" of "web", which has expose = "edge"',
    '#   30306  connection "orders-db": "orders" to "dolt" port "mysql"',
    '#   30306  connection "reports-db": "reports" to "dolt" port "mysql"',
    '#   30306  port "mysql" of "dolt", which has expose = "edge"',
  ]);
});

test("no name can end the comment it is written in, in any YAML kind reads", () => {
  // LF and CR end a line in every YAML. NEL, LS and PS end one in kind's
  // parser too (go.yaml.in/yaml/v3), and JSON does not escape them.
  const breaks = ["\n", "\r", "\u0085", "\u2028", "\u2029"];
  const hostile = breaks.map((br, i) => ({
    connection: `c${i}${br}kind: Pod`,
    from: `f${br}nodes: []`,
    to: `t${br}#`,
    port: `p${br}apiVersion: v1`,
    hostPort: 30000 + i,
  }));
  const text = kindConfig({ bridged: hostile, published: breaks.map((br, i) => ({ bundle: `b${br}kind: Pod`, port: `p${br}#`, hostPort: 30100 + i })) });
  // Printable ASCII and line feeds, and nothing else: no other character a
  // parser could take for the end of a line.
  assert.match(text, /^[\x20-\x7e\n]*$/);
  const { comments } = split(text);
  assert.equal(comments.filter((line) => /^# {3}\d/.test(line)).length, 2 * breaks.length);
  assert.deepEqual(parseYaml(text).nodes[0].extraPortMappings.map((m) => m.hostPort), [30000, 30100].flatMap((first) => breaks.map((_, i) => first + i)));
  assert.deepEqual(Object.keys(parseYaml(text)), ["kind", "apiVersion", "nodes"]);
  for (const value of [...breaks, "plain", "é", "😀"]) assert.equal(JSON.parse(commentValue(value)), value);
});

test("no file has a name kubectl, or a tool that syncs a directory, reads as a manifest", () => {
  const files = runFiles({ ...SHOP, bridged: BRIDGED, published: PUBLISHED_PORTS });
  assert.deepEqual(files.map((f) => [f.path, f.mode]), [[APPLY_SCRIPT, 0o777], [LEFTOVERS_SCRIPT, 0o777], [KIND_CONFIG, undefined]]);
  for (const { path } of files) {
    assert.ok(!KUBECTL_READS.some((suffix) => path.endsWith(suffix)), `${path} would be applied as a manifest`);
  }
});

// ── what cluster k8s prints ───────────────────────────────────────────────

test("the printed lines are each apply, the scripts, and the kind commands, every path a shell word", () => {
  const pathOf = (file) => join("my out", file);
  assert.deepEqual(runLines({ applies: APPLIES, pathOf, knative: ["web"] }), [
    "  kubectl apply -n server -f 'my out/server'",
    "  kubectl apply -n platform -f 'my out/web'",
    "  kubectl apply -f 'my out/loose'",
    "  all of them, in that order: sh 'my out/apply.sh' [arguments for each kubectl apply]",
    "  the bundles left on the cluster that have no directory here: sh 'my out/leftovers.sh' [arguments for kubectl get]",
    "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
    `    kind create cluster --name ${KIND_CLUSTER} --config 'my out/kind.conf'`,
    '    (install Knative Serving now: "web" is a Knative Service)',
    `    sh 'my out/apply.sh' --context ${kindContext(KIND_CLUSTER)}`,
  ]);
  const knative = [{ bundle: "web", namespace: "platform" }, { bundle: "api", namespace: "platform" }];
  assert.deepEqual(runLines({ applies: knative, pathOf: (file) => join("out", file), knative: ["web", "api"] }).slice(4), [
    "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
    `    kind create cluster --name ${KIND_CLUSTER} --config out/kind.conf`,
    '    (install Knative Serving now: "web", "api" are Knative Services)',
    `    sh out/apply.sh --context ${kindContext(KIND_CLUSTER)}`,
  ]);
});

// ── the directory it is all written to ────────────────────────────────────

test("writeUnder writes only under its directory, and writes nothing when one path would leave it", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    for (const path of ["../escape.yaml", "a/../../escape.yaml", join(dir, "escape.yaml"), "", ".", "a/.."]) {
      assert.throws(
        () => writeUnder(out, [{ path: "first.yaml", content: "x" }, { path, content: "x" }]),
        /is not a file under .*; nothing was written$/,
        JSON.stringify(path),
      );
      assert.ok(!existsSync(out), `${JSON.stringify(path)}: something was written`);
      assert.ok(!existsSync(join(dir, "escape.yaml")), `${JSON.stringify(path)}: a file was written outside`);
    }
    writeUnder(out, [{ path: "a/b/c.yaml", content: "c" }, { path: "top.yaml", content: "t" }]);
    assert.equal(readFileSync(join(out, "a/b/c.yaml"), "utf8"), "c");
    assert.deepEqual(readdirSync(out).sort(), ["a", "top.yaml"]);
  });
});

// ── cluster k8s ───────────────────────────────────────────────────────────

test("cluster k8s writes its scripts and kind.conf beside the directories, and prints how to run them", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const lines = [];
    const code = await clusterMain(["k8s", "--dir", DEMO, "--env", "local", "--out", out], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(lines.map((line) => line.replaceAll(out, "<out>")), [
      "cloister cluster k8s: wrote <out>/dolt/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/dolt/10-dolt.yaml",
      "cloister cluster k8s: wrote <out>/dolt/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/dolt/20-resourcequota.yaml",
      "cloister cluster k8s: wrote <out>/orders/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/orders/10-orders.yaml",
      "cloister cluster k8s: wrote <out>/orders/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/orders/20-resourcequota.yaml",
      "cloister cluster k8s: wrote <out>/apply.sh",
      "cloister cluster k8s: wrote <out>/leftovers.sh",
      "cloister cluster k8s: wrote <out>/kind.conf",
      "  kubectl apply -n dolt -f <out>/dolt",
      "  kubectl apply -n orders -f <out>/orders",
      "  all of them, in that order: sh <out>/apply.sh [arguments for each kubectl apply]",
      "  the bundles left on the cluster that have no directory here: sh <out>/leftovers.sh [arguments for kubectl get]",
      "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
      "    kind create cluster --name cloister --config <out>/kind.conf",
      "    sh <out>/apply.sh --context kind-cloister",
      'cloister cluster k8s: evidenced: "orders" container "orders" args names dolt.dolt.svc.cluster.local:3306: connection "orders-db"',
    ]);
    // The script applies what the lines above say, and nothing else.
    const r = withKubectl(dir)("sh", [join(out, APPLY_SCRIPT), "--context", "kind-cloister"], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, [
      ["apply", "--context", "kind-cloister", "-n", "dolt", "-f", join(out, "dolt")],
      ["apply", "--context", "kind-cloister", "-n", "orders", "-f", join(out, "orders")],
    ]);
    assert.equal(readFileSync(join(out, KIND_CONFIG), "utf8"), kindConfig(NONE));
  });
});

test("a run into the same --out writes the files again, and one it no longer writes is refused", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const first = await emitK8sDir({ root: DEMO, env: "local", out });
    assert.deepEqual(first.run, [APPLY_SCRIPT, LEFTOVERS_SCRIPT, KIND_CONFIG]);
    assert.ok(!first.files.includes(APPLY_SCRIPT), "files lists the manifests only");
    await emitK8sDir({ root: DEMO, env: "local", out });
    // A kind config under a name a manifest reader takes is not one this run writes.
    writeFileSync(join(out, "kind.yaml"), kindConfig(NONE));
    await assert.rejects(emitK8sDir({ root: DEMO, env: "local", out }), /holds files this run would not write \(kind\.yaml\)/);
  });
});

test("a refused run writes no file", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const errors = [];
    // orders runs a local build, which no digest pins.
    const code = await clusterMain(["k8s", "--dir", DEMO, "--env", "local", "--out", out, "--locked"], { log: () => {}, errLog: (l) => errors.push(l) });
    assert.equal(code, 1);
    assert.equal(errors.at(-1), "cloister cluster k8s: nothing was written");
    assert.ok(!existsSync(out));
  });
});

// A microvm bundle that dials a bundle placed kubernetes, through the node
// port the target's Service publishes (cloister-55424e).
const BRIDGED_TOML = `[metadata]
name = "bridged"
version = "0.0.1"

[[bundles]]
name = "published"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/published:1"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "published.yaml"

[[bundles]]
name = "guest"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/guest:1"
entryPoint = "/bin/guest"
executionMode = "microvm"

[[bundles.placements]]
env = "local"
kind = "microvm"

[[connections]]
from = "guest"
name = "published"
appProtocol = "art.http"

[[connections.targets]]
env = "local"
bundle = "published"
port = "http"
`;

const PUBLISHED = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: published
spec:
  selector:
    matchLabels:
      app: published
  template:
    metadata:
      labels:
        app: published
    spec:
      automountServiceAccountToken: false
      containers:
        - name: published
          image: example.com/published:1
          securityContext: ${JSON.stringify(held())}
          ports:
            - containerPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: published
spec:
  type: NodePort
  selector:
    app: published
  ports:
    - name: http
      port: 8080
      targetPort: 8080
      nodePort: 30080
      appProtocol: art.http
`;

test("the node port a microvm bundle dials is in kind.conf, and the line about it points there", async () => {
  await scratch(async (dir) => {
    writeFileSync(join(dir, "cluster.toml"), BRIDGED_TOML);
    writeFileSync(join(dir, "published.yaml"), PUBLISHED);
    const out = join(dir, "out");
    const lines = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", out], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(parseYaml(readFileSync(join(out, KIND_CONFIG), "utf8")).nodes, [
      { role: "control-plane", extraPortMappings: [{ containerPort: 30080, hostPort: 30080, listenAddress: "127.0.0.1", protocol: "TCP" }] },
    ]);
    assert.equal(
      lines.at(-1).replaceAll(out, "<out>"),
      "cloister cluster k8s: bridged: guest → published.http through host 127.0.0.1:30080 (node port 30080). Any local " +
        "user or process on this host reaches it there, and any pod in the cluster reaches port \"http\" of \"published\", " +
        "so an edge into that port is \"none\". The cluster must publish that node port on host loopback. A kind " +
        "cluster created from <out>/kind.conf does.",
    );
  });
});

test("the node port of a port with expose = \"edge\" is in kind.conf, beside the callers its manifest admits, and --fail-on unknown refuses one that admits none", async () => {
  // The same bundle, which nothing dials: callers of any kind reach its port, and its operator says which.
  const toml = editToml(BRIDGED_TOML, (doc) => {
    doc.bundles = [bundleIn(doc, "published")];
    named(doc.bundles[0].ports, "http", "ports").expose = "edge";
    delete doc.connections;
  });
  await scratch(async (dir) => {
    writeFileSync(join(dir, "cluster.toml"), toml);
    writeFileSync(join(dir, "published.yaml"), PUBLISHED);
    const out = join(dir, "out");
    const run = async (...more) => {
      const lines = [];
      const say = (line) => lines.push(line.replaceAll(out, "<out>"));
      const code = await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", out, ...more], { log: say, errLog: say });
      return { code, lines };
    };
    const nobody = [
      'cloister cluster k8s: unknown: "published" port "http" has expose = "edge", and no NetworkPolicy in its manifest admits a caller besides the declared ones',
      "  only its declared callers reach it, unless a policy applied apart from the manifest admits others",
    ];
    const publishedAt =
      "cloister cluster k8s: edge: published.http is published at node port 30080. A kind cluster created from <out>/kind.conf has it at " +
      "127.0.0.1:30080 on this host, where any local user or process reaches it.";

    const strict = await run("--fail-on", "unknown");
    assert.equal(strict.code, EXIT_FINDINGS, strict.lines.join("\n"));
    assert.deepEqual(strict.lines.slice(0, 2), nobody);
    assert.ok(!existsSync(out), "a refused run writes nothing");

    const lenient = await run();
    assert.equal(lenient.code, 0, lenient.lines.join("\n"));
    assert.deepEqual(lenient.lines.slice(-3), [...nobody, publishedAt]);
    assert.deepEqual(parseYaml(readFileSync(join(out, KIND_CONFIG), "utf8")).nodes, [
      { role: "control-plane", extraPortMappings: [{ containerPort: 30080, hostPort: 30080, listenAddress: "127.0.0.1", protocol: "TCP" }] },
    ]);

    writeFileSync(join(dir, "published.yaml"), editYaml(PUBLISHED, (docs) => docs.push({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "from-outside" },
      spec: { podSelector: objectIn(docs, "Deployment", "published").spec.selector, ingress: [{ from: [{ ipBlock: { cidr: "203.0.113.0/24" } }], ports: [{ port: 8080 }] }] },
    })));
    const admitting = await run("--fail-on", "unknown");
    assert.equal(admitting.code, 0, admitting.lines.join("\n"));
    assert.deepEqual(admitting.lines.slice(-2), [
      'cloister cluster k8s: evidenced: "published" port "http" has expose = "edge": NetworkPolicy "from-outside" admits {"ipBlock":{"cidr":"203.0.113.0/24"}} to it',
      publishedAt,
    ]);
  });
});
