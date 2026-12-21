// SPDX-License-Identifier: AGPL-3.0-or-later
//
// pnpm installs a version once it has been public for a day:
// `minimumReleaseAge`, in minutes, which pnpm-workspace.yaml states.
//
// pnpm 12 waits a day by default, and holds its default loosely. Where only a
// version younger than the cutoff satisfies a range, it installs that version
// and writes it into `minimumReleaseAgeExclude` in pnpm-workspace.yaml. A
// frozen install, as CI makes, refuses a locked version younger than the
// cutoff unless that list names it, so an entry pnpm wrote, committed with the
// lockfile, is a version let through. pnpm's changelog for the release that
// made a stated cutoff strict: "Previously an explicit cutoff was treated as
// non-strict, so immature versions were silently added to
// `minimumReleaseAgeExclude` instead of being gated with a prompt."
//
// With the cutoff stated, pnpm refuses the younger version: in CI with
// ERR_PNPM_NO_MATURE_MATCHING_VERSION, and elsewhere it asks first, and
// writes the entry only when the person running it says yes. These tests
// hold:
//
//   - pnpm-workspace.yaml states the cutoff, and lists no version to let
//     through it. An entry is refused whoever writes it: a yes to pnpm's
//     question, `pnpm audit --fix`, and a pnpm 10 switching to a pinned
//     release that is younger than its own cutoff each write one;
//   - the pnpm this repository pins (`pinnedPnpm`), with that file, refuses a
//     version published a day ago less an hour, and writes nothing, and a
//     frozen install refuses a lockfile that holds one. The version comes
//     from a registry this test serves on loopback, so nothing leaves the
//     machine. The hour is room for a slow run: the version is refused while
//     the cutoff is longer than 23 hours.
//
// Run with:
//   node --test lint/test/pnpm-release-age.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { pinnedPnpm } from "../lib/pinned-pnpm.mjs";
import { projectLockfile } from "../lib/pnpm-lock.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SETTINGS = join(REPO, "pnpm-workspace.yaml");

test("pnpm-workspace.yaml states pnpm's release-age cutoff, and lists no version to let through it", () => {
  const settings = parse(readFileSync(SETTINGS, "utf8"));
  assert.ok(
    Number.isInteger(settings.minimumReleaseAge) && settings.minimumReleaseAge > 0,
    `pnpm-workspace.yaml states minimumReleaseAge, a number of minutes: ${JSON.stringify(settings.minimumReleaseAge)}`,
  );
  assert.equal(
    settings.minimumReleaseAgeExclude,
    undefined,
    `pnpm-workspace.yaml lets these through pnpm's release-age cutoff: ${JSON.stringify(settings.minimumReleaseAgeExclude)}. ` +
      "Take the list out, and install each version once it is a day old.",
  );
});

/** The one package the registry serves, at the one version it serves. */
const NAME = "release-age-probe";
const VERSION = "1.0.0";
const PUBLISHED = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();

/** `NAME@VERSION` packed as npm packs a package: package/package.json, in a gzipped tar. */
function packed(dir) {
  const source = join(dir, "source");
  mkdirSync(join(source, "package"), { recursive: true });
  writeFileSync(join(source, "package", "package.json"), `${JSON.stringify({ name: NAME, version: VERSION })}\n`);
  const file = join(dir, `${NAME}-${VERSION}.tgz`);
  // COPYFILE_DISABLE: macOS's tar adds no ._ files.
  const tar = spawnSync("tar", ["-czf", file, "-C", source, "package"], { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  assert.equal(tar.error, undefined, `tar runs: ${tar.error?.message}`);
  assert.equal(tar.status, 0, `tar packed the probe:\n${tar.stderr}`);
  return readFileSync(file);
}

/** A registry on loopback that serves NAME at VERSION, published at PUBLISHED, and nothing else. */
async function registry(tgz) {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    const base = `http://127.0.0.1:${server.address().port}`;
    if (pathname === `/${NAME}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: NAME,
          "dist-tags": { latest: VERSION },
          versions: {
            [VERSION]: {
              name: NAME,
              version: VERSION,
              dist: {
                tarball: `${base}/${NAME}/-/${NAME}-${VERSION}.tgz`,
                shasum: createHash("sha1").update(tgz).digest("hex"),
                integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}`,
              },
            },
          },
          time: { created: PUBLISHED, modified: PUBLISHED, [VERSION]: PUBLISHED },
        }),
      );
    } else if (pathname === `/${NAME}/-/${NAME}-${VERSION}.tgz`) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(tgz);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

test("the pinned pnpm, with this repository's settings, refuses a version published a day ago less an hour, and a frozen install refuses a lockfile that holds one", { timeout: 240_000 }, async () => {
  const pnpm = pinnedPnpm(REPO);
  const dir = mkdtempSync(join(tmpdir(), "pnpm-release-age-"));
  const server = await registry(packed(dir));
  try {
    const project = join(dir, "project");
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "release-age", private: true, dependencies: { [NAME]: VERSION } }, null, 2)}\n`);
    const workspace = join(project, "pnpm-workspace.yaml");
    copyFileSync(SETTINGS, workspace);
    const settings = readFileSync(SETTINGS, "utf8");
    const lockfile = join(project, "pnpm-lock.yaml");

    // pnpm reads this project, its settings and the registry, and nothing of
    // the shell's: no proxy, no pnpm or npm setting from the environment, and
    // a home and XDG directories of its own, so no user config is read.
    // CI=true: no update check, and no question asked.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^((https?|all|no)_proxy|npm_config_.*|pnpm_config_.*)$/i.test(key)));
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
      env[name] = join(dir, name.toLowerCase());
      mkdirSync(env[name]);
    }
    env.CI = "true";
    const address = `http://127.0.0.1:${server.address().port}/`;
    let cache = join(dir, "cache");
    // Run asynchronously: this process serves the registry while pnpm runs.
    const install = (...args) =>
      new Promise((done) => {
        const child = spawn(pnpm.file, [...pnpm.args, "install", ...args, `--registry=${address}`, `--store-dir=${join(dir, "store")}`, `--cache-dir=${cache}`], { cwd: project, env });
        const out = [];
        child.stdout.on("data", (chunk) => out.push(chunk));
        child.stderr.on("data", (chunk) => out.push(chunk));
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.on("error", (error) => out.push(Buffer.from(String(error))));
        child.on("close", (status, signal) => {
          clearTimeout(timer);
          done({ status, signal, output: Buffer.concat(out).toString("utf8") });
        });
      });
    const lockedProbe = () => existsSync(lockfile) && projectLockfile(lockfile).packages?.[`${NAME}@${VERSION}`] !== undefined;
    // pnpm wrote nothing into its settings when the file is as it was copied
    // in. lint-allow-rawparse: the file is compared whole, byte for byte,
    // which a parser's reading of it would not show.
    const unchanged = (when) => assert.equal(readFileSync(workspace, "utf8"), settings, `pnpm wrote into pnpm-workspace.yaml when it ${when}`);

    const refused = await install("--no-frozen-lockfile");
    assert.notEqual(refused.status, 0, `pnpm installed ${NAME}@${VERSION}, published ${PUBLISHED}:\n${refused.output}`);
    assert.match(refused.output, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/, `pnpm refused the version for its age:\n${refused.output}`);
    unchanged("refused the version");
    assert.equal(lockedProbe(), false, "pnpm locked the version it refused");

    // A lockfile that holds the version, as one written elsewhere would: by
    // a run that sets the cutoff to nothing.
    const locked = await install("--no-frozen-lockfile", "--minimum-release-age=0");
    assert.equal(locked.status, 0, `pnpm installs the version with no cutoff:\n${locked.output}`);
    assert.equal(lockedProbe(), true, "pnpm locked the version");
    unchanged("locked the version");

    // CI's install, on a runner's empty cache: pnpm records a lockfile it has
    // checked in its cache, and checks it again only with other settings.
    rmSync(join(project, "node_modules"), { recursive: true, force: true });
    cache = join(dir, "cache-ci");
    const frozen = await install("--frozen-lockfile");
    assert.notEqual(frozen.status, 0, `a frozen install took a lockfile that holds ${NAME}@${VERSION}, published ${PUBLISHED}:\n${frozen.output}`);
    assert.match(frozen.output, /ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION/, `the frozen install refused the lockfile for the version's age:\n${frozen.output}`);
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});
