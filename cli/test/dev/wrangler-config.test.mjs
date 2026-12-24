// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The config each wrangler cloister starts reads (cli/lib/dev/wrangler-config.mjs):
// the one it is named, with `--config`. The last test holds the reason to the
// pinned wrangler: named none, it reads a config from a directory above, by
// name before nearness, and follows a redirect file, and named one, it reads
// that one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { taskGraph } from "../../../lint/lib/taskfiles.mjs";
import { trackedFiles } from "../../../lint/lib/tracked-files.mjs";
import { wranglerBin } from "../../lib/dev/wrangler-bin.mjs";
import { WRANGLER_CONFIG_NAMES, checkoutWranglerConfig, wranglerConfigIn } from "../../lib/dev/wrangler-config.mjs";
import { WRANGLER_RUN_SETTINGS } from "../../lib/harness/environment.mjs";

/** This checkout, whose wrangler every run's gateway and the image's build run. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * A directory of the test's own, removed when it ends.
 *
 * @param {import("node:test").TestContext} t
 */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "wrangler-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a directory's config is the first of wrangler's names that is a file there, in wrangler's order", (t) => {
  const dir = scratch(t);
  assert.deepEqual(WRANGLER_CONFIG_NAMES, ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]);
  assert.equal(wranglerConfigIn(dir), null, "an empty directory holds none");
  // Each name in turn, the last first: the one wrangler looks for first wins.
  for (const name of [...WRANGLER_CONFIG_NAMES].reverse()) {
    writeFileSync(join(dir, name), "");
    assert.equal(wranglerConfigIn(dir), join(dir, name), name);
  }
});

test("a directory named as a config is no config, as wrangler reads the name", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "wrangler.json"));
  writeFileSync(join(dir, "wrangler.toml"), "");
  assert.equal(wranglerConfigIn(dir), join(dir, "wrangler.toml"));
});

test("a directory that holds no config has none, whatever the directory above it holds, and only its own names are asked", (t) => {
  const dir = scratch(t);
  for (const name of WRANGLER_CONFIG_NAMES) writeFileSync(join(dir, name), "");
  const child = join(dir, "child");
  mkdirSync(child);
  /** @type {string[]} */
  const asked = [];
  const found = wranglerConfigIn(child, {
    statSync: /** @type {typeof statSync} */ ((/** @type {string} */ path, /** @type {any} */ options) => {
      asked.push(path);
      return statSync(path, options);
    }),
  });
  assert.equal(found, null);
  assert.deepEqual(asked, WRANGLER_CONFIG_NAMES.map((name) => join(child, name)));
});

test("a name that cannot be read for a reason other than its absence is thrown, not passed over", (t) => {
  const dir = scratch(t);
  // A link to itself, which stat cannot follow, as root or not. wrangler
  // passes over a name it cannot read and goes on to the next, and above.
  symlinkSync("wrangler.json", join(dir, "wrangler.json"));
  writeFileSync(join(dir, "wrangler.toml"), "");
  /** @type {unknown} */
  let refused;
  try {
    statSync(join(dir, "wrangler.json"));
  } catch (error) {
    refused = error;
  }
  assert.ok(refused instanceof Error, "the link is refused by stat");
  assert.throws(() => wranglerConfigIn(dir), { name: refused.name, message: refused.message });
});

test("the checkout's config is the wrangler.toml git tracks at its root", () => {
  assert.equal(checkoutWranglerConfig(REPO), join(REPO, "wrangler.toml"));
  assert.deepEqual(trackedFiles(REPO, "wrangler.toml"), ["wrangler.toml"]);
});

test("task build names the root's wrangler.toml to wrangler", () => {
  // ROOT_DIR is Task's own: the directory of the root Taskfile.
  assert.deepEqual(taskGraph(REPO).get("build")?.cmds, ['pnpm exec wrangler build --config "{{.ROOT_DIR}}/wrangler.toml"']);
});

test("the pinned wrangler, named no config, reads one by its name before its nearness and follows a redirect file; named one, it reads that one", (t) => {
  const installed = wranglerBin(REPO);
  assert.ok(installed, "the checkout has a wrangler installed");
  const dir = scratch(t);
  const home = join(dir, "home");
  const temp = join(dir, "tmp");
  // Every config below lies beneath `root`, whose wrangler.json wrangler
  // finds before any directory above the test's: so what it reads is the
  // tree's, wherever the tree is.
  const root = join(dir, "root");
  const child = join(root, "child");
  const empty = join(root, "empty");
  const redirecting = join(root, "redirecting");
  for (const made of [home, temp, child, empty, join(redirecting, ".wrangler", "deploy")]) mkdirSync(made, { recursive: true });

  /**
   * A Worker named `name`, whose config is `config` and whose code is
   * `<name>.js` beside it.
   *
   * @param {string} config
   * @param {string} name
   */
  function worker(config, name) {
    const fields = { name, main: `${name}.js`, compatibility_date: "2025-01-01", send_metrics: false };
    writeFileSync(config, config.endsWith(".toml")
      ? Object.entries(fields).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n") + "\n"
      : JSON.stringify(fields));
    writeFileSync(join(dirname(config), `${name}.js`), `export default { fetch() { return new Response(${JSON.stringify(name)}); } };\n`);
  }
  worker(join(root, "wrangler.json"), "root");
  worker(join(child, "wrangler.toml"), "child");
  worker(join(redirecting, "wrangler.json"), "redirecting");
  worker(join(redirecting, "redirected.json"), "redirected");
  // What a build tool writes, which wrangler follows to the config it names.
  writeFileSync(join(redirecting, ".wrangler", "deploy", "config.json"), JSON.stringify({ configPath: "../../redirected.json" }));

  /**
   * The bundles wrangler writes when it builds, run in `cwd` with `args`
   * after the build's: one, the Worker it read the config of.
   *
   * @param {string} cwd
   * @param {string[]} args
   */
  function built(cwd, args) {
    const out = mkdtempSync(join(dir, "out-"));
    // It builds and exits before it deploys, asking nothing of the network:
    // no banner, whose update check asks the npm registry, no metrics and no
    // error report.
    const ran = spawnSync(process.execPath, [installed.bin, "deploy", "--dry-run", "--outdir", out, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TMPDIR: temp, ...WRANGLER_RUN_SETTINGS },
    });
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    return readdirSync(out).filter((file) => file.endsWith(".js"));
  }

  assert.deepEqual(built(child, []), ["root.js"], "named none, wrangler reads the wrangler.json above before the directory's own wrangler.toml");
  assert.deepEqual(built(child, ["--config", String(wranglerConfigIn(child))]), ["child.js"]);
  assert.equal(wranglerConfigIn(empty), null);
  assert.deepEqual(built(empty, []), ["root.js"], "named none, wrangler in a directory that holds no config reads one from above");
  assert.deepEqual(built(redirecting, []), ["redirected.js"], "named none, wrangler follows the redirect file");
  assert.deepEqual(built(redirecting, ["--config", String(wranglerConfigIn(redirecting))]), ["redirecting.js"]);
});
