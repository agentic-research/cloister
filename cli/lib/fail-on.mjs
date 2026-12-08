// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/fail-on.mjs — `--fail-on <kinds>`, for each command that has it.
//
// A command that reports findings exits 0 when it could report them, whatever
// they say. `--fail-on` names the kinds a caller will not accept, and the
// command then exits with `EXIT_FINDINGS`. The flag is parsed and counted the
// same way wherever it appears. Which kinds a command has is the command's.

/**
 * The exit code when a finding of a `--fail-on` kind is reported. Distinct
 * from 1 (the check could not run) and 2 (it was called wrongly), so a CI job
 * can tell "the inputs disagree" from "the checker broke".
 */
export const EXIT_FINDINGS = 3;

/** `--fail-on` was given a value that names no kind, or one the command does not have. */
export class FailOnError extends Error {}

/**
 * The kinds a `--fail-on` value names: a comma list, each one of `kinds`.
 *
 * @param {string} text the flag's value
 * @param {readonly string[]} kinds the kinds the command has
 * @param {Readonly<Record<string, string>>} [retired] kinds the command had
 *   and no longer has, each with why. One of these is refused with its
 *   reason, so a caller that names it learns what changed.
 * @returns {string[]} each named kind once, in the order given
 */
export function parseFailOn(text, kinds, retired = {}) {
  const named = text.split(",").map((k) => k.trim()).filter(Boolean);
  if (named.length === 0) throw new FailOnError(`--fail-on needs one or more of ${kinds.join(", ")}`);
  for (const kind of named) {
    if (Object.hasOwn(retired, kind)) throw new FailOnError(`--fail-on "${kind}" is retired: ${retired[kind]}`);
    if (!kinds.includes(kind)) throw new FailOnError(`--fail-on "${kind}" is not one of ${kinds.join(", ")}`);
  }
  return [...new Set(named)];
}

/**
 * How many findings of each named kind there are, as `--fail-on` reports
 * them: "2 undeclared, 1 unknown". A kind with none is left out.
 *
 * @param {Array<{kind: string}>} findings
 * @param {string[]} failOn
 */
export function failingCounts(findings, failOn) {
  return failOn
    .map((kind) => [kind, findings.filter((f) => f.kind === kind).length])
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${n} ${kind}`)
    .join(", ");
}
