// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The codes MCP's schema fixes for its errors, read from the schema.
//
// JSON-RPC's codes are fixed on an error object (`ParseError`, whose `code` is
// `-32700`), and MCP's own on the `error` of the response the definition
// describes, in one of its `allOf` (`UnsupportedProtocolVersionError`,
// `-32022`). One rule reads both: a definition fixes a code where a property
// named `code` has a `const`, at any depth. The gateway reads each code it
// writes by this rule (`schemaCode`, src/backends.ts), and
// lint:mcp-error-codes reads every code the schema fixes by it, so the two
// agree on what a code is. This module imports nothing, so a rail runs it in
// Node.

/** A JSON value's members, when it is an object that is not an array. */
function members(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The codes `definition` fixes: the `const` of each property named `code`
 * (a `code` member of a `properties` object) whose `const` is an integer, at
 * any depth, in the order the schema writes them.
 */
export function fixedCodes(definition: unknown): number[] {
  const out: number[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const object = members(node);
    if (object === undefined) return;
    const fixed = members(members(object.properties)?.code)?.const;
    if (typeof fixed === "number" && Number.isInteger(fixed)) out.push(fixed);
    for (const value of Object.values(object)) visit(value);
  };
  visit(definition);
  return out;
}
