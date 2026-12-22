// cli/test/cluster/compose-file.test.mjs
//
// A compose file, written as compose reads it (compose-file.mjs): every value
// reaches compose as written, the variables compose fills in are the declared
// ones, and the text is refused unless YAML 1.1 and YAML 1.2 readers both read
// it as built. `task smoke:compose-hold` holds the reading to docker's own:
// each container is given what readCompose says the file gives it.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import {
  ComposeMap, Interpolation, MissingVariable, Required, composeString, composeText, joined, literalText, quoted, readCompose, requiredVariables,
  withoutSecrets,
} from "../../lib/cluster/compose-file.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";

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

test("a string is plain only when every reader reads it as itself", () => {
  // YAML 1.1 reads `n` as false, so even a one-letter name is quoted.
  assert.match(composeText([], new ComposeMap().set("name", "n")), /^name: "n"$/m);
  const text = composeText([], new ComposeMap().set("v", ["0755", "on", "yes", "1_000", "0b101", "0o17", "true", "~", "", "x: y", "a #b", "@x", "two\nlines"]));
  assert.deepEqual(
    text.split("\n").filter((l) => l.startsWith("  - ")),
    ['  - "0755"', '  - "on"', '  - "yes"', '  - "1_000"', '  - "0b101"', '  - "0o17"', '  - "true"', '  - "~"', '  - ""', '  - "x: y"', '  - "a #b"', '  - "@x"', '  - "two\\nlines"'],
  );
  // Go's readers read a plain scalar that starts with a digit, a sign or a dot
  // with Go's number parser, which takes forms neither YAML version names, so
  // each is quoted, whatever that parser makes of it.
  const go = composeText([], new ComposeMap().set("v", ["0X1F", "0x_1F", "1e_3", "-_1", "1password", "-lead", "./gateway:/etc/cloister:ro"]));
  assert.deepEqual(
    go.split("\n").filter((l) => l.startsWith("  - ")),
    ['  - "0X1F"', '  - "0x_1F"', '  - "1e_3"', '  - "-_1"', '  - "1password"', '  - "-lead"', '  - "./gateway:/etc/cloister:ro"'],
  );
  // Text outside printable ASCII is quoted, and a character a reader would
  // take otherwise (a line break to YAML 1.1, one Go's readers refuse) is
  // written as its escape.
  const escaped = composeText([], new ComposeMap().set("v", ["a\u0085b", "a\u2028b", "x\u007f", "x\u0080", "x\ufeff", "é", "x😀"]));
  assert.deepEqual(
    escaped.split("\n").filter((l) => l.startsWith("  - ")),
    ['  - "a\\u0085b"', '  - "a\\u2028b"', '  - "x\\u007f"', '  - "x\\u0080"', '  - "x\\ufeff"', '  - "é"', '  - "x😀"'],
  );
  const plain = composeText([], new ComposeMap().set("v", ["cloister-router", "/run/x/y.sock", "vol:/dir", "app:1", "<<"]));
  assert.match(plain, /^ {2}- cloister-router\n {2}- \/run\/x\/y\.sock\n {2}- vol:\/dir\n {2}- app:1\n {2}- <<$/m);
});

test("a string with a lone surrogate is refused: no file can hold it", () => {
  assert.throws(() => composeText([], new ComposeMap().set("k", "a\ud800")), /lone surrogate/);
  assert.throws(() => composeText([], new ComposeMap().set("a\udc00", "v")), /lone surrogate/);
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

test("a Required is written as its variable and message, read as the variable's value, and refused while it is unset or empty", () => {
  const root = new ComposeMap().set("environment", [joined("TOKEN=", new Required("TOKEN_V", "set it")), quoted("PLAIN=a$b")]);
  const text = composeText([], root);
  assert.match(text, /^ {2}- "TOKEN=\$\{TOKEN_V:\?set it\}"\n {2}- "PLAIN=a\$\$b"$/m);
  // A value compose takes from its environment is not read again: a `$` in it is itself.
  assert.deepEqual(readCompose(text, { env: { TOKEN_V: "s$cret ${X}" } }).environment, ["TOKEN=s$cret ${X}", "PLAIN=a$b"]);
  for (const env of [{}, { TOKEN_V: "" }]) {
    assert.throws(
      () => readCompose(text, { env }),
      (error) => error instanceof MissingVariable && error.variable === "TOKEN_V" && error.message === "required variable TOKEN_V is missing a value: set it",
      JSON.stringify(env),
    );
  }
  // The message is compose's to print, so it is one line it reads as written.
  for (const message of ["", "a}b", "a{b", "$X", "two\nlines", "é", 1]) {
    assert.throws(() => new Required("V", message), /a line of printable ASCII/, JSON.stringify(message));
  }
  assert.throws(() => new Required("1V", "m"), /is not a variable name/);
  assert.throws(() => joined("a=", 1), /a part of joined text is a string, an Interpolation or a Required/);
  // Both a required variable and one with a fallback are read back: the first
  // environment sets only what the file requires, so the fallback is read.
  const both = composeText([], new ComposeMap().set("a", new Required("R", "m")).set("b", joined("x", new Interpolation("O", "f"), "$")));
  assert.deepEqual(readCompose(both, { env: { R: "r" } }), { a: "r", b: "xf$" });
  assert.deepEqual(readCompose(both, { env: { R: "r", O: "o" } }), { a: "r", b: "xo$" });
});

test("compose's reading refuses every $ form the file never writes", () => {
  assert.equal(composeString("a$$b$${X}"), "a$b${X}");
  assert.equal(composeString("${V:-fallback}", { V: "set" }), "set");
  assert.equal(composeString("${V:?gone}", { V: "set" }), "set");
  assert.throws(() => composeString("${V:?gone}"), /required variable V is missing a value: gone/);
  for (const text of ["$HOME", "${HOME}", "${HOME?gone}", "${HOME-x}", "${HOME:+x}", "a$", "$(id)", "${A:-${B}}", "${A:?${B}}", "${A:?a{b}"]) {
    assert.throws(() => composeString(text), /compose would take/, text);
  }
});

test("requiredVariables names each variable a file requires, once, and refuses one outside a service's environment", () => {
  const svc = (environment) => new ComposeMap().set("image", "a").set("environment", environment);
  const text = composeText([], new ComposeMap()
    .set("services", new ComposeMap()
      .set("a", svc([joined("K=", new Required("K_V", "m")), joined("L=", new Required("L_V", "m")), quoted("M=${N:?x}")]))
      .set("b", svc([joined("K=", new Required("K_V", "m"))])))
    .set("volumes", new ComposeMap().set("w", new ComposeMap().set("source", new Interpolation("W", ".")))));
  assert.deepEqual(requiredVariables(text), ["K_V", "L_V"]);
  assert.deepEqual(requiredVariables(composeText([], service(AWKWARD))), []);
  // Compose's map form of an environment is a service's environment too.
  assert.deepEqual(requiredVariables('services:\n  a:\n    environment:\n      K: "${K_V:?m}"\n'), ["K_V"]);
  assert.throws(() => requiredVariables('services:\n  a:\n    image: "${IMG:?m}"\n'), /\$\{IMG:\?…\} is written at services\.a\.image, and this file requires a variable only in a service's environment/);
  assert.throws(() => requiredVariables('x:\n  - "${K:?m}"\n'), /is written at x\.0/);
  assert.throws(() => requiredVariables('services:\n  a:\n    environment:\n      - "K=$HOME"\n'), /compose would take/);
});

test("withoutSecrets sets each variable a file requires to the placeholder, and leaves the rest of the environment as it was", () => {
  const text = 'services:\n  gw:\n    image: "cloister:0.1"\n    environment:\n      - "KEY=${KEY_V:?set it}"\n      - "OTHER=${OTHER_V:?set it}"\n';
  const env = { KEY_V: "the real one", PATH: "/bin" };
  const quiet = withoutSecrets(text, env, "not read");
  assert.deepEqual(quiet.required, ["KEY_V", "OTHER_V"]);
  assert.deepEqual(quiet.env, { KEY_V: "not read", OTHER_V: "not read", PATH: "/bin" });
  assert.deepEqual(env, { KEY_V: "the real one", PATH: "/bin" }, "the caller's environment is not changed");
  // What compose reads from the file is what it reads with the real values.
  assert.deepEqual(Object.keys(readCompose(text, { env: quiet.env }).services), ["gw"]);
  assert.deepEqual(withoutSecrets(composeText([], service(AWKWARD)), env, "not read"), { env, required: [] });
  // A file whose meaning would depend on a value is refused, as requiredVariables refuses it.
  assert.throws(() => withoutSecrets('services:\n  a:\n    image: "${IMG:?m}"\n', env, "not read"), /is written at services\.a\.image/);
});

test("literalText reads a field this file writes no variable in", () => {
  assert.equal(literalText("app$$1"), "app$1");
  assert.equal(literalText("app"), "app");
  assert.throws(() => literalText("${IMG:-a}"), /takes \$\{IMG\} from compose's environment, in a field this file writes no variable in/);
  assert.throws(() => literalText("${IMG:?a}"), /takes \$\{IMG\} from compose's environment/);
  assert.throws(() => literalText("$IMG"), /compose would take/);
});

test("a note is a comment wherever its text breaks a line, and never a value", () => {
  const svc = new ComposeMap().set("image", "a").note("first\nservices:\n  evil: {}").set("command", ["x"]).note("last\n- y");
  const text = composeText(["Cluster: c v1\nservices:", "", "end"], new ComposeMap().set("services", new ComposeMap().set("a", svc)));
  assert.match(text, /^# Cluster: c v1\n# services:\n#\n# end\n\nservices:\n {2}a:\n {4}image: a\n {4}# first\n {4}# services:\n {4}# {3}evil: \{\}\n {4}command:\n {6}- x\n {4}# last\n {4}# - y\n$/);
  assert.deepEqual(readCompose(text), { services: { a: { image: "a", command: ["x"] } } });
  // A YAML 1.1 reader, Go's among them, also breaks a line at NEL, LS and PS,
  // and refuses a control character, so a note breaks there too and shows the
  // rest as escapes.
  const go = composeText(["a\u0085services:", "b\u2028c\u2029d", "bell\u0007"], new ComposeMap().set("k", "v"));
  assert.equal(go, "# a\n# services:\n# b\n# c\n# d\n# bell\\u0007\n\nk: v\n");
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
  const text = composeText([], new ComposeMap().set("on", "a").set("123", "b").set("a$HOME", "c").set("0X1F", "d").set("<<", "e"));
  // `<<` is a merge key to YAML 1.1 and to Go's readers, so as a key it is quoted.
  assert.match(text, /^"on": a\n"123": b\na\$HOME: c\n"0X1F": d\n"<<": e$/m);
  for (const version of ["1.1", "1.2"]) {
    assert.deepEqual(readCompose(text, { version }), { on: "a", 123: "b", a$HOME: "c", "0X1F": "d", "<<": "e" });
  }
});

test("readCompose refuses text that is not one YAML document of unique keys", () => {
  assert.throws(() => readCompose("a: 1\na: 2\n"), /not one YAML document/);
  assert.throws(() => readCompose("a: [\n"), /not one YAML document/);
  assert.equal(readCompose(""), null);
});
