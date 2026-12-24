// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveInstallLayout } from "../../lib/install-layout.mjs";
import {
  readProviderRecord,
  resolveProviderArtifact,
} from "../../lib/runtime/provider-record.mjs";
import { installCompatibilityProvider } from "../../lib/runtime/install-compatibility.mjs";
import { hostRuntimeEnv, pinnedKrunWorkers, resolveHostRuntime } from "../../lib/runtime/compatibility-client.mjs";
import { resolveMicrovm } from "../../lib/runtime/provider-record.mjs";
import { main as runtimeMain } from "../../commands/runtime.mjs";
import { resolveNativeHelper } from "../../lib/harness/launch.mjs";
import { PreconditionError } from "../../lib/harness/types.mjs";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "cloister-provider-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Pre-991e65 tests are about the two cargo-built artifacts. Without this they
 * would reach for the real libkrunfw and the real LLO release on a darwin-arm64
 * host, and pass or fail by machine. */
const NO_MICROVM = { findLibkrunfw: () => null };

function fakeCargo(root, calls, { failHost = false } = {}) {
  return async (command, args, options) => {
    calls.push([command, ...args]);
    assert.equal(options.cwd, root);
    if (args.includes("tools/harness-sandbox/Cargo.toml")) {
      const output = join(root, "tools/harness-sandbox/target/release/cloister-harness");
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, "native helper\n");
      chmodSync(output, 0o755);
      return { status: 0 };
    }
    if (args.includes("rs/Cargo.toml")) {
      if (failHost) return { status: 1 };
      const output = join(root, "rs/target/release/cloister-host-runtime");
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, "host runtime\n");
      chmodSync(output, 0o755);
      return { status: 0 };
    }
    throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
  };
}

test("install layout has stable XDG-like defaults and explicit overrides", () => {
  const layout = resolveInstallLayout({
    env: {},
    home: "/home/example",
    checkoutRoot: "/src/cloister",
  });
  assert.deepEqual(layout, {
    checkoutRoot: "/src/cloister",
    binDir: "/home/example/.local/bin",
    cliLink: "/home/example/.local/bin/cloister",
    libexecDir: "/home/example/.local/libexec/cloister",
    providerRecord: "/home/example/.local/libexec/cloister/runtime-provider.json",
    nativeHelper: "/home/example/.local/libexec/cloister/cloister-harness",
    hostRuntime: "/home/example/.local/libexec/cloister/cloister-host-runtime",
    krunWorker: "/home/example/.local/libexec/cloister/leyline-krun-worker",
    stateDir: "/home/example/.local/state/cloister",
    casRoot: "/home/example/.local/state/cloister/cas",
    runRoot: "/home/example/.local/state/cloister/run",
    harnessRuns: "/home/example/.local/state/cloister/harness-runs",
    harnessReceipts: "/home/example/.local/state/cloister/harness-receipts",
  });

  const overridden = resolveInstallLayout({
    env: { CLOISTER_BIN_DIR: "/opt/bin", CLOISTER_LIBEXEC_DIR: "/opt/libexec" },
    home: "/ignored",
    checkoutRoot: "/src/cloister",
  });
  assert.equal(overridden.cliLink, "/opt/bin/cloister");
  assert.equal(overridden.providerRecord, "/opt/libexec/runtime-provider.json");
});

test("compatibility install copies both binaries and writes the provider record last", async (t) => {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: {
      CLOISTER_BIN_DIR: join(root, "installed/bin"),
      CLOISTER_LIBEXEC_DIR: join(root, "installed/libexec"),
    },
    home: root,
    checkoutRoot: root,
  });
  const calls = [];

  const installed = await installCompatibilityProvider({
    root,
    layout,
    spawn: fakeCargo(root, calls), ...NO_MICROVM,
    platform: "darwin",
  });

  assert.deepEqual(calls, [
    ["cargo", "build", "--release", "--manifest-path", "tools/harness-sandbox/Cargo.toml"],
    ["cargo", "build", "--release", "--manifest-path", "rs/Cargo.toml", "-p", "cloister-host-runtime", "--features", "llo-execution"],
  ]);
  assert.equal(installed.schema, "cloister/runtime-provider/v1");
  assert.equal(installed.provider, "compatibility");
  assert.equal(installed.maturity, "experimental");
  assert.ok(existsSync(layout.providerRecord));

  const fromDisk = readProviderRecord(layout);
  assert.equal(resolveProviderArtifact(fromDisk, "nativeHelper"), layout.nativeHelper);
  assert.equal(resolveProviderArtifact(fromDisk, "hostRuntime"), layout.hostRuntime);
  assert.match(fromDisk.artifacts.nativeHelper.sha256, /^[0-9a-f]{64}$/);
  assert.match(fromDisk.artifacts.hostRuntime.sha256, /^[0-9a-f]{64}$/);
});

test("provider resolution refuses a binary whose bytes changed after install", async (t) => {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: { CLOISTER_LIBEXEC_DIR: join(root, "libexec") },
    home: root,
    checkoutRoot: root,
  });
  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });
  writeFileSync(layout.hostRuntime, "tampered\n");

  const record = readProviderRecord(layout);
  assert.throws(
    () => resolveProviderArtifact(record, "hostRuntime"),
    /digest mismatch.*hostRuntime/i,
  );
});

test("confined harness launch resolves the native helper from the installed provider", async (t) => {
  const root = tempRoot(t);
  const env = { CLOISTER_LIBEXEC_DIR: join(root, "libexec") };
  const layout = resolveInstallLayout({ env, home: root, checkoutRoot: root });
  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });

  assert.equal(resolveNativeHelper({ root, env }), layout.nativeHelper);
});

test("a helper or host runtime the operator names that is no program is refused, and the installed one does not run in its place", async (t) => {
  const root = tempRoot(t);
  const env = { CLOISTER_LIBEXEC_DIR: join(root, "libexec") };
  const layout = resolveInstallLayout({ env, home: root, checkoutRoot: root });
  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });
  const directory = join(root, "a-directory");
  mkdirSync(directory);
  const unmarked = join(root, "unmarked");
  writeFileSync(unmarked, "a program\n", { mode: 0o644 });
  for (const named of [join(root, "absent"), directory, unmarked]) {
    assert.throws(() => resolveNativeHelper({ root, env: { ...env, CLOISTER_HARNESS_BIN: named } }), {
      message: `CLOISTER_HARNESS_BIN is not executable: ${named}\n` +
        "No fallback was used because an explicit override must fail closed.",
    });
    assert.throws(() => resolveHostRuntime({ env: { ...env, CLOISTER_HOST_RUNTIME_BIN: named } }), {
      message: `CLOISTER_HOST_RUNTIME_BIN is not executable: ${named}`,
    });
  }
  const program = join(root, "a-program");
  writeFileSync(program, "a program\n", { mode: 0o755 });
  assert.equal(resolveNativeHelper({ root, env: { ...env, CLOISTER_HARNESS_BIN: program } }), program);
  assert.deepEqual(resolveHostRuntime({ env: { ...env, CLOISTER_HOST_RUNTIME_BIN: program } }), {
    command: program, source: "explicit override",
  });
});

test("an installed helper or host runtime that may not be executed is refused by name, though its digest holds, and a run says why and what mends it", async (t) => {
  const root = tempRoot(t);
  const env = { CLOISTER_LIBEXEC_DIR: join(root, "libexec") };
  const layout = resolveInstallLayout({ env, home: root, checkoutRoot: root });
  const refusedWith = (message) => (error) =>
    error instanceof PreconditionError && error.exitCode === 2 && error.message === message;
  assert.throws(() => resolveNativeHelper({ root, env }), refusedWith(
    "The execution runtime is not installed.\nRun: cloister runtime install",
  ));

  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });
  for (const program of [layout.nativeHelper, layout.hostRuntime]) chmodSync(program, 0o644);
  assert.throws(() => resolveNativeHelper({ root, env }), refusedWith(
    `installed native helper is not executable: ${layout.nativeHelper}\nRun: cloister runtime install`,
  ));
  assert.throws(() => resolveHostRuntime({ env }), {
    message: `installed host runtime is not executable: ${layout.hostRuntime}`,
  });

  const { sha256 } = readProviderRecord(layout).artifacts.nativeHelper;
  writeFileSync(layout.nativeHelper, "tampered\n");
  assert.throws(() => resolveNativeHelper({ root, env }), refusedWith(
    `runtime provider digest mismatch for nativeHelper: expected ${sha256}, ` +
    `got ${createHash("sha256").update("tampered\n").digest("hex")}\nRun: cloister runtime install`,
  ));
});

test("provider selection rejects a record that changes the named compatibility contract", async (t) => {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: { CLOISTER_LIBEXEC_DIR: join(root, "libexec") },
    home: root,
    checkoutRoot: root,
  });
  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });
  const record = JSON.parse(readFileSync(layout.providerRecord, "utf8"));
  record.transport = "uds";
  writeFileSync(layout.providerRecord, JSON.stringify(record));

  assert.throws(() => readProviderRecord(layout), /transport.*subprocess/i);
});

test("a failed build never publishes a selectable provider record", async (t) => {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: { CLOISTER_LIBEXEC_DIR: join(root, "libexec") },
    home: root,
    checkoutRoot: root,
  });

  await assert.rejects(
    () => installCompatibilityProvider({
      root,
      layout,
      spawn: fakeCargo(root, [], { failHost: true }),
    }),
    /cloister-host-runtime/i,
  );
  assert.equal(existsSync(layout.providerRecord), false);
});

test("the on-disk provider record contains only relative artifact names", async (t) => {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: { CLOISTER_LIBEXEC_DIR: join(root, "libexec") },
    home: root,
    checkoutRoot: root,
  });
  await installCompatibilityProvider({ root, layout, spawn: fakeCargo(root, []), ...NO_MICROVM });
  const raw = JSON.parse(readFileSync(layout.providerRecord, "utf8"));
  assert.equal(raw.artifacts.nativeHelper.file, "cloister-harness");
  assert.equal(raw.artifacts.hostRuntime.file, "cloister-host-runtime");
});

test("cloister runtime install selects the named compatibility provider", async (t) => {
  const root = tempRoot(t);
  const calls = [];
  const logs = [];
  const status = await runtimeMain(["install"], {
    root,
    env: {
      CLOISTER_BIN_DIR: join(root, "bin"),
      CLOISTER_LIBEXEC_DIR: join(root, "libexec"),
    },
    log: (line) => logs.push(line),
    errLog: (line) => logs.push(`ERR:${line}`),
    installCompatibilityProvider: async (request) => {
      calls.push(request);
      return { provider: "compatibility", maturity: "experimental" };
    },
  });

  assert.equal(status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].root, root);
  assert.equal(calls[0].layout.libexecDir, join(root, "libexec"));
  assert.match(logs.join("\n"), /compatibility.*experimental/i);
});

// ── cloister-991e65: the microVM tier is provided by install ────────────────

function microvmFixture(t) {
  const root = tempRoot(t);
  const layout = resolveInstallLayout({
    env: {
      CLOISTER_LIBEXEC_DIR: join(root, "libexec"),
      CLOISTER_STATE_DIR: join(root, "state"),
    },
    home: root,
    checkoutRoot: root,
  });
  const fetched = join(root, "download/leyline-krun-worker");
  mkdirSync(dirname(fetched), { recursive: true });
  writeFileSync(fetched, "krun worker\n");
  const firmware = join(root, "lib/libkrunfw.5.dylib");
  mkdirSync(dirname(firmware), { recursive: true });
  writeFileSync(firmware, "guest kernel\n");
  const fetches = [];
  // LLO's CasVolume::provision, as `cloister-host-runtime provision-cas`
  // returns it (cloister-727354). The real one makes an hdiutil volume.
  const volumeRoot = join(root, "state/cas-volume/mnt/cas");
  const provisions = [];
  const provisionCas = (hostRuntime, stateDir) => {
    provisions.push({ hostRuntime, stateDir });
    mkdirSync(volumeRoot, { recursive: true });
    return {
      casRoot: volumeRoot,
      mountpoint: join(root, "state/cas-volume/mnt"),
      image: join(root, "state/cas-volume/cas.sparsebundle"),
      created: true,
      attached: true,
      sizeCapBytes: 64 << 30,
      filesystem: { caseSensitive: true, normalizationSensitive: false },
    };
  };
  const deps = {
    provisionCas,
    root,
    layout,
    spawn: fakeCargo(root, []),
    platform: "darwin",
    arch: "arm64",
    env: {},
    fetchKrunWorker: async (_root, target) => { fetches.push(target); return fetched; },
    findLibkrunfw: () => firmware,
  };
  return { root, layout, firmware, fetches, deps, volumeRoot, provisions };
}

test("install provides the microVM tier: pinned worker, CAS volume, run root, recorded firmware", async (t) => {
  const { layout, firmware, fetches, deps, volumeRoot, provisions } = microvmFixture(t);
  await installCompatibilityProvider(deps);

  assert.deepEqual(fetches, ["darwin-arm64"]);
  assert.ok(existsSync(layout.krunWorker));
  // The run root sits on the same case-sensitive volume as the CAS root: an
  // ephemeral rootfs is a copy of a CAS tree.
  const runRoot = join(dirname(volumeRoot), "run");
  assert.ok(existsSync(runRoot));
  // The CAS root is the one LLO's volume returned, decided here once
  // (cloister-727354) — not the old <state>/cas directory.
  assert.deepEqual(
    provisions,
    [{ hostRuntime: join(deps.root, "rs/target/release/cloister-host-runtime"), stateDir: layout.stateDir }],
    "provisioned with the freshly built binary, before anything is swapped into place",
  );
  assert.equal(existsSync(layout.casRoot), false, "the pre-volume store is not created any more");
  const record = readProviderRecord(layout);
  assert.equal(record.microvm.krunWorker.file, "leyline-krun-worker");
  assert.equal(record.microvm.libkrunfw.path, firmware);
  assert.deepEqual(resolveMicrovm(record), {
    krunWorker: layout.krunWorker,
    libkrunfw: firmware,
    casRoot: volumeRoot,
    casStateDir: layout.stateDir,
    runRoot,
  });
});

test("a failed provision leaves the previous install fully intact and says what to do", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await installCompatibilityProvider(deps);
  const before = readFileSync(layout.providerRecord, "utf8");
  const hostBefore = readFileSync(layout.hostRuntime);
  const workerBefore = readFileSync(layout.krunWorker);
  await assert.rejects(
    installCompatibilityProvider({
      ...deps,
      spawn: fakeCargo(deps.root, []),
      provisionCas: () => { throw new Error("could not provision the CAS volume: hdiutil: create failed - No space left on device"); },
    }),
    /No space left on device\nThe existing install was left unchanged\..*hdiutil works for this user.*re-run cloister runtime install/s,
  );
  assert.equal(readFileSync(layout.providerRecord, "utf8"), before, "record untouched");
  assert.deepEqual(readFileSync(layout.hostRuntime), hostBefore, "host runtime untouched");
  assert.deepEqual(readFileSync(layout.krunWorker), workerBefore, "worker untouched");
  resolveMicrovm(readProviderRecord(layout)); // still verifies: no digest mismatch
});

test("install refuses a CAS root LLO reports as case-insensitive", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await assert.rejects(
    installCompatibilityProvider({
      ...deps,
      provisionCas: () => ({ casRoot: "/x/cas", filesystem: { caseSensitive: false } }),
    }),
    /LLO provisioned a CAS root that is not case-sensitive/,
  );
  assert.equal(existsSync(layout.providerRecord), false);
});

test("an existing pre-volume store is neither migrated nor deleted, and re-import is named", async (t) => {
  const { layout, deps } = microvmFixture(t);
  mkdirSync(join(layout.casRoot, "abc123"), { recursive: true });
  const lines = [];
  await installCompatibilityProvider({ ...deps, log: (m) => lines.push(m) });
  assert.ok(existsSync(join(layout.casRoot, "abc123")), "the old store is left as it is");
  const text = lines.join("\n");
  assert.match(text, /The previous store .* is no longer used and was left as it is\. Re-import each microvm bundle/);
  assert.match(text, /CAS volume: .*case-sensitive; created/);
});

test("a host with no published worker installs without the tier and says why", async (t) => {
  const { layout, fetches, deps } = microvmFixture(t);
  const lines = [];
  await installCompatibilityProvider({ ...deps, platform: "linux", arch: "x64", log: (m) => lines.push(m) });
  assert.deepEqual(fetches, [], "nothing is fetched for a target LLO does not publish");
  assert.equal(readProviderRecord(layout).microvm, undefined);
  assert.match(lines.join("\n"), /microVM tier unavailable: .*darwin-arm64 only/);
});

test("no libkrunfw means no tier, with the install hint — never a guessed path", async (t) => {
  const { layout, deps } = microvmFixture(t);
  const lines = [];
  await installCompatibilityProvider({ ...deps, findLibkrunfw: () => null, log: (m) => lines.push(m) });
  assert.equal(readProviderRecord(layout).microvm, undefined);
  assert.match(lines.join("\n"), /libkrunfw not found.*brew install libkrunfw/);
});

test("a worker download that fails stops the install before any record is published", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await assert.rejects(
    installCompatibilityProvider({
      ...deps,
      fetchKrunWorker: async () => { throw new Error("schema-bridge: DIGEST MISMATCH for leyline-krun-worker-darwin-arm64"); },
    }),
    /leyline-krun-worker: schema-bridge: DIGEST MISMATCH/,
  );
  assert.equal(existsSync(layout.providerRecord), false);
});

test("a swapped guest kernel or worker is refused at run time", async (t) => {
  const { layout, firmware, deps } = microvmFixture(t);
  await installCompatibilityProvider(deps);
  writeFileSync(firmware, "a different kernel\n");
  assert.throws(() => resolveMicrovm(readProviderRecord(layout)), /digest mismatch for libkrunfw/);

  writeFileSync(firmware, "guest kernel\n");
  writeFileSync(layout.krunWorker, "tampered\n");
  assert.throws(() => resolveMicrovm(readProviderRecord(layout)), /digest mismatch for krunWorker/);
});

test("the host runtime is started with the installed tier; a value already set is passed through, not overwritten", async (t) => {
  const { layout, firmware, deps } = microvmFixture(t);
  await installCompatibilityProvider(deps);
  const record = readProviderRecord(layout);

  const pinned = pinnedTo(record);
  const env = hostRuntimeEnv(record, { PATH: "/usr/bin" }, { pinned });
  assert.equal(env.CLOISTER_KRUN_WORKER, layout.krunWorker);
  assert.equal(env.CLOISTER_CAS_ROOT, readProviderRecord(layout).microvm.casRoot);
  assert.equal(env.CLOISTER_CAS_STATE_DIR, layout.stateDir, "so the host runtime can re-attach the volume");
  assert.equal(env.CLOISTER_EPHEMERAL_ROOT, readProviderRecord(layout).microvm.runRoot);
  assert.equal(env.CLOISTER_LIBKRUNFW, firmware);
  assert.equal(env.DYLD_LIBRARY_PATH, dirname(firmware));
  assert.equal(env.PATH, "/usr/bin");

  // hostRuntimeEnv does not overwrite a value already set. That is NOT a
  // supported override of the CAS root: the CLI refuses a CLOISTER_CAS_ROOT
  // that differs from the record before it gets here (prepareCas,
  // runtime-status tests), and the host runtime refuses one that differs from
  // the attached volume (ensure_cas_volume_attached in the host runtime).
  const passedThrough = hostRuntimeEnv(record, { CLOISTER_CAS_ROOT: "/operator/cas" }, { pinned });
  assert.equal(passedThrough.CLOISTER_CAS_ROOT, "/operator/cas");
});

/** A pin that names exactly the worker the fixture installed. */
const pinnedTo = (record) => ({ version: "v0.0.0-fixture", digests: [record.microvm.krunWorker.sha256] });

test("a run refuses an installed worker this checkout does not pin, and names the step that fixes it", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await installCompatibilityProvider(deps);
  const record = readProviderRecord(layout);
  // Installed for another release: the worker it holds is not the pinned one.
  const other = { version: "v9.9.9", digests: ["0".repeat(64)] };
  assert.throws(
    () => hostRuntimeEnv(record, { PATH: "/usr/bin" }, { pinned: other }),
    /the installed leyline-krun-worker is not the one this checkout pins for ley-line-open v9\.9\.9 \(schema-bridge\.lock\.json\)\. It and the host runtime beside it were installed for another release\.\nRun: cloister runtime install$/,
  );
  // The pinned worker runs.
  assert.equal(hostRuntimeEnv(record, { PATH: "/usr/bin" }, { pinned: pinnedTo(record) }).CLOISTER_KRUN_WORKER, layout.krunWorker);
  // A worker the operator names is theirs, and is what runs: it is not checked against the pin.
  const operator = hostRuntimeEnv(record, { CLOISTER_KRUN_WORKER: "/operator/worker" }, { pinned: other });
  assert.equal(operator.CLOISTER_KRUN_WORKER, "/operator/worker");
});

test("the pinned worker is read from this checkout's lock, and a lock that cannot say fails closed", (t) => {
  const lock = JSON.parse(readFileSync(new URL("../../../schema-bridge.lock.json", import.meta.url), "utf8"));
  const pinned = pinnedKrunWorkers();
  assert.equal(pinned.version, lock.version);
  assert.deepEqual(pinned.digests, Object.values(lock.binaries["leyline-krun-worker"]));
  assert.ok(pinned.digests.length > 0, "the lock pins a worker");

  const root = mkdtempSync(join(tmpdir(), "pinned-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => pinnedKrunWorkers(root), /cannot check the installed microVM worker against this checkout's pin/);
  writeFileSync(join(root, "schema-bridge.lock.json"), JSON.stringify({ version: "v1.0.0", binaries: {} }));
  assert.throws(() => pinnedKrunWorkers(root), /pins no leyline-krun-worker, so the installed one cannot be checked/);
});

test("a record without the tier leaves the environment untouched", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await installCompatibilityProvider({ ...deps, findLibkrunfw: () => null });
  const env = { PATH: "/usr/bin" };
  assert.equal(hostRuntimeEnv(readProviderRecord(layout), env), env);
});

test("a half-written microvm section makes the record unselectable", async (t) => {
  const { layout, deps } = microvmFixture(t);
  await installCompatibilityProvider(deps);
  const raw = JSON.parse(readFileSync(layout.providerRecord, "utf8"));
  delete raw.microvm.libkrunfw.sha256;
  writeFileSync(layout.providerRecord, JSON.stringify(raw));
  assert.throws(() => readProviderRecord(layout), /libkrunfw\.sha256/);
});
