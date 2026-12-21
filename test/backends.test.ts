/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The value a tool's text result stands for (`toolTextValue`,
// src/backends.ts), which every backend kind returns for a text result.

import { describe, it, expect } from "vitest";
import { toolTextValue } from "../src/backends.ts";

describe("toolTextValue", () => {
  it("reads no text as null", () => {
    expect(toolTextValue("")).toBeNull();
  });

  it("reads text that holds JSON as the JSON's value", () => {
    expect(toolTextValue('{"head":"abc","n":[1,2]}')).toEqual({ head: "abc", n: [1, 2] });
    expect(toolTextValue("42")).toBe(42);
    expect(toolTextValue("null")).toBeNull();
    expect(toolTextValue('"quoted"')).toBe("quoted");
    expect(toolTextValue(" [true] \n")).toEqual([true]);
  });

  it("reads text that holds no JSON as the text itself", () => {
    expect(toolTextValue("the daemon is not running")).toBe("the daemon is not running");
    expect(toolTextValue(" ")).toBe(" ");
    expect(toolTextValue('{"unclosed": ')).toBe('{"unclosed": ');
  });
});
