import { describe, expect, it } from "vitest";
import { isRecord, ownMember } from "../../src/wire/json-object.ts";

describe("isRecord", () => {
  it.each(["{}", '{"a":1}'])("takes the JSON object %s", (text) => {
    expect(isRecord(JSON.parse(text))).toBe(true);
  });

  it.each(["null", "[]", '[{"a":1}]', '"{}"', "1", "true"])("takes no other JSON value: %s", (text) => {
    expect(isRecord(JSON.parse(text))).toBe(false);
  });

  it("does not take a value that is not there", () => {
    expect(isRecord(undefined)).toBe(false);
  });
});

describe("ownMember", () => {
  it("gives what an object holds by a name", () => {
    const value = JSON.parse('{"a":1,"b":null,"constructor":"its own"}');
    expect([ownMember(value, "a"), ownMember(value, "b"), ownMember(value, "constructor")]).toEqual([1, null, "its own"]);
  });

  it.each(["b", "constructor", "toString", "__proto__"])("finds nothing by a name the object does not hold: %s", (name) => {
    expect(ownMember(JSON.parse('{"a":1}'), name)).toBe(undefined);
  });

  it.each([[undefined], [null], ["text"], [1], [["a"]]])("finds nothing in what is no object: %j", (value) => {
    expect(ownMember(value, "length")).toBe(undefined);
  });

  it("finds nothing by what is no text", () => {
    expect(ownMember({ 1: "one" }, 1)).toBe(undefined);
  });
});
