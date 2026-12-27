// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task helper:start` runs the key helper as the vault asks it (ADR-0019,
// amended 2026-12-23 and 2026-12-26): the helper answers only the caller token
// the vault sends, KEK_HELPER_TOKEN, gives the vault its key, and signs
// nothing. So the task refuses before it builds anything when the token is
// unset or is one the vault would refuse, and then builds the helper and runs
// it requiring a caller token, the vault's, and a signing list, one that
// allows nothing.
//
// What the task runs is read from Task's dry run, which reads a task's
// preconditions and runs none of its commands, so no build starts and no
// helper listens at 8786. What the helper does when it is run so is asked of
// the helper: the one the gate builds from the commit it pins, at a port of
// the test's own, with keys made here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { stopGroup } from "../../cli/lib/child-processes.mjs";
import { freePort } from "../../cli/test/cluster/free-ports.mjs";
import { taskGraph, tasksRun } from "../../lint/lib/taskfiles.mjs";
import { sandbox } from "../../lint/lib/workerd-run.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The helper `rs:sign:host` builds. The task builds the same crate for release. */
const HELPER = join(REPO, "rs", "target", "debug", "leyline-sign-helper");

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

test("with the vault's token, helper:start builds the helper, then runs it answering that token alone and signing nothing, and prints no token", () => {
  const token = randomUUID();
  const run = dryStart(token);
  assert.equal(run.status, 0, run.lines.join("\n"));
  const start = run.lines.at(-1);
  // The helper is given the token as the one caller "vault", and a signing
  // list for no caller it knows. It refuses to start with no token
  // (--require-auth) and with no list (--require-sign-allow). Task echoes the
  // command as written.
  assert.equal(
    start,
    'task: [helper:start] LEYLINE_SIGN_CALLER_TOKENS="vault=$KEK_HELPER_TOKEN" LEYLINE_SIGN_SIGN_ALLOW="nobody=none:" ' +
      "rs/target/release/leyline-sign-helper --bind 127.0.0.1:8786 --foreground --require-auth --require-sign-allow",
  );
  const build = run.lines.slice(0, -1);
  assert.ok(build.length > 0 && build.every((line) => line.startsWith("task: [rs:sign:helper] ")), build.join("\n"));
  assert.ok(!run.lines.some((line) => line.includes(token)) && !run.stdout.includes(token));
});

/** The command `task helper:start` runs the helper with, as Task writes it. */
function startCommand() {
  const written = "task: [helper:start] ";
  const line = dryStart(randomUUID()).lines.at(-1);
  assert.ok(line.startsWith(written), line);
  return line.slice(written.length);
}

/** `text` with `to` in the one place it holds `from`. */
function changed(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected ${JSON.stringify(from)} once in ${JSON.stringify(text)}`);
  return text.replace(from, () => to);
}

/**
 * Two keys of the test's, each in a file the helper's keystore reads, in a
 * directory removed when the test ends. The helper gives what a file holds
 * without the CR and LF that end it (ADR-0014), so a key here is 32 bytes
 * whose last is neither, and its file ends in a line end. The helper refuses
 * a /resolve list that names what reads as a signing key, `-sk` for one, so
 * the directory is not one of TMPDIR's, whose names are random after a dash.
 */
function keys(t) {
  const dir = sandbox("key-helper.");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = (name) => {
    const bytes = Buffer.concat([randomBytes(31), Buffer.of(0xff)]);
    writeFileSync(join(dir, name), Buffer.concat([bytes, Buffer.from("\n")]), { mode: 0o600 });
    return { url: `file://${join(dir, name)}`, bytes };
  };
  return { dir, vaults: key("vaults"), another: key("another") };
}

/**
 * Run the helper by `command`, the task's, until the test ends: the gate's
 * build at a port of its own, given what the task reads from the shell, the
 * vault's token and the keys /resolve may answer for. Returns where it
 * answers, or how it ended before it did.
 */
async function helperBy(t, command, { token, resolves, home }) {
  const port = await freePort();
  const own = changed(changed(command, "rs/target/release/leyline-sign-helper", '"$HELPER"'), "127.0.0.1:8786", `127.0.0.1:${port}`);
  const child = spawn("sh", ["-c", own], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: home, HELPER, KEK_HELPER_TOKEN: token, LEYLINE_SIGN_RESOLVE_ALLOW: resolves },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  t.after(() => stopGroup(child));
  let wrote = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { wrote += text; });
  const at = `http://127.0.0.1:${port}`;
  let ended;
  const exit = once(child, "exit").then(([code, signal]) => { ended = { code, signal }; });
  const deadline = Date.now() + 20_000;
  while (ended === undefined) {
    if (await fetch(`${at}/healthz`).then((answer) => answer.ok, () => false)) return { at };
    assert.ok(Date.now() < deadline, `the helper answered nothing in 20 seconds:\n${wrote}`);
    await Promise.race([exit, wait(50)]);
  }
  return { ended, wrote };
}

/** What the helper answers `caller`, a token or none, that asks for the bytes of the key at `url`. */
async function resolve(at, url, caller) {
  const headers = caller === undefined ? {} : { authorization: `Bearer ${caller}` };
  const answer = await fetch(`${at}/resolve?url=${encodeURIComponent(url)}`, { headers });
  return { status: answer.status, bytes: Buffer.from(await answer.arrayBuffer()) };
}

/** The status the helper answers `caller`, a token or none, that asks it to sign with the key at `url`. */
async function sign(at, url, caller) {
  const headers = { "content-type": "application/json", ...(caller === undefined ? {} : { authorization: `Bearer ${caller}` }) };
  const body = JSON.stringify({ url, alg: "ed25519", payload_b64: randomBytes(16).toString("base64url") });
  const answer = await fetch(`${at}/sign`, { method: "POST", headers, body });
  await answer.arrayBuffer();
  return answer.status;
}

test("the helper, run as helper:start runs it, gives the vault its key, signs with no key, and answers no other caller", { timeout: 60_000 }, async (t) => {
  const { dir, vaults, another } = keys(t);
  const token = randomUUID();
  const { at, wrote } = await helperBy(t, startCommand(), { token, resolves: vaults.url, home: dir });
  assert.ok(at, `the helper ended before it answered:\n${wrote}`);

  const given = await resolve(at, vaults.url, token);
  assert.equal(given.status, 200);
  assert.ok(given.bytes.equals(vaults.bytes), "the bytes /resolve answers are the key's, without its file's line end");
  assert.equal((await resolve(at, another.url, token)).status, 403);

  assert.equal(await sign(at, vaults.url, token), 403);
  assert.equal(await sign(at, another.url, token), 403);

  for (const caller of [undefined, randomUUID()]) {
    assert.equal((await resolve(at, vaults.url, caller)).status, 401);
    assert.equal(await sign(at, vaults.url, caller), 401);
  }
});

test("it is the signing list helper:start gives that refuses, and the helper does not start without one", { timeout: 60_000 }, async (t) => {
  const { dir, vaults, another } = keys(t);
  const shell = { token: randomUUID(), resolves: vaults.url, home: dir };
  const unlisted = changed(startCommand(), 'LEYLINE_SIGN_SIGN_ALLOW="nobody=none:" ', "");

  const refused = await helperBy(t, unlisted, shell);
  assert.deepEqual(refused.ended, { code: 2, signal: null }, refused.wrote);
  assert.match(refused.wrote, /--require-sign-allow is set but LEYLINE_SIGN_SIGN_ALLOW is unset/);

  // The same requests, of a helper that requires no list: it signs with a key
  // /resolve would not give. Once ley-line-open's helper refuses here, the
  // task has no list to give (ADR-0019, amended 2026-12-26).
  const open = await helperBy(t, changed(unlisted, " --require-sign-allow", ""), shell);
  assert.ok(open.at, `the helper ended before it answered:\n${open.wrote}`);
  assert.equal(await sign(open.at, vaults.url, shell.token), 200);
  assert.equal(await sign(open.at, another.url, shell.token), 200);
  assert.equal((await resolve(open.at, another.url, shell.token)).status, 403);
});

test("the gate builds the helper these tests run before it runs them, from the commit it pins", () => {
  const graph = taskGraph(REPO);
  assert.ok(tasksRun(graph, "test:node").has("rs:sign:host"), "test:node runs rs:sign:host");
  assert.deepEqual(graph.get("rs:sign:host")?.cmds, ["cargo build -p leyline-sign"]);
});
