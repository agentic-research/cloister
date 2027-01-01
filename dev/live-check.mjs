// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/live-check.mjs — what the checks that run what cloister writes share: how they run
// `cloister`, how they wait, and how they say what they found.

import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "bin/cloister.mjs");

/** How the check `name` says what it found: `check` a line that holds or does not, and `ended` its last line and its exit status. */
export function reportOf(name) {
  const failures = [];
  const say = (line) => console.log(`${name}: ${line}`);
  const check = (ok, line) => {
    if (ok) return say(`ok    ${line}`);
    console.error(`${name}: FAIL: ${line}`);
    failures.push(line);
  };
  const ended = (passed) => {
    if (failures.length > 0) {
      console.error(`${name}: ${failures.length} of its checks failed:\n${failures.map((line) => `  - ${line.split("\n")[0]}`).join("\n")}`);
      return 1;
    }
    say(`PASS: ${passed}`);
    return 0;
  };
  return { say, check, failures, ended };
}

/** Runs the CLI in the cluster's directory `dir`, shows what it says, and throws where it fails. */
export const cloisterIn = (dir, env = process.env) => (...args) => {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, cwd: dir });
  const said = `${run.stdout}${run.stderr}`.trim();
  if (said) console.log(said.replace(/^/gm, "    | "));
  if (run.status !== 0) throw new Error(`cloister ${args.slice(0, 2).join(" ")} ended with ${run.status}`);
};

/** What `ask` answers once `enough` holds of it, or its last answer when `ms` have passed. */
export async function until(ms, ask, enough) {
  for (const deadline = Date.now() + ms; ; await new Promise((done) => setTimeout(done, 1000))) {
    const answer = await ask();
    if (enough(answer) || Date.now() > deadline) return answer;
  }
}
