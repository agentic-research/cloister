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
 * The arguments of a call of the tool `name`, as its schema reads them. A
 * call whose arguments the schema refuses is refused with `-32602`, MCP's
 * `InvalidParamsError`, whose description names "invalid tool arguments"
 * (MCP 2026-07-28). The refusal names each problem, and the schema bounds how
 * many there are: each array is bounded, and unknown arguments are one
 * problem however many there are (./beads.ts).
 */
export function toolArguments<T extends ServedTool>(name: T, args: unknown): z.infer<(typeof schemas)[T]> {
  const parsed = schemas[name].safeParse(args);
  if (parsed.success) return parsed.data as z.infer<(typeof schemas)[T]>;
  throw new JsonRpcInvocationError(
    INVALID_PARAMS,
    `${name}: invalid arguments: ${issueLines(parsed.error, "arguments").join("; ")}`,
  );
}
