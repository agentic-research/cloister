// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A value written where a person or a shell reads it, whatever characters it
// holds: a word of a command that is printed to be copied, or written into a
// script, and text of someone else's on a terminal or in a comment.

/** What a shell word may hold with no quoting: the characters `shlex.quote` leaves alone. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * `value` as one word of a POSIX shell command, whatever it holds. A word of
 * plain characters is written as it is. Anything else goes in single quotes,
 * which take every character as itself, and a single quote is written by
 * closing them around an escaped one. This is the rule of Python's
 * `shlex.quote`.
 *
 * A NUL is refused: no argument of any command can hold one.
 *
 * @param {string} value
 */
export function shellWord(value) {
  if (typeof value !== "string") throw new TypeError(`a shell word is a string, not ${typeof value}`);
  if (value.includes("\0")) throw new Error(`${JSON.stringify(value)} holds a NUL character, which no command argument can`);
  if (PLAIN_WORD.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `text` in printable ASCII and nothing else: every other UTF-16 unit is
 * written as its `\u` escape. So a terminal acts on none of it, and none of it
 * ends the line it is written on.
 *
 * @param {string} text
 */
export const asciiText = (text) =>
  text.replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
