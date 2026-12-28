import { describe, expect, it } from "vitest";
import { isRecord } from "../../src/wire/json-object.ts";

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
