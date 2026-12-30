// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the kind smoke asks the kubectl it runs what it reads of each recorded
// manifest, and of manifests made by chance (dev/kubectl-reads.mjs), with a
// stand-in for kubectl.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { generated } from "../../cli/test/fixtures/generated-manifests.mjs";
import { READS } from "../../cli/test/fixtures/kubectl-reads.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";
import { generatedOtherwise, kubectlReads, recordedOtherwise } from "../kubectl-reads.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = at("../kubectl-reads.mjs");
const SMOKE = at("../lowered-kind.sh");

const configMap = (name, probe) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name, namespace: "default" }, probe });

/** A directory with nothing in it, which goes when the test ends. */
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "kubectl-reads-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A stand-in for kubectl, in a directory of its own. It reads the files of the
 * directory it is given in the order of their names, as `reads`, a function's
 * text, makes objects of one. It prints them as kubectl does, and where that
 * throws, it goes on, and names the file on stderr.
 */
function kubectl(t, reads) {
  const dir = directory(t);
  writeFileSync(join(dir, "kubectl.mjs"), `
    import { readFileSync, readdirSync } from "node:fs";
    import { manifestObjects } from ${JSON.stringify(at("../../cli/lib/cluster/manifest-objects.mjs"))};
    import { READS } from ${JSON.stringify(at("../../cli/test/fixtures/kubectl-reads.mjs"))};
    const args = process.argv.slice(2);
    const print = (object) => console.log(JSON.stringify(object, null, 4));
    const reads = ${reads};
    for (const file of readdirSync(args.at(-1)).sort()) {
      const path = args.at(-1) + "/" + file;
      const text = readFileSync(path, "utf8");
      try {
        if (file.endsWith(".json")) print(JSON.parse(text));
        else reads(text);
      } catch (error) {
        console.error("error parsing " + path + ": " + error.message);
        process.exitCode = 1;
      }
    }
  `);
  return nodeProgram(join(dir, "kubectl"), join(dir, "kubectl.mjs"));
}

test("the kind smoke asks the kubectl it runs, of the cluster it has made", () => {
  assert.match(readFileSync(SMOKE, "utf8"), /^ {2}node "\$ROOT\/dev\/kubectl-reads\.mjs" "\$CONTEXT"$/m);
});

test("kubectl is given manifests to read and not to apply, and what it makes of each is told apart", async (t) => {
  const stand = kubectl(t, `(text) => {
    if (text === "args") print({ args: args.slice(0, -1) });
    for (const probe of text.matchAll(/[0-9]/g)) print({ kind: "ConfigMap", probe: probe[0] });
    if (text.includes("refused")) throw new Error("no " + text);
  }`);
  const none = kubectl(t, "() => { console.error('error: no cluster'); process.exit(1); }");
  const { TMPDIR } = process.env;
  const temp = directory(t);
  t.after(() => {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
  });
  process.env.TMPDIR = temp;
  const found = await kubectlReads(["12", "", "refused", "3 and refused", "args", "a: |\n  }\n4"], "kind-x", stand);
  const [refused, partly] = found.splice(2, 2);
  assert.deepEqual(found, [
    [{ kind: "ConfigMap", probe: "1" }, { kind: "ConfigMap", probe: "2" }], [],
    [{ args: ["--context", "kind-x", "create", "--dry-run=client", "--validate=false", "-o", "json", "-f"] }], [{ kind: "ConfigMap", probe: "4" }],
  ]);
  assert.match(refused, /^error parsing \/\S*\/000002\.yaml: no refused$/);
  assert.match(partly, /^error parsing \/\S*\/000003\.yaml: no 3 and refused$/, "one it reads in part is one it refuses");
  await assert.rejects(kubectlReads(["1", "2"], "kind-x", none), new Error("kubectl has read 0 of 2 manifests: error: no cluster\n"));
  assert.deepEqual(readdirSync(temp), [], "it leaves no file");
});

test("each recorded manifest that kubectl reads otherwise is named, with what is recorded and what it reads", async () => {
  const reads = ["a", "b", "c"].map((text, i) => ({ what: `case ${text}`, text, read: [["ConfigMap", "probe", i]] }));
  const now = { a: [configMap("probe", "0")], b: [configMap("probe", 1)], c: "error: refused" };
  assert.deepEqual(await recordedOtherwise(reads, async (texts) => texts.map((text) => now[text])), [
    '"case a": [["ConfigMap","probe",0]] is recorded, and this kubectl gives [["ConfigMap","probe","0"]]',
    '"case c": [["ConfigMap","probe",2]] is recorded, and this kubectl gives "error: refused"',
  ]);
});

test("each manifest made by chance that cloister reads is asked about, and one that kubectl reads otherwise is named", async () => {
  const of = (value) => `{apiVersion: v1, kind: ConfigMap, metadata: {name: probe}, probe: ${value}}`;
  const asked = [];
  const now = { 1: [configMap("probe", 1)], "-0.0": [configMap("probe", 0)], 2: [configMap("probe", "2")], 3: [configMap("other", 3)], 4: [], 5: "error: refused" };
  assert.deepEqual(await generatedOtherwise([...["1", "-0.0", "[", "2", "!!int 2", "3", "4", "5"].map(of), ""], async (texts) => texts.map((text) => {
    asked.push(text);
    return now[/probe: (\S+)\}/.exec(text)?.[1]] ?? [];
  })), {
    read: 6,
    refused: 1,
    otherwise: [
      `${JSON.stringify(of(2))}: cloister reads [{"apiVersion":"v1","kind":"ConfigMap","probe":2,"metadata":{"name":"probe"}}], and this kubectl [{"apiVersion":"v1","kind":"ConfigMap","probe":"2","metadata":{"name":"probe"}}]`,
      `${JSON.stringify(of(3))}: cloister reads [{"apiVersion":"v1","kind":"ConfigMap","probe":3,"metadata":{"name":"probe"}}], and this kubectl [{"apiVersion":"v1","kind":"ConfigMap","probe":3,"metadata":{"name":"other"}}]`,
      `${JSON.stringify(of(4))}: cloister reads [{"apiVersion":"v1","kind":"ConfigMap","probe":4,"metadata":{"name":"probe"}}], and this kubectl []`,
    ],
  });
  assert.deepEqual(asked, [...["1", "-0.0", "2", "3", "4", "5"].map(of), ""], "what cloister refuses is not asked about");
});

test("the script fails where a manifest is read otherwise, recorded or made by chance, and says how it is called", (t) => {
  /** Run the script with a kubectl that reads each manifest as is recorded or as cloister does, and `change`s it. */
  const run = (change, ...args) => {
    const path = kubectl(t, `(text) => {
      const recorded = READS.find((one) => one.text === text)?.read.map(([kind, name, probe]) => ({ kind, metadata: { name }, probe }));
      for (const object of recorded ?? manifestObjects(text, "m")) print((${change})(object));
    }`).replace(/\/kubectl$/, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${path}:${process.env.PATH}` } });
    return { status, said: stdout.trimEnd().split("\n"), lines: stderr.trimEnd().split("\n") };
  };
  const alike = run("(object) => object", "kind-x", "2", "0.01");
  assert.deepEqual([alike.status, alike.lines], [0, [""]]);
  assert.equal(alike.said[0], `${READS.length} of ${READS.length} recorded manifests are read as recorded`);
  const [, alone, all] = /^([0-9]+) of ([0-9]+) manifests made by chance \(seed 2\) are read as cloister reads them, and this kubectl refuses 0 more$/.exec(alike.said[1]);
  assert.equal(alone, all);
  assert.ok(Number(all) > 100, all);
  // One recorded, and some made by chance.
  const recorded = run('(object) => (object.probe === "2001-12-14T21:59:43Z" ? { ...object, probe: 1 } : object)', "kind-x", "2", "0.01");
  assert.deepEqual([recorded.status, recorded.lines], [1, ['"the value 2001-12-14T21:59:43Z": [["ConfigMap","probe","2001-12-14T21:59:43Z"]] is recorded, and this kubectl gives [["ConfigMap","probe",1]]']]);
  assert.equal(recorded.said[0], `${READS.length - 1} of ${READS.length} recorded manifests are read as recorded`);
  const made = run('(object) => (object.metadata?.name.startsWith("merges-") ? { ...object, probe: [] } : object)', "kind-x", "2", "0.01");
  assert.equal(made.status, 1);
  assert.equal(made.said[0], alike.said[0]);
  const merges = generated(2, { merges: 80 }).map((text) => `${JSON.stringify(text)}: cloister reads [`);
  assert.ok(made.lines.length > 5, made.lines[0]);
  for (const line of made.lines) assert.ok(merges.some((start) => line.startsWith(start)) && line.includes(', and this kubectl [{"apiVersion":"v1","kind":"ConfigMap","probe":[]'), line);
  assert.equal(made.said[1], `${Number(all) - made.lines.length} of ${all} manifests made by chance (seed 2) are read as cloister reads them, and this kubectl refuses 0 more`);
  for (const args of [[], ["kind-x", "one"], ["kind-x", "1", "0"], ["kind-x", "1", "many"]]) {
    assert.deepEqual(run("(object) => object", ...args), { status: 2, said: [""], lines: ["usage: node dev/kubectl-reads.mjs <context> [seed [times]]"] });
  }
});
