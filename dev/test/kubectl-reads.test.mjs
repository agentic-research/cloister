// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the kind smoke asks the kubectl it runs what it reads of each recorded
// manifest (dev/kubectl-reads.mjs), with a stand-in for kubectl.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { READS } from "../../cli/test/fixtures/kubectl-reads.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";
import { kubectlReads, readOtherwise } from "../kubectl-reads.mjs";

const SCRIPT = fileURLToPath(new URL("../kubectl-reads.mjs", import.meta.url));
const SMOKE = fileURLToPath(new URL("../lowered-kind.sh", import.meta.url));

/** A directory of its own, with nothing in it. */
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "kubectl-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the kind smoke asks the kubectl it runs, of the cluster it has made", () => {
  assert.match(readFileSync(SMOKE, "utf8"), /^ {2}node "\$ROOT\/dev\/kubectl-reads\.mjs" "\$CONTEXT"$/m);
});

test("each manifest kubectl reads otherwise is named, with what is recorded and what it reads", async () => {
  const reads = Array.from({ length: 8 }, (_, i) => ({ what: `case ${i}`, text: String(i), read: [["ConfigMap", "probe", i]] }));
  const now = { 0: [["ConfigMap", "probe", "0"]], 7: "error: refused" };
  assert.deepEqual(await readOtherwise(reads, async (text) => now[text] ?? reads[text].read), [
    '"case 0": [["ConfigMap","probe",0]] is recorded, and this kubectl gives [["ConfigMap","probe","0"]]',
    '"case 7": [["ConfigMap","probe",7]] is recorded, and this kubectl gives "error: refused"',
  ]);
});

test("kubectl is given a manifest to read and not to apply, and each object it prints is taken", async (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "kubectl.mjs"), `
    import { readFileSync } from "node:fs";
    const print = (name, probe) => console.log(JSON.stringify({ kind: "ConfigMap", metadata: { name }, probe }, null, 4));
    print("asked", process.argv.slice(2));
    print("given", readFileSync(0, "utf8"));
  `);
  assert.deepEqual(await kubectlReads("a: |\n  }\n}\n", "kind-x", nodeProgram(join(dir, "kubectl"), join(dir, "kubectl.mjs"))), [
    ["ConfigMap", "asked", ["--context", "kind-x", "create", "--dry-run=client", "--validate=false", "-o", "json", "-f", "-"]],
    ["ConfigMap", "given", "a: |\n  }\n}\n"],
  ]);
});

test("the script fails where kubectl refuses what is recorded, and says how it is called", (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "kubectl"), "#!/bin/sh\ncat > /dev/null\necho \"error: no $2\" >&2\nexit 1\n", { mode: 0o755 });
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000, env: { PATH: `${dir}:/usr/bin:/bin` } });
    return { status, stdout, lines: stderr.trimEnd().split("\n") };
  };
  const { status, stdout, lines } = run("kind-x");
  assert.deepEqual([status, stdout, lines.length], [1, `0 of ${READS.length} manifests are read as recorded\n`, READS.length]);
  assert.equal(lines[0], '"the value true": [["ConfigMap","probe",true]] is recorded, and this kubectl gives "error: no kind-x"');
  assert.deepEqual(run(), { status: 2, stdout: "", lines: ["usage: node dev/kubectl-reads.mjs <context>"] });
});
