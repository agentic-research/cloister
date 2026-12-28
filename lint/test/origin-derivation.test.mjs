// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Companion test for `lint:origin-derivation` (ADR-0065 decision 3, amended
// 2026-12-26).
//
// Per CLAUDE.md: a rail needs a test asserting the SHIPPED tree satisfies it,
// so the rail cannot pass vacuously — and a test that it FIRES, so it cannot be
// green because it never looks at anything.
//
// The firing half matters unusually much here. The first draft of this rail
// matched bare "attested"/"asserted"/"unknown" and hit seven false positives on
// the real tree; the fix was to prefix the vocabulary. A rail whose vocabulary
// can drift back into collision needs a test that would notice.
//
// The rail reads the gateway's program, so the cases are files of one checkout
// of it (./fixtures/gateway-checkout.mjs), read once.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ALLOW_MARKER, CONFIDENCE_LITERALS, OWNER, findViolations, main } from "../origin-derivation.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const [ATTESTED, ASSERTED, UNKNOWN] = CONFIDENCE_LITERALS;

const root = gatewayCheckout(after, {
  files: {
    "src/routes/sneaky.ts": `export const c = "${ATTESTED}";\n`,
    [OWNER]: `export const c = "${ATTESTED}", entry = { uri: "", vouchedBy: "" };\n`,
    "src/marked.ts": [
      `export const a = "${ASSERTED}"; // ${ALLOW_MARKER} wire constant`,
      `// ${ALLOW_MARKER} the line below`,
      `export const b = "${ASSERTED}";`,
      `// ${ALLOW_MARKER} two lines above is too far`,
      "",
      `export const c = "${ASSERTED}";`,
      `export const d = "${ASSERTED}", note = "${ALLOW_MARKER} in a string is no marker";`,
      `export const e = "${ASSERTED}"; // ${ALLOW_MARKER}`,
      "",
    ].join("\n"),
    "src/after-url.ts": `export const u = "https://example.invalid"; export const c = "${UNKNOWN}";\n`,
    "src/commented.ts": [`/* "${ATTESTED}" in a block comment */`, `// '${UNKNOWN}' in a line comment`, "export const x = 1;", ""].join("\n"),
    "src/escaped.ts": `export const c = "origin\\u002dattested";\n`,
    "vault/src/vault-side.ts": `export const c = \`${UNKNOWN}\`;\n`,
    "src/not-in-program.mjs": `export const c = "${ATTESTED}";\n`,
    "src/minted.ts": lines(
      "declare const uri: string;",
      'const vouchedBy = "cloister/lease-gate";',
      'const FIELD = "vouchedBy";',
      'export const property = { uri, vouchedBy: "" };',
      "export const shorthand = { uri, vouchedBy };",
      'export const quoted = { uri, "vouchedBy": "" };',
      'export const computed = { uri, [FIELD]: "" };',
      'export const accessor = { uri, get vouchedBy() { return ""; } };',
      'export class Entry { uri = ""; vouchedBy = ""; }',
      `// ${ALLOW_MARKER} a marker is for a literal`,
      'export const marked = { uri, vouchedBy: "" };',
    ),
    "src/reading.ts": lines(
      "export interface Entry { readonly uri: string; readonly vouchedBy: string }",
      "export const read = (entry: Entry): string => entry.vouchedBy;",
      "export const named = ({ uri, vouchedBy }: Entry): string => uri + vouchedBy;",
      'export const text = "vouchedBy";',
      "// { vouchedBy: nobody }",
      "export const other = { uri: text, vouched: text };",
    ),
  },
});

/** What the rail finds in the checkout, read once. */
let found;
const checkout = () => (found ??= findViolations(root));
const linesOf = (violations, file) => violations.filter((v) => v.file === file).map((v) => v.line);
const linesIn = (file) => linesOf(checkout().declared, file);

test("the SHIPPED tree satisfies the rail", () => {
  assert.deepEqual(findViolations(ROOT), { declared: [], entries: [], unread: [] });
});

test("the rail FIRES on a declared Confidence — it is not green by never looking", () => {
  assert.deepEqual(checkout().declared.find((v) => v.file === "src/routes/sneaky.ts"), {
    file: "src/routes/sneaky.ts",
    line: 1,
    text: `export const c = "${ATTESTED}";`,
  });
});

test("the owning module is exempt — it is where the vocabulary lives", () => {
  assert.deepEqual(linesIn(OWNER), []);
  assert.deepEqual(linesOf(checkout().entries, OWNER), []);
});

test("an origin entry written outside the owning module is refused, however its field is named, and no marker admits one", () => {
  assert.deepEqual(linesOf(checkout().entries, "src/minted.ts"), [4, 5, 6, 7, 8, 9, 11]);
  assert.deepEqual(checkout().entries[0], {
    file: "src/minted.ts",
    line: 4,
    text: 'export const property = { uri, vouchedBy: "" };',
  });
});

test("an entry's field may be read, and named in a type, a text or a comment", () => {
  assert.deepEqual([...new Set(checkout().entries.map((v) => v.file))], ["src/minted.ts"]);
});

test("the allow-marker exempts its own line and the one below, written in a comment that gives a reason", () => {
  // Line 1 carries it and line 3 has it above. Line 6 has it two lines above,
  // line 7 has the marker's words in a string, and line 8's gives no reason,
  // so each is caught: the exemption is what is doing the work, not some
  // other property of the file.
  assert.deepEqual(linesIn("src/marked.ts"), [6, 7, 8]);
});

test("a literal after a `//` in a string is read: a line is not cut there", () => {
  // Cutting each line at its first `//` read a URL's slashes as a comment,
  // and the literal after them was never read.
  assert.deepEqual(linesIn("src/after-url.ts"), [1]);
});

test("a Confidence quoted in a comment is no literal", () => {
  assert.deepEqual(linesIn("src/commented.ts"), []);
});

test("a literal is read as its value, however it is escaped or quoted", () => {
  assert.deepEqual(linesIn("src/escaped.ts"), [1]);
  assert.deepEqual(linesIn("vault/src/vault-side.ts"), [1], "a template is a literal, and the vault's code is the gateway's");
});

test("a script of the gateway's code that its program does not hold is refused, not left unread", () => {
  assert.deepEqual(checkout().unread, ["src/not-in-program.mjs"]);
});

test("the vocabulary stays distinctive — a bare word would collide with the tree", () => {
  // The regression guard for the false-positive round. If someone drops the
  // `origin-` prefix, this fails BEFORE the rail starts crying wolf in CI.
  for (const literal of CONFIDENCE_LITERALS) {
    assert.ok(
      literal.startsWith("origin-"),
      `${literal} must stay prefixed — bare "unknown" hit 7 unrelated sites ` +
        `(author defaults, error codes, an HTTP fallback) on the real tree`,
    );
  }
});

test("a run ends with 1 for any one of what it refuses, naming where it is, and with 0 over the shipped tree", (t) => {
  const run = (checkoutRoot) => {
    const said = [];
    const streams = ["log", "error"].map((stream) => t.mock.method(console, stream, (line) => said.push(line)));
    try {
      return { code: main(checkoutRoot), said: said.join("\n") };
    } finally {
      for (const stream of streams) stream.mock.restore();
    }
  };
  const holding = (file, line) => gatewayCheckout((remove) => t.after(remove), { files: { [file]: `${line}\n` } });

  for (const [file, line, where] of [
    ["src/declared.ts", `export const c = "${ATTESTED}";`, "src/declared.ts:1 "],
    ["src/entry.ts", 'export const entry = { uri: "", vouchedBy: "" };', "src/entry.ts:1 "],
    ["src/unread.mjs", "export const x = 1;", "src/unread.mjs: a script of the gateway's code that its program does not hold"],
  ]) {
    const { code, said } = run(holding(file, line));
    assert.equal(code, 1, file);
    assert.ok(said.includes(`  ${where}`), said);
  }

  assert.deepEqual(run(), {
    code: 0,
    said: `lint-origin-derivation: OK — a Confidence and an origin entry are written only by ${OWNER}.`,
  });
});
