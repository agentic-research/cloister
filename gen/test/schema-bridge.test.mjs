// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The files LLO's schema-bridge writes of the schemas in manifest/
// (gen/schema-bridge.mjs).
//
// `schemas:check` holds the committed ones to the pinned generators. These hold
// the script, by running it in a checkout of its own: the schemas there are a
// line each, and the generators are stand-ins which that checkout's lock pins
// and its cache holds, so nothing is fetched.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { commandOnPath } from "../../cli/lib/executable.mjs";
import { assetTarget, LOCK_FILE, sha256 } from "../../cli/lib/runtime/llo-release.mjs";
import { taskGraph, tasksRun } from "../../lint/lib/taskfiles.mjs";
import { GENERATED } from "../schema-bridge.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = "gen/schema-bridge.mjs";
const GENERATORS = Object.keys(GENERATED);
const FILES = Object.values(GENERATED).flatMap(Object.keys);

/**
 * A generator whose one file is the size and checksum of what capnp gives it:
 * another for each schema, and for each edit of one. The zod one's follows the
 * import LLO's writes.
 */
const standIn = (generator) => (generator === "zod" ? `{ echo 'import { z } from "zod";'; cksum; } > written` : "cksum > written");

const program = (path, script) => {
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
};

/**
 * A checkout with this one's script, each schema it reads, and a stand-in for
 * each generator. Its PATH has capnp and what the stand-ins run, and no gofmt.
 */
function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), "schemas-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "rs/target/schema-bridge/v9.9.9");
  for (const dir of [cache, join(root, "bin"), join(root, "gen"), join(root, "manifest"), join(root, "tmp")]) mkdirSync(dir, { recursive: true });
  cpSync(join(ROOT, SCRIPT), join(root, SCRIPT));
  symlinkSync(join(ROOT, "cli"), join(root, "cli"));
  for (const name of ["capnp", "cat", "cksum", "sh"]) symlinkSync(commandOnPath(name, process.env), join(root, "bin", name));
  const schemas = [...new Set(Object.values(GENERATED).flatMap(Object.values))];
  const holding = (schema, field) => writeFileSync(join(root, schema), `@0xb1d4f67c8c6e3b${10 + schemas.indexOf(schema)};\nstruct A { ${field} @0 :Text; }\n`);
  for (const schema of schemas) holding(schema, "name");
  /** Puts `scriptOf` a generator in the place of each, pinned and cached as one that was fetched. */
  const generating = (scriptOf) => {
    const binaries = {};
    for (const generator of GENERATORS) {
      const name = `capnpc-schema-bridge-${generator}`;
      const path = join(cache, name);
      program(path, scriptOf(generator));
      binaries[name] = { [assetTarget()]: sha256(readFileSync(path)) };
    }
    writeFileSync(join(root, LOCK_FILE), JSON.stringify({ repo: "example/never-asked", version: "v9.9.9", binaries }));
  };
  generating(standIn);
  /** The script's run, with what it left in its temp directory. */
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root, encoding: "utf8", timeout: 60_000, env: { PATH: join(root, "bin"), TMPDIR: join(root, "tmp") },
    });
    assert.deepEqual(readdirSync(join(root, "tmp")), []);
    return { status, stdout, stderr };
  };
  return { root, generating, holding, run };
}

test("each file is written, checked, and refused by name once it is not what its schema generates", (t) => {
  const { root, holding, run } = checkout(t);
  program(join(root, "bin", "gofmt"), 'echo "laid out: $*"\ncat');
  const text = (file) => readFileSync(join(root, file), "utf8");
  const wrote = (files) => files.map((file) => `schema-bridge: wrote ${file}\n`).join("");
  assert.deepEqual(run(...GENERATORS), { status: 0, stdout: wrote(FILES), stderr: "" });
  // Every file of one schema is alike here, but for what is done to the zod and the Go.
  const [zod, json, go] = ["src/generated/cluster.zod.ts", "src/generated/cluster.schema.json", "pkg/cluster/cluster.go"].map(text);
  assert.equal(zod, `import * as z from "zod";\n${json}`);
  assert.equal(go, `laid out: -s\n${json}`);
  assert.notEqual(text("src/generated/cloister.zod.ts"), zod);

  const checked = (stale) => ({
    status: stale.length === 0 ? 0 : 1,
    stdout: FILES.filter((file) => !stale.includes(file)).map((file) => `schema-bridge: ${file} is what ${schemaOf(file)} generates\n`).join(""),
    stderr: FILES.filter((file) => stale.includes(file)).map((file) => `schema-bridge: ${file} is not what ${schemaOf(file)} generates. Run \`task schemas\`\n`).join(""),
  });
  const schemaOf = (file) => Object.assign({}, ...Object.values(GENERATED))[file];
  assert.deepEqual(run("--check", ...GENERATORS), checked([]));
  // One edited by hand, and one that is not there.
  writeFileSync(join(root, FILES[0]), `${text(FILES[0])}\n`);
  rmSync(join(root, FILES[1]));
  assert.deepEqual(run("--check", ...GENERATORS), checked([FILES[0], FILES[1]]));
  assert.equal(existsSync(join(root, FILES[1])), false, "the check wrote a file");
  run(...GENERATORS);
  assert.deepEqual(run("--check", ...GENERATORS), checked([]));
  // A schema's edit makes every file of it stale, and no other.
  holding("manifest/cluster.capnp", "renamed");
  assert.deepEqual(run("--check", ...GENERATORS), checked(FILES.filter((file) => schemaOf(file) === "manifest/cluster.capnp")));
});

test("a generator that fails, or writes no one file, writes nothing over the committed one", (t) => {
  const { root, generating, run } = checkout(t);
  run("zod");
  const [file] = Object.keys(GENERATED.zod);
  const before = readFileSync(join(root, file), "utf8");
  const whole = standIn("zod");
  for (const [script, refusal] of [
    [`${whole}\necho "no mapping for that" >&2\nexit 3`, /^no mapping for that\n[^\n]*plugin failed: exit code 3\nschema-bridge: Command failed: capnp compile /],
    ["cat > /dev/null", /^schema-bridge: capnpc-schema-bridge-zod wrote no file of manifest\/cluster\.capnp, where it writes one\n$/],
    [`${whole}\ncat written > again`, /^schema-bridge: capnpc-schema-bridge-zod wrote again and written of manifest\/cluster\.capnp, where it writes one\n$/],
    ["cksum > written", /^schema-bridge: the zod generator no longer imports `\{ z \}`: keep its text as it writes it\n$/],
  ]) {
    generating(() => script);
    for (const args of [["zod"], ["--check", "zod"]]) {
      const { status, stdout, stderr } = run(...args);
      assert.deepEqual({ status, stdout }, { status: 1, stdout: "" });
      assert.match(stderr, refusal);
    }
    assert.equal(readFileSync(join(root, file), "utf8"), before);
  }
});

test("a program that is not installed is named, and so is what the script takes", (t) => {
  const { run } = checkout(t);
  assert.deepEqual(run("--check", "go"), { status: 1, stdout: "", stderr: "schema-bridge: gofmt is not on PATH\n" });
  const usage = { status: 2, stdout: "", stderr: "usage: node gen/schema-bridge.mjs [--check] <zod|jsonschema|go>…\n" };
  for (const args of [[], ["--check"], ["zod", "rust"], ["--check", "toString"]]) assert.deepEqual(run(...args), usage, args.join(" "));
});

// ── This checkout ─────────────────────────────────────────────────────────

test("each tracked file schema-bridge says it wrote is one the script writes", () => {
  const said = execFileSync("git", ["grep", "-lF", "Generated by schema-bridge", "--", "*.ts", "*.json", "*.go"], { cwd: ROOT, encoding: "utf8" });
  assert.deepEqual(said.trimEnd().split("\n").sort(), [...FILES].sort());
});

test("one task of the gate runs the generators, so a run asks the release for each once", () => {
  // `task lint` runs its tasks at once. Several of them each ran a generator,
  // and each asked the release for it when the cache was cold: one failed
  // answer among them failed the gate.
  const graph = taskGraph(ROOT);
  const running = [...tasksRun(graph, "lint")].filter((name) => graph.get(name).cmds.some((cmd) => cmd.includes(SCRIPT)));
  assert.deepEqual(running, ["schemas:check"]);
});
