// cli/test/cluster/kubelet-values.test.mjs
//
// A value as kubelet starts a container with it (kubelet-values.mjs): its
// expansion of `$(NAME)` in a container's command, args and env values, and
// the escape that writes a value so that the container is given it as
// declared. The expansion is held to a line-for-line port of kubelet's own
// (third_party/forked/golang/expansion/expand.go in kubernetes/kubernetes),
// and `task smoke:lowered-kind` reads lowered values back from a running
// container's process.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { FORWARDED_KINDS } from "../../lib/cluster/connections.mjs";
import { LOWERED_KINDS } from "../../lib/cluster/emit-workload.mjs";
import { KUBELET_KINDS, kubeletExpand, kubeletLiteral, VALUE_PASS } from "../../lib/cluster/kubelet-values.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";

/**
 * expand.go's `Expand`, with `MappingFuncFor`'s fallback, ported line for
 * line. Go walks bytes and decodes the rune after a `$`; walking code points
 * is the same, since `$`, `(` and `)` are ASCII and no byte of a multi-byte
 * character is one of them.
 */
function expandGo(input, vars) {
  const s = [...input];
  const mapping = (name) => (vars.has(name) ? vars.get(name) : `$(${name})`);
  let buf = "";
  let checkpoint = 0;
  for (let cursor = 0; cursor < s.length; cursor++) {
    if (s[cursor] === "$" && cursor + 1 < s.length) {
      buf += s.slice(checkpoint, cursor).join("");
      const [read, isVar, advance] = tryReadVariableName(s.slice(cursor + 1));
      buf += isVar ? mapping(read) : read;
      cursor += advance;
      checkpoint = cursor + 1;
    }
  }
  return buf + s.slice(checkpoint).join("");
}

function tryReadVariableName(input) {
  switch (input[0]) {
    case "$":
      return ["$", false, 1];
    case "(":
      for (let i = 1; i < input.length; i++) {
        if (input[i] === ")") return [input.slice(1, i).join(""), true, i + 1];
      }
      return ["$(", false, 1];
    default:
      return [`$${input[0]}`, false, 1];
  }
}

const VARS = new Map([["A", "x"], ["EMPTY", ""], ["REF", "$(A)"], ["", "nameless"]]);
const lookup = (name) => VARS.get(name);

test("kubelet's expansion, case by case", () => {
  const cases = [
    ["$(A)", "x"],
    ["<$(A)>", "<x>"],
    ["$(A)$(A)", "xx"],
    ["$(EMPTY)", ""],
    // A name the environment does not hold is left as written.
    ["$(NOPE)", "$(NOPE)"],
    // `$$` is one `$`, so `$$(A)` is the text `$(A)`.
    ["$$", "$"],
    ["$$(A)", "$(A)"],
    ["$$$(A)", "$x"],
    ["$$$$(A)", "$$(A)"],
    // An unclosed reference, and a `$` before any other character, are themselves.
    ["$(A", "$(A"],
    ["$(", "$("],
    ["$x", "$x"],
    ["${A}", "${A}"],
    ["$é", "$é"],
    ["$😀", "$😀"],
    // A trailing `$` is itself.
    ["$", "$"],
    ["a$", "a$"],
    // The reference ends at the first `)`, and an expanded value is not read again.
    ["$(A)B)", "xB)"],
    ["$((A))", "$((A))"],
    ["$(REF)", "$(A)"],
    ["$()", "nameless"],
  ];
  for (const [text, given] of cases) {
    assert.equal(kubeletExpand(text, lookup), given, JSON.stringify(text));
    assert.equal(expandGo(text, VARS), given, `the port of expand.go, ${JSON.stringify(text)}`);
  }
});

/** Every string of up to `n` characters from `alphabet`. */
function* strings(alphabet, n) {
  yield "";
  let level = [""];
  for (let length = 1; length <= n; length++) {
    const next = [];
    for (const shorter of level) {
      for (const c of alphabet) {
        next.push(shorter + c);
        yield shorter + c;
      }
    }
    level = next;
  }
}

const ALPHABET = ["$", "(", ")", "A", "é", "😀"];

test("kubeletExpand is kubelet's pass: the port of expand.go agrees on every short string", () => {
  let tried = 0;
  for (const text of strings(ALPHABET, 6)) {
    assert.equal(kubeletExpand(text, lookup), expandGo(text, VARS), JSON.stringify(text));
    tried++;
  }
  assert.ok(tried > 50_000, `tried ${tried} strings`);
});

test("a value written through kubeletLiteral reaches the container as it is, whatever the environment holds", () => {
  const anything = () => "INJECTED";
  const nothing = () => undefined;
  for (const text of [...strings(ALPHABET, 5), ...AWKWARD]) {
    const written = kubeletLiteral(text);
    for (const env of [anything, nothing, lookup]) assert.equal(kubeletExpand(written, env), text, JSON.stringify(text));
    assert.equal(expandGo(written, new Map([["A", "INJECTED"], ["id", "INJECTED"]])), text, `the port of expand.go, ${JSON.stringify(text)}`);
  }
  // A value with no `$` is written as it is.
  assert.equal(kubeletLiteral("http://payments:8080/v1"), "http://payments:8080/v1");
  assert.equal(kubeletLiteral("$(A) $$"), "$$(A) $$$$");
});

// Which pass a workload's values go through is decided for each kind a
// placement forwards, and `inspect` reads a workload by it. The lowering
// writes every value through `kubeletLiteral`, so each kind it writes for is
// one whose containers kubelet starts.
test("every forwarded kind names the pass its values go through, and every kind the lowering writes is kubelet's", () => {
  assert.deepEqual(Object.keys(VALUE_PASS).sort(), [...FORWARDED_KINDS].sort());
  for (const kind of FORWARDED_KINDS) assert.ok(["kubelet", "none"].includes(VALUE_PASS[kind]), kind);
  for (const kind of LOWERED_KINDS) assert.equal(VALUE_PASS[kind], "kubelet", kind);
  assert.deepEqual(KUBELET_KINDS, ["kubernetes", "knative"]);
});
