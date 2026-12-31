// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the kind smoke asks the cluster it makes which of the recorded pods it
// refuses in a namespace that cluster k8s wrote (dev/pod-levels.mjs), with a
// stand-in for kubectl.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PODS } from "../../cli/test/fixtures/pod-levels.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";
import { answeredOtherwise, answersOf } from "../pod-levels.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = at("../pod-levels.mjs");
const SMOKE = at("../lowered-kind.sh");
const FORBIDDEN = (name, level = "baseline:v1.37") => `Error from server (Forbidden): error when creating "STDIN": pods "${name}" is forbidden: violates PodSecurity "${level}": asked`;

/**
 * A stand-in for kubectl, in a directory of its own. It is given a List on
 * stdin, and `answer`, a function's text, says of each pod in it, by its
 * place, what the API server does: nothing where it would make the pod, or
 * what it says of one it refuses.
 */
function kubectl(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), "pod-levels-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "kubectl.mjs"), `
    import { readFileSync } from "node:fs";
    import { PODS } from ${JSON.stringify(at("../../cli/test/fixtures/pod-levels.mjs"))};
    const args = process.argv.slice(2);
    const FORBIDDEN = ${FORBIDDEN};
    const { kind, items } = JSON.parse(readFileSync(0, "utf8"));
    for (const [i, pod] of items.entries()) {
      const said = (${answer})(pod, i, { kind, args });
      if (said === undefined) console.log("pod/" + pod.metadata.name);
      else {
        console.error(said);
        process.exitCode = 1;
      }
    }
  `);
  return nodeProgram(join(dir, "kubectl"), join(dir, "kubectl.mjs"));
}

test("the kind smoke asks the cluster it has made, in the namespace of a bundle whose manifest declares none", () => {
  assert.match(readFileSync(SMOKE, "utf8"), /^ {4}node "\$ROOT\/dev\/pod-levels\.mjs" "\$CONTEXT" server$/m);
});

test("each pod is asked for in the namespace, by itself, and none is made", (t) => {
  const pods = Array.from({ length: 12 }, (_, i) => ({ metadata: { labels: { place: String(i) } }, spec: { containers: [{ name: `c${i}` }] } }));
  const where = { context: "kind-x", namespace: "server" };
  const told = answersOf(pods, where, kubectl(t, '(pod, i, more) => JSON.stringify(pod.metadata.name) + " " + JSON.stringify({ ...more, pod })'));
  assert.deepEqual(told.map((line) => JSON.parse(line.slice(line.indexOf(" ")))), pods.map(({ metadata, spec }, i) => ({
    kind: "List", args: ["--context", "kind-x", "create", "--dry-run=server", "-o", "name", "-f", "-"],
    pod: { apiVersion: "v1", kind: "Pod", metadata: { ...metadata, name: `pod-${i}`, namespace: "server" }, spec },
  })));
  assert.deepEqual(answersOf(pods, where, kubectl(t, "(pod, i) => (i === 10 ? FORBIDDEN(pod.metadata.name) : undefined)")), pods.map((_, i) => (i === 10 ? FORBIDDEN("pod-10") : null)));
  // One that nothing is said of is not given the answer of another whose name begins with its own.
  assert.throws(() => answersOf(pods, where, kubectl(t, '(pod, i) => (i === 1 ? "lost" : i === 10 ? FORBIDDEN(pod.metadata.name) : undefined)')),
    new Error(`kubectl says nothing of pod 2 of 12: lost\n${FORBIDDEN("pod-10")}\n`));
  assert.throws(() => answersOf(pods, where, kubectl(t, '(pod, i) => (i > 2 ? "error: no cluster" : undefined)')), new Error(`kubectl says nothing of pod 4 of 12: ${"error: no cluster\n".repeat(9)}`));
  assert.throws(() => answersOf(pods, where, join(tmpdir(), "no-kubectl")), { code: "ENOENT" });
});

test("a pod that the API server answers otherwise than is recorded is named, with what it says", () => {
  const recorded = [{ what: "its node's network", refused: true }, { what: "nothing", refused: false }];
  const refuses = '"its node\'s network": "baseline:v1.37" refuses such a pod, it is recorded, and this API server ';
  const takes = '"nothing": "baseline:v1.37" takes such a pod, it is recorded, and this API server says: ';
  for (const [first, second, said] of [
    [FORBIDDEN("pod-0"), null, []],
    [null, null, [`${refuses}takes it`]],
    [FORBIDDEN("pod-0"), FORBIDDEN("pod-1"), [takes + FORBIDDEN("pod-1")]],
    // Another release's rules, or none of the level's, are not what is recorded.
    [FORBIDDEN("pod-0", "baseline:latest"), null, [`${refuses}says: ${FORBIDDEN("pod-0", "baseline:latest")}`]],
    ['The Pod "pod-0" is invalid: spec', 'The Pod "pod-1" is invalid: spec', [`${refuses}says: The Pod "pod-0" is invalid: spec`, `${takes}The Pod "pod-1" is invalid: spec`]],
  ]) assert.deepEqual(answeredOtherwise(recorded, [first, second]), said);
});

test("the script fails where a recorded pod is answered otherwise, and says how it is called", (t) => {
  const run = (answer, ...args) => {
    const path = kubectl(t, answer).replace(/\/kubectl$/, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${path}:${process.env.PATH}` } });
    return { status, said: stdout.trimEnd(), lines: stderr.trimEnd() };
  };
  const refused = PODS.filter((one) => one.refused).length;
  assert.ok(refused > 30 && refused < PODS.length - 30, "the record holds pods of both kinds");
  const said = (alike) => `${alike} of ${PODS.length} recorded pods are answered in namespace "server" as recorded, ${refused} of them refused`;
  const ALIKE = "(pod, i) => (PODS[i].refused ? FORBIDDEN(pod.metadata.name) : undefined)";
  assert.deepEqual(run(ALIKE, "kind-x", "server"), { status: 0, said: said(PODS.length), lines: "" });
  // A namespace that asks for no level refuses none.
  const none = run("() => undefined", "kind-x", "server");
  assert.deepEqual([none.status, none.said, none.lines.split("\n").length], [1, said(PODS.length - refused), refused]);
  for (const args of [[], ["kind-x"]]) assert.deepEqual(run(ALIKE, ...args), { status: 2, said: "", lines: "usage: node dev/pod-levels.mjs <context> <namespace>" });
});
