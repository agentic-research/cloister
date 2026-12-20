// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The state of each declared skill, read by one function (ADR-0061, amended
// 2026-12-20).
//
// A skill is a directory in the harness's skills directory. A
// `[[gateway.skills]]` row admits one by name and may pin its digest. Three
// callers ask what state each declared skill is in, and all three ask
// `readSkills`:
//
//   - a run (`verifySkills`, ./launch.mjs), which refuses to start on a
//     declared skill that is absent, changed or unreadable;
//   - `cloister run --dry-run`, which says what a run would do, and starts
//     nothing;
//   - `cloister skills list` and `pin`.
//
// Until then the run and `skills list` each decided a skill's state in code of
// their own, and the dry run said nothing of skills, so a dry run could print
// a boundary for a run that refuses to start.
//
// This file reads the directory and nothing else, and states once which
// states a run refuses (`skillRefusal`). It answers for whatever the
// directory holds: a skill with something in it that cannot be read (a link to
// nothing, a file its owner closed, a pipe, a link back into itself) is a
// state, UNREADABLE. It used to end each caller with the filesystem's error
// and no skill named, or in a read that did not return.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * What reads the disk, so a test can stand in for it.
 *
 * @typedef {{readdirSync?: Function, readFileSync?: Function, statSync?: Function}} SkillIo
 */

/**
 * The state of a declared skill:
 *
 *   pinned      in the directory, and its bytes are the ones its row pins
 *   unpinned    in the directory, and its row pins no digest
 *   CHANGED     in the directory, and its bytes are not the ones its row pins
 *   UNREADABLE  in the directory, and something in it cannot be read, so it
 *               has no digest to hold to a pin or to offer as one
 *   ABSENT      not in the directory
 *
 * The three a run refuses are written in capitals wherever they are printed.
 *
 * @typedef {"pinned" | "unpinned" | "CHANGED" | "UNREADABLE" | "ABSENT"} DeclaredSkillState
 */

/**
 * A declared skill as the directory holds it. `pin` is the digest its row
 * declares ("" when it declares none), and `digest` is the one the directory
 * holds now ("" when the skill is absent or cannot be read). `unreadable` is
 * there for an UNREADABLE skill alone: what could not be read, and why.
 *
 * @typedef {{name: string, pin: string, digest: string, state: DeclaredSkillState, unreadable?: string}} DeclaredSkill
 */

/**
 * Where a harness's skills are: `skills` in its state directory.
 *
 * @param {string} stateDir
 */
export function skillsDirOf(stateDir) {
  return join(stateDir, "skills");
}

/**
 * Something in a skill that is not a file's bytes or a directory's entries, so
 * the skill has no digest: the message names the path and what it is.
 */
class NoDigest extends Error {}

/**
 * Canonical digest of a skill directory: a sorted walk of relative paths, each
 * path's bytes folded in after the path itself.
 *
 * Sorted so the digest does not depend on readdir order, and the PATH is folded
 * in alongside the bytes so renaming a file changes the digest — hashing
 * contents alone would let `evil.sh` be renamed to `setup.sh` invisibly.
 *
 * A skill is directories and files, reached through links or not, and the
 * walk reads nothing else. A pipe or a device has no bytes that end, so it is
 * refused before it is opened, where reading one would not return. A link
 * back to a directory the walk is inside has no entries that end: it is known
 * by the directory's device and inode, as `find -L` and fts(3) know a loop,
 * so the walk ends at the link and not at the depth the kernel gives up at.
 * It throws for each, and for whatever the filesystem refuses.
 *
 * @param {string} dir
 * @param {SkillIo} [io]
 */
export function digestSkillDir(dir, io = {}) {
  const rd = io.readdirSync ?? readdirSync;
  const rf = io.readFileSync ?? readFileSync;
  const st = io.statSync ?? statSync;
  /** @type {string[]} */
  const files = [];
  /** A directory as the filesystem numbers it, exactly. */
  const numbered = (/** @type {string} */ path) => {
    const stat = st(path, { bigint: true });
    return { stat, id: `${stat.dev}:${stat.ino}` };
  };
  const walk = (/** @type {string} */ rel, /** @type {string[]} */ inside) => {
    for (const entry of rd(join(dir, rel))) {
      const r = rel ? `${rel}/${entry}` : entry;
      const { stat, id } = numbered(join(dir, r));
      if (stat.isDirectory()) {
        if (inside.includes(id)) throw new NoDigest(`${join(dir, r)} leads back to a directory that holds it`);
        walk(r, [...inside, id]);
      } else if (stat.isFile()) {
        files.push(r);
      } else {
        throw new NoDigest(`${join(dir, r)} is neither a file nor a directory`);
      }
    }
  };
  walk("", [numbered(dir).id]);
  const h = createHash("sha256");
  for (const rel of files.sort()) {
    h.update(rel);
    h.update("\0");
    h.update(rf(join(dir, rel)));
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * A skill directory's digest, or what in it could not be read.
 *
 * The walk follows links: the digest is of the bytes a path leads to. So a
 * link to nothing and a file the user cannot open each end in an error of the
 * filesystem's, and a pipe, a device and a link back into its own directory
 * in one of the walk's. Each is the answer here: the message names the path
 * and the reason. Any other error is not the directory's and is thrown.
 *
 * @param {string} dir
 * @param {SkillIo} [io]
 * @returns {{digest: string, unreadable: string}} one of the two is ""
 */
export function readSkillDigest(dir, io = {}) {
  try {
    return { digest: digestSkillDir(dir, io), unreadable: "" };
  } catch (error) {
    // An error of the filesystem's, or of Node's reading it, carries a code.
    const coded = error instanceof Error && typeof (/** @type {{code?: unknown}} */ (error)).code === "string";
    if (!(error instanceof NoDigest) && !coded) throw error;
    return { digest: "", unreadable: /** @type {Error} */ (error).message };
  }
}

/**
 * The skills in a directory: the name of each entry that is a directory, or a
 * link to one, in one order on every machine.
 *
 * A directory that cannot be listed holds no skill this reads, and neither
 * does an entry that cannot be looked at. A harness runs as the user who asks,
 * so what that user cannot list, it cannot load. Nothing is admitted by this:
 * a declared skill that is not listed is ABSENT, which a run refuses.
 *
 * @param {string} skillsDir
 * @param {SkillIo} io
 * @returns {string[]}
 */
function presentSkills(skillsDir, io) {
  const rd = io.readdirSync ?? readdirSync;
  const st = io.statSync ?? statSync;
  /** @type {string[]} */
  let names;
  try {
    names = rd(skillsDir);
  } catch { // lint-allow-silent: a directory that cannot be listed holds no skill a run can load; a declared one is then ABSENT
    return [];
  }
  return names.filter((name) => {
    try {
      return st(join(skillsDir, name)).isDirectory();
    } catch { // lint-allow-silent: an entry that cannot be looked at (a link to nothing) is no skill; a declared one is then ABSENT
      return false;
    }
  }).sort();
}

/**
 * Read a skills directory against the declared skills.
 *
 * `declared` is each declared skill's state, in the order declared. Only a
 * declared skill is digested: an undeclared one is a name here, and whoever
 * wants its digest (`cloister skills pin`) asks for it (`readSkillDigest`).
 * It throws for nothing the directory holds.
 *
 * @param {string} skillsDir
 * @param {readonly {name: string, digest: string}[]} declared
 *   the `[[gateway.skills]]` rows; the parser refuses a name declared twice
 * @param {SkillIo} [io]
 * @returns {{declared: DeclaredSkill[], undeclared: string[]}}
 */
export function readSkills(skillsDir, declared, io = {}) {
  const present = presentSkills(skillsDir, io);
  const rows = declared.map((row) => {
    if (!present.includes(row.name)) {
      return { name: row.name, pin: row.digest, digest: "", state: /** @type {DeclaredSkillState} */ ("ABSENT") };
    }
    const { digest, unreadable } = readSkillDigest(join(skillsDir, row.name), io);
    if (unreadable) {
      return { name: row.name, pin: row.digest, digest: "", state: /** @type {DeclaredSkillState} */ ("UNREADABLE"), unreadable };
    }
    /** @type {DeclaredSkillState} */
    const state = row.digest === "" ? "unpinned" : row.digest === digest ? "pinned" : "CHANGED";
    return { name: row.name, pin: row.digest, digest, state };
  });
  const names = new Set(declared.map((row) => row.name));
  return { declared: rows, undeclared: present.filter((name) => !names.has(name)) };
}

/**
 * Why a run refuses to start on a declared skill in the state it is in, or
 * null when it does not. This is the one statement of which states refuse a
 * run: a run throws what it returns (`verifySkills`, ./launch.mjs), and
 * `cloister run --dry-run` and `cloister skills list` ask it which skills a
 * run would refuse.
 *
 * @param {Pick<DeclaredSkill, "name" | "pin" | "digest" | "unreadable"> & {state: string}} skill
 * @param {string} skillsDir
 * @returns {string | null}
 */
export function skillRefusal(skill, skillsDir) {
  if (skill.state === "ABSENT") {
    return `skill ${JSON.stringify(skill.name)} is declared in cluster.toml but absent from ` +
      `${skillsDir}. A declared skill that is not there means the run would not be the ` +
      `one the manifest describes (ADR-0061).`;
  }
  if (skill.state === "UNREADABLE") {
    return `skill ${JSON.stringify(skill.name)} cannot be read, so it cannot be verified.\n` +
      `  ${skill.unreadable}\n` +
      `A run loads no declared skill it has not verified (ADR-0061).`;
  }
  if (skill.state === "CHANGED") {
    return `skill ${JSON.stringify(skill.name)} does not match its pin.\n` +
      `  declared: ${skill.pin}\n` +
      `  actual:   ${skill.digest}\n` +
      `Its contents changed under a pin. Re-pin deliberately if that was you ` +
      `(ADR-0061); refusing the run rather than loading unreviewed content.`;
  }
  return null;
}
