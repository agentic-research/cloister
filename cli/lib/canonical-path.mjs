// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Confinement paths are policy, not convenience input. A path written two ways
// is refused rather than normalized into a scope nobody wrote: a confinement
// digest commits to each path as written (confinement/v1 §7), and a socket is
// dialed as written (ADR-0051 §5). The host runtime holds the same two rules
// (rs/crates/host-runtime), and test/fixtures/canonical-paths.json holds both
// to one table.

/** What a canonical absolute path is, for a refusal to say. */
export const CANONICAL_PATH_RULE = "from /, with no empty, . or .. segment, no trailing slash and no NUL";

/**
 * A canonical absolute path, in the form realpath(3) returns: from `/`, with
 * no empty, `.` or `..` segment, no trailing slash but the root's, and no NUL.
 * `/run//x`, `/run/./x` and `/run/x/` are other spellings of a path this form
 * writes one way, and the kernel reads a path only to its first NUL.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCanonicalAbsolutePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\0")) return false;
  if (value === "/") return true;
  return value.slice(1).split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * A canonical confinement/v1 §2 prefix: a canonical absolute path, or one
 * other than the root followed by a slash, the spelling the spec's canonical
 * vector gives a directory (`/var/lib/bundle-X/`, beside the file
 * `/etc/hosts`). §2 leaves open whether a prefix must end at a directory (its
 * 2026-08-03 erratum), so both spellings are the spec's.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCanonicalPrefix(value) {
  if (isCanonicalAbsolutePath(value)) return true;
  if (typeof value !== "string" || !value.endsWith("/")) return false;
  const directory = value.slice(0, -1);
  return directory !== "/" && isCanonicalAbsolutePath(directory);
}
