// SPDX-License-Identifier: AGPL-3.0-or-later
//
// byte-range — which bytes of a content a GET asks for (Range, RFC 9110
// §14.2), when it asks for them of this content (If-Range, §13.1.5).

import type { EntityTag } from "./entity-tag.ts";

/** Bytes of a content: from `from` up to `to`, the first after them. */
export interface ByteSpan {
  readonly from: number;
  readonly to: number;
}

/** What a field that asks for ranges of bytes begins with. A unit's name is read in any case (§14.1). */
const BYTES = /^bytes=/i;

/** One range of bytes (§14.1.2): `<first>-<last>`, `<first>-` for all from there, or `-<length>` for that many at the end. */
const RANGE = /^[\t ]*(?:([0-9]+)-([0-9]*)|-([0-9]+))[\t ]*$/;

/** A list's member that holds nothing, which is none (§5.6.1). */
const EMPTY = /^[\t ]*$/;

/**
 * The bytes a GET with `headers` asks for of a content that is `size` bytes
 * long and tagged `tag`: one range of it, or "none" when the one range asked
 * for holds none of its bytes, or is not written as a range. A range that
 * runs past the content's end stops there.
 *
 * Any other GET asks for the "whole", or is answered so, as a server may
 * answer any (§14.2): one that names no range, or ranges in another unit, or
 * several; and one whose range is of another content, by its If-Range. A
 * date there names none, since the gateway dates no content. A content that
 * holds nothing has no part to send, so it is sent whole, as Go's net/http
 * sends it.
 */
export function askedBytes(headers: Headers, tag: EntityTag, size: number): ByteSpan | "whole" | "none" {
  const asked = headers.get("range");
  if (asked === null || !BYTES.test(asked) || size === 0) return "whole";
  const of = headers.get("if-range");
  if (of !== null && of !== tag) return "whole";

  const ranges = asked.slice("bytes=".length).split(",").filter((member) => !EMPTY.test(member));
  if (ranges.length > 1) return "whole";
  const range = RANGE.exec(ranges[0] ?? "");
  if (range === null) return "none";
  const [, first, last, length] = range;
  const from = first === undefined ? Math.max(size - Number(length), 0) : Number(first);
  const to = last ? Math.min(Number(last) + 1, size) : size;
  return from < to ? { from, to } : "none";
}
