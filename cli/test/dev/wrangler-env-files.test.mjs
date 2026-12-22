// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What cloister names `wrangler dev` and writes for it
// (cli/lib/dev/wrangler-env-files.mjs), held to what wrangler binds into a
// Worker. The bindings are read by wrangler's own reader: `getPlatformProxy`
// binds a Worker's variables as `wrangler dev` does (`getVarsForDev`), from
// its config, the files it is named and the environment of its process, in a
// process of the test's own (cli/test/fixtures/wrangler-bound-text.mjs).
// Fixture values only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENV_FILE_SETTINGS, EnvFileError, envFileArgs, envFileText } from "../../lib/dev/wrangler-env-files.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";

const BOUND = fileURLToPath(new URL("../fixtures/wrangler-bound-text.mjs", import.meta.url));

/**
 * Strings wrangler's reader reads as something else, unwritten: a quote of
 * either kind, an escape, an expansion, a comment, an assignment, and a line
 * that reads as one more.
 */
const DOTENV = Object.freeze([
  "'", "`", "a'b", "a`b", "'a", "a'", "`a`", "\\'", "\\`", "\\$", "a\\$b", "\\\\$x", "$1", "\\n",
  "#", " # c", "a=b", "=", "export X", "X=y", "\n", "\nB='x'", "two\n\nlines", "\"q\"", "\"",
]);

/** The config every case binds, and what it binds. */
const CONFIG = 'name = "fixture"\ncompatibility_date = "2025-01-01"\nsend_metrics = false\n\n[vars]\nFROM_CONFIG = "config"\nOVER_CONFIG = "config"\n';
const FROM_CONFIG = Object.freeze({ FROM_CONFIG: "config", OVER_CONFIG: "config" });

/**
 * A machine of the test's own: a home and a temp directory for wrangler, a
 * checkout with its config, and a directory a run writes in.
 */
function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), "wrangler-env-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["home", "tmp", "checkout", "run"]) mkdirSync(join(dir, name));
  writeFileSync(join(dir, "checkout", "wrangler.toml"), CONFIG);
  return { dir, checkout: join(dir, "checkout"), run: join(dir, "run") };
}

/**
 * The text bindings wrangler gives the checkout's Worker, named `files`, run
 * from the checkout with `settings` over a shell that holds a variable of its
 * own.
 */
function bound({ dir, checkout }, files, settings) {
  const out = join(dir, "bound.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [BOUND, out, join(checkout, "wrangler.toml"), ...files], {
    cwd: checkout,
    env: {
      HOME: join(dir, "home"),
      XDG_CONFIG_HOME: join(dir, "home", ".config"),
      TMPDIR: join(dir, "tmp"),
      // Miniflare fetches its request.cf object from Cloudflare unless told not to.
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
      WRANGLER_SEND_METRICS: "false",
      SHELL_ONLY: "from the shell",
      ...settings,
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.status, 0, `${r.error ?? ""}${r.stdout}${r.stderr}`);
  return JSON.parse(readFileSync(out, "utf8"));
}

test("every value the file is written with is bound as written, and only what wrangler cannot carry is refused", (t) => {
  const values = [...AWKWARD, ...DOTENV];
  const written = {};
  const refused = [];
  values.forEach((value, i) => {
    try {
      envFileText({ [`V${i}`]: value });
      written[`V${i}`] = value;
    } catch (error) {
      assert.ok(error instanceof EnvFileError, error);
      refused.push(value);
    }
  });
  // Among these, a carriage return, which dotenv reads as a line feed, and a
  // NUL, which no environment holds.
  assert.deepEqual(refused, values.filter((value) => value.includes("\r") || value.includes("\0")));
  const m = machine(t);
  writeFileSync(join(m.run, "values.env"), envFileText(written));
  const got = bound(m, [join(m.run, "values.env")], ENV_FILE_SETTINGS);
  for (const [name, value] of Object.entries(written)) {
    assert.equal(got[name], value, `${JSON.stringify(value)} is bound as ${JSON.stringify(got[name])}`);
  }
  assert.deepEqual(Object.keys(got).sort(), [...Object.keys(written), ...Object.keys(FROM_CONFIG)].sort());
});

test("wrangler binds the files it is named, a later one over an earlier one and both over the config, and no other file and no variable of its process", (t) => {
  const m = machine(t);
  // What wrangler binds when it is named no file: `.dev.vars`, or `.env` and
  // `.env.local`. Named any, it reads none of them.
  writeFileSync(join(m.checkout, ".dev.vars"), "FROM_DEV_VARS='dev vars'\nOVER='dev vars'\n");
  writeFileSync(join(m.checkout, ".env"), "FROM_DOT_ENV='dot env'\nOVER='dot env'\n");
  writeFileSync(join(m.checkout, ".env.local"), "FROM_DOT_ENV_LOCAL='dot env local'\nOVER='dot env local'\n");
  writeFileSync(join(m.run, "first.env"), envFileText({ OVER: "first", ONLY_FIRST: "first", OVER_CONFIG: "first" }));
  writeFileSync(join(m.run, "second.env"), envFileText({ OVER: "second" }));
  const files = [join(m.run, "first.env"), join(m.run, "second.env"), join(m.run, "missing.env")];
  // The shell's own settings are the opposite of the ones a launch gives, and
  // a launch gives its own over them, as each launcher does.
  const got = bound(m, files, {
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
    ...ENV_FILE_SETTINGS,
  });
  assert.deepEqual(got, { FROM_CONFIG: "config", OVER_CONFIG: "first", OVER: "second", ONLY_FIRST: "first" });
});

test("each setting a launch gives is one wrangler reads: without them, the shell decides whether it binds the files, and the shell's variables", (t) => {
  const m = machine(t);
  writeFileSync(join(m.run, "first.env"), envFileText({ ONLY_FIRST: "first" }));
  const files = [join(m.run, "first.env")];
  // A shell that turns the files off: wrangler binds none of them.
  assert.deepEqual(bound(m, files, { CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" }), FROM_CONFIG);
  // A shell that turns its own variables on: wrangler binds them too.
  const got = bound(m, files, { CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" });
  assert.equal(got.ONLY_FIRST, "first");
  assert.equal(got.SHELL_ONLY, "from the shell");
});

test("a value the reader cannot carry is refused, naming the variable and never the value", () => {
  for (const [value, why] of [
    ["kept\ud800out", "lone surrogate"],
    ["kept\0out", "NUL"],
    ["kept\rout", "carriage return"],
    ["kept out\\", "backslash"],
    ["kept'out`", "both a ' and a `"],
  ]) {
    assert.throws(
      () => envFileText({ FINE: "fine", FIXTURE_NAME: value }),
      (error) => error instanceof EnvFileError && error.message.startsWith("FIXTURE_NAME ") &&
        error.message.includes(why) && !error.message.includes("kept"),
      JSON.stringify(value),
    );
  }
  assert.throws(() => envFileText({ "NOT-A-NAME": "fine" }), (error) => error instanceof EnvFileError && error.message.includes("not an identifier"));
  assert.throws(() => envFileText({ NUMBER: 1 }), (error) => error instanceof EnvFileError && error.message === "NUMBER is not given text, and the file holds only text");
});

test("wrangler dev is named each file by its absolute path, and is never named none", () => {
  assert.deepEqual(envFileArgs(["/a/.env.local", "/b/gateway.env"]), ["--env-file", "/a/.env.local", "--env-file", "/b/gateway.env"]);
  // Named none, it binds .dev.vars, or .env and .env.local, in their place.
  assert.throws(() => envFileArgs([]), EnvFileError);
  // A relative path is read against two directories.
  assert.throws(() => envFileArgs(["gateway.env"]), EnvFileError);
});
