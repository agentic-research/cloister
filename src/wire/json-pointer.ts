// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A JSON Pointer (RFC 6901): a text that names one value of a JSON document,
// by the members and the indexes on the way to it. A declaration writes one
// where a tool's answer holds a value the gateway keeps (`AttestedTool`,
// manifest/cloister.capnp).

import { canonicalDecimalValue } from "./decimal.ts";

/** Why `text` is no JSON Pointer (RFC 6901 §3), or undefined where it is one. */
export function pointerProblem(text: string): string | undefined {
  if (text !== "" && !text.startsWith("/")) return 'it does not begin with "/"';
  if (text.split("~").slice(1).some((after) => !after.startsWith("0") && !after.startsWith("1"))) {
    return 'a "~" in it is followed by neither "0" nor "1"';
  }
  return undefined;
}

/**
 * The value `pointer` names in `document`, or undefined where it names none: a
 * member an object does not have, an index past an array's last ("-" is always
 * one), a step into a value that is neither (RFC 6901 §4). `pointer` is one
 * `pointerProblem` finds no fault with.
 */
export function atPointer(document: unknown, pointer: string): unknown {
  return pointer.split("/").slice(1).reduce<unknown>((value, token) => {
    // "~1" is read before "~0", so "~01" is "~1" and not "/".
    const name = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(value)) {
      const index = canonicalDecimalValue(name);
      return index === null ? undefined : value[index];
    }
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, name)) return undefined;
    return (value as Record<string, unknown>)[name];
  }, document);
}
