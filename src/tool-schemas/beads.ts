// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MCP tool input schemas for the bead_* family. Source of truth is here
// (zod) — the JSON Schema shipped to MCP clients via `tools/list` is
// codegenned from these by `gen/build-tool-schemas.mjs`. Closes
// cloister-7ca96c (manifest↔handler schema drift class).
//
// Why zod and not raw JSON Schema:
// - Type-couples to the handler signature (`z.infer<typeof X>` is the
//   handler's args type). Drift becomes a TS error, not a silent wire
//   mismatch.
// - One source. The previous `inputSchemaJson` strings in cloister.capnp
//   could disagree with what the handler actually accepts — nothing
//   checked.
// - zod v4's built-in `z.toJSONSchema()` emits MCP-compatible JSON
//   Schema (Draft 7) directly — no third-party converter needed.
//
// Schemas are strict: what `tools/list` gives says `additionalProperties:
// false`, and a call that names an argument the schema does not is refused,
// so a typo'd flag is not silently ignored. `toolArguments` (./arguments.ts)
// reads a call's arguments by these, and refuses text no UTF-8 encodes
// (ADR-0003, amended 2026-12-26); the bead_create orchestrator does before it
// writes anything (ADR-0006, amended 2026-12-22).
//
// Every array is bounded. A check reports each element it refuses, so an
// array with no bound costs what the caller sends: a request of two million
// refused elements is two million problems, and a gigabyte to hold them. An
// array is checked against its bound first, so one over it is one problem,
// whatever it holds.

import * as z from "zod";

import { MAX_DECLARED_ORIGINS, MAX_ORIGIN_URI_LENGTH, UNNAMED_ORIGIN } from "../wire/origin.ts";

/** The most labels a bead carries. */
export const MAX_LABELS = 64;

/**
 * A tool's arguments: an object of these properties and no other. zod's own
 * refusal of an unknown key lists every key the call names that the schema
 * does not, so a call naming a million is a message of a million; this one
 * names the first and counts the rest.
 */
function toolArgs<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) => issue.code === "unrecognized_keys"
      ? `unknown argument ${JSON.stringify(issue.keys[0])}${issue.keys.length > 1 ? ` and ${issue.keys.length - 1} more` : ""}`
      : undefined,
  });
}

/** The repository whose store a call reaches: the store is named by it. */
const repo = z.string().min(1);

const state = z.enum(["open", "in_progress", "done", "blocked"]);

// Priority: 0 (highest) through 4 (lowest). `int().min().max()` emits
// `{type:"integer",minimum:0,maximum:4}` on the wire — validation is
// identical to the legacy `enum:[0,1,2,3,4]` form and clients render
// it as a numeric range cleanly.
const priority = z.number().int().min(0).max(4);

const labels = z.array(z.string()).max(MAX_LABELS);

export const beadCreate = toolArgs({
  repo,
  title:       z.string(),
  description: z.string().optional(),
  priority:    priority.optional(),
  labels:      labels.optional(),
  created_by:  z.string().optional(),
  // The sources the calling peer declares the bead's content came from,
  // attributed to that peer (ADR-0065 phase 1). Caller input written to the
  // attestation row, so bounded (threat model §21.5): a declaration over the
  // bounds is refused, not cut.
  origins:     z.array(z.string().min(1).max(MAX_ORIGIN_URI_LENGTH)).max(MAX_DECLARED_ORIGINS)
    .describe(`The sources the bead's content comes from, each a URI. Add ${UNNAMED_ORIGIN.uri} when there are others you cannot name.`)
    .optional(),
});

export const beadUpdate = toolArgs({
  repo,
  id:          z.string(),
  title:       z.string().optional(),
  description: z.string().optional(),
  state:       state.optional(),
  priority:    priority.optional(),
  labels:      labels.optional(),
  notes:       z.string().optional(),
});

// Where a page of beads starts: the `nextCursor` a result gave, the id of the
// last bead it returned. The store reads the beads after that one (./beads.ts,
// `BeadStore.page`), as MCP's list methods read a `cursor`.
const cursor = z.string().min(1)
  .describe("The nextCursor a previous call's result gave: the call returns the beads after it.");

export const beadSearch = toolArgs({
  repo,
  query:  z.string(),
  cursor: cursor.optional(),
});

export const beadList = toolArgs({
  repo,
  state:  state.optional(),
  cursor: cursor.optional(),
});

export const beadClose = toolArgs({
  repo,
  id:   z.string(),
});

export const beadComment = toolArgs({
  repo,
  id:     z.string(),
  body:   z.string(),
  author: z.string().optional(),
});

export const schemas = {
  bead_create:  beadCreate,
  bead_update:  beadUpdate,
  bead_search:  beadSearch,
  bead_list:    beadList,
  bead_close:   beadClose,
  bead_comment: beadComment,
} as const;
