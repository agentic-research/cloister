// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the output of `cluster k8s` is run, written beside it (ADR-0070 §4,
// amendment of 2026-12-08): apply.sh, which applies every directory in the
// namespace on its line, and kind.conf, a kind cluster they can be applied to.
//
// Run with:
//   node --import tsx --test cli/test/cluster/k8s-run.test.mjs
//
// The script is run here by the shell, against a kubectl that only records
// what it is given, so nothing here needs a cluster. The kind job in CI
// creates its clusters from kind.conf and applies with apply.sh
// (dev/lowered-kind.sh); cli/test/cluster/lower.test.mjs holds that script to
// both.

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
  applyScript,
  commentValue,
  kindConfig,
  kindContext,
  runFiles,
  runLines,
  shellWord,
} from "../../lib/cluster/k8s-run.mjs";
import { KUBECTL_READS } from "../../lib/cluster/emit-k8s.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { emitK8sDir, main as clusterMain, writeUnder } from "../../commands/cluster.mjs";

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
// when one of its arguments is exactly $KUBECTL_FAIL_ON.

const STUB = `#!/bin/sh
{ printf '%s\\0' "$#"; for a in "$@"; do printf '%s\\0' "$a"; done; } >> "$KUBECTL_LOG"
for a in "$@"; do
  if [ -n "\${KUBECTL_FAIL_ON:-}" ] && [ "$a" = "$KUBECTL_FAIL_ON" ]; then exit "\${KUBECTL_FAIL_CODE:-1}"; fi
done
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
  return (command, args, { cwd, fail = null }) => {
    rmSync(log, { force: true });
    const r = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        KUBECTL_LOG: log,
        ...(fail === null ? {} : { KUBECTL_FAIL_ON: fail.on, KUBECTL_FAIL_CODE: String(fail.code) }),
      },
    });
    return { status: r.status, stderr: r.stderr, calls: recorded(log) };
  };
}

// Three directories: two in a namespace each, and one applied in the
// namespace kubectl is using (a Knative Service that states none).
const APPLIES = [
  { bundle: "server", namespace: "server" },
  { bundle: "web", namespace: "platform" },
  { bundle: "loose", namespace: "" },
];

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
    writeUnder(out, runFiles({ applies: APPLIES, bridged: [] }));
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
    writeUnder(out, runFiles({ applies: APPLIES, bridged: [] }));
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
    writeUnder(out, runFiles({ applies: APPLIES, bridged: [] }));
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

test("apply.sh is created executable, and a script already there keeps the mode it has", async () => {
  await scratch(async (dir) => {
    const script = join(dir, APPLY_SCRIPT);
    const files = runFiles({ applies: APPLIES, bridged: [] });
    writeUnder(dir, files);
    assert.notEqual(statSync(script).mode & 0o100, 0, "the owner cannot run the script");
    assert.equal(statSync(join(dir, KIND_CONFIG)).mode & 0o111, 0, "the kind config is executable");
    chmodSync(script, 0o640);
    writeUnder(dir, files);
    assert.equal(statSync(script).mode & 0o777, 0o640);
  });
});

// ── shell words ───────────────────────────────────────────────────────────

test("shellWord leaves a plain word alone and quotes anything else, as shlex.quote does", () => {
  for (const plain of ["kind-cloister", "/tmp/out/k8s/apply.sh", "a_b.c", "@%+=:,./-", "x=1"]) assert.equal(shellWord(plain), plain);
  assert.equal(shellWord(""), "''");
  assert.equal(shellWord("a b"), "'a b'");
  assert.equal(shellWord("it's"), "'it'\\''s'");
  assert.equal(shellWord("$HOME"), "'$HOME'");
  assert.throws(() => shellWord("a\0b"), /holds a NUL character, which no command argument can/);
  assert.throws(() => shellWord(1), TypeError);
});

/** Each of `values`, written as a shell word and read back by `sh`. */
function throughShell(values) {
  const r = spawnSync("sh", ["-c", `printf '%s\\0' ${values.map(shellWord).join(" ")}`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\0").slice(0, -1);
}

test("every shell word is read back by sh as the value it was written from", () => {
  const tricky = [
    "", " ", "plain", "a b", "it's", "'", "''", "\"q\"", "$HOME", "${HOME}", "`id`", "$(id)", "a\nb", "\ttab",
    "back\\slash", "*", "?", "[a]", "~", "#x", "a;b", "a&b", "a|b", "<x>", "{a,b}", "!", "-n", "--", "é", "日本",
    "\u2028", "trailing\n", "\r",
  ];
  assert.deepEqual(throughShell(tricky), tricky);
  // And many more, from a fixed seed: printable ASCII, the shell's own
  // characters, line breaks and letters outside ASCII.
  const alphabet = [..."ab Z09-_./'\"\\$`!*?[]{}()<>|&;#~=%@:,\n\t\r"].concat(["é", "日", "\u2028", "😀"]);
  let seed = 20261208;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const generated = Array.from({ length: 300 }, () => Array.from({ length: next() % 13 }, () => alphabet[next() % alphabet.length]).join(""));
  assert.deepEqual(throughShell(generated), generated);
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

test("kind.conf is one control-plane node, in kind's own fields, and names no cluster", () => {
  const text = kindConfig([]);
  assert.deepEqual(parseYaml(text), { kind: "Cluster", apiVersion: "kind.x-k8s.io/v1alpha4", nodes: [{ role: "control-plane" }] });
  const { comments, body } = split(text);
  assert.equal(body[0], "kind: Cluster");
  assert.ok(comments.includes("# None here: no microvm bundle dials a bundle placed in the cluster."));
  // The commands it shows meet the cluster and the context the printed lines name.
  assert.ok(comments.includes(`#   kind create cluster --name ${KIND_CLUSTER} --config ${KIND_CONFIG}`));
  assert.ok(comments.includes(`#   sh ${APPLY_SCRIPT} --context ${kindContext(KIND_CLUSTER)}`));
});

test("kind.conf publishes each bridged node port once, on host loopback, in port order", () => {
  const text = kindConfig(BRIDGED);
  const mapping = (port) => ({ containerPort: port, hostPort: port, listenAddress: "127.0.0.1", protocol: "TCP" });
  assert.deepEqual(parseYaml(text), {
    kind: "Cluster",
    apiVersion: "kind.x-k8s.io/v1alpha4",
    nodes: [{ role: "control-plane", extraPortMappings: [mapping(30079), mapping(30306)] }],
  });
  // Each connection is named under the port it reaches.
  const { comments } = split(text);
  const listed = comments.filter((line) => /^# {3}\d/.test(line));
  assert.deepEqual(listed, [
    '#   30079  connection "cache": "web" to "redis" port "redis"',
    '#   30306  connection "orders-db": "orders" to "dolt" port "mysql"',
    '#   30306  connection "reports-db": "reports" to "dolt" port "mysql"',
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
  const text = kindConfig(hostile);
  // Printable ASCII and line feeds, and nothing else: no other character a
  // parser could take for the end of a line.
  assert.match(text, /^[\x20-\x7e\n]*$/);
  const { comments } = split(text);
  assert.equal(comments.filter((line) => /^# {3}\d/.test(line)).length, hostile.length);
  assert.deepEqual(parseYaml(text).nodes[0].extraPortMappings.map((m) => m.hostPort), hostile.map((e) => e.hostPort));
  assert.deepEqual(Object.keys(parseYaml(text)), ["kind", "apiVersion", "nodes"]);
  for (const value of [...breaks, "plain", "é", "😀"]) assert.equal(JSON.parse(commentValue(value)), value);
});

test("neither file has a name kubectl, or a tool that syncs a directory, reads as a manifest", () => {
  const files = runFiles({ applies: APPLIES, bridged: BRIDGED });
  assert.deepEqual(files.map((f) => [f.path, f.mode]), [[APPLY_SCRIPT, 0o777], [KIND_CONFIG, undefined]]);
  for (const { path } of files) {
    assert.ok(!KUBECTL_READS.some((suffix) => path.endsWith(suffix)), `${path} would be applied as a manifest`);
  }
});

// ── what cluster k8s prints ───────────────────────────────────────────────

test("the printed lines are each apply, the script, and the kind commands, every path a shell word", () => {
  const pathOf = (file) => join("my out", file);
  assert.deepEqual(runLines({ applies: APPLIES, pathOf, knative: ["web"] }), [
    "  kubectl apply -n server -f 'my out/server'",
    "  kubectl apply -n platform -f 'my out/web'",
    "  kubectl apply -f 'my out/loose'",
    "  all of them, in that order: sh 'my out/apply.sh' [arguments for each kubectl apply]",
    "  on a new kind cluster (kind 0.24 or newer, with its own node image, enforces the NetworkPolicies):",
    `    kind create cluster --name ${KIND_CLUSTER} --config 'my out/kind.conf'`,
    '    (install Knative Serving now: "web" is a Knative Service)',
    `    sh 'my out/apply.sh' --context ${kindContext(KIND_CLUSTER)}`,
  ]);
  // Only Knative Services: no NetworkPolicy is written, so none is mentioned.
  const knative = [{ bundle: "web", namespace: "platform" }, { bundle: "api", namespace: "platform" }];
  assert.deepEqual(runLines({ applies: knative, pathOf: (file) => join("out", file), knative: ["web", "api"] }).slice(3), [
    "  on a new kind cluster:",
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

test("a bundle placed kubernetes or knative is named with a DNS label: the directory it is written to is that name", async () => {
  const toml = (name, kind) =>
    `[metadata]\nname = "names"\nversion = "0.0.1"\n\n[[bundles]]\nname = ${JSON.stringify(name)}\nkind = "external"\ntier = "cluster"\n\n` +
    `[bundles.external]\nimage = "example.com/x:1"\n\n[[bundles.placements]]\nenv = "local"\nkind = "${kind}"\nmanifest = "x.yaml"\n`;
  // A bundle that holds no channel end, a job that dials nothing declared,
  // was held to no rule: "../escape" was written as a path, out of --out.
  const refused = [
    ["../escape", 'contains "."'],
    ["a/b", 'contains "/"'],
    ["Upper", 'contains "U"'],
    ["a b", 'contains " "'],
    ["x'y", `contains "'"`],
    ["a$(id)", 'contains "$"'],
    ["-lead", "starts or ends with a hyphen"],
    ["", "is empty"],
    ["x".repeat(64), "is 64 characters (at most 63)"],
  ];
  for (const kind of ["kubernetes", "knative"]) {
    for (const [name, why] of refused) {
      await assert.rejects(parseTomlToCluster(toml(name, kind)), (error) => {
        assert.ok(
          error.message.startsWith(`bundle ${JSON.stringify(name)} placement env "local": \`cluster k8s\` writes a "${kind}" placement to a directory named after the bundle`),
          error.message,
        );
        assert.ok(error.message.includes(`so the bundle's name must be a DNS label, but it ${why}`), error.message);
        return true;
      }, `${kind} ${JSON.stringify(name)}`);
    }
    await parseTomlToCluster(toml("ok-name", kind));
  }
});

// ── cluster k8s ───────────────────────────────────────────────────────────

test("cluster k8s writes apply.sh and kind.conf beside the directories, and prints how to run them", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const lines = [];
    const code = await clusterMain(["k8s", "--dir", DEMO, "--env", "local", "--out", out], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(lines.map((line) => line.replaceAll(out, "<out>")), [
      "cloister cluster k8s: wrote <out>/dolt/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/dolt/10-dolt.yaml",
      "cloister cluster k8s: wrote <out>/dolt/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/orders/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/orders/10-orders.yaml",
      "cloister cluster k8s: wrote <out>/orders/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/apply.sh",
      "cloister cluster k8s: wrote <out>/kind.conf",
      "  kubectl apply -n dolt -f <out>/dolt",
      "  kubectl apply -n orders -f <out>/orders",
      "  all of them, in that order: sh <out>/apply.sh [arguments for each kubectl apply]",
      "  on a new kind cluster (kind 0.24 or newer, with its own node image, enforces the NetworkPolicies):",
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
    assert.equal(readFileSync(join(out, KIND_CONFIG), "utf8"), kindConfig([]));
  });
});

test("a run into the same --out writes the two files again, and one it no longer writes is refused", async () => {
  await scratch(async (dir) => {
    const out = join(dir, "out");
    const first = await emitK8sDir({ root: DEMO, env: "local", out });
    assert.deepEqual(first.run, [APPLY_SCRIPT, KIND_CONFIG]);
    assert.ok(!first.files.includes(APPLY_SCRIPT), "files lists the manifests only");
    await emitK8sDir({ root: DEMO, env: "local", out });
    // A kind config under a name a manifest reader takes is not one this run writes.
    writeFileSync(join(out, "kind.yaml"), kindConfig([]));
    await assert.rejects(emitK8sDir({ root: DEMO, env: "local", out }), /holds files this run would not write \(kind\.yaml\)/);
  });
});

test("a refused run writes neither file", async () => {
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
      containers:
        - name: published
          image: example.com/published:1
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
        "so every edge into \"published\" is \"none\". The cluster must publish that node port on host loopback. A kind " +
        "cluster created from <out>/kind.conf does.",
    );
  });
});
