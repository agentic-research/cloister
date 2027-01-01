// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The CI workflow's own gate, held to what its comments say.
//
// Branch protection requires checks by NAME, and that list lives in repository
// settings where no test can read it. So the workflow carries one job, `ci-ok`,
// that needs every other job, and that one name is what is required. These
// tests keep it true: a job added later and left out of `ci-ok` would be
// advisory, which is how a cluster test or the full-stack smoke could be red
// on a pull request that merged anyway.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const load = (name) => parse(readFileSync(join(WORKFLOWS, name), "utf8"));
const ci = load("ci.yml");
const GATE = "ci-ok";

test("ci-ok needs every other job in ci.yml", () => {
  const others = Object.keys(ci.jobs).filter((j) => j !== GATE).sort();
  assert.deepEqual([...ci.jobs[GATE].needs].sort(), others);
});

test("ci-ok runs when a job it needs failed, so it fails and is not skipped", () => {
  // A skipped required check counts as passing, so the gate must carry a
  // status function: with none, a failed dependency skips it. `!cancelled()`
  // runs it after a failure and not in a run a newer push cancelled.
  assert.equal(ci.jobs[GATE].if, "${{ !cancelled() }}");
});

test("only a job with a condition may be skipped, and ci-ok names each one", () => {
  const conditional = Object.entries(ci.jobs).filter(([name, job]) => name !== GATE && job.if !== undefined).map(([name]) => name);
  const script = ci.jobs[GATE].steps.map((s) => s.run ?? "").join("\n");
  assert.deepEqual(conditional, ["verify"], "a new conditional job needs a line in ci-ok saying it may be skipped");
  for (const name of conditional) assert.match(script, new RegExp(`\\.key != "${name}"`));
});

test("no job is allowed to fail quietly", () => {
  for (const [name, job] of Object.entries(ci.jobs)) {
    assert.equal(job["continue-on-error"], undefined, `${name} sets continue-on-error`);
  }
});

test("a run on main is never cancelled by the next push", () => {
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
    const { concurrency } = load(file);
    if (!concurrency) continue;
    assert.equal(concurrency["cancel-in-progress"], "${{ github.ref != 'refs/heads/main' }}", file);
    assert.match(concurrency.group, /github\.ref == 'refs\/heads\/main' && github\.sha/, file);
  }
});

test("a tool a workflow builds with cargo install is one pinned release, cached under that release", () => {
  // An install that names no version builds whatever is newest, and the cache
  // would hold it under a key that names another release.
  let installs = 0;
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
    for (const [name, job] of Object.entries(load(file).jobs ?? {})) {
      const steps = job.steps ?? [];
      for (const line of steps.flatMap((s) => (s.run ?? "").split("\n")).filter((l) => /\bcargo install\b/.test(l))) {
        const where = `${file} job ${name}: ${line.trim()}`;
        const [, crate, version] = line.match(/^\s*cargo install --locked "([\w-]+)@\$\{(\w+)\}"$/) ?? [];
        assert.ok(crate, `${where} does not name its version from the job's env`);
        assert.match(String(job.env?.[version] ?? ""), /^\d+\.\d+\.\d+$/, `${where}: ${version} is not an exact release in the job's env`);
        const restore = steps.find((s) => s.uses?.startsWith("actions/cache/restore@") && s.with.path.split("\n").includes(`~/.cargo/bin/${crate}`));
        assert.ok(restore, `${where}: no actions/cache/restore step holds ~/.cargo/bin/${crate}`);
        assert.ok(restore.with.key.includes(`\${{ env.${version} }}`), `${where}: the cache key does not name ${version}`);
        installs += 1;
      }
    }
  }
  assert.ok(installs > 0, "no cargo install found: the workflow changed shape, so this test reads nothing");
});

test("a Rust build is cached by rust-cache, which keeps one dependency set", () => {
  // actions/cache restores the newest entry whose key starts with a restore
  // key, and saves the whole path back under the new key. A cargo target
  // directory or registry cached that way gains every lockfile's build: the
  // lint job's reached 3.4 GB, and restoring it ran the job past its limit.
  // Swatinem/rust-cache keeps only what the current dependencies use before
  // it saves.
  const projects = execFileSync("git", ["-C", ROOT, "ls-files", "--", "*Cargo.toml"], { encoding: "utf8" })
    .split("\n").filter(Boolean).map((f) => dirname(f));
  assert.ok(projects.includes("rs"), "no Cargo project found, so this test reads nothing");
  const cargoPaths = ["~/.cargo/registry", "~/.cargo/git", ...projects.map((dir) => `${dir}/target`)];
  const under = (path, root) => path === root || path.startsWith(`${root}/`);
  // A path actions/cache is given holds a cargo path when it names it, a
  // directory above it, or a pattern that matches it.
  const holds = (path, cargo) => under(cargo, path) || under(path, cargo) || matchesGlob(cargo, path);

  const rustCache = [];
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
    for (const [name, job] of Object.entries(load(file).jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== "string") continue;
        const where = `${file} job ${name}, step "${step.name ?? step.uses}"`;
        if (/^actions\/cache(\/restore|\/save)?@/.test(step.uses)) {
          for (const path of String(step.with?.path ?? "").split("\n").map((p) => p.trim().replace(/\/+$/, "")).filter(Boolean)) {
            const cargo = cargoPaths.find((c) => holds(path, c));
            assert.equal(cargo, undefined, `${where}: actions/cache holds ${cargo} (path ${path}). Cache a Rust build with Swatinem/rust-cache`);
          }
        }
        if (step.uses.startsWith("Swatinem/rust-cache@")) rustCache.push({ where, step });
      }
    }
  }

  assert.ok(rustCache.length > 0, "no workflow step uses Swatinem/rust-cache, so this test reads nothing");
  const refs = [...new Set(rustCache.map(({ step }) => step.uses))];
  assert.equal(refs.length, 1, `Swatinem/rust-cache is used at more than one commit: ${refs.join(", ")}`);
  assert.match(refs[0], /^Swatinem\/rust-cache@[0-9a-f]{40}$/, `${refs[0]} is not Swatinem/rust-cache at a full commit`);
  // Each workspace it is given is one of this repository's Cargo projects, so
  // the cache it keeps is a build this repository runs.
  for (const { where, step } of rustCache) {
    for (const entry of String(step.with?.workspaces ?? "").split("\n").map((w) => w.trim()).filter(Boolean)) {
      const dir = entry.split("->")[0].trim();
      assert.ok(projects.includes(dir), `${where}: workspace ${JSON.stringify(dir)} is not a Cargo project in this repository`);
    }
  }
});

test("the engine binary the smoke runs is pinned in the lock file, by digest, and nowhere else", () => {
  const lock = JSON.parse(readFileSync(join(ROOT, "schema-bridge.lock.json"), "utf8"));
  assert.match(lock.binaries.leyline["linux-amd64"], /^[0-9a-f]{64}$/);
  const smoke = ci.jobs["smoke-e2e"];
  assert.equal(smoke.env.LEYLINE_RELEASE, undefined, "a second version pin is how the smoke fell behind");
  assert.match(smoke.steps.map((s) => s.run ?? "").join("\n"), /node gen\/fetch-schema-bridge\.mjs leyline/);
  assert.match(smoke.env.MACHE_SHA256, /^[0-9a-f]{64}$/);
});

test("an Ubuntu package is installed from the archive the action names, not from the runner image's apt sources", () => {
  // Image ubuntu-26.04 20261207.23.1, on AWS-hosted runners, configured no
  // Ubuntu archive, so `apt-get install capnproto` found no package and the
  // job failed before it ran a check. .github/actions/ubuntu-packages names the
  // archive for the runner's release, and every install goes through it.
  const ACTION = "./.github/actions/ubuntu-packages";
  const action = parse(readFileSync(join(ROOT, ACTION, "action.yml"), "utf8"));
  assert.equal(action.runs?.using, "composite", `${ACTION} is not a composite action`);
  // An apt command where a shell runs one: at the start of a line, or after
  // sudo, &&, ||, ; or |.
  const aptCommand = /(?:^|&&|\|\||[;|]|\bsudo)\s*(?:apt-get|apt|aptitude)\s/m;
  let installs = 0;
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
    for (const [name, job] of Object.entries(load(file).jobs ?? {})) {
      for (const step of job.steps ?? []) {
        const where = `${file} job ${name}, step "${step.name ?? step.uses ?? step.run}"`;
        assert.doesNotMatch(String(step.run ?? ""), aptCommand, `${where} runs apt itself. Install Ubuntu packages with uses: ${ACTION}`);
        if (step.uses === ACTION) {
          assert.match(String(step.with?.packages ?? ""), /\S/, `${where} names no package`);
          installs += 1;
        }
      }
    }
  }
  assert.ok(installs > 0, `no workflow step uses ${ACTION}, so this test reads nothing`);
});

test("one release of OpenTofu runs in CI, the one the action names and holds to its digest, in a job that leaves it no token", () => {
  const ACTION = "./.github/actions/opentofu";
  const action = parse(readFileSync(join(ROOT, ACTION, "action.yml"), "utf8"));
  assert.equal(action.runs?.using, "composite", `${ACTION} is not a composite action`);
  const [install, ...others] = action.runs.steps;
  assert.deepEqual(others, []);
  assert.match(install.env.TOFU_SHA256, /^[0-9a-f]{64}$/);
  assert.match(install.run, /^echo "\$\{TOFU_SHA256\} {2}\$RUNNER_TEMP\/tofu\.zip" \| sha256sum -c -$/m);
  const uses = [];
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
    for (const [name, job] of Object.entries(load(file).jobs ?? {})) {
      for (const step of job.steps ?? []) {
        const where = `${file} job ${name}, step "${step.name ?? step.uses ?? step.run}"`;
        assert.doesNotMatch(`${step.uses ?? ""} ${step.run ?? ""}`.replace(ACTION, ""), /opentofu|setup-terraform|hashicorp\.com/i, `${where} gets a tool of its own. Install OpenTofu with uses: ${ACTION}`);
        if (step.uses !== ACTION) continue;
        uses.push(name);
        // tofu runs the binary of each provider.
        assert.equal(job.steps.find((s) => s.uses?.startsWith("actions/checkout@")).with?.["persist-credentials"], false, `${where}: the checkout before it leaves a token`);
      }
    }
  }
  assert.ok(uses.length > 1, `the jobs that use ${ACTION}: ${uses.join(", ")}`);
});
