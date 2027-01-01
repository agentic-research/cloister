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

import { KEPT_OUT, PODS } from "../../cli/test/fixtures/pod-levels.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";
import { answeredOtherwise, answersOf, prioritiesOtherwise } from "../pod-levels.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = at("../pod-levels.mjs");
const SMOKE = at("../lowered-kind.sh");
const FORBIDDEN = (name, level = "baseline:v1.37") => `Error from server (Forbidden): error when creating "STDIN": pods "${name}" is forbidden: violates PodSecurity "${level}": asked`;
const KEEPS_OUT = (name, quota = "cloister-cluster-priorities") => `Error from server (Forbidden): error when creating "STDIN": pods "${name}" is forbidden: exceeded quota: ${quota}, requested: pods=1, used: pods=0, limited: pods=0`;
const OWN = ["system-cluster-critical", "system-node-critical"];

/**
 * A stand-in for kubectl, in a directory of its own. It is given a List on
 * stdin, and `answer`, a function's text, says of each pod in it, by its
 * place, what the API server does: nothing where it would make the pod, or
 * what it says of one it refuses. Asked which classes of priority the cluster
 * has, it names `classes`, or fails where that is null.
 */
function kubectl(t, answer, classes = [...OWN, "mine"]) {
  const dir = mkdtempSync(join(tmpdir(), "pod-levels-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "kubectl.mjs"), `
    import { readFileSync } from "node:fs";
    import { PODS } from ${JSON.stringify(at("../../cli/test/fixtures/pod-levels.mjs"))};
    const args = process.argv.slice(2);
    if (args.slice(2).join(" ") === "get priorityclasses -o name") {
      const classes = ${JSON.stringify(classes)};
      if (classes === null) {
        console.error("error: no cluster");
        process.exit(1);
      }
      console.log(classes.map((name) => "priorityclass.scheduling.k8s.io/" + name).join("\\n"));
      process.exit();
    }
    const FORBIDDEN = ${FORBIDDEN};
    const KEEPS_OUT = ${KEEPS_OUT};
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
  const recorded = [{ what: "its node's network", by: 'violates PodSecurity "baseline:v1.37"' }, { what: "nothing", by: null }];
  const refuses = '"its node\'s network": it is recorded that such a pod is refused (violates PodSecurity "baseline:v1.37"), and this API server ';
  const takes = '"nothing": it is recorded that such a pod is taken, and this API server says: ';
  for (const [first, second, said] of [
    [FORBIDDEN("pod-0"), null, []],
    [null, null, [`${refuses}takes it`]],
    [FORBIDDEN("pod-0"), FORBIDDEN("pod-1"), [takes + FORBIDDEN("pod-1")]],
    // Another release's rules, or none of the level's, are not what is recorded.
    [KEEPS_OUT("pod-0"), null, [`${refuses}says: ${KEEPS_OUT("pod-0")}`]],
    [FORBIDDEN("pod-0", "baseline:latest"), null, [`${refuses}says: ${FORBIDDEN("pod-0", "baseline:latest")}`]],
    ['The Pod "pod-0" is invalid: spec', 'The Pod "pod-1" is invalid: spec', [`${refuses}says: The Pod "pod-0" is invalid: spec`, `${takes}The Pod "pod-1" is invalid: spec`]],
  ]) assert.deepEqual(answeredOtherwise(recorded, [first, second]), said);
});

test("a class of priority that the cluster has for its own is one that cluster k8s keeps a bundle's pods out of, and the other way round", (t) => {
  const told = (classes) => prioritiesOtherwise("kind-x", kubectl(t, "() => undefined", classes));
  assert.deepEqual(told([...OWN, "mine", "not-system-mine"]), []);
  assert.deepEqual(told([...OWN, "system-disk-critical"]), ['"system-disk-critical": this cluster has such a class of priority for its own, and CLUSTER_PRIORITIES does not name it']);
  assert.deepEqual(told([OWN[0]]), ['"system-node-critical": CLUSTER_PRIORITIES names it, and this cluster has no such class of priority']);
  assert.throws(() => prioritiesOtherwise("kind-x", join(tmpdir(), "no-kubectl")), { code: "ENOENT" });
  assert.throws(() => told(null), new Error("kubectl does not list the cluster's classes of priority: error: no cluster\n"));
});

test("the script fails where a recorded pod is answered otherwise, or a class of priority is, and says how it is called", (t) => {
  const run = (answer, { args = ["kind-x", "server"], classes } = {}) => {
    const path = kubectl(t, answer, classes).replace(/\/kubectl$/, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${path}:${process.env.PATH}` } });
    return { status, said: stdout.trimEnd(), lines: stderr.trimEnd() };
  };
  const byLevel = PODS.filter((one) => one.refused).length;
  assert.ok(byLevel > 30 && byLevel < PODS.length - 30, "the record holds pods of both kinds");
  assert.equal(KEPT_OUT.length, OWN.length);
  const [every, refused] = [PODS.length + OWN.length, byLevel + OWN.length];
  const said = (alike) => `${alike} of ${every} recorded pods are answered in namespace "server" as recorded, ${refused} of them refused`;
  const beside = (last) => `(pod, i) => (i < PODS.length ? (PODS[i].refused ? FORBIDDEN(pod.metadata.name) : undefined) : ${last})`;
  const ALIKE = beside("KEEPS_OUT(pod.metadata.name)");
  assert.deepEqual(run(ALIKE), { status: 0, said: said(every), lines: "" });
  // A namespace that asks for no level and has no quota refuses none.
  const none = run("() => undefined");
  assert.deepEqual([none.status, none.said, none.lines.split("\n").length], [1, said(every - refused), refused]);
  // One with no quota takes two pods, and one with another quota refuses them by that.
  for (const last of ["undefined", 'KEEPS_OUT(pod.metadata.name, "theirs")']) {
    const { status, said: told, lines } = run(beside(last));
    assert.deepEqual([status, told, lines.split("\n").length], [1, said(every - OWN.length), OWN.length], last);
  }
  const { status, said: told, lines } = run(ALIKE, { classes: [OWN[1]] });
  assert.deepEqual([status, told, lines.split(": ")[0]], [1, said(every), '"system-cluster-critical"']);
  for (const args of [[], ["kind-x"]]) assert.deepEqual(run(ALIKE, { args }), { status: 2, said: "", lines: "usage: node dev/pod-levels.mjs <context> <namespace>" });
});
