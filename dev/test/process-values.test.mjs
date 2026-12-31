// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a process was started with, held to what cluster.toml declares for its
// bundle (dev/process-values.mjs). The kind smoke runs it on a container's
// /proc/1/cmdline and /proc/1/environ (dev/lowered-kind.sh).
//
// Run with:
//   node --test dev/test/process-values.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { declaredProcess, processFindings } from "../process-values.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../process-values.mjs");

const CLUSTER = `[metadata]
name = "process-values"
version = "0.0.1"

[[bundles]]
name = "server"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/server:1"
entryPoint = "/server"
args = ["--listen=\${CLOISTER_ADDR_http}", "--admin", "\${CLOISTER_ADDR_admin}"]

[[bundles.external.env]]
name = "LISTEN"
value = "\${CLOISTER_ADDR_http}"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.ports]]
name = "admin"
port = 9090
appProtocol = "art.http"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "server.yaml"

[[bundles]]
name = "app"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/app:1"
entryPoint = "/bin/app"
args = ["serve", "$(FIRST)", "", "no"]

[[bundles.external.env]]
name = "FIRST"
value = "first"

[[bundles.external.env]]
name = "SERVER_URL"
connection = "server"

[[bundles.external.env]]
name = "TOKEN"
secret = "app-token"
secretKey = "token"

[[bundles.external.env]]
name = "EMPTY"
value = ""

[[bundles.external.env]]
name = "PASSWORD"
value = "not-a-secret"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "app.yaml"

[[bundles.placements.secrets]]
variable = "PASSWORD"
secret = "app-password"

[[bundles]]
name = "image-start"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/app:1"
args = ["serve"]

[[connections]]
from = "app"
name = "server"
appProtocol = "art.http"

[[connections.targets]]
env = "local"
bundle = "server"
port = "http"
`;

/** What /proc gives for a command line or an environment: each entry followed by a NUL. */
const proc = (entries) => Buffer.concat(entries.flatMap((e) => [Buffer.isBuffer(e) ? e : Buffer.from(e, "utf8"), Buffer.from([0])]));

const DECLARED = Object.freeze({ argv: ["/bin/app", "serve", "$(FIRST)", "", "no"], env: [["FIRST", "first"], ["EMPTY", ""]] });
// What kubelet gives a container besides what its bundle declares.
const GIVEN = ["PATH=/usr/bin", "HOSTNAME=app-1", "KUBERNETES_SERVICE_HOST=10.96.0.1"];

test("a bundle's process is its entry point, its args, and each env row whose value cluster.toml states", async () => {
  const cluster = await parseTomlToCluster(CLUSTER);
  // A row bound to a connection or a secret is given its value by the
  // placement, and so is one that this placement reads from a secret.
  assert.deepEqual(declaredProcess(cluster, "app", "local"), DECLARED);
  assert.deepEqual(declaredProcess(cluster, "app", "elsewhere"), { ...DECLARED, env: [...DECLARED.env, ["PASSWORD", "not-a-secret"]] });
  assert.throws(() => declaredProcess(cluster, "image-start", "local"), /^Error: bundle "image-start" declares no entryPoint: its command line starts with the image's own, which cluster\.toml does not state$/);
  assert.throws(() => declaredProcess(cluster, "nope", "local"), /^Error: cluster\.toml declares no bundle "nope"$/);
  // An address token is the address its placement gives the port there
  // (ADR-0078 §5): a pod listens on every address for a port peers reach,
  // and on its loopback for one nobody may.
  assert.deepEqual(declaredProcess(cluster, "server", "local"), {
    argv: ["/server", "--listen=0.0.0.0:8080", "--admin", "127.0.0.1:9090"],
    env: [["LISTEN", "0.0.0.0:8080"]],
  });
  assert.throws(() => declaredProcess(cluster, "server", "prod"), /^Error: bundle "server" in env "prod", where it is not placed: args\[0\] names the address of port "http", which no placement gives here \(ADR-0078 §5\)$/);
});

test("a process that holds every value as declared has nothing to report", () => {
  assert.deepEqual(processFindings(DECLARED, proc(DECLARED.argv), proc([...GIVEN, "FIRST=first", "EMPTY="])), []);
  // A value's bytes are compared, whatever they are.
  const odd = ["two\nlines", "é", String.fromCodePoint(0x1f600), "a=b"];
  const declared = { argv: ["/bin/app", ...odd], env: odd.map((value, i) => [`V${i}`, value]) };
  assert.deepEqual(processFindings(declared, proc(declared.argv), proc(declared.env.map(([n, v]) => `${n}=${v}`))), []);
});

test("each value that differs is named, with what cluster.toml declares and what the process holds", () => {
  // kubelet expanded a reference, a YAML 1.1 reader read "no" as a boolean,
  // and a variable was left out or given another value.
  const findings = processFindings(DECLARED, proc(["/bin/app", "serve", "first", "", "false"]), proc([...GIVEN, `EMPTY=x${String.fromCodePoint(0x85)}y`]));
  assert.deepEqual(findings, [
    'argv[2]: cluster.toml declares "$(FIRST)", and the process holds "first"',
    'argv[4]: cluster.toml declares "no", and the process holds "false"',
    'env FIRST: cluster.toml declares "first", and the process has no variable of that name',
    'env EMPTY: cluster.toml declares "", and the process holds "x\\u0085y"',
  ]);
});

test("an argument too many or too few is counted, bytes that are not UTF-8 are shown in hex, and a name is held once", () => {
  assert.deepEqual(processFindings(DECLARED, proc(DECLARED.argv.slice(0, 4)), proc(["FIRST=first", "EMPTY="])), [
    "the process was started with 4 arguments, and cluster.toml declares 5",
  ]);
  assert.deepEqual(processFindings(DECLARED, proc([...DECLARED.argv, "more"]), proc(["FIRST=first", "EMPTY="])), [
    "the process was started with 6 arguments, and cluster.toml declares 5",
  ]);
  const bytes = proc(["/bin/app", Buffer.from([0x73, 0xff]), "$(FIRST)", "", "no"]);
  assert.deepEqual(processFindings(DECLARED, bytes, proc(["FIRST=first", "FIRST=again", "EMPTY"])), [
    'argv[1]: cluster.toml declares "serve", and the process holds the bytes 73ff, which are not UTF-8',
    "env FIRST: the process holds 2 variables of that name",
    'env EMPTY: cluster.toml declares "", and the process holds the name with no value',
  ]);
  // What /proc gives ends with a NUL. Anything else was not read from there.
  assert.throws(() => processFindings(DECLARED, Buffer.from("/bin/app"), proc([])), /^Error: the command line does not end with a NUL, as \/proc gives it$/);
});

test("run as a command, it exits 1 and names each difference, and exits 0 when there is none", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-process-values-"));
  try {
    writeFileSync(join(dir, "cluster.toml"), CLUSTER);
    writeFileSync(join(dir, "cmdline"), proc(DECLARED.argv));
    writeFileSync(join(dir, "environ"), proc([...GIVEN, "FIRST=first", "EMPTY="]));
    const run = () => spawnSync(process.execPath, [SCRIPT, join(dir, "cluster.toml"), "app", "local", join(dir, "cmdline"), join(dir, "environ")], { encoding: "utf8" });
    const held = run();
    assert.equal(held.status, 0, held.stderr);
    assert.equal(held.stdout, 'ok: "app"\'s process holds its 5 arguments and 2 declared variables as cluster.toml declares them\n');

    writeFileSync(join(dir, "cmdline"), proc(["/bin/app", "serve", "first", "", "no"]));
    const expanded = run();
    assert.equal(expanded.status, 1);
    assert.equal(expanded.stderr, '"app"\'s process does not hold what cluster.toml declares:\n  argv[2]: cluster.toml declares "$(FIRST)", and the process holds "first"\n');

    const usage = spawnSync(process.execPath, [SCRIPT, join(dir, "cluster.toml")], { encoding: "utf8" });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /^usage: node dev\/process-values\.mjs <cluster\.toml> <bundle> <env> <cmdline file> <environ file>\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
