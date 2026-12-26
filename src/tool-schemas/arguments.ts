// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A call's arguments, read by its tool's schema: the schema the tool's
// `tools/list` entry is generated from (gen/build-tool-schemas.mjs), so a
// call is held to what the client was given.
//
// The gateway reads the arguments of the tools it serves itself, the bead
// store's (./beads.ts). Every other tool's arguments are read where the tool
// is served: an upstream reads its own.

import type { z } from "zod";

import { INVALID_PARAMS, JsonRpcInvocationError, issueLines } from "../backends.ts";
import { schemas } from "./beads.ts";

/** A tool the gateway serves itself, and whose arguments it reads. */
export type ServedTool = keyof typeof schemas;

/** The tools the gateway serves itself, each with the schema it reads a call's arguments by. */
export const servedToolSchemas: { readonly [T in ServedTool]: (typeof schemas)[T] } = schemas;

/** Whether `name` is a tool the gateway serves itself. */
export function isServedTool(name: string): name is ServedTool {
  return Object.hasOwn(schemas, name);
}

/**
 * The arguments of a call of the tool `name`, as its schema reads them, each
 * text in them one that UTF-8 encodes. Any other call is refused with
 * `-32602`, MCP's `InvalidParamsError`, whose description names "invalid tool
 * arguments" (MCP 2026-07-28). The refusal names each problem, and the schema
 * bounds how many there are: each array is bounded, and unknown arguments are
 * one problem however many there are (./beads.ts).
 */
export function toolArguments<T extends ServedTool>(name: T, args: unknown): z.infer<(typeof schemas)[T]> {
  const parsed = schemas[name].safeParse(args);
  const problems = parsed.success ? unencodable(parsed.data) : issueLines(parsed.error, "arguments");
  if (parsed.success && problems.length === 0) return parsed.data as z.infer<(typeof schemas)[T]>;
  throw new JsonRpcInvocationError(INVALID_PARAMS, `${name}: invalid arguments: ${problems.join("; ")}`);
}

/**
 * A problem for each text in `value` that no UTF-8 encodes, by where it is:
 * one that holds a lone surrogate, which JSON writes as an escape (`"\ud800"`).
 * A store keeps text as UTF-8, so it could only keep other text in its place,
 * and a bead's row would not be the bead its digest is over (ADR-0003, amended
 * 2026-12-26).
 */
function unencodable(value: unknown, at: readonly string[] = []): string[] {
  if (typeof value === "string") {
    return value.isWellFormed() ? [] : [`${at.join(".")}: holds a lone surrogate, which no UTF-8 encodes`];
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, member]) => unencodable(member, [...at, key]));
}
