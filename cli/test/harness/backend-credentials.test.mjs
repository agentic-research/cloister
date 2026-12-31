// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a run says of a vault service that makes a backend's requests
// (ADR-0092) and that its gateway has no credential for (ADR-0042, amended
// 2026-12-31). The run gives its gateway the credential of one service, the one
// its harness uses, and the checkout's `.env.local` gives each other's. So a
// run says which has none before it makes anything, and goes on without.
//
// Each run here is `--setup-only`, over this checkout's declaration with a
// backend added to it, in a checkout of the test's own. That checkout's `cli/`
// is this one's, so this one's wrangler reads its `.env.local`.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { listenForStop, StopRequested } from "../../lib/child-processes.mjs";
import { launch, PreconditionError } from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { editToml, named } from "../fixtures/parsed.mjs";
import { standInAuthority, standInReceiptSigner, testDirectory } from "../fixtures/run-session.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DECLARATION = join(ROOT, "cluster.toml");

// Read from the declaration, so no provider is named here.
const { targets, services } = await loadHarnessConfig(DECLARATION);
/** A harness a run may start in either mode, and the service it uses. */
const HARNESS = targets.find(({ authModes }) => authModes.includes("audit") && authModes.includes("custody"));
const OWN = named(services, HARNESS.service, "vault services");

/** A service no harness uses, as an operator declares one for an MCP server. */
const TICKETS = {
  name: "tickets", upstreamBaseUrl: "https://mcp.example/mcp", injection: "authorizationBearer",
  credentialBinding: "TICKETS_TOKEN", defaultAllowedSubs: [], rateLimitPerMinute: 60,
};

/**
 * A checkout that declares, for each service `asked` names, a backend of its
 * name whose requests the service makes, and for each `brought` names an input
 * of its name, and whose `.env.local` holds `local`, or is not there when that
 * is null. `run` is a run set up in it in `mode`, `read` what the run started,
 * and `runsLeft` what is left of any run.
 */
function checkout(t, { asked = [], brought = [], local = null }) {
  const root = testDirectory(t, "backend-credentials-root-");
  const home = testDirectory(t, "backend-credentials-home-");
  writeFileSync(join(root, "cluster.toml"), editToml(readFileSync(DECLARATION, "utf8"), (doc) => {
    for (const service of brought) doc.inputs[service] = { ref: `https://${service}.example/server.json`, vaultService: service };
    if (asked.length + brought.length > 0) doc.gateway.vaultProxyServices.push(TICKETS);
    if (asked.length === 0) return;
    const { mcp } = doc.routes.find(({ kind }) => kind === "mcp");
    mcp.backends = asked.map((service) => (
      { name: service, handlesPrefix: `${service}_`, kind: "mcpProxy", mcpProxy: { vaultService: service, dynamicTools: true } }));
  }));
  symlinkSync(join(ROOT, "cli"), join(root, "cli"));
  if (local !== null) writeFileSync(join(root, ".env.local"), local);
  /** @type {string[][]} */
  const read = [];
  const signals = new EventEmitter();
  const deps = {
    env: {},
    homedir: () => home,
    companionWorkers: () => [],
    exists: () => true,
    listenForStop: (/** @type {object} */ options) => listenForStop({ ...options, signals, streams: [] }),
    // What the checkout's gateway/ holds is served-declaration.test.mjs's.
    loadHarnessConfig,
    devAuthority: async () => standInAuthority(),
    serveReceiptSigner: async () => standInReceiptSigner(),
    spawn: (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {object} */ options) => {
      read.push(args);
      return spawn(command, args, options);
    },
  };
  const runs = join(home, ".local/state/cloister/harness-runs");
  return {
    root, read, signals,
    runsLeft: () => (existsSync(runs) ? readdirSync(runs) : []),
    async run(/** @type {string} */ mode, /** @type {object} */ over = {}) {
      /** @type {string[]} */
      const said = [];
      await launch({
        root, targetName: HARNESS.name, setupOnly: true, wantsAudit: mode === "audit",
        credentialEnv: mode === "audit" ? {} : { [HARNESS.apiKeyEnv]: "a-key-that-is-not-a-secret" }, shimPort: "8799", sandbox: null,
      }, { ...deps, errLog: (/** @type {string} */ line) => { said.push(line); }, ...over });
      return said.filter((line) => line.startsWith("cloister — vault service"));
    },
  };
}

/** What is said of the service `name`, which makes the requests of the backend of its name, and has no credential for `why`. */
const lacking = (name, why) =>
  `cloister — vault service "${name}" makes the requests of backend "${name}" and has no credential, so the vault refuses each of its calls: ${why} (ADR-0058)`;
const UNGIVEN = lacking(TICKETS.name, ".env.local gives no TICKETS_TOKEN, the secret that holds its key");
const LEFT_EMPTY = lacking(OWN.name, `a run in audit leaves ${OWN.credentialBinding} empty, since its harness brings its own`);

test("a run says that a backend's vault service has no credential until .env.local gives the binding it names a value, read as wrangler dev binds it", async (t) => {
  /** @type {[what: string, local: string | null, said: string[]][]} */
  const cases = [
    ["there is no .env.local", null, [UNGIVEN]],
    ["it gives another name alone", "OTHER_TOKEN=given\n", [UNGIVEN]],
    ["it gives the name nothing", "TICKETS_TOKEN=\n", [UNGIVEN]],
    ["it gives what another name holds, which it does not give", "TICKETS_TOKEN=$OTHER_TOKEN\n", [UNGIVEN]],
    ["it gives what another name holds", "OTHER_TOKEN=given\nTICKETS_TOKEN=$OTHER_TOKEN\n", []],
    ["it gives it a value", "TICKETS_TOKEN=given\n", []],
  ];
  await Promise.all(cases.map(([what, local, said]) => t.test(what, async (t) => {
    assert.deepEqual(await checkout(t, { asked: [TICKETS.name], local }).run("audit"), said);
  })));
});

test("of the service its harness uses, a run in custody gives the key, and one in audit says it leaves the binding empty, whatever .env.local gives", async (t) => {
  const { run, read } = checkout(t, { asked: [OWN.name], local: `${OWN.credentialBinding}=given\n` });
  assert.deepEqual(await run("custody"), []);
  assert.deepEqual(await run("audit"), [LEFT_EMPTY]);
  assert.deepEqual(read, [], "the file is not read: it decides nothing here");
});

test("each service with none is said, in the declaration's order, and .env.local is read once for them", async (t) => {
  const { run, read, root } = checkout(t, { asked: [TICKETS.name, OWN.name], local: "" });
  assert.deepEqual(await run("audit"), [LEFT_EMPTY, UNGIVEN]);
  assert.deepEqual(read, [[join(root, "cli/lib/dev/wrangler-read.mjs")]]);
});

test("a run says it of an input's vault service too, since the backends that name it are the input's", async (t) => {
  const without = checkout(t, { brought: [TICKETS.name], local: "OTHER_TOKEN=given\n" });
  assert.deepEqual(await without.run("custody"), [UNGIVEN.replace("backend", () => "input")]);
  assert.deepEqual(await checkout(t, { brought: [TICKETS.name], local: "TICKETS_TOKEN=given\n" }).run("custody"), []);
});

test("a run whose backends name no vault service says nothing, and reads no file for it", async (t) => {
  const { run, read } = checkout(t, { local: "OTHER_TOKEN=given\n" });
  assert.deepEqual([await run("custody"), await run("audit")], [[], []]);
  assert.deepEqual(read, []);
});

test("a .env.local that is not read refuses the run before anything is made, and no value is repeated", async (t) => {
  const unread = checkout(t, { asked: [TICKETS.name] });
  mkdirSync(join(unread.root, ".env.local"));
  const refusing = checkout(t, { asked: [TICKETS.name], local: "TICKETS_TOKEN=not-a-secret\n" });
  const noReader = {
    devAuthority: () => assert.fail("an authority was made"),
    spawn: () => spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: ["ignore", "pipe", "pipe"], detached: true }),
  };
  for (const [{ root, run, runsLeft }, why] of [
    [unread, "EISDIR"],
    [refusing, `the wrangler of ${refusing.root} did not read the file: it exited 3`],
  ]) {
    const refused = await run("audit", noReader).then(() => assert.fail("the run was not refused"), (error) => error);
    assert.ok(refused instanceof PreconditionError, String(refused));
    assert.equal(refused.message, `${join(root, ".env.local")} could not be read, and a run gives the gateway what it holds: ${why}`);
    assert.deepEqual(runsLeft(), []);
  }
});

test("a run asked to stop while its .env.local is read ends what reads it and makes nothing, and says it was stopped", async (t) => {
  const { run, signals, runsLeft } = checkout(t, { asked: [TICKETS.name], local: "TICKETS_TOKEN=given\n" });
  const stopping = {
    devAuthority: () => assert.fail("an authority was made"),
    // Left alone, it fails after five seconds, and the run is refused for that.
    spawn: () => {
      const reader = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(3), 5000)"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
      signals.emit("SIGINT");
      return reader;
    },
  };
  await assert.rejects(run("audit", stopping), (error) => error instanceof StopRequested && error.signal === "SIGINT");
  assert.deepEqual(runsLeft(), []);
});
