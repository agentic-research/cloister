// Fresh-install smoke test.
//
// A normal test checkout already has node_modules, which hides a broken
// `task install`. This fixture copies the runnable project surface without
// dependencies, invokes the real root Taskfile, and then executes the CLI
// through the installed symlink.

import { taskGraph } from "../../lint/lib/taskfiles.mjs";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  cpSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { installCliLink, pathProblem, uninstallCliLink } from "../commands/install.mjs";
import { DEFAULT_TARGET, harnessStateDir, loadHarnessConfig } from "../lib/harness/targets.mjs";
import { resolveInstallLayout } from "../lib/install-layout.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const PROJECT_FILES = [
  "Taskfile.yml",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "bin",
  "cli",
  "rs/Cargo.toml",
  "rs/Taskfile.yml",
  "recipes/Taskfile.yml",
  "tools/dolt-grpc-demo/Taskfile.yml",
  "tools/harness-sandbox/Cargo.toml",
  "tools/harness-sandbox/Taskfile.yml",
  "cluster.toml",
  // The backends its inputs bring are the lock's, and its /mcp route attests
  // calls of their tools, so it does not render without it.
  "cluster.lock.toml",
  "gateway",
  // The template of the gateway's workerd config: install runs `cluster
  // generate`, which renders gateway/config.capnp from the checkout's
  // config.capnp (ADR-0090 §2).
  "config.capnp",
  // The checkout's wrangler config: a run serves the gateway from the
  // checkout with `wrangler dev`, and the dry run reads the companion Workers
  // it names, since no grant of the run may reach their directories (ADR-0042,
  // amended 2026-12-21).
  "wrangler.toml",
  "manifest",
  // The published cluster.toml schema: the parser reads it to refuse a key it
  // does not define, so a checkout without it cannot parse cluster.toml.
  "schema",
  "lint",
  "gen",
  "dev",
  "src",
  // What an upstream base is, is the vault's rule, and the declaration's
  // reader in src/ holds cluster.toml's vault proxy services to it
  // (vault/src/inject.ts; ADR-0082, amended 2026-12-20).
  "vault",
];

function makeFreshProject() {
  const root = mkdtempSync(join(tmpdir(), "cloister-install-"));
  for (const relativePath of PROJECT_FILES) {
    const destination = join(root, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(resolve(REPO_ROOT, relativePath), destination, { recursive: true });
  }
  return root;
}

function makePnpmShim(root, shimDir) {
  const shim = join(shimDir, "pnpm");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(shim, `#!/usr/bin/env node
import { appendFileSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";

const source = process.env.CLOISTER_TEST_SOURCE_NODE_MODULES;
if (!source) throw new Error("CLOISTER_TEST_SOURCE_NODE_MODULES is required");
if (process.argv.slice(2).join(" ") !== "install --frozen-lockfile") {
  throw new Error("unexpected pnpm arguments: " + process.argv.slice(2).join(" "));
}
appendFileSync(process.env.CLOISTER_TEST_TOOL_LOG, "pnpm " + process.argv.slice(2).join(" ") + "\\n");
symlinkSync(source, resolve(process.cwd(), "node_modules"), "dir");
`, { mode: 0o755 });
  chmodSync(shim, 0o755);
  return shim;
}

function makeCargoShim(shimDir) {
  const shim = join(shimDir, "cargo");
  writeFileSync(shim, `#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
appendFileSync(process.env.CLOISTER_TEST_TOOL_LOG, "cargo " + args.join(" ") + "\\n");
const manifestAt = args.indexOf("--manifest-path");
const manifest = manifestAt >= 0 ? args[manifestAt + 1] : "";
let output;
if (manifest === "tools/harness-sandbox/Cargo.toml") {
  output = "tools/harness-sandbox/target/release/cloister-harness";
} else if (manifest === "rs/Cargo.toml" && args.includes("cloister-host-runtime")) {
  if (!args.includes("--features") || !args.includes("llo-execution")) {
    throw new Error("host runtime must be built with the llo-execution feature");
  }
  output = "rs/target/release/cloister-host-runtime";
} else {
  throw new Error("unexpected cargo arguments: " + args.join(" "));
}
const path = resolve(process.cwd(), output);
mkdirSync(resolve(path, ".."), { recursive: true });
writeFileSync(path, "#!/bin/sh\\nexit 0\\n");
chmodSync(path, 0o755);
`, { mode: 0o755 });
  chmodSync(shim, 0o755);
  return shim;
}

test("Task install is only an alias for the first-party installer", () => {
  // An alias runs the CLI's command and nothing else: no dependency, no other
  // command (a symlink, pnpm or cargo of its own), and no status check.
  const graph = taskGraph(REPO_ROOT);
  for (const [name, command] of [
    ["install", "node bin/cloister.mjs install"],
    ["uninstall", "node bin/cloister.mjs uninstall"],
    ["runtime:build", "node bin/cloister.mjs runtime install"],
  ]) {
    const task = graph.get(name);
    assert.ok(task, `a Taskfile must declare ${name}`);
    assert.deepEqual(
      { deps: task.deps, calls: task.calls, cmds: task.cmds, status: task.status },
      { deps: [], calls: [], cmds: [command], status: [] },
      `${name} is only an alias for \`${command}\``,
    );
  }
});

test("uninstall removes only this checkout's symlink and keeps runtime files", () => {
  const root = mkdtempSync(join(tmpdir(), "cloister-uninstall-"));
  const layout = resolveInstallLayout({
    env: {
      CLOISTER_BIN_DIR: join(root, "installed/bin"),
      CLOISTER_LIBEXEC_DIR: join(root, "installed/libexec"),
    },
    home: root,
    checkoutRoot: root,
  });
  try {
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "bin/cloister.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    chmodSync(join(root, "bin/cloister.mjs"), 0o755);
    mkdirSync(layout.libexecDir, { recursive: true });
    writeFileSync(join(layout.libexecDir, "keep-me"), "runtime state\n");

    installCliLink(layout);
    assert.ok(existsSync(layout.cliLink));
    assert.deepEqual(uninstallCliLink(layout), { removed: true, reason: "owned" });
    assert.equal(existsSync(layout.cliLink), false);
    assert.ok(existsSync(join(layout.libexecDir, "keep-me")));

    mkdirSync(layout.binDir, { recursive: true });
    writeFileSync(layout.cliLink, "unrelated command\n");
    assert.throws(() => installCliLink(layout), /refusing to overwrite/);
    assert.throws(() => uninstallCliLink(layout), /refusing to remove/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install links no command that may not be executed", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cloister-unmarked-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const layout = resolveInstallLayout({ env: { CLOISTER_BIN_DIR: join(root, "installed/bin") }, home: root, checkoutRoot: root });
  const command = join(root, "bin/cloister.mjs");
  mkdirSync(dirname(command));
  writeFileSync(command, "#!/usr/bin/env node\n", { mode: 0o644 });
  assert.throws(() => installCliLink(layout), { message: `the Cloister command is not executable: ${command}` });
  assert.equal(existsSync(layout.binDir), false);
  chmodSync(command, 0o755);
  assert.equal(installCliLink(layout), command);
});

test("install asks which file `cloister` runs: the command just installed, however PATH names it, another before it, or none", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cloister-on-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const layout = resolveInstallLayout({
    env: { CLOISTER_BIN_DIR: join(root, "installed/bin") },
    home: root,
    checkoutRoot: root,
  });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/cloister.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  installCliLink(layout);
  symlinkSync(layout.binDir, join(root, "by-another-path"));
  const other = join(root, "other/cloister");
  mkdirSync(dirname(other));
  writeFileSync(other, "#!/bin/sh\n", { mode: 0o755 });

  const problem = (...directories) => pathProblem(layout, { PATH: directories.join(":") });
  assert.equal(problem(layout.binDir), null);
  assert.equal(problem(join(root, "by-another-path")), null);
  assert.equal(problem(layout.binDir, dirname(other)), null, "before another");
  assert.equal(
    problem(dirname(other), layout.binDir),
    `\`cloister\` on PATH is ${other}, which is another command. Put ${layout.binDir} before it on PATH.`,
  );
  const absent = `${layout.binDir} is not on PATH. Add it to PATH, or set CLOISTER_BIN_DIR to a directory already there.`;
  assert.equal(problem(join(root, "nothing-there")), absent);
  assert.equal(pathProblem(layout, {}), absent);
});

test("task install bootstraps dependencies before exposing a usable CLI", async () => {
  const root = makeFreshProject();
  const binDir = join(root, ".install", "bin");
  const libexecDir = join(root, ".install", "libexec");
  const shimDir = join(root, "shim");
  const toolLog = join(root, "tool.log");
  // The installed command reads the skills of the harness it would launch
  // from the home directory, so the fresh machine has one of its own. It lies
  // outside the checkout, as a home does: a confined run grants the harness's
  // state there, and a run grants nothing in the tree that serves it
  // (ADR-0042, amended 2026-12-21).
  const home = mkdtempSync(join(tmpdir(), "cloister-install-home-"));
  // The directory a confined run is asked to work in: a repository of the
  // operator's own, which the checkout is not.
  const repo = mkdtempSync(join(tmpdir(), "cloister-install-repo-"));
  makePnpmShim(root, shimDir);
  makeCargoShim(shimDir);

  try {
    assert.equal(existsSync(join(root, "node_modules")), false, "fixture must start dependency-free");
    assert.ok(
      statSync(join(root, "bin", "cloister.mjs")).mode & 0o111,
      "the package executable bit must survive a fresh checkout",
    );

    const install = spawnSync("task", ["-d", root, "install"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: home,
        CLOISTER_BIN_DIR: binDir,
        CLOISTER_LIBEXEC_DIR: libexecDir,
        // This test is about the bootstrap, not the microVM tier: point the
        // firmware lookup nowhere so a darwin-arm64 host with Homebrew libkrunfw
        // neither downloads LLO's worker nor writes the operator's real state
        // dir (cloister-991e65; that tier is covered in runtime-provider.test).
        CLOISTER_LIBKRUNFW: join(root, "no-libkrunfw"),
        CLOISTER_STATE_DIR: join(root, ".install", "state"),
        CLOISTER_TEST_SOURCE_NODE_MODULES: resolve(REPO_ROOT, "node_modules"),
        CLOISTER_TEST_TOOL_LOG: toolLog,
        // Where the command goes comes first, as an operator's PATH may have
        // it before anything is there.
        PATH: `${binDir}:${shimDir}:${process.env.PATH}`,
      },
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(
      install.status,
      0,
      `task install failed\nstdout:\n${install.stdout}\nstderr:\n${install.stderr}`,
    );

    assert.ok(existsSync(join(binDir, "cloister")), "task install must create the CLI symlink");
    assert.ok(install.stdout.includes("cloister install: ready — try: cloister --help\n"), install.stdout);
    const record = JSON.parse(readFileSync(join(libexecDir, "runtime-provider.json"), "utf8"));
    assert.equal(record.schema, "cloister/runtime-provider/v1");
    assert.equal(record.provider, "compatibility");
    assert.equal(record.maturity, "experimental");
    for (const artifact of ["nativeHelper", "hostRuntime"]) {
      assert.match(record.artifacts[artifact].sha256, /^[0-9a-f]{64}$/);
      const installed = join(libexecDir, record.artifacts[artifact].file);
      assert.ok(statSync(installed).mode & 0o111, `${artifact} must be executable`);
    }
    assert.equal(readFileSync(toolLog, "utf8"), [
      "pnpm install --frozen-lockfile",
      "cargo build --release --manifest-path tools/harness-sandbox/Cargo.toml",
      "cargo build --release --manifest-path rs/Cargo.toml -p cloister-host-runtime --features llo-execution",
      "",
    ].join("\n"));

    // The project is this checkout's tracked files, so its cluster.toml
    // declares the pr-board skill, and the fresh machine holds no skill:
    // `skills list` reports pr-board ABSENT and exits 1, as a run refuses to
    // start until the skill is there (ADR-0061). The dry run reports the
    // same state, read by the same function, and exits 0: it is install's
    // check that the installed command runs, on a machine with no skill yet.
    const declared = await loadHarnessConfig(join(root, "cluster.toml"));
    assert.ok(declared.skills.length > 0, "the checkout declares a skill, which the checks below read as ABSENT");
    const skillsDir = join(harnessStateDir(declared.targets.find((target) => target.name === DEFAULT_TARGET), home), "skills");
    const absent = declared.skills.map((skill) => `${"ABSENT".padEnd(10)} ${skill.name}`);
    const smoke = [
      { args: ["--help"], stdout: /cloister/i },
      { args: ["skills", "list", "--dir", root, "--state-dir", join(root, ".state")], status: 1, stdout: /declared and ABSENT/ },
      // With no directory named, the one a run reads: the declared harness's.
      { args: ["skills", "list", "--dir", root], status: 1, stdout: /declared and ABSENT/, includes: [`0 skill(s) in ${skillsDir}:`] },
      { args: ["cluster", "generate", "--check", "--dir", root], stdout: /all projections match/ },
      {
        args: ["run", "--dry-run", "--repo", repo],
        stdout: /DRY RUN/,
        includes: [`  skills:       ${skillsDir}`, ...absent, "A run refuses to start:"],
      },
      // The checkout serves the run, so it is never a run's --repo.
      {
        args: ["run", "--dry-run", "--repo", root],
        status: 2,
        stderrIncludes: [`--repo ${root} is the checkout that serves this run.`],
      },
    ];
    // A fresh machine moves no harness's state: a confined run refuses one
    // whose environment does (ADR-0061, amended 2026-12-22), and the shell this
    // runs in may hold one.
    const movesState = new Set(declared.targets.map((target) => target.stateDirEnv));
    const machineEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !movesState.has(name)));
    for (const check of smoke) {
      const cli = spawnSync(join(binDir, "cloister"), check.args, {
        cwd: root,
        env: {
          ...machineEnv,
          HOME: home,
          CLOISTER_BIN_DIR: binDir,
          CLOISTER_LIBEXEC_DIR: libexecDir,
          PATH: `${shimDir}:${process.env.PATH}`,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(
        cli.status,
        check.status ?? 0,
        `installed CLI failed: ${check.args.join(" ")}\nstdout:\n${cli.stdout}\nstderr:\n${cli.stderr}`,
      );
      if (check.stdout) assert.match(cli.stdout, check.stdout);
      for (const text of check.includes ?? []) {
        assert.ok(cli.stdout.includes(text), `${check.args.join(" ")} says ${JSON.stringify(text)}:\n${cli.stdout}`);
      }
      for (const text of check.stderrIncludes ?? []) {
        assert.ok(cli.stderr.includes(text), `${check.args.join(" ")} says ${JSON.stringify(text)}:\n${cli.stderr}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
