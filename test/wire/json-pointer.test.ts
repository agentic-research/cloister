// The gateway's reading of a JSON Pointer (src/wire/json-pointer.ts): RFC
// 6901's own examples, the texts that are no pointer, and the values a pointer
// names none of.

import { describe, expect, it } from "vitest";
import { atPointer, pointerProblem } from "../../src/wire/json-pointer.ts";

/** The document of RFC 6901 §5, as its JSON text. */
const EXAMPLE = String.raw`{
  "foo": ["bar", "baz"],
  "": 0,
  "a/b": 1,
  "c%d": 2,
  "e^f": 3,
  "g|h": 4,
  "i\\j": 5,
  "k\"l": 6,
  " ": 7,
  "m~n": 8
}`;

describe("atPointer", () => {
  it("reads what RFC 6901 §5 has each of its pointers name", () => {
    const document = JSON.parse(EXAMPLE) as Record<string, unknown>;
    const named = {
      "": document, "/foo": ["bar", "baz"], "/foo/0": "bar", "/": 0, "/a~1b": 1, "/c%d": 2,
      "/e^f": 3, "/g|h": 4, "/i\\j": 5, "/k\"l": 6, "/ ": 7, "/m~0n": 8,
    };
    expect(Object.fromEntries(Object.keys(named).map((pointer) => [pointer, atPointer(document, pointer)]))).toEqual(named);
  });

  it('reads a "~1" before a "~0", so "~01" is "~1" and no slash', () => {
    const document = { "~1": "a tilde and a one", "/": "a slash" };
    expect([atPointer(document, "/~01"), atPointer(document, "/~1")]).toEqual(["a tilde and a one", "a slash"]);
  });

  it("reads each escape of a token that holds several", () => {
    expect(atPointer({ "a/b/c": "slashes" }, "/a~1b~1c")).toBe("slashes");
    expect(atPointer({ "a~b~c": "tildes" }, "/a~0b~0c")).toBe("tildes");
  });

  it("reads through objects and arrays in turn, and a member that holds null as null", () => {
    expect(atPointer({ beads: [{ id: "one" }, { id: null }] }, "/beads/0/id")).toBe("one");
    expect(atPointer({ beads: [{ id: "one" }, { id: null }] }, "/beads/1/id")).toBeNull();
  });

  it("names nothing where the document holds none: a member that is not an object's own, an index that is not one of the array's, a step into any other value", () => {
    const document = { list: ["zero", "one"], text: "abc", none: null, number: 7 };
    for (const pointer of [
      "/absent", "/absent/id", "/List", "/constructor", "/toString", "/__proto__",
      "/list/2", "/list/-", "/list/-1", "/list/01", "/list/1.0", "/list/+1", "/list/ 1", "/list/", "/list/length",
      "/text/0", "/text/length", "/none/id", "/number/id",
    ]) {
      expect(atPointer(document, pointer), pointer).toBeUndefined();
    }
    for (const none of [undefined, null, "id", 7, true]) expect(atPointer(none, "/id"), String(none)).toBeUndefined();
  });

  it("reads a member of an object's own whatever its name", () => {
    const document: unknown = JSON.parse('{"__proto__":"its own","constructor":"too"}');
    expect([atPointer(document, "/__proto__"), atPointer(document, "/constructor")]).toEqual(["its own", "too"]);
  });
});

describe("pointerProblem", () => {
  it("finds no fault with a pointer, whatever its tokens hold", () => {
    for (const pointer of ["", "/", "/id", "/a/b", "//", "/~0", "/~1", "/~01", "/a~0b~1c", "/ ", "/\u03c0", "/0"]) {
      expect(pointerProblem(pointer), pointer).toBeUndefined();
    }
  });

  it("says that a text which begins with no slash is none, a URI's fragment among them", () => {
    for (const text of ["id", "id/a", " /id", "#/id", "$.id", "~0"]) {
      expect(pointerProblem(text), text).toBe('it does not begin with "/"');
    }
  });

  it("says that a tilde which begins no escape makes it none", () => {
    for (const text of ["/~", "/a~", "/~2", "/a~b", "/~~0", "/~0~", "/~/0"]) {
      expect(pointerProblem(text), text).toBe('a "~" in it is followed by neither "0" nor "1"');
    }
  });
});
