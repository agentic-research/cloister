// cli/test/cluster/compose-file.test.mjs
//
// A compose file, written as compose reads it (compose-file.mjs): every value
// reaches compose as written, the one interpolation is the declared one, and
// the text is refused unless YAML 1.1 and YAML 1.2 readers both read it as
// built. `task smoke:compose-hold` holds the reading to docker's own: each
// container is given what readCompose says the file gives it.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { ComposeMap, Interpolation, composeString, composeText, quoted, readCompose } from "../../lib/cluster/compose-file.mjs";

/** Strings a declaration can hold that YAML or compose would otherwise read as something else. */
const AWKWARD = [
  "$HOME", "${HOME}", "${HOME:-x}", "${HOME:?gone}", "$$", "$$HOME", "$", "a$", "$(id)", "$$(id)", "${", "$}",
  "0755", "0o17", "0x1F", "0b101", "1_000", "1e3", "123", "-1", ".inf", ".NaN", "2001-12-14", "1:20",
  "on", "off", "yes", "no", "y", "true", "False", "null", "Null", "~", "",
  "x: y", "a #b", "#a", "- a", "-lead", "@x", "`x", "%x", "!x", "&x", "*x", "|", ">", "?x", "? x",
  "[a]", "{a: b}", "'a'", '"a"', " lead", "trail ", "two\nlines", "tab\there", "nul\u0000", "bell\u0007",
  "back\\slash", "uni — code ☃", "\u2028sep", "cr\rhere", "crlf\r\nhere",
];

const ENVS = [{}, { HOME: "/root", X: "1" }, { HOME: "", CLOISTER_WORKSPACE: "/w" }];

function service(values) {
  return new ComposeMap().set("services", new ComposeMap().set("app", new ComposeMap()
    .set("image", "app:1")
    .set("command", values)
    .set("labels", values.map((v) => quoted(`k=${v}`)))));
}

test("every value reaches compose as written, whatever environment runs it", () => {
  const text = composeText([], service(AWKWARD));
  for (const env of ENVS) {
    for (const version of ["1.1", "1.2"]) {
      const app = readCompose(text, { env, version }).services.app;
      assert.deepEqual(app.command, AWKWARD, `command, env ${JSON.stringify(env)}, YAML ${version}`);
      assert.deepEqual(app.labels, AWKWARD.map((v) => `k=${v}`), `labels, env ${JSON.stringify(env)}, YAML ${version}`);
    }
  }
});

test("each $ is written doubled, and no other value compose reads as a variable is written", () => {
  const text = composeText([], service(["$HOME", "a$$b"]));
  assert.match(text, /^ {6}- \$\$HOME$/m);
  assert.match(text, /^ {6}- "k=\$\$HOME"$/m);
  assert.match(text, /^ {6}- "k=a\$\$\$\$b"$/m);
  for (const line of text.split("\n")) {
    assert.doesNotMatch(line.replaceAll("$$", ""), /\$/, `a lone $ on ${JSON.stringify(line)}`);
  }
});

test("a string is plain only when YAML 1.1 and YAML 1.2 both read it as itself", () => {
  // YAML 1.1 reads `n` as false, so even a one-letter name is quoted.
  assert.match(composeText([], new ComposeMap().set("name", "n")), /^name: "n"$/m);
  const text = composeText([], new ComposeMap().set("v", ["0755", "on", "yes", "1_000", "0b101", "0o17", "true", "~", "", "x: y", "a #b", "@x", "two\nlines"]));
  assert.deepEqual(
    text.split("\n").filter((l) => l.startsWith("  - ")),
    ['  - "0755"', '  - "on"', '  - "yes"', '  - "1_000"', '  - "0b101"', '  - "0o17"', '  - "true"', '  - "~"', '  - ""', '  - "x: y"', '  - "a #b"', '  - "@x"', '  - "two\\nlines"'],
  );
  const plain = composeText([], new ComposeMap().set("v", ["cloister-router", "/run/x/y.sock", "vol:/dir", "./gateway:/etc/cloister:ro", "-lead"]));
  assert.match(plain, /^ {2}- cloister-router\n {2}- \/run\/x\/y\.sock\n {2}- vol:\/dir\n {2}- \.\/gateway:\/etc\/cloister:ro\n {2}- -lead$/m);
});

test("a quoted value is double-quoted however it reads", () => {
  const text = composeText([], new ComposeMap().set("a", quoted("plain")).set("b", quoted(536870912n)));
  assert.match(text, /^a: "plain"\nb: "536870912"$/m);
});

test("an Interpolation is written as the variable with its fallback, and read as compose reads it", () => {
  const root = new ComposeMap().set("source", new Interpolation("CLOISTER_WORKSPACE", "."));
  const text = composeText([], root);
  assert.match(text, /^source: "\$\{CLOISTER_WORKSPACE:-\.\}"$/m);
  assert.equal(readCompose(text).source, ".", "unset: the fallback");
  assert.equal(readCompose(text, { env: { CLOISTER_WORKSPACE: "" } }).source, ".", "empty: the fallback");
  assert.equal(readCompose(text, { env: { CLOISTER_WORKSPACE: "/w" } }).source, "/w", "set: its value");
  assert.throws(() => new Interpolation("not a name", "."), /is not a variable name/);
  assert.throws(() => new Interpolation("V", "${X}"), /literal text/);
  assert.throws(() => new Interpolation("V", "a}b"), /literal text/);
});

test("compose's reading refuses every $ form the file never writes", () => {
  assert.equal(composeString("a$$b$${X}"), "a$b${X}");
  assert.equal(composeString("${V:-fallback}", { V: "set" }), "set");
  for (const text of ["$HOME", "${HOME}", "${HOME:?gone}", "${HOME-x}", "${HOME:+x}", "a$", "$(id)", "${A:-${B}}"]) {
    assert.throws(() => composeString(text), /compose would take/, text);
  }
});

test("a note is a comment wherever its text breaks a line, and never a value", () => {
  const svc = new ComposeMap().set("image", "a").note("first\nservices:\n  evil: {}").set("command", ["x"]).note("last\n- y");
  const text = composeText(["Cluster: c v1\nservices:", "", "end"], new ComposeMap().set("services", new ComposeMap().set("a", svc)));
  assert.match(text, /^# Cluster: c v1\n#services:\n#\n# end\n\nservices:\n {2}a:\n {4}image: a\n {4}# first\n {4}#services:\n {4}# {2}evil: \{\}\n {4}command:\n {6}- x\n {4}# last\n {4}#- y\n$/);
  assert.deepEqual(readCompose(text), { services: { a: { image: "a", command: ["x"] } } });
});

test("spaceBefore puts an empty line before its key", () => {
  const root = new ComposeMap().set("name", "shop").set("services", new ComposeMap().set("a", new ComposeMap().set("image", "a")).set("b", new ComposeMap().set("image", "b"), { spaceBefore: true }), { spaceBefore: true });
  assert.equal(composeText(["h"], root), "# h\n\nname: shop\n\nservices:\n  a:\n    image: a\n\n  b:\n    image: b\n");
});

test("integers are written exactly, and anything else that is no value is refused", () => {
  const text = composeText([], new ComposeMap().set("cpu_quota", 2n ** 62n).set("cpu_period", 100000).set("read_only", true));
  assert.deepEqual(readCompose(text), { cpu_quota: 2n ** 62n, cpu_period: 100000n, read_only: true });
  for (const value of [null, undefined, 1.5, Number.NaN, 2 ** 53, {}, () => 1]) {
    assert.throws(() => composeText([], new ComposeMap().set("k", value)), /compose-file:/, String(value));
  }
});

test("a key is a string that is not empty, written once", () => {
  assert.throws(() => new ComposeMap().set("", "v"), /not empty/);
  assert.throws(() => new ComposeMap().set(1, "v"), /a key is a string/);
  assert.throws(() => new ComposeMap().set("k", "a").set("k", "b"), /written twice/);
});

test("a key is not interpolated, and is quoted where a YAML reader would read another type", () => {
  const text = composeText([], new ComposeMap().set("on", "a").set("123", "b").set("a$HOME", "c"));
  assert.match(text, /^"on": a\n"123": b\na\$HOME: c$/m);
  assert.deepEqual(readCompose(text, { version: "1.1" }), { on: "a", 123: "b", a$HOME: "c" });
});

test("readCompose refuses text that is not one YAML document of unique keys", () => {
  assert.throws(() => readCompose("a: 1\na: 2\n"), /not one YAML document/);
  assert.throws(() => readCompose("a: [\n"), /not one YAML document/);
  assert.equal(readCompose(""), null);
});
