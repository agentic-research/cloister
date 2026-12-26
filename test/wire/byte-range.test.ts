// Which bytes of a content a GET asks for (src/wire/byte-range.ts; RFC 9110
// §13.1.5, §14.1, §14.2).

import { describe, expect, it } from "vitest";
import { asDigest } from "../../src/storage/types.ts";
import { askedBytes } from "../../src/wire/byte-range.ts";
import { digestTag } from "../../src/wire/entity-tag.ts";

const TAG = digestTag(asDigest("ab".repeat(32)));
const SIZE = 10;
/** More digits than a number holds. */
const HUGE = "9".repeat(400);

const asked = (headers: Record<string, string>, size = SIZE) => askedBytes(new Headers(headers), TAG, size);

describe("askedBytes", () => {
  it.each([
    ["the first of its bytes", "bytes=0-0", 0, 1],
    ["the last of them", "bytes=9-9", 9, 10],
    ["some in its middle", "bytes=2-4", 2, 5],
    ["all of them", "bytes=0-9", 0, 10],
    ["all from its first", "bytes=0-", 0, 10],
    ["all from one on", "bytes=7-", 7, 10],
    ["as many as it says at the end", "bytes=-3", 7, 10],
    ["a last byte past the end, which is the end", "bytes=5-10", 5, 10],
    ["a last byte no number holds", `bytes=5-${HUGE}`, 5, 10],
    ["more at the end than there are, which are all", "bytes=-11", 0, 10],
    ["more at the end than a number holds", `bytes=-${HUGE}`, 0, 10],
    ["positions with zeros before them", "bytes=007-08", 7, 9],
    ["the unit in another case", "Bytes=2-4", 2, 5],
    ["the range among a list's empty members", "bytes=, ,\t2-4 ,", 2, 5],
  ])("reads a range that names %s", (_what, range, from, to) => {
    expect(asked({ range })).toEqual({ from, to });
  });

  it.each([
    ["the byte after the last", "bytes=10-"],
    ["bytes past the end", "bytes=10-12"],
    ["a first byte no number holds", `bytes=${HUGE}-`],
    ["none at the end", "bytes=-0"],
    ["a last byte before its first", "bytes=5-4"],
    ["no range", "bytes="],
    ["nothing but a list's empty members", "bytes=, ,"],
    ["neither end", "bytes=-"],
    ["one position", "bytes=5"],
    ["three", "bytes=1-2-3"],
    ["a negative position", "bytes=-5-7"],
    ["a position with a sign", "bytes=+1-2"],
    ["positions that are no decimal digits", "bytes=0x1-a"],
    ["a space within", "bytes=1 - 2"],
    ["a space that is not HTTP's", "bytes=\u00a01-2"],
  ])("answers a range that names %s with none of the content", (_what, range) => {
    expect(asked({ range })).toBe("none");
  });

  it.each([
    ["no range", {}],
    ["a condition and no range", { "if-range": TAG }],
    ["an empty field", { range: "" }],
    ["another unit", { range: "pages=1-2" }],
    ["no unit", { range: "1-2" }],
    ["a unit and no ranges", { range: "bytes" }],
    ["several ranges", { range: "bytes=0-1,4-5" }],
    ["several, though one holds none of it", { range: "bytes=0-1,20-" }],
    ["several, though one is no range", { range: "bytes=0-1,x" }],
  ])("answers a request with %s with the whole", (_what, headers) => {
    expect(asked(headers)).toBe("whole");
  });

  it("reads the range of a request that asks for it of this content", () => {
    expect(asked({ range: "bytes=2-4", "if-range": TAG })).toEqual({ from: 2, to: 5 });
    expect(asked({ range: "bytes=20-", "if-range": TAG })).toBe("none");
  });

  it.each([
    ["another content", `"sha256:${"cd".repeat(32)}"`],
    ["this one by a weak tag, which names no bytes", `W/${TAG}`],
    ["a list of tags, which the field does not take", `${TAG}, ${TAG}`],
    ["whatever there is, which the field does not take", "*"],
    ["a date", "Fri, 25 Dec 2026 00:00:00 GMT"],
    ["nothing", ""],
  ])("answers a range asked for of %s with the whole, whether this one holds it or not", (_what, condition) => {
    expect(asked({ range: "bytes=2-4", "if-range": condition })).toBe("whole");
    expect(asked({ range: "bytes=20-", "if-range": condition })).toBe("whole");
  });

  it.each(["bytes=0-", "bytes=0-4", "bytes=5-", "bytes=-5", "bytes=-0", "bytes=x"])(
    "a content that holds nothing is sent whole to a request for %s",
    (range) => {
      expect(asked({ range }, 0)).toBe("whole");
    },
  );
});
