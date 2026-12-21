import test from "node:test";
import assert from "node:assert/strict";

import { parseGlobalOptions } from "../lib/global-options.mjs";
import { createOutputContext } from "../lib/output.mjs";

const ANSI = /\x1b\[/;

function stream({ tty = false, depth = 8 } = {}) {
  let body = "";
  return {
    isTTY: tty,
    getColorDepth: () => depth,
    write(chunk) { body += String(chunk); return true; },
    body: () => body,
  };
}

test("global color options are removed anywhere before the pass-through separator", () => {
  assert.deepEqual(parseGlobalOptions(["--color", "never", "skills", "list"]), {
    argv: ["skills", "list"], colorMode: "never", explicitColor: true,
  });
  assert.deepEqual(parseGlobalOptions(["skills", "--color", "always", "list"]), {
    argv: ["skills", "list"], colorMode: "always", explicitColor: true,
  });
  assert.deepEqual(parseGlobalOptions(["skills", "list", "--no-color"]), {
    argv: ["skills", "list"], colorMode: "never", explicitColor: true,
  });
});

test("global parsing leaves harness arguments after -- byte-for-byte alone", () => {
  assert.deepEqual(
    parseGlobalOptions(["run", "--repo", "/tmp/repo", "--", "--color", "always"]),
    {
      argv: ["run", "--repo", "/tmp/repo", "--", "--color", "always"],
      colorMode: "auto",
      explicitColor: false,
    },
  );
});

test("invalid or missing --color values name the accepted set", () => {
  for (const argv of [["--color"], ["skills", "--color", "sometimes", "list"]]) {
    assert.throws(
      () => parseGlobalOptions(argv),
      /--color requires one of: auto, always, never/,
    );
  }
});

test("output color follows TTY, NO_COLOR, FORCE_COLOR, explicit flags, and JSON", () => {
  const cases = [
    { name: "TTY auto", tty: true, env: {}, colorMode: "auto", json: false, ansi: true },
    { name: "pipe auto", tty: false, env: {}, colorMode: "auto", json: false, ansi: false },
    { name: "NO_COLOR", tty: true, env: { NO_COLOR: "1" }, colorMode: "auto", json: false, ansi: false },
    { name: "FORCE_COLOR pipe", tty: false, env: { FORCE_COLOR: "1" }, colorMode: "auto", json: false, ansi: true },
    { name: "always beats NO_COLOR", tty: false, env: { NO_COLOR: "1" }, colorMode: "always", json: false, ansi: true },
    { name: "never beats FORCE_COLOR", tty: true, env: { FORCE_COLOR: "3" }, colorMode: "never", json: false, ansi: false },
    { name: "JSON is plain", tty: true, env: { FORCE_COLOR: "3" }, colorMode: "always", json: true, ansi: false },
    // Node's depth for TERM=dumb, or no TERM at all: one bit, two colours, none to style in.
    { name: "a two-colour TTY is plain", tty: true, depth: 1, env: {}, colorMode: "auto", json: false, ansi: false },
    { name: "a 16-colour TTY", tty: true, depth: 4, env: {}, colorMode: "auto", json: false, ansi: true },
    { name: "FORCE_COLOR on a two-colour TTY", tty: true, depth: 1, env: { FORCE_COLOR: "1" }, colorMode: "auto", json: false, ansi: true },
    { name: "FORCE_COLOR=0", tty: true, env: { FORCE_COLOR: "0" }, colorMode: "auto", json: false, ansi: false },
    { name: "FORCE_COLOR below one", tty: true, env: { FORCE_COLOR: "-1" }, colorMode: "auto", json: false, ansi: false },
  ];

  for (const c of cases) {
    const stdout = stream({ tty: c.tty, depth: c.depth ?? 24 });
    const stderr = stream({ tty: c.tty, depth: c.depth ?? 24 });
    const output = createOutputContext({ stdout, stderr, env: c.env, colorMode: c.colorMode, json: c.json });
    output.log(output.style.green("ready"));
    assert.equal(ANSI.test(stdout.body()), c.ansi, c.name);
    assert.equal(output.colorEnabled, c.ansi, c.name);
  }
});

test("a style writes the escape codes chalk wrote, each line on its own", () => {
  const { style } = createOutputContext({ stdout: stream(), stderr: stream(), env: {}, colorMode: "always" });
  const cases = [
    [style.green("ready"), "\x1b[32mready\x1b[39m"],
    [style.red.bold("x"), "\x1b[31m\x1b[1mx\x1b[22m\x1b[39m"],
    [style.yellow.bold("x"), "\x1b[33m\x1b[1mx\x1b[22m\x1b[39m"],
    [style.dim("a\nb"), "\x1b[2ma\x1b[22m\n\x1b[2mb\x1b[22m"],
    [style.cyan("a\r\nb"), "\x1b[36ma\x1b[39m\r\n\x1b[36mb\x1b[39m"],
    [style.red("a\n"), "\x1b[31ma\x1b[39m\n\x1b[31m\x1b[39m"],
    [style.bold(""), ""],
    [style("no style named"), "no style named"],
  ];
  for (const [written, expected] of cases) assert.equal(written, expected);
});

test("with colour off a style returns its text", () => {
  const { style } = createOutputContext({ stdout: stream(), stderr: stream(), env: {}, colorMode: "never" });
  assert.equal(style.red.bold("x"), "x");
  assert.equal(style.dim(42), "42");
});
