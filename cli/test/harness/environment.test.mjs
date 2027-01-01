// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a confined harness's environment holds (cli/lib/harness/environment.mjs,
// ADR-0064, amended 2026-12-22), and what each process a run starts beside it
// is given (ADR-0042, amended 2026-12-23). The binary that applies the first is
// held on the kernel in tools/harness-sandbox/test/cloister-harness-binary.test.mjs,
// and a real `wrangler dev` started with the second in
// cli/test/harness/run-wrangler.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  KEPT_EVERYWHERE,
  WRANGLER_RUN_SETTINGS,
  credentialVariables,
  environmentNames,
  harnessEnvironment,
  keptVariables,
  wranglerEnvironment,
} from "../../lib/harness/environment.mjs";

/** A target of the test's own, as cluster.toml declares one. */
const TARGET = Object.freeze({
  name: "fixture",
  baseUrlEnv: "FIXTURE_BASE_URL",
  stateDirEnv: "FIXTURE_STATE_DIR",
  stripEnv: Object.freeze(["FIXTURE_API_KEY", "FIXTURE_AUTH_TOKEN"]),
  apiKeyEnv: "FIXTURE_API_KEY",
  subscriptionTokenEnv: "FIXTURE_OAUTH_TOKEN",
});

test("every variable the C library reads the locale from is kept", () => {
  // sudo keeps every LC_*; the list keeps the ones the C library reads, so it
  // is held to what `locale` prints here, glibc's on Linux, the system's on
  // macOS: each line names one variable.
  const locale = spawnSync("locale", [], { encoding: "utf8", env: {}, timeout: 10_000 });
  assert.equal(locale.error, undefined, `locale runs: ${locale.error}`);
  assert.equal(locale.status, 0, locale.stderr);
  const names = locale.stdout.split("\n").filter((line) => line !== "").map((line) => line.slice(0, line.indexOf("=")));
  assert.ok(names.includes("LANG") && names.includes("LC_ALL"), locale.stdout);
  for (const name of names) assert.ok(KEPT_EVERYWHERE.includes(name), `${name} is kept`);
});

test("the kept names are each named once, and each can be carried by an environment", () => {
  assert.equal(new Set(KEPT_EVERYWHERE).size, KEPT_EVERYWHERE.length);
  for (const name of KEPT_EVERYWHERE) assert.match(name, /^[A-Z][A-Z_]*$/);
});

test("a harness keeps every harness's names, and the subscription token in audit alone", () => {
  // In custody the vault holds a key, and the token would be a second path to
  // the provider that no receipt covers. In audit it is the run's one
  // credential, which the proxy forwards (ADR-0064).
  assert.deepEqual(environmentNames(TARGET, { mode: "custody" }), {
    keep: [...KEPT_EVERYWHERE],
    set: ["FIXTURE_BASE_URL", "TMPDIR", "TMP", "TEMP"],
  });
  assert.deepEqual(environmentNames(TARGET, { mode: "audit" }), {
    keep: [...KEPT_EVERYWHERE, "FIXTURE_OAUTH_TOKEN"],
    set: ["FIXTURE_BASE_URL", "TMPDIR", "TMP", "TEMP"],
  });
  // A target with no subscription lane keeps nothing more in either mode.
  const custodyOnly = { ...TARGET, subscriptionTokenEnv: "" };
  for (const mode of /** @type {const} */ (["custody", "audit"])) {
    assert.deepEqual(environmentNames(custodyOnly, { mode }).keep, [...KEPT_EVERYWHERE]);
  }
});

test("the credentials a mode never gives the harness: what the target declares, its key, and in custody its token", () => {
  assert.deepEqual(credentialVariables(TARGET, { mode: "custody" }),
    ["FIXTURE_API_KEY", "FIXTURE_AUTH_TOKEN", "FIXTURE_OAUTH_TOKEN"]);
  assert.deepEqual(credentialVariables(TARGET, { mode: "audit" }), ["FIXTURE_API_KEY", "FIXTURE_AUTH_TOKEN"]);
  // Named once, and an empty declaration names nothing.
  assert.deepEqual(credentialVariables({ ...TARGET, stripEnv: ["FIXTURE_API_KEY"], subscriptionTokenEnv: "" },
    { mode: "custody" }), ["FIXTURE_API_KEY"]);
});

test("the policy names what the harness keeps and gives the values the run sets, and no other value", () => {
  const policy = harnessEnvironment(TARGET, { mode: "custody" }, {
    baseUrl: "http://127.0.0.1:8799/vault/proxy/fixture", scratchDir: "/tmp/cloister-run-0",
  });
  assert.deepEqual(policy, {
    env_keep: [...KEPT_EVERYWHERE],
    env_set: {
      FIXTURE_BASE_URL: "http://127.0.0.1:8799/vault/proxy/fixture",
      TMPDIR: "/tmp/cloister-run-0", TMP: "/tmp/cloister-run-0", TEMP: "/tmp/cloister-run-0",
    },
  });
});

test("a declaration that says two things of one variable is refused, naming each", () => {
  for (const [target, mode, says] of /** @type {const} */ ([
    [{ ...TARGET, subscriptionTokenEnv: "FIXTURE_AUTH_TOKEN" }, "audit", "FIXTURE_AUTH_TOKEN is kept from the operator's environment in audit, and declared a credential"],
    [{ ...TARGET, stripEnv: ["FIXTURE_API_KEY", "PATH"] }, "custody", "PATH is kept from the operator's environment in custody, and declared a credential"],
    [{ ...TARGET, subscriptionTokenEnv: "LANG" }, "audit", "LANG is kept twice"],
    [{ ...TARGET, subscriptionTokenEnv: "LANG" }, "custody", "LANG is kept from the operator's environment in custody, and declared a credential"],
    [{ ...TARGET, baseUrlEnv: "HOME" }, "custody", "HOME is kept from the operator's environment and set by the run"],
    [{ ...TARGET, baseUrlEnv: "TEMP" }, "custody", "TEMP is set twice"],
    [{ ...TARGET, baseUrlEnv: "FIXTURE_API_KEY" }, "custody", "FIXTURE_API_KEY is set by the run, and declared a credential"],
    [{ ...TARGET, stateDirEnv: "TMPDIR" }, "custody", "TMPDIR moves the harness's state, and is given to it"],
    [{ ...TARGET, baseUrlEnv: "" }, "custody", '"" is not the name of an environment variable'],
    [{ ...TARGET, stateDirEnv: "A\0B" }, "custody", '"A\\u0000B" is not the name of an environment variable'],
  ])) {
    assert.throws(() => environmentNames(target, { mode }), (error) =>
      error instanceof Error && error.message.startsWith('harness target "fixture": ') && error.message.includes(says),
    says);
  }
});

test("the kept variables are the names the environment holds, each as it holds it, an empty one included, and no other", () => {
  const env = { HOME: "/home/fixture", LANG: "", FAKE_SECRET: "fixture-not-a-secret", UNSET: undefined };
  assert.deepEqual(keptVariables(["HOME", "LANG", "UNSET", "ABSENT"], env), { HOME: "/home/fixture", LANG: "" });
  // A name the environment's prototype answers is not one it holds.
  assert.deepEqual(keptVariables(["constructor", "toString"], env), {});
  assert.deepEqual(keptVariables([], env), {});
});

test("a wrangler is given the names every harness keeps, wrangler's own configuration's, the certificates' when set, and what the run sets: no other variable", () => {
  const dirs = { tmpDir: "/run/fixture/tmp", registryDir: "/run/fixture/registry" };
  const env = {
    HOME: "/home/fixture",
    PATH: "/usr/bin",
    TZ: "",
    XDG_CONFIG_HOME: "/home/fixture/.config-elsewhere",
    SSL_CERT_FILE: "/etc/fixture/certificates.pem",
    // Set and empty: the built-in directory is the one workerd reads.
    SSL_CERT_DIR: "",
    FAKE_SECRET: "fixture-not-a-secret",
    // What would change the wrangler, the workerd it starts, or Node.
    CLOUDFLARE_ENV: "staging",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
    WRANGLER_BUILD_CONDITIONS: "fixture",
    MINIFLARE_WORKERD_PATH: "/fixture/workerd",
    MINIFLARE_WORKERD_CONFIG_DEBUG: "/fixture/config.txt",
    WORKERD_ALL_AUTOGATES: "1",
    ESBUILD_BINARY_PATH: "/fixture/esbuild",
    NODE_OPTIONS: "--require /fixture/preload.cjs",
    // What the run sets, whatever the shell holds.
    TMPDIR: "/fixture/tmp",
    WRANGLER_REGISTRY_PATH: "/fixture/registry",
    WRANGLER_SEND_METRICS: "true",
    WRANGLER_HIDE_BANNER: "false",
    X_LOCAL_EXPLORER: "true",
    X_LOCAL_OBSERVABILITY: "true",
  };
  assert.deepEqual(wranglerEnvironment(env, dirs), {
    HOME: "/home/fixture",
    PATH: "/usr/bin",
    TZ: "",
    XDG_CONFIG_HOME: "/home/fixture/.config-elsewhere",
    SSL_CERT_FILE: "/etc/fixture/certificates.pem",
    TMPDIR: "/run/fixture/tmp",
    TMP: "/run/fixture/tmp",
    TEMP: "/run/fixture/tmp",
    WRANGLER_REGISTRY_PATH: "/run/fixture/registry",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_SEND_ERROR_REPORTS: "false",
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    WRANGLER_HIDE_BANNER: "true",
    WRANGLER_WRITE_LOGS: "false",
    X_LOCAL_EXPLORER: "false",
    X_LOCAL_OBSERVABILITY: "false",
  });
  assert.deepEqual(Object.keys(WRANGLER_RUN_SETTINGS).sort(), [
    "CLOUDFLARE_CF_FETCH_ENABLED", "WRANGLER_HIDE_BANNER", "WRANGLER_SEND_ERROR_REPORTS",
    "WRANGLER_SEND_METRICS", "WRANGLER_WRITE_LOGS", "X_LOCAL_EXPLORER", "X_LOCAL_OBSERVABILITY",
  ]);
  // From an empty environment, what the run sets alone.
  assert.deepEqual(wranglerEnvironment({}, dirs), {
    TMPDIR: "/run/fixture/tmp",
    TMP: "/run/fixture/tmp",
    TEMP: "/run/fixture/tmp",
    WRANGLER_REGISTRY_PATH: "/run/fixture/registry",
    ...WRANGLER_RUN_SETTINGS,
  });
});
