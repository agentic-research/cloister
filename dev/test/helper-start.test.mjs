// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task helper:start` runs the key helper as the vault asks it (ADR-0019,
// amended 2026-12-23): the helper answers only the caller token the vault
// sends, KEK_HELPER_TOKEN, so the task refuses before it builds anything when
// the token is unset or is one the vault would refuse, and then builds the
// helper and runs it requiring a caller token, the vault's. Each run is
// Task's dry run, which reads a task's preconditions and runs none of its
// commands, so no build starts and no helper listens.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The exit status Task ends with when a precondition is not met. */
const PRECONDITION_NOT_MET = 201;

/**
 * `task --dry helper:start` in the checkout, with KEK_HELPER_TOKEN set to
 * `token`, or unset when it is undefined. The environment holds only what
 * Task and Node need to start, so no variable of the shell's reaches it.
 */
function dryStart(token) {
  const env = { PATH: process.env.PATH };
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (token !== undefined) env.KEK_HELPER_TOKEN = token;
  const run = spawnSync("task", ["--dry", "helper:start"], { cwd: REPO, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.error, undefined, `task did not run: ${run.error?.message}`);
  return { status: run.status, stdout: run.stdout, lines: run.stderr.split("\n").filter((line) => line !== "") };
}

test("with KEK_HELPER_TOKEN unset or empty, helper:start says so and builds nothing", () => {
  for (const token of [undefined, ""]) {
    const run = dryStart(token);
    assert.equal(run.status, PRECONDITION_NOT_MET, JSON.stringify(token));
    assert.equal(run.stdout, "");
    assert.deepEqual(run.lines, [
      "task: KEK_HELPER_TOKEN is unset or empty. It is the caller token the vault sends the helper, which answers no request without " +
        'one (ADR-0019, amended 2026-12-23). Make one, for example `export KEK_HELPER_TOKEN="$(openssl rand -hex 32)"`, and ' +
        "give the gateway's host the same token, as the secret its env row KEK_HELPER_TOKEN names",
      'task: Failed to run task "helper:start": task: precondition not met',
    ]);
  }
});

test("with a token the vault would refuse, helper:start says why, repeats no token, and builds nothing", () => {
  // A marker in each token, so a refusal that repeated it would hold it.
  const marker = randomUUID();
  for (const token of [` ${marker}`, `${marker} x`, `${marker},x`, `${marker}=x`, `${marker}\n`]) {
    const run = dryStart(token);
    assert.equal(run.status, PRECONDITION_NOT_MET, JSON.stringify(token));
    assert.deepEqual(run.lines, [
      "task: KEK_HELPER_TOKEN is no bearer token as RFC 6750 §2.1 writes one: letters, digits and - . _ ~ + /, then any " +
        "number of =. The vault would refuse it and send the helper nothing (bearerTokenProblem, vault/src/kek-source.ts)",
      'task: Failed to run task "helper:start": task: precondition not met',
    ]);
    assert.ok(!run.stdout.includes(marker));
  }
});

test("with the vault's token, helper:start builds the helper, then runs it answering that token alone, and prints no token", () => {
  const token = randomUUID();
  const run = dryStart(token);
  assert.equal(run.status, 0, run.lines.join("\n"));
  const start = run.lines.at(-1);
  // The helper is given the token as the one caller "vault", and refuses to
  // start with none (--require-auth). Task echoes the command as written.
  assert.equal(
    start,
    'task: [helper:start] LEYLINE_SIGN_CALLER_TOKENS="vault=$KEK_HELPER_TOKEN" rs/target/release/leyline-sign-helper ' +
      "--bind 127.0.0.1:8786 --foreground --require-auth",
  );
  const build = run.lines.slice(0, -1);
  assert.ok(build.length > 0 && build.every((line) => line.startsWith("task: [rs:sign:helper] ")), build.join("\n"));
  assert.ok(!run.lines.some((line) => line.includes(token)) && !run.stdout.includes(token));
});
