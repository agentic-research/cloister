// The tag an answer's content is named by, and the requests that name it
// (src/wire/entity-tag.ts; RFC 9110 §8.8.3, §13.1.2).

import { describe, expect, it } from "vitest";
import { asDigest } from "../../src/storage/types.ts";
import { digestTag, namesTag } from "../../src/wire/entity-tag.ts";

const TAG = digestTag(asDigest("ab".repeat(32)));

describe("digestTag", () => {
  it("writes a strong tag of the digest", () => {
    expect(TAG).toBe(`"sha256:${"ab".repeat(32)}"`);
  });
});

describe("namesTag", () => {
  it.each([
    ["the tag", TAG],
    ["the tag a proxy that compressed the answer made weak", `W/${TAG}`],
    ["whatever there is", "*"],
    ["the tag after others, a weak one among them", `"a", W/"b",${TAG}`],
    ["the tag before others", `${TAG}, "a"`],
    ["the tag after one that holds a comma", `"a,b", ${TAG}`],
    ["the tag after one that holds a character beyond ASCII", `"\u00e9", ${TAG}`],
    ["the tag after an empty tag", `"", ${TAG}`],
    ["the tag among empty members", `, ,\t${TAG} ,`],
    ["the tag before a member that is no tag", `${TAG}, a`],
  ])("reads %s as naming the content", (_what, field) => {
    expect(namesTag(field, TAG)).toBe(true);
  });

  it.each([
    ["no field", null],
    ["an empty field", ""],
    ["another tag", `"sha256:${"ac".repeat(32)}"`],
    ["the digest with no quotes", TAG.slice(1, -1)],
    ["the tag with no closing quote", TAG.slice(0, -1)],
    ["the tag inside another's", `"a,${TAG.slice(1)}`],
    ["the tag in another case", TAG.toUpperCase()],
    ["a weak tag's W in lowercase, which the grammar does not write", `w/${TAG}`],
    ["the tag after a member that is no tag", `a, ${TAG}`],
    ["the tag after one that holds a space", `"a b", ${TAG}`],
    ["the tag with no comma before it", `"a" ${TAG}`],
    ["a * in a list, which the grammar does not write", `*, ${TAG}`],
  ])("reads %s as naming other content", (_what, field) => {
    expect(namesTag(field, TAG)).toBe(false);
  });
});
