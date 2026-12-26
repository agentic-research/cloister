// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The integration matrix (dev/integration-test.sh, `task cluster:test`) runs
// two sibling images by themselves and asks each over HTTP. Each port it
// publishes is on this machine's loopback, as the compose file publishes one
// (`publishedPort`, cli/lib/cluster/http-networks.mjs; ADR-0078 §5).
//
// The first phase runs here whole, with a docker, a curl and a task of the
// test's own on its PATH: the docker writes down what it is asked and runs
// nothing. So what is held is what the script gives docker, not its text.
//
// Run with:
//   node --test dev/test/integration-matrix.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";

import { publishedPort } from "../../cli/lib/cluster/http-networks.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";

const SCRIPT = resolve(import.meta.dirname, "../integration-test.sh");

/** The sibling checkouts the script asks for, by the variable that names each. */
const CHECKOUTS = ["CLOISTER_DIR", "NOTME_DIR", "MACHE_DIR", "ROSARY_DIR", "LLO_DIR"];

/**
 * An argument by which `docker run` may give a container a port of its host's,
 * or the host's network: -p or -P, alone, among short flags written together,
 * or with its value after it, and --publish, --publish-all, --net and
 * --network.
 */
const REACHED_BY = /^(-[a-z]*p|--publish|--net)/i;

test("the integration matrix publishes each image it asks over HTTP on this machine's loopback, and no other port", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "integration-matrix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, asked] = [join(dir, "bin"), join(dir, "asked")];
  for (const name of [bin, ...CHECKOUTS.map((c) => join(dir, c))]) mkdirSync(name);
  const program = (name, text) => {
    writeFileSync(join(dir, `${name}.cjs`), text);
    nodeProgram(join(bin, name), join(dir, `${name}.cjs`));
  };
  program("docker", `require("node:fs").appendFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log("0.0.0");\n`);
  // A JSON answer, which is what the script asks of the daemon's.
  program("curl", 'console.log("{}");\n');
  program("task", "process.exit(1);\n");

  const { stdout } = await promisify(execFile)("bash", [SCRIPT], {
    timeout: 80_000,
    env: {
      ...process.env,
      ...Object.fromEntries(CHECKOUTS.map((c) => [c, join(dir, c)])),
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      LOG_DIR: join(dir, "log"),
      NOTME_SMOKE_PORT: "28788",
      LLO_SMOKE_PORT: "28384",
      SKIP_BUILDS: "1",
      SKIP_PHASE_B: "1",
    },
  });
  for (const image of ["notme", "ley-line-open", "mache", "rosary", "cloister"]) assert.ok(stdout.includes(`[STEP-A-smoke] OK      ${image}: `), `the script did not ask ${image}:\n${stdout}`);

  const runs = readFileSync(asked, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)).filter(([command]) => command === "run");
  const given = runs.flatMap((args) => args.flatMap((arg, i) => (REACHED_BY.test(arg) ? [[arg, args[i + 1]]] : [])));
  assert.deepEqual(given, [["-p", publishedPort(28788, 8788)], ["-p", publishedPort(28384, 8384)]]);
});
