import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

test("the clean image excludes every local dependency and build cache", () => {
  const ignored = read(".dockerignore");
  for (const entry of [
    ".git", "node_modules", ".pnpm-store", ".task", ".wrangler",
    ".env.local", ".dev.vars", ".fastembed_cache", ".cloister", ".beads", "dist", "rs/target",
    "tools/*/target", "cloister*.tar",
  ]) {
    assert.match(ignored, new RegExp(`^${entry.replaceAll("*", ".*")}$`, "m"), entry);
  }
});

test("the image runs the real first-time install and installed confinement binary", () => {
  const dockerfile = read("test/install-image/Dockerfile");
  // The image chooses its Node. `task install` runs pnpm, which refuses one
  // package.json's engines does not admit (lint/test/node-range.test.mjs).
  assert.match(dockerfile, /^FROM node:\d+-bookworm$/m);
  assert.match(dockerfile, /task install/);
  // The image installs the pnpm package.json pins and states no version of
  // its own; lint/test/pnpm-pin.test.mjs runs the instruction.
  assert.match(dockerfile, /require\("\.\/package\.json"\)\.packageManager/);
  assert.match(dockerfile, /chalk.*smol-toml.*tsx/s);
  assert.match(dockerfile, /cloister skills list/);
  assert.match(dockerfile, /cloister cluster generate --check/);
  assert.match(dockerfile, /cloister run .*--dry-run/);
  // The dry run reads the declared skills as a run does, in the clean image.
  assert.match(dockerfile, /grep -q "A run refuses to start: /);
  assert.match(dockerfile, /CLOISTER_REQUIRE_CONFINEMENT=1/);
});

test("the binary conformance test can require an installed binary without skips", () => {
  const conformance = read("tools/harness-sandbox/test/cloister-harness-binary.test.mjs");
  assert.match(conformance, /process\.env\.CLOISTER_HARNESS_BIN/);
  assert.match(conformance, /process\.env\.CLOISTER_REQUIRE_CONFINEMENT/);
  assert.match(conformance, /confinement prerequisite/);
});

test("Task and CI expose the clean image gate", () => {
  assert.match(read("Taskfile.yml"), /test:install:image:[\s\S]*docker build/);
  assert.match(read(".github/workflows/ci.yml"), /install-image:[\s\S]*task test:install:image/);
});
