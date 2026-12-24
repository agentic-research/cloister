// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which file a command's name runs, and whether a file may be run.
//
// A process started by a name runs the first file of that name, in PATH's
// order, that its caller may execute: execvp(3), which Node's spawn asks and
// a shell's own search agrees with. A directory of the name, a file with no
// execute permission and a link to nothing are passed over, and so is an
// entry of PATH that is no directory.
//
// cloister looks a command up before it starts one, to say by name what is
// missing and to grant a confined harness the tree its program lies in. So
// the file found here has to be the one the start will run:
// cli/test/executable.test.mjs holds each answer to spawn's. `which` is a
// program of its own, which a machine may not have, and then its absence
// reads as the command's.

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";

/**
 * Whether `path` names a file this process may run: a regular file, a link's
 * target, that it may execute. A directory is none: permission to execute one
 * is permission to search it.
 *
 * @param {string} path
 * @returns {boolean}
 */
export function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * `name` beneath `directory`, as they are written. `join` and `resolve` drop a
 * `..` with the name before it, and where that name is a link the kernel goes
 * to the directory above what the link names.
 *
 * @param {string} directory
 * @param {string} name
 */
const beneath = (directory, name) => (directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`);

/** @param {string} path */
const absolute = (path) => (isAbsolute(path) ? path : beneath(process.cwd(), path));

/**
 * The file a process started as `command` with `env` runs, as an absolute
 * path, or null when there is none. A command with a slash in it is a path
 * already, and PATH is not read for it. An entry of PATH with no text is the
 * working directory.
 *
 * Two answers are not execvp's. With PATH unset it searches a default the C
 * library chooses, and this finds nothing. At a link that loops, glibc's stops
 * with ELOOP, and this goes on, as a shell does.
 *
 * @param {string} command
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function commandOnPath(command, env) {
  if (command.includes("/")) return isExecutableFile(command) ? absolute(command) : null;
  for (const entry of env.PATH?.split(delimiter) ?? []) {
    const file = beneath(entry === "" ? process.cwd() : absolute(entry), command);
    if (isExecutableFile(file)) return file;
  }
  return null;
}
