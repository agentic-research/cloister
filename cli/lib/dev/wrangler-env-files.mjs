// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The files `wrangler dev` binds into the gateway's Worker, how cloister
// writes one, and how it reads one.
//
// wrangler dev takes a Worker's variables from files. Named none, it binds
// `.dev.vars` when one exists, and `.env` and `.env.local` when none does
// (wrangler 4, `getVarsForDev`), so what it bound turned on which files
// existed: the `.dev.vars` a harness run wrote dropped every value of
// `.env.local`, the vault's key among them. So each launch of the gateway's
// Worker names its files (`envFileArgs`), and wrangler binds those and no
// other, a later file's value over an earlier one's. Named any, it reads no
// `.dev.vars` at all.
//
// It reads each with dotenv and then expands `$` in what it read with
// dotenv-expand, whatever the environment of its own process holds, while its
// settings stay as `ENV_FILE_SETTINGS` sets them. That environment is the
// operator's shell's, where each may be set otherwise. It reads each file
// twice: once into the environment of its own process, which it starts
// workerd with (wrangler's startup, and Miniflare's spawn of workerd), and
// once for what it binds. Where `DOTENV_KEY` is set, dotenv reads an
// encrypted vault in a file's place, `<file>.vault` (dotenv 16, `config`),
// and the first read can set it: a variable its environment holds is kept
// over a file's value, but not one held empty. So the settings empty it, and
// a launch names no file with a vault beside it (`refuseVault`), so each file is
// bound as written.
//
// Node reads each file too, before wrangler starts. It looks for `--env-file`
// among a program's arguments as well as its own. It sets none of a file's
// values for one it finds there, but it takes `NODE_OPTIONS` from the file, and
// ends with status 9 at a file that does not exist. wrangler's bin is a Node
// program, and it starts another with the same arguments. So a launch names
// only files that exist (`envFileArgs`), and one that needs no `.env.local`
// names an empty file where the checkout holds none (`localEnvFile`): named no
// file, wrangler binds the ones above.
//
// `envFileText` writes a file that reader reads as the values it is given.
// Each value is quoted, and each `$` is written `\$`, which dotenv-expand
// expands nothing at and reads as `$`. What the reader cannot carry is
// refused, naming the variable and never its value: a lone surrogate, which a
// file of UTF-8 cannot hold; a NUL, which no environment holds, so a
// `wrangler dev` named it fails to start workerd; a carriage return, which
// dotenv reads as a line feed; a value that ends in a backslash, which
// escapes the closing quote; and one that holds both a `'` and a backtick,
// since dotenv reads no quote that keeps both.
//
// `wranglerReads` reads a file's text as `wrangler dev` binds it, with the
// wrangler it runs: the checkout's own, by the function it binds with, in a
// process of its own (./wrangler-read.mjs). `cloister dev bootstrap` reads
// `.env.local` through it, so no second reader says what the file holds.
//
// `cli/test/dev/wrangler-env-files.test.mjs` holds both to what wrangler
// binds, through `getPlatformProxy`, which binds a Worker's variables as
// `wrangler dev` does (`getVarsForDev`), in a workerd it starts and stops.

import { closeSync, existsSync as nodeExistsSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { isRecord } from "../../../src/wire/json-object.ts";
import { runInGroup } from "../child-processes.mjs";

/**
 * Wrangler's settings, as the process that runs it is given them: the files
 * it is named are bound, no variable of its own process is, and no encrypted
 * vault is read in a file's place. Its process reads each from its
 * environment. A file it is named sets neither of the first two, since a
 * variable the environment holds is kept, but it can set `DOTENV_KEY`, which
 * is held empty, so a file with a vault beside it is refused too (`refuseVault`).
 */
export const ENV_FILE_SETTINGS = Object.freeze({
  // "false" binds none of the files named.
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
  // "true" binds every variable of wrangler's own process as well.
  CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
  // Set, dotenv reads `<file>.vault`, decrypted with it, in each file's place.
  DOTENV_KEY: "",
});

/**
 * A refusal of a file a launch cannot name to wrangler, or of a value its
 * reader would not read back as written.
 */
export class EnvFileError extends Error {}

/**
 * The encrypted vault dotenv reads in `file`'s place where `DOTENV_KEY` is
 * set: `<file>.vault`, or the file itself when its name ends `.vault` (dotenv
 * 16, `_vaultPath`).
 *
 * @param {string} file
 */
function vaultOf(file) {
  return file.endsWith(".vault") ? file : `${file}.vault`;
}

/**
 * Refuse a file dotenv would read an encrypted vault in place of, since a file
 * wrangler is named can set `DOTENV_KEY`.
 *
 * @param {string} file
 * @param {{existsSync?: (path: string) => boolean}} [io]
 * @throws {EnvFileError}
 */
export function refuseVault(file, { existsSync = nodeExistsSync } = {}) {
  const vault = vaultOf(file);
  if (vault === file) {
    throw new EnvFileError(`${file} is named as dotenv names an encrypted vault, which it reads as one where DOTENV_KEY is set, and a file wrangler is named can set it`);
  }
  if (existsSync(vault)) {
    throw new EnvFileError(`${vault} is read in place of ${file} where DOTENV_KEY is set, and a file wrangler is named can set it: remove ${vault}, so ${file} is bound as written`);
  }
}

/**
 * wrangler dev's arguments that name the files it binds, in order: a later
 * file's value is bound over an earlier one's. Each is absolute: wrangler
 * reads a path against the directory it starts in, and again against its
 * config's directory when it binds. Each is read as written (`refuseVault`).
 * And each exists, since the Node that runs wrangler ends at one that does not.
 *
 * @param {string[]} files
 * @param {{existsSync?: (path: string) => boolean}} [io]
 * @returns {string[]}
 * @throws {EnvFileError}
 */
export function envFileArgs(files, { existsSync = nodeExistsSync } = {}) {
  if (files.length === 0) {
    throw new EnvFileError("wrangler dev is named no file to bind, and then binds .dev.vars, or .env and .env.local, in their place");
  }
  return files.flatMap((file) => {
    if (!isAbsolute(file)) throw new EnvFileError(`${file} is not absolute, and wrangler reads a path against two directories`);
    refuseVault(file, { existsSync });
    if (!existsSync(file)) throw new EnvFileError(`${file} does not exist, and the Node that runs wrangler ends at a file it is named that does not`);
    return ["--env-file", file];
  });
}

/**
 * The file a launch that needs no `.env.local` names for it: the checkout's,
 * or an empty one (`/dev/null`) where the checkout holds none. One with a
 * vault beside it is refused whether or not it is there.
 *
 * @param {string} checkout
 * @param {{existsSync?: (path: string) => boolean}} [io]
 * @returns {string}
 * @throws {EnvFileError}
 */
export function localEnvFile(checkout, { existsSync = nodeExistsSync } = {}) {
  const file = resolve(checkout, ".env.local");
  refuseVault(file, { existsSync });
  return existsSync(file) ? file : devNull;
}

/**
 * A file that holds `text` and has no name: made in a directory of its own,
 * readable by you alone, and unlinked with it before anything is written to
 * it. So what it holds is under no name at any time, and it is gone once the
 * last descriptor of it is closed. It is written at positions, which move no
 * offset, so one that reads the descriptor starts at its first byte.
 *
 * @param {Uint8Array} text
 * @returns {number} a descriptor of it, open to read and write, which the caller closes
 */
function unnamedFile(text) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-env-"));
  /** @type {number} */
  let fd;
  try {
    fd = openSync(join(dir, "text"), "wx+", 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    for (let at = 0; at < text.length;) at += writeSync(fd, text, at, text.length - at, at);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

/**
 * What `wrangler dev`, run in `checkout`, binds from a file that holds `text`
 * and is named alone: each name it gives a value, with the value wrangler
 * reads, `$` expanded. The checkout's own wrangler reads it, by the function
 * `wrangler dev` binds with (./wrangler-read.mjs, the copy in `checkout`), in
 * a process of its own with the settings each launch gives it. The text is
 * given to it as its standard input, a file under no name (`unnamedFile`), and
 * the values come back over a pipe, so neither is written anywhere a name
 * reaches, and a refusal names no value. Whether a launch would bind a file
 * at all is `envFileArgs`'s to say.
 *
 * @param {{checkout: string, text: Uint8Array, spawn: Function, stop?: AbortSignal,
 *          existsSync?: (path: string) => boolean}} options
 * @returns {Promise<Map<string, string>>}
 * @throws {EnvFileError}
 */
export async function wranglerReads({ checkout, text, spawn, stop, existsSync = nodeExistsSync }) {
  const reader = join(checkout, "cli", "lib", "dev", "wrangler-read.mjs");
  if (!existsSync(reader)) {
    throw new EnvFileError(`${checkout} holds no ${reader}, which reads a file with the checkout's wrangler: run the cloister of that checkout`);
  }
  const stdin = unnamedFile(text);
  let ran;
  try {
    ran = await runInGroup(process.execPath, [reader], {
      spawn,
      cwd: checkout,
      env: {
        // The settings, and no other variable: wrangler reads none to read a
        // file, and expands `$` with none of them, as `wrangler dev` does.
        ...ENV_FILE_SETTINGS,
        // wrangler writes each message it logs, one it does not show too,
        // into a file under its own config directory unless this says not to.
        WRANGLER_WRITE_LOGS: "false",
      },
      stdin,
      stdout: "capture",
      stderr: "capture",
      stop,
    });
  } finally {
    closeSync(stdin);
  }
  if (ran.status !== 0) {
    const why = ran.stderr.trim() || (ran.signal === null ? `it exited ${ran.status}` : `it ended by ${ran.signal}`);
    throw new EnvFileError(`the wrangler of ${checkout} did not read the file: ${why}`);
  }
  /** @type {unknown} */
  let read;
  try {
    read = JSON.parse(ran.stdout);
  } catch {
    // Not the parser's message: it quotes what it was given, which holds values.
    read = null;
  }
  if (!isRecord(read) || Object.values(read).some((value) => typeof value !== "string")) {
    throw new EnvFileError(`the wrangler of ${checkout} wrote no reading of the file`);
  }
  return new Map(Object.entries(/** @type {Record<string, string>} */ (read)));
}

/** A name the file writes: an identifier, as the gateway reads one. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The text of a file wrangler's reader reads as `values`, a line each, in
 * their order.
 *
 * @param {Record<string, string>} values
 * @returns {string}
 * @throws {EnvFileError} naming the first variable the reader would not read
 *   back as written, and why
 */
export function envFileText(values) {
  return Object.entries(values).map(([name, value]) => `${name}=${quoted(name, value)}\n`).join("");
}

/**
 * One value as the file writes it: in single quotes, or in backticks when it
 * holds a `'`, with each `$` written `\$`.
 *
 * @param {string} name @param {string} value
 */
function quoted(name, value) {
  if (!NAME.test(name)) throw new EnvFileError(`${JSON.stringify(name)} is not an identifier, which is the name the file writes`);
  if (typeof value !== "string") throw new EnvFileError(`${name} is not given text, and the file holds only text`);
  if (!value.isWellFormed()) throw new EnvFileError(`${name} holds a lone surrogate, which a file of UTF-8 cannot hold`);
  if (value.includes("\0")) throw new EnvFileError(`${name} holds a NUL, which wrangler dev puts in the environment it starts workerd with, and no environment holds one`);
  if (value.includes("\r")) throw new EnvFileError(`${name} holds a carriage return, which wrangler's reader reads as a line feed`);
  if (value.endsWith("\\")) throw new EnvFileError(`${name} ends in a backslash, which wrangler's reader reads as escaping the closing quote`);
  const quote = !value.includes("'") ? "'" : !value.includes("`") ? "`" : null;
  if (quote === null) throw new EnvFileError(`${name} holds both a ' and a \`, and wrangler's reader reads no quote that keeps both`);
  return `${quote}${value.replaceAll("$", () => "\\$")}${quote}`;
}
