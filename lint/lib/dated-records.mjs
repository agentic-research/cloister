// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tracked files that are records of a date: what was decided, planned or
// released then, in the words of then.
//
// A rail that holds the tree to what is true today leaves these out. An ADR
// may quote a command that has since been renamed, and a changelog entry
// names the version a tool had when it was written. Neither is a place a
// person or a tool takes an instruction from, and rewriting one to match
// today would make the record false.
//
// One definition, because two rails read it (lint/doc-invocations.mjs and
// lint/test/pnpm-pin.test.mjs) and a second copy of the list would drift.

import { CHANGELOG, isFragment } from "../changelog-fragments.mjs";

/** True when the tracked path `file` is a dated record. */
export function isDatedRecord(file) {
  return (
    file === CHANGELOG ||
    // An entry CHANGELOG.md does not hold yet (the directory's README says
    // how to write one today, so it is no record).
    isFragment(file) ||
    // Architecture decision records.
    file.startsWith("docs/adr/") ||
    // Dated notes, plans and specs.
    file.startsWith("docs/superpowers/") ||
    // The bead store: every bead and comment, as it was written.
    file.startsWith(".beads/")
  );
}
