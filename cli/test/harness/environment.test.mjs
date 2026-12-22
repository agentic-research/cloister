// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a confined harness's environment holds (cli/lib/harness/environment.mjs,
// ADR-0064, amended 2026-12-22). The binary that applies it is held on the
// kernel in tools/harness-sandbox/test/cloister-harness-binary.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  KEPT_EVERYWHERE,
  credentialVariables,
  environmentNames,
  harnessEnvironment,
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
