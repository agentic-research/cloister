// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What cloister names `wrangler dev`, writes for it and reads as it reads
// (cli/lib/dev/wrangler-env-files.mjs), held to what wrangler binds into a
// Worker. The bindings are read by wrangler's own reader: `getPlatformProxy`
// binds a Worker's variables as `wrangler dev` does (`getVarsForDev`), from
// its config, the files it is named and the environment of its process, in a
// process of the test's own, which starts a workerd and stops it
// (cli/test/fixtures/wrangler-bound-text.mjs). wrangler's own command line is
// run too, since Node reads the files named there before wrangler starts.
// Fixture values only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { fstatSync, mkdirSync, mkdtempSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "smol-toml";

import { wranglerBin } from "../../lib/dev/wrangler-bin.mjs";
import {
  ENV_FILE_SETTINGS, EnvFileError, envFileArgs, envFileText, localEnvFile, wranglerReads,
} from "../../lib/dev/wrangler-env-files.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";

const BOUND = fileURLToPath(new URL("../fixtures/wrangler-bound-text.mjs", import.meta.url));

/** This checkout, whose wrangler `wranglerReads` reads with. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** What this checkout's wrangler reads from a file holding `text`. */
async function readAsWrangler(text) {
  return Object.fromEntries(await wranglerReads({ checkout: REPO, text: Buffer.from(text), spawn }));
}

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

test("wranglerReads reads a file as wrangler binds it, whatever the file writes", async (t) => {
  // The forms dotenv reads, each of which reads otherwise than a line's text,
  // and what the file the writer writes reads as.
  const handWritten = [
    "# a comment",
    "export A=1",
    "B: two",
    'C="x#y" # a comment after it',
    "D='single quotes expand $A'",
    "E=${A}-x",
    'F="an escape: \\n"',
    "G='a line",
    "and the next'",
    "H=\\$A",
    "I=  spaces around  ",
    "J=",
    "K=${UNSET:-fallback}",
    "L=${SHELL_ONLY}",
    "M=crlf\r",
    "N='a quote opened and not closed",
    "",
  ].join("\n");
  const written = envFileText(Object.fromEntries([...AWKWARD, ...DOTENV]
    .filter((value) => !value.includes("\r") && !value.includes("\0"))
    .map((value, i) => [`W${i}`, value])));
  const m = machine(t);
  for (const [name, text] of [["hand.env", handWritten], ["written.env", written]]) {
    writeFileSync(join(m.run, name), text);
    const got = bound(m, [join(m.run, name)], { ...ENV_FILE_SETTINGS });
    for (const key of Object.keys(FROM_CONFIG)) delete got[key];
    assert.deepEqual(await readAsWrangler(text), got, name);
  }
});

test("wranglerReads gives the reader the text in a file of yours alone that no name reaches, from its first byte, and the settings alone", async () => {
  /** @type {{links: number, mode: number, text: string, env: object} | undefined} */
  let given;
  const watched = (/** @type {any[]} */ ...args) => {
    const fd = args[2].stdio[0];
    const { nlink, mode, size } = fstatSync(fd);
    const text = Buffer.alloc(size);
    // Read at a position, which moves no offset, so the reader's read is not changed.
    readSync(fd, text, 0, size, 0);
    given = { links: nlink, mode: mode & 0o777, text: text.toString(), env: args[2].env };
    return spawn(...args);
  };
  const read = await wranglerReads({ checkout: REPO, text: Buffer.from("FIXTURE=given\n"), spawn: watched });
  assert.deepEqual(Object.fromEntries(read), { FIXTURE: "given" });
  // No variable of this process: wrangler reads none to read a file, and
  // writes no log of what it read under a home.
  assert.deepEqual(given, {
    links: 0, mode: 0o600, text: "FIXTURE=given\n", env: { ...ENV_FILE_SETTINGS, WRANGLER_WRITE_LOGS: "false" },
  });
});

test("the descriptor wranglerReads gives stands at the text's first byte, for a reader that reads from where it stands", async () => {
  // Where opening /dev/stdin shares the descriptor's offset, as macOS's does,
  // wrangler reads from there.
  const fromWhereItStands = "process.stdout.write(JSON.stringify({ TEXT: require('node:fs').readFileSync(0, 'utf8') }))";
  const standIn = (/** @type {any[]} */ ...args) => spawn(args[0], ["-e", fromWhereItStands], args[2]);
  const read = await wranglerReads({ checkout: REPO, text: Buffer.from("FIXTURE=given\n"), spawn: standIn });
  assert.deepEqual(Object.fromEntries(read), { TEXT: "FIXTURE=given\n" });
});

test("wranglerReads refuses what is not a reading, and names no value", async (t) => {
  // A checkout whose reader is a stand-in that writes `out`, says `said`, and
  // exits with `status`.
  const dir = mkdtempSync(join(tmpdir(), "wrangler-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "cli", "lib", "dev"), { recursive: true });
  const readWith = (/** @type {string} */ out, said = "", status = 0) => {
    writeFileSync(join(dir, "cli", "lib", "dev", "wrangler-read.mjs"),
      `process.stdout.write(${JSON.stringify(out)}); process.stderr.write(${JSON.stringify(said)}); process.exitCode = ${status};\n`);
    return wranglerReads({ checkout: dir, text: Buffer.from("FIXTURE=x\n"), spawn });
  };
  for (const out of ["not a reading: fixture-secret", "[\"fixture-secret\"]", "null", "{\"FIXTURE\":1}", "{\"FIXTURE\":{\"value\":\"fixture-secret\"}}"]) {
    await assert.rejects(readWith(out), (error) => error instanceof EnvFileError &&
      error.message === `the wrangler of ${dir} wrote no reading of the file`, out);
  }
  await assert.rejects(readWith("", "said why\n", 3), (error) => error instanceof EnvFileError &&
    error.message === `the wrangler of ${dir} did not read the file: said why`);
  await assert.rejects(readWith("", "", 3), (error) => error instanceof EnvFileError &&
    error.message === `the wrangler of ${dir} did not read the file: it exited 3`);
  assert.deepEqual(Object.fromEntries(await readWith("{\"FIXTURE\":\"x\"}")), { FIXTURE: "x" });
});

test("the reader refuses a standard input that is not a file, which it may not be able to open by a name", () => {
  // A pipe from Node, which is a socket: Linux opens no socket by its
  // /proc/self/fd name, and wrangler would bind nothing of it, silently.
  const reader = join(REPO, "cli", "lib", "dev", "wrangler-read.mjs");
  const r = spawnSync(process.execPath, [reader], {
    cwd: REPO,
    env: { ...ENV_FILE_SETTINGS, WRANGLER_WRITE_LOGS: "false" },
    input: "FIXTURE=piped\n",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, "", "its standard input is not a file /dev/stdin opens\n"], String(r.error ?? ""));
});

test("the checkout's wrangler.toml declares no `secrets`: declared, wrangler dev binds the names it lists alone, and the variables of its own process, whatever the settings say", (t) => {
  // Each launch's settings, and `wranglerReads`, which passes wrangler no
  // `secrets`, read as `wrangler dev` binds only while the config it runs on
  // declares none (`getVarsForDev`). `secrets` is not inherited: each
  // environment declares its own.
  const m = machine(t);
  writeFileSync(join(m.checkout, "wrangler.toml"), `${CONFIG}\n[secrets]\nrequired = ["LISTED", "SHELL_ONLY"]\n`);
  writeFileSync(join(m.run, "first.env"), envFileText({ LISTED: "listed", UNLISTED: "unlisted" }));
  const got = bound(m, [join(m.run, "first.env")], ENV_FILE_SETTINGS);
  assert.deepEqual(got, { ...FROM_CONFIG, LISTED: "listed", SHELL_ONLY: "from the shell" });
  const shipped = parse(readFileSync(join(REPO, "wrangler.toml"), "utf8"));
  const environments = /** @type {Record<string, Record<string, unknown>>} */ (shipped.env ?? {});
  const declaring = [["its top level", shipped], ...Object.entries(environments).map(([name, table]) => [`[env.${name}]`, table])]
    .filter(([, table]) => Object.hasOwn(/** @type {object} */ (table), "secrets"))
    .map(([where]) => where);
  assert.deepEqual(declaring, [], "the checkout's wrangler.toml declares `secrets`");
});

test("wranglerReads reads with the checkout's own reader, and refuses a checkout without one", async () => {
  await assert.rejects(
    wranglerReads({ checkout: tmpdir(), text: Buffer.from("A=1\n"), spawn }),
    (error) => error instanceof EnvFileError && error.message.includes("wrangler-read.mjs") && !error.message.includes("A=1"),
  );
});

/**
 * A vault dotenv decrypts with `key`, holding `text`: AES-256-GCM, a nonce,
 * the ciphertext and its tag in base64, as dotenv 16's `decrypt` reads one.
 */
function vaultOf(text) {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const sealed = Buffer.concat([nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString("base64");
  return {
    vault: `DOTENV_VAULT_DEVELOPMENT="${sealed}"\n`,
    dotenvKey: `dotenv://:key_${key.toString("hex")}@dotenv.local/vault/.env.vault?environment=development`,
  };
}

test("with DOTENV_KEY set, wrangler binds the vault beside a file in its place: a launch empties it, and refuses a file with a vault beside it", (t) => {
  const m = machine(t);
  const file = join(m.run, "first.env");
  writeFileSync(file, envFileText({ FROM_FILE: "file" }));
  const { vault, dotenvKey } = vaultOf("FROM_VAULT=vault\n");
  writeFileSync(`${file}.vault`, vault);
  // The shell's key, and no setting over it: the vault is bound, the file not.
  const fromShell = bound(m, [file], {
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
    DOTENV_KEY: dotenvKey,
  });
  assert.equal(fromShell.FROM_VAULT, "vault");
  assert.equal(fromShell.FROM_FILE, undefined);
  // The settings over the shell's, as each launch gives them: the file.
  const launched = bound(m, [file], { DOTENV_KEY: dotenvKey, ...ENV_FILE_SETTINGS });
  assert.equal(launched.FROM_FILE, "file");
  assert.equal(launched.FROM_VAULT, undefined);
  // A file a launch names can set DOTENV_KEY before wrangler binds the next
  // one, so a launch names no file with a vault beside it.
  assert.throws(
    () => envFileArgs([file]),
    (error) => error instanceof EnvFileError && error.message.includes(`${file}.vault`) && !error.message.includes(dotenvKey),
  );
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
  const files = [join(m.run, "first.env"), join(m.run, "second.env")];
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

/** A disk that holds these paths and no other. */
const holding = (...paths) => ({ existsSync: (path) => paths.includes(path) });

/** The check that a call is refused with an EnvFileError whose message starts so. */
const refusal = (start) => (error) => error instanceof EnvFileError && error.message.startsWith(start);

test("wrangler dev is named each file by its absolute path, each one that exists, and is never named none", () => {
  const both = holding("/a/.env.local", "/b/gateway.env");
  assert.deepEqual(envFileArgs(["/a/.env.local", "/b/gateway.env"], both), ["--env-file", "/a/.env.local", "--env-file", "/b/gateway.env"]);
  // Named none, it binds .dev.vars, or .env and .env.local, in their place.
  assert.throws(() => envFileArgs([], both), refusal("wrangler dev is named no file to bind"));
  // A relative path is read against two directories.
  assert.throws(() => envFileArgs(["gateway.env"], holding("gateway.env")), refusal("gateway.env is not absolute"));
  // The Node that runs wrangler ends at one that does not exist.
  assert.throws(() => envFileArgs(["/a/.env.local", "/b/gateway.env"], holding("/a/.env.local")), refusal("/b/gateway.env does not exist"));
});

test("wrangler dev is named no file dotenv reads a vault in place of", () => {
  // The vault dotenv reads in a file's place: the file with `.vault` added,
  // or the file itself when its name ends so.
  const beside = holding("/a/.env.local", "/b/gateway.env", "/b/gateway.env.vault");
  assert.deepEqual(envFileArgs(["/a/.env.local"], beside), ["--env-file", "/a/.env.local"]);
  assert.throws(() => envFileArgs(["/a/.env.local", "/b/gateway.env"], beside), refusal("/b/gateway.env.vault is read in place of /b/gateway.env"));
  assert.throws(() => envFileArgs(["/a/secrets.vault"], holding("/a/secrets.vault")), refusal("/a/secrets.vault is named as dotenv names an encrypted vault"));
});

test("a launch that needs no .env.local is given the checkout's, or an empty file where the checkout holds none, and is refused one with a vault beside it either way", () => {
  assert.equal(localEnvFile("/a", holding("/a/.env.local")), "/a/.env.local");
  assert.equal(localEnvFile("/a", holding("/a/.env", "/a/.dev.vars")), devNull);
  for (const held of [["/a/.env.local.vault"], ["/a/.env.local", "/a/.env.local.vault"]]) {
    assert.throws(() => localEnvFile("/a", holding(...held)), refusal("/a/.env.local.vault is read in place of /a/.env.local"));
  }
});

test("wrangler starts in a checkout with no .env.local, and binds none of the files it binds when it is named none", (t) => {
  const m = machine(t);
  writeFileSync(join(m.checkout, ".dev.vars"), "FROM_DEV_VARS='dev vars'\n");
  writeFileSync(join(m.checkout, ".env"), "FROM_DOT_ENV='dot env'\n");
  const wrangler = wranglerBin(REPO);
  assert.ok(wrangler, "the checkout has a wrangler installed");
  // The command line a launch starts, which Node reads before wrangler does.
  // `--version` ends it once wrangler has started.
  const starts = () => {
    const r = spawnSync(process.execPath, [wrangler.bin, ...envFileArgs([localEnvFile(m.checkout)]), "--version"], {
      cwd: m.checkout,
      env: { HOME: join(m.dir, "home"), TMPDIR: join(m.dir, "tmp"), WRANGLER_WRITE_LOGS: "false", ...ENV_FILE_SETTINGS },
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
  };
  const started = { status: 0, stdout: wrangler.version, stderr: "" };
  assert.deepEqual(starts(), started);
  assert.deepEqual(bound(m, [localEnvFile(m.checkout)], ENV_FILE_SETTINGS), FROM_CONFIG);
  // Once the checkout holds one, it is the file wrangler binds.
  writeFileSync(join(m.checkout, ".env.local"), envFileText({ FROM_DOT_ENV_LOCAL: "dot env local" }));
  assert.deepEqual(starts(), started);
  assert.deepEqual(bound(m, [localEnvFile(m.checkout)], ENV_FILE_SETTINGS), { ...FROM_CONFIG, FROM_DOT_ENV_LOCAL: "dot env local" });
});
