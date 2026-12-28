// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whether a value read from JSON is an object.

/** Whether `value` is a JSON object: neither null nor an array, each of which `typeof` calls an object too. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
