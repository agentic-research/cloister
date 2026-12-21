import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { taskGraph } from "../lib/taskfiles.mjs";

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
  // Before and after the install, it imports the dependencies package.json
  // names, read from the file, not from a list of its own.
  assert.equal(dockerfile.match(/Object\.keys\(pkg\.dependencies\)/g)?.length, 2, "both checks read package.json's dependencies");
  assert.match(dockerfile, /cloister skills list/);
  assert.match(dockerfile, /cloister cluster generate --check/);
  assert.match(dockerfile, /cloister run .*--repo "\$repo" --dry-run/);
  // The dry run reads the declared skills as a run does, in the clean image.
  assert.match(dockerfile, /grep -q "A run refuses to start: /);
  // It is given a repository of its own, and the checkout the image installed
  // from is refused as one: it serves the run (ADR-0042, amended 2026-12-21).
  assert.match(dockerfile, /repo=\$\(mktemp -d\)/);
  assert.match(dockerfile, /--repo \/workspace --dry-run[^\n]*\|\| status=\$\?;[^\n]*\n[^\n]*test "\$status" -eq 2;/);
  assert.match(dockerfile, /grep -qF "cloister run: --repo \/workspace is the checkout that serves this run\."/);
  assert.match(dockerfile, /CLOISTER_REQUIRE_CONFINEMENT=1/);
});

test("the binary conformance test can require an installed binary without skips", () => {
  const conformance = read("tools/harness-sandbox/test/cloister-harness-binary.test.mjs");
  assert.match(conformance, /process\.env\.CLOISTER_HARNESS_BIN/);
  assert.match(conformance, /process\.env\.CLOISTER_REQUIRE_CONFINEMENT/);
  assert.match(conformance, /confinement prerequisite/);
});

test("Task and CI expose the clean image gate", () => {
  const task = taskGraph(root).get("test:install:image");
  assert.ok(task?.cmds.some((cmd) => cmd.startsWith("docker build ")), "test:install:image builds the image");
  const steps = parseYaml(read(".github/workflows/ci.yml")).jobs?.["install-image"]?.steps ?? [];
  assert.ok(
    steps.some((step) => typeof step?.run === "string" && step.run.trim() === "task test:install:image"),
    "CI's install-image job runs it",
  );
});
