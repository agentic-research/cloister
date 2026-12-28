// SPDX-License-Identifier: AGPL-3.0-or-later

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifyExecutionReceipt } from "../../lib/runtime/llo-execution-adapter.mjs";
import {
  callLloJson,
  LLO_RESOURCE_LIMITS_CAPABILITY,
  LloClientError,
  lloProvision,
  requireResourceLimitsRevision,
  runLloEnvelope,
} from "../../lib/runtime/llo-client.mjs";
import {
  LLO_EXECUTION_OPERATIONS,
  lloExecutionRequest,
  validateLloExecutionResponse,
} from "../../lib/runtime/llo-execution-contract.mjs";
import { validate } from "../../lib/runtime/json-schema-subset.mjs";
import LLO_TOOLS from "../../../src/generated/llo-execution-tools.json" with { type: "json" };

test("the checked-in LLO execution artifact matches its content pin", () => {
  const lock = JSON.parse(readFileSync(
    new URL("../../../llo-execution-contract.lock.json", import.meta.url),
    "utf8",
  ));
  const artifact = readFileSync(
    new URL("../../../src/generated/llo-execution-tools.json", import.meta.url),
  );
  const digest = createHash("sha256").update(artifact).digest("hex");
  assert.equal(digest, lock.sha256);
  assert.equal(lock.artifact, "src/generated/llo-execution-tools.json");
  assert.match(lock.sourceCommit, /^[0-9a-f]{40}$/);
});

test("Cloister derives LLO operation names from the generated artifact", () => {
  assert.deepEqual(LLO_EXECUTION_OPERATIONS, LLO_TOOLS.map((tool) => tool.name));
  assert.deepEqual(lloExecutionRequest.capabilities(), {
    op: "llo_execution_capabilities",
  });
  assert.deepEqual(lloExecutionRequest.status(), {
    op: "llo_execution_status",
    runId: "",
  });
  assert.deepEqual(lloExecutionRequest.provision("microVm", "p-1"), {
    op: "llo_execution_provision",
    backendClass: "microVm",
    idempotencyKey: "p-1",
  });
  assert.deepEqual(lloExecutionRequest.inspect("run-1", 4), {
    op: "llo_execution_inspect",
    runId: "run-1",
    afterSequence: 4,
  });
  assert.throws(
    () => lloExecutionRequest.start({}, null),
    /grant must be an object/i,
  );
  assert.throws(
    () => lloExecutionRequest.inspect("run-1", -1),
    /request\.afterSequence: -1 below minimum 0/,
  );
});

// The RunSpec-builder tests that used to live here were removed with the builder
// (ADR-0063). They pinned a hand-written ten-field contract that shares no field
// name with the canonical eleven-field RunSpec, so they asserted the wrong thing
// green — including one that pinned `executable` as a host-shaped escape to be
// excluded, when `executable` is RunSpec @1, a required content-addressed
// ArtifactRef. Their instincts (fail closed, forward no undeclared field, admit
// no host path) belong on the GENERATED mapping when it lands: cloister-3e86e8.

test("Cloister refuses an unverifiable execution receipt by default", async () => {
  await assert.rejects(
    verifyExecutionReceipt({ receipt: { outcome: "completed" } }),
    /execution receipt could not be verified/i,
  );
});

test("Cloister accepts a receipt only when its injected verifier confirms it", async () => {
  const receipt = { outcome: "completed", signature: "sig" };
  const verified = await verifyExecutionReceipt(receipt, {
    verify: async (value) => value === receipt,
  });
  assert.equal(verified, receipt);
});

test("unverified evidence is available only through an explicit fixture downgrade", async () => {
  const receipt = { outcome: "fixture", signature: null };
  const accepted = await verifyExecutionReceipt(receipt, {
    allowUnverifiedEvidence: true,
    localFixture: true,
    env: { CLOISTER_MODE: "dev" },
  });
  assert.equal(accepted, receipt);
});

// The downgrade covers "no verifier was available", never "the verifier said
// no". Falling through a rejection into the downgrade would accept a receipt
// that was verified AS BAD — strictly worse than one never checked.
test("a verifier's rejection is terminal and the fixture downgrade cannot override it", async () => {
  await assert.rejects(
    verifyExecutionReceipt(
      { outcome: "tampered", signature: "bad" },
      {
        verify: async () => false,
        allowUnverifiedEvidence: true,
        localFixture: true,
        env: { CLOISTER_MODE: "dev" },
      },
    ),
    /rejected by the execution receipt verifier/i,
  );
});

// ADR-0042 / lint:no-dev-mode: `CLOISTER_MODE=dev` is the one place a relaxation
// can be anchored, because committed config can never set it. Without that
// anchor the two option flags are a per-call auth bypass, which ADR-0007 removed.
test("the fixture downgrade is inert outside CLOISTER_MODE=dev", async () => {
  await assert.rejects(
    verifyExecutionReceipt(
      { outcome: "fixture", signature: null },
      { allowUnverifiedEvidence: true, localFixture: true, env: {} },
    ),
    /execution receipt could not be verified/i,
  );
});

/**
 * A scripted LLO daemon: one socket per connection, answering by request op.
 * Records every request in order so a test can assert what was sent AND what
 * was never sent.
 */
function fakeDaemon(answers) {
  const sent = [];
  const connect = () => {
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.write = (line) => {
      const request = JSON.parse(line);
      sent.push(request);
      const answer = answers[request.op];
      if (!answer) throw new Error(`fake daemon has no answer for ${request.op}`);
      queueMicrotask(() => socket.emit("data", `${JSON.stringify(answer)}\n`));
    };
    socket.destroy = () => {};
    return socket;
  };
  return { sent, connect };
}

// What an LLO v0.21 daemon advertises (rs/ll-open/runtime/src/transport.rs
// `capabilities_json`): the contract, its backend, and the limits revision.
const V021_CAPABILITIES = {
  capabilities: [
    { name: "cloister/execution/v1", version: "v1" },
    { name: "backend/microvm", version: "krun-worker" },
    { name: "cloister/execution/v1/resource-limits", version: "2" },
  ],
};

// execution/v1 OCI ResourceLimits (LLO v0.21): zero means no ceiling. The
// microVM tier sizes whole MiB and whole vCPUs and refuses outputBytes and
// pids, so this is a set the tier the grant names would actually accept.
const OCI_LIMITS = {
  wallTimeMs: 1_000,
  outputBytes: 0,
  memory: { limit: 64 * 1024 * 1024 },
  cpu: { quota: 100_000, period: 100_000 },
  pids: { limit: 0 },
};

function envelope(limits = OCI_LIMITS) {
  const digest = { algorithm: "blake3-256", value: "a".repeat(64) };
  const evidence = { mediaType: "application/test-evidence", digest };
  return {
    spec: {
      schemaVersion: "cloister/execution/v1",
      executable: { digest, mediaType: "application/test-executable" },
      arguments: [],
      workspaceInputs: [],
      publicEnvironment: [],
      secretHandles: [],
      requestedInterfaces: ["cloister/execution/v1"],
      requestedLimits: limits,
      outputs: [],
      cancellationMode: "explicitOnly",
    },
    grant: {
      grantId: "g-1",
      issuerEvidence: evidence,
      expiresAtUnixMs: 4_000,
      replayKey: "replay-1",
      runSpecDigest: digest,
      workloadIdentityEvidence: evidence,
      actorProvenanceEvidence: evidence,
      capabilities: [{ grant: "urn:signet:cap:execute:run", interface: "cloister/execution/v1" }],
      confinementDigest: digest,
      backendClass: "microVm",
      limits,
      workspaces: [],
      allowedEgress: [],
      credentialBrokerRefs: [],
    },
  };
}

/** The envelopes this file writes, removed when its tests end. */
const work = mkdtempSync(join(tmpdir(), "cloister-llo-"));
after(() => rmSync(work, { recursive: true, force: true }));

function writeEnvelope(value) {
  const root = mkdtempSync(join(work, "envelope-"));
  const envelopePath = join(root, "execution.json");
  writeFileSync(envelopePath, JSON.stringify(value));
  return envelopePath;
}

test("LLO envelope client checks the limits revision, then sends only schema-bound spec and grant", async () => {
  const request = envelope();
  const response = { runId: "run-1", state: "running" };
  const daemon = fakeDaemon({
    llo_execution_capabilities: V021_CAPABILITIES,
    llo_execution_start: response,
  });
  const result = await runLloEnvelope("/run/llo.sock", writeEnvelope(request), {
    connect: daemon.connect,
  });
  assert.deepEqual(daemon.sent, [
    { op: "llo_execution_capabilities" },
    { op: "llo_execution_start", spec: request.spec, grant: request.grant },
  ]);
  assert.deepEqual(result, response);
});

test("the generated contract carries the OCI limits shape, not the pre-OCI one", () => {
  // The adapter's limits are accepted by Cloister's validator against the
  // pinned artifact...
  lloExecutionRequest.start(envelope().spec, envelope().grant);
  // ...and the pre-OCI keys are refused by name, as LLO's JSON carrier does.
  for (const stale of ["memoryBytes", "cpuMillis"]) {
    const old = envelope({ ...OCI_LIMITS, [stale]: 1 });
    assert.throws(
      () => lloExecutionRequest.start(old.spec, old.grant),
      new RegExp(`unexpected property "${stale}"`),
    );
  }
});

// cloister-dac140: a daemon that predates the OCI layout reads an OCI-shaped
// ResourceLimits as its own four words and silently drops memory, cpu and pids.
// It advertises no limits revision, so Cloister must refuse it before `start`.
for (const [label, capabilities] of [
  ["lacks the resource-limits entry", {
    capabilities: V021_CAPABILITIES.capabilities.filter(
      (entry) => entry.name !== "cloister/execution/v1/resource-limits",
    ),
  }],
  ["advertises a different resource-limits revision", {
    capabilities: V021_CAPABILITIES.capabilities.map((entry) => (
      entry.name === "cloister/execution/v1/resource-limits" ? { ...entry, version: "1" } : entry
    )),
  }],
]) {
  test(`Cloister refuses to start against a daemon that ${label}`, async () => {
    const daemon = fakeDaemon({
      llo_execution_capabilities: capabilities,
      llo_execution_start: { runId: "run-1", state: "running" },
    });
    await assert.rejects(
      runLloEnvelope("/run/llo.sock", writeEnvelope(envelope()), { connect: daemon.connect }),
      /refusing to start: LLO daemon does not advertise cloister\/execution\/v1\/resource-limits version 2/,
    );
    assert.deepEqual(
      daemon.sent.map((request) => request.op),
      ["llo_execution_capabilities"],
      "start must never reach a daemon that would drop the OCI ceilings",
    );
  });
}

test("the limits-revision gate reads the entry by name, not by position", () => {
  const reordered = { capabilities: [...V021_CAPABILITIES.capabilities].reverse() };
  assert.deepEqual(requireResourceLimitsRevision(reordered), LLO_RESOURCE_LIMITS_CAPABILITY);
  assert.throws(() => requireResourceLimitsRevision({ capabilities: [] }), /no such entry/);
  assert.throws(() => requireResourceLimitsRevision(undefined), /no such entry/);
});

test("LLO envelope client starts nothing once a stop has been asked for", async () => {
  const daemon = fakeDaemon({
    llo_execution_capabilities: V021_CAPABILITIES,
    llo_execution_start: { runId: "run-1", state: "running" },
  });
  const stop = new AbortController();
  const reason = new Error("stopped by SIGINT");
  stop.abort(reason);
  await assert.rejects(
    runLloEnvelope("/run/llo.sock", writeEnvelope(envelope()), { connect: daemon.connect, stop: stop.signal }),
    (error) => error === reason,
  );
  assert.deepEqual(daemon.sent.map((request) => request.op), ["llo_execution_capabilities"]);
});

test("an aborted signal ends a call to LLO at once, and one aborted before it connects nothing", async () => {
  // A daemon that never answers.
  let destroyed = 0;
  let connected = 0;
  const connect = () => {
    connected += 1;
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.write = () => {};
    socket.destroy = () => { destroyed += 1; };
    return socket;
  };
  const giveUp = new AbortController();
  const reason = new Error("stopped waiting");
  const call = callLloJson("/run/llo.sock", lloExecutionRequest.inspect("run-1", 0), { connect, signal: giveUp.signal });
  giveUp.abort(reason);
  await assert.rejects(call, (error) => error === reason);
  assert.deepEqual({ connected, destroyed }, { connected: 1, destroyed: 1 });

  await assert.rejects(
    callLloJson("/run/llo.sock", lloExecutionRequest.inspect("run-1", 0), { connect, signal: giveUp.signal }),
    (error) => error === reason,
  );
  assert.equal(connected, 1, "an aborted call connects nothing");
});

test("LLO envelope client rejects an envelope without both generated objects", async () => {
  const root = mkdtempSync(join(work, "invalid-"));
  const envelopePath = join(root, "invalid.json");
  writeFileSync(envelopePath, JSON.stringify({ spec: {} }));
  await assert.rejects(
    runLloEnvelope("/run/llo.sock", envelopePath),
    /schema-generated spec and grant/i,
  );
});

test("LLO provision uses the generated backend and idempotency contract", async () => {
  let sent;
  const result = await lloProvision("/run/llo.sock", "microVm", "provision-1", {
    connect: () => {
      const socket = new EventEmitter();
      socket.setEncoding = () => {};
      socket.write = (line) => {
        sent = JSON.parse(line);
        // LLO v0.29.0 (ley-line-open-ba86d3): ProvisionOutput.casRoot @2 —
        // the generated schema requires it, so a v0.29.0 reply carries it
        // (cloister-164236).
        queueMicrotask(() => socket.emit("data", '{"provisioned":true,"backendId":"backend-1","casRoot":"/state/leyline/cas-volume/mnt/cas"}\n'));
      };
      socket.destroy = () => {};
      return socket;
    },
  });
  assert.deepEqual(sent, {
    op: "llo_execution_provision",
    backendClass: "microVm",
    idempotencyKey: "provision-1",
  });
  assert.deepEqual(result, { provisioned: true, backendId: "backend-1", casRoot: "/state/leyline/cas-volume/mnt/cas" });
});

test("a provision reply without casRoot (a pre-v0.29.0 LLO) is refused by the generated schema", async () => {
  await assert.rejects(
    lloProvision("/run/llo.sock", "microVm", "provision-2", {
      connect: () => {
        const socket = new EventEmitter();
        socket.setEncoding = () => {};
        socket.write = () => queueMicrotask(() => socket.emit("data", '{"provisioned":true,"backendId":"backend-1"}\n'));
        socket.destroy = () => {};
        return socket;
      },
    }),
    /the LLO daemon is older than v0\.29\.0: its provision reply has no casRoot \(added in v0\.29\.0\)\. Run an LLO execution daemon at v0\.29\.0 or later/,
  );
});

test("the client refuses a request the artifact does not admit before it connects, however it was built", async () => {
  // Built by hand, not through lloExecutionRequest: a field the contract does
  // not declare, a value below a minimum, and NaN, which JSON writes as null.
  const refused = [
    [
      { op: "llo_execution_start", spec: envelope().spec, grant: { ...envelope().grant, cloisterInventedThis: true } },
      /request\.grant: unexpected property "cloisterInventedThis"/,
    ],
    [{ op: "llo_execution_inspect", runId: "run-1", afterSequence: -1 }, /request\.afterSequence: -1 below minimum 0/],
    [{ op: "llo_execution_inspect", runId: "run-1", afterSequence: Number.NaN }, /request\.afterSequence: expected integer, got null/],
    [{ op: "llo_execution_unknown" }, /unknown generated LLO execution operation: llo_execution_unknown/],
    [
      // What is sent is the JSON text, which a toJSON makes differ from the
      // object: the text is what is checked.
      {
        op: "llo_execution_inspect",
        runId: "run-1",
        afterSequence: 4,
        toJSON: () => ({ op: "llo_execution_inspect", runId: "run-1", afterSequence: -1 }),
      },
      /request\.afterSequence: -1 below minimum 0/,
    ],
  ];
  for (const [request, problem] of refused) {
    let connects = 0;
    const rejected = callLloJson("/run/llo.sock", request, {
      connect: () => {
        connects += 1;
        throw new Error("the client connected for a request it should have refused");
      },
    });
    await assert.rejects(rejected, (error) => {
      assert.ok(error instanceof LloClientError, error.message);
      assert.match(error.message, /^refusing to send an invalid llo_execution_\w+ request: /);
      assert.match(error.message, problem);
      return true;
    });
    assert.equal(connects, 0, `connected for ${JSON.stringify(request)}`);
  }
});

test("every operation's reply is checked against a schema the artifact holds", () => {
  // Each operation's reply is an object; a reply that is none is refused by
  // the schema, not for want of one.
  for (const operation of LLO_EXECUTION_OPERATIONS) {
    assert.throws(
      () => validateLloExecutionResponse(operation, []),
      /^TypeError: response does not match the generated schema: response: expected object, got array$/,
      operation,
    );
  }
});

test("a reply the artifact does not admit is refused, naming the field", async () => {
  await assert.rejects(
    lloProvision("/run/llo.sock", "microVm", "provision-3", {
      connect: () => {
        const socket = new EventEmitter();
        socket.setEncoding = () => {};
        socket.write = () => queueMicrotask(() => socket.emit(
          "data",
          '{"provisioned":"yes","backendId":"backend-1","casRoot":"/state/leyline/cas-volume/mnt/cas"}\n',
        ));
        socket.destroy = () => {};
        return socket;
      },
    }),
    /LLO returned an invalid llo_execution_provision response: response does not match the generated schema: response\.provisioned: expected boolean, got string/,
  );
});

/** `schema` and each schema it holds, by every keyword the validator reads one from. */
function* schemasIn(schema) {
  if (typeof schema === "boolean") return; // a whole schema, with no keyword
  yield schema;
  const { $defs = {}, properties = {}, oneOf = [], items = true, additionalProperties = true } = schema;
  for (const held of [...Object.values($defs), ...Object.values(properties), ...oneOf, items, additionalProperties]) yield* schemasIn(held);
}

test("every schema the artifact holds uses only keywords the validator implements", () => {
  // The validator refuses a schema for a keyword it does not implement before
  // it looks at the value, so each is read with any value, and none is ignored
  // when a request or a reply is checked. A reply's schema is a definition no
  // input reaches, so the definitions are read too.
  let read = 0;
  for (const tool of LLO_TOOLS) {
    for (const schema of schemasIn(tool.inputSchema)) {
      validate(null, schema, { root: tool.inputSchema });
      read += 1;
    }
  }
  assert.ok(read > LLO_EXECUTION_OPERATIONS.length, "the artifact holds no definitions");
});

test("LLO UDS client rejects an unbounded response", async () => {
  await assert.rejects(
    lloProvision("/run/llo.sock", "microVm", "bounded-1", {
      maxResponseBytes: 32,
      connect: () => {
        const socket = new EventEmitter();
        socket.setEncoding = () => {};
        socket.write = () => queueMicrotask(() => socket.emit("data", "x".repeat(33)));
        socket.destroy = () => {};
        return socket;
      },
    }),
    /exceeded the 32-byte limit/i,
  );
});

test("LLO UDS client times out a socket that never responds", async () => {
  await assert.rejects(
    lloProvision("/run/llo.sock", "microVm", "timeout-1", {
      timeoutMs: 5,
      connect: () => {
        const socket = new EventEmitter();
        socket.setEncoding = () => {};
        socket.write = () => {};
        socket.destroy = () => {};
        return socket;
      },
    }),
    /timed out after 5ms/i,
  );
});
