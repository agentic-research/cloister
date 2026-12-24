// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One workerd: the lockfile resolves one version of it, and the image is
// built with that one (ADR-0001, amended 2026-12-06).
//
// Until 2026-12-06 there were three. melange.yaml, which builds the package
// the image is made of, wrote a version of its own and fetched that release
// (1.20250718.0). package.json asked for another (1.20260511.1), which is the
// one every test that starts workerd on a config ran, and the one ADR-0013's
// observations were made on. The Worker's own unit tests ran a third, the one
// the vitest pool's miniflare depends on (1.20260430.1). Nothing held any of
// them to another.
//
// These tests hold the two things that make it one:
//
//   - pnpm-lock.yaml resolves a single version of the workerd package, so the
//     vitest pool, wrangler and the tests that start workerd themselves all
//     run the same binary;
//   - the recipe's step that puts workerd in the image installs that binary.
//     The recipe writes no version. The test takes the step from the parsed
//     recipe and runs it, with the one melange variable it uses set to a
//     directory here, and compares what it installed with the binary the
//     tests run, byte for byte. The path it installs to is the image's
//     entrypoint, read from apko.yaml.
//
// They do not build the image: melange and apko are not part of the gate.
//
// Run with:
//   node --test lint/test/image-workerd.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { isExecutableFile } from "../../cli/lib/executable.mjs";
import { projectLockfile, resolvedVersions } from "../lib/pnpm-lock.mjs";
import { WORKERD, sandbox } from "../lib/workerd-run.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readYaml = (name) => parse(readFileSync(join(REPO, name), "utf8"));

/** The variable melange replaces with the directory a step installs into. */
const DESTDIR = "${{targets.destdir}}";

/** The SHA-256 of a file, read as a stream: the binary is over 100 MB. */
function sha256(path) {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", fail)
      .on("end", () => done(hash.digest("hex")));
  });
}

test("pnpm-lock.yaml resolves one version of workerd", () => {
  // The project's document: the lockfile also holds one that pins pnpm
  // itself (lint/lib/pnpm-lock.mjs).
  const lock = projectLockfile();
  const versions = resolvedVersions(lock, "workerd");
  assert.equal(
    versions.length,
    1,
    `pnpm-lock.yaml resolves workerd ${versions.join(" and ")}. The vitest pool and wrangler depend on an exact workerd through miniflare, ` +
      `so package.json's workerd, wrangler and @cloudflare/vitest-pool-workers move together: pick the releases of the two tools that ` +
      `depend on the workerd package.json names (\`npm view wrangler@<version> dependencies.workerd\`).`,
  );
  assert.equal(lock.importers["."].devDependencies.workerd.version, versions[0], "the workerd package.json names is not the one the lockfile resolves");
});

test("the image recipe installs the workerd the tests run, at the image's entrypoint", { timeout: 120_000 }, async () => {
  const entrypoint = readYaml("apko.yaml").entrypoint.command;
  const target = `${DESTDIR}${entrypoint}`;
  const steps = readYaml("melange.yaml").pipeline.filter((step) => typeof step.runs === "string" && step.runs.includes(target));
  assert.equal(
    steps.length,
    1,
    `${steps.length} steps of melange.yaml's pipeline write ${target}, the image's entrypoint (apko.yaml). ` +
      `One does: the step that installs the workerd pnpm resolved.`,
  );
  const [step] = steps;

  const dir = sandbox("image-workerd-");
  try {
    const script = step.runs.replaceAll(DESTDIR, () => dir);
    assert.ok(!script.includes("${{"), `the step "${step.name}" uses a melange variable other than ${DESTDIR}, so running it here would not be running it:\n${step.runs}`);
    // melange runs a step's `runs` with a shell that stops at the first
    // failure, from the workspace root. `node` is the one running this test.
    const ran = spawnSync("sh", ["-e", "-c", script], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` },
    });
    assert.equal(ran.status, 0, `the step "${step.name}" failed:\n${ran.stdout}${ran.stderr}`);

    const installed = join(dir, entrypoint);
    assert.ok(isExecutableFile(installed), `the step "${step.name}" installed no program at ${entrypoint}`);
    assert.equal(
      await sha256(installed),
      await sha256(WORKERD),
      `the step "${step.name}" installed a workerd that is not the one the tests run (${WORKERD}), so the image would run a workerd nothing here observes`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
