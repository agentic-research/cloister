// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The files `wrangler dev` binds into the gateway's Worker, and how cloister
// writes one.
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
// dotenv-expand, whatever the environment of its own process holds, while two
// of its settings stay as `ENV_FILE_SETTINGS` sets them. That environment is
// the operator's shell's, where either may be set otherwise. It reads each
// file twice: once into the environment of its own process, which it starts
// workerd with (wrangler's startup, and Miniflare's spawn of workerd), and
// once for what it binds.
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
// `cli/test/dev/wrangler-env-files.test.mjs` holds what it writes to what
// wrangler binds, through `getPlatformProxy`, which binds a Worker's
// variables as `wrangler dev` does (`getVarsForDev`) and starts no process
// with them.

import { isAbsolute } from "node:path";

/**
 * Two of wrangler's settings, as the process that runs it is given them: the
 * files it is named are bound, and no variable of its own process is. Its
 * process reads each from its environment, where a file it is named sets
 * neither: one its environment already holds is kept.
 */
export const ENV_FILE_SETTINGS = Object.freeze({
  // "false" binds none of the files named.
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
  // "true" binds every variable of wrangler's own process as well.
  CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
});

/** A refusal of a value wrangler's reader would not read back as written. */
export class EnvFileError extends Error {}

/**
 * wrangler dev's arguments that name the files it binds, in order: a later
 * file's value is bound over an earlier one's, and a file that does not exist
 * gives none. Each is absolute: wrangler reads a path against the directory it
 * starts in, and again against its config's directory when it binds.
 *
 * @param {string[]} files
 * @returns {string[]}
 */
export function envFileArgs(files) {
  if (files.length === 0) {
    throw new EnvFileError("wrangler dev is named no file to bind, and then binds .dev.vars, or .env and .env.local, in their place");
  }
  return files.flatMap((file) => {
    if (!isAbsolute(file)) throw new EnvFileError(`${file} is not absolute, and wrangler reads a path against two directories`);
    return ["--env-file", file];
  });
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
