// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whether a value read from JSON is an object, and what it holds by a name.

/** Whether `value` is a JSON object: neither null nor an array, each of which `typeof` calls an object too. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What the object `value` holds by the name `name`, or undefined where it holds
 * nothing by it, or is no object. A name comes from a document, and one that
 * every object inherits (`constructor`, `toString`) finds nothing.
 */
export function ownMember(value: unknown, name: unknown): unknown {
  return isRecord(value) && typeof name === "string" && Object.hasOwn(value, name) ? value[name] : undefined;
}
