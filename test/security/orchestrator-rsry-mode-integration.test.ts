/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Integration test: full bead-create orchestrator with BEAD_STORAGE_BACKEND="rsry".
//
// The unit tests in `test/routes/bead-create-orchestrator-backend.test.ts`
// pin the rsry wire and the resolver in isolation. This file runs the whole
// pipeline, BlobStore.put → rsry → TrustStore.applyAttestation, over the real
// stores and a stub of rosary, and holds the property the c8b907 migration
// rests on: the §13.4 audit joins a bead rosary wrote to its attestation, by
// the id rosary answered with.
//
//   1. Step 1 (BlobStore.put) runs against the real BlobStore DO.
//   2. Step 2 (rsry-mode) calls rsry's MCP `rsry_bead_create` via a stub
//      ROSARY_BUNDLE Fetcher; the stub returns a synthetic bead row.
//   3. Step 3 (TrustStore.applyAttestation) takes the attestation, which
//      names that row's id: in the chain (`attestationsForBead`), or, where
//      the chain does not take it, in the queue it lands from.
//
// Rosary shows a bead as it writes it, so step 3 comes after the bead can be
// read. A call whose attestation TrustStore takes nowhere is refused, and
// names the bead.

import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { INTERNAL_ERROR, JsonRpcInvocationError } from "../../src/backends.ts";
import {
  runBeadCreateOrchestrator,
  __resetBeadStoreDoWarnedForTest,
  type BeadCreateContext,
} from "../../src/routes/bead-create-orchestrator.ts";
import { attestationsForBead } from "../../src/storage/peer-attestations.ts";
import { RETRY_BACKOFF_MS } from "../../src/storage/pending-attestations.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { REFUSED, refuseRows, takeRows } from "../helpers/refuse-rows.ts";
import { runAlarmAfter } from "../helpers/trust-store.ts";

// ── Stub ROSARY_BUNDLE Fetcher (returns a fake rsry_bead_create result) ─

function makeRsryStub(syntheticId: string): {
  fetcher: Fetcher;
  /** The arguments of each `rsry_bead_create` it has answered. */
  created: Record<string, unknown>[];
} {
  const created: Record<string, unknown>[] = [];
  const fetcher: Fetcher = {
    async fetch(req: RequestInfo | URL): Promise<Response> {
      // Sanity-check the inbound shape — should be MCP tools/call to
      // rsry_bead_create. Failing here surfaces an orchestrator regression
      // as a test failure rather than a silent wrong call.
      const r = req instanceof Request ? req : new Request(req);
      const body = JSON.parse(await r.text()) as {
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      if (body.method !== "tools/call") {
        return new Response(`expected tools/call, got ${body.method}`, { status: 400 });
      }
      if (body.params.name !== "rsry_bead_create") {
        return new Response(`expected rsry_bead_create, got ${body.params.name}`, { status: 400 });
      }
      created.push(body.params.arguments);
      // Return synthetic MCP-shaped success.
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  id: syntheticId,
                  title: body.params.arguments.title ?? "stub-title",
                  state: "open",
                }),
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  } as unknown as Fetcher;
  return { fetcher, created };
}

// ── Context fixture (a verified lease's shape) ──────────────────────────

const CERT = new Uint8Array([0xCA, 0xFE]);
const SIG  = new Uint8Array([0xBA, 0xBE]);

const REQUEST = new TextEncoder().encode("POST\nhttp://x/mcp\n1000000\nAAAAAAAAAAAAAAAAAAAAAA\n{}");

function ctx(peerFp: string): BeadCreateContext {
  return {
    peerFp,
    scope:   "tool:bead_create:/r/test",
    certDer: CERT,
    sig:     SIG,
    requestCanon: REQUEST,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("orchestrator rsry-mode integration (cloister-decf0d + dea77c)", () => {
  const trust = trustStoreStub(env as unknown as Env);

  // The deprecation-warning one-shot flag is module-level; reset between
  // tests so the do-mode case observes a fresh fire.
  afterEach(async () => {
    __resetBeadStoreDoWarnedForTest();
    vi.restoreAllMocks();
    await takeRows(trust, "peer_attestations");
    await takeRows(trust, "pending_attestations");
  });

  it("rsry-mode: full chain lands a TrustStore attestation with bead_id linking to rsry's synthetic id", async () => {
    const peerFp = `sha256:rsry-mode-${Math.random()}`;
    const syntheticBeadId = `cloister-rsry-${Math.random().toString(36).slice(2, 10)}`;
    const { fetcher, created } = makeRsryStub(syntheticBeadId);

    // Custom env spread: real DOs + stub ROSARY_BUNDLE + flag set.
    const customEnv = {
      ...env,
      BEAD_STORAGE_BACKEND: "rsry",
      ROSARY_BUNDLE: fetcher,
    } as unknown as Env;

    const result = await runBeadCreateOrchestrator({
      toolArgs: { repo: "/tmp/rsry-test", title: "integration test bead" },
      env: customEnv,
      context: ctx(peerFp),
      nowMs: 1_000_000,
      afterAnswer: createExecutionContext(),
    });

    // rsry was called.
    expect(created.length).toBe(1);
    // The orchestrator returns rsry's synthetic id, not a fresh one.
    expect(result.id).toBe(syntheticBeadId);

    // The §13.4 audit chain landed: query TrustStore by bead_id and find
    // the attestation with content_hash matching the BlobStore digest.
    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    await runInDurableObject(trustStub, async (_, state) => {
      const rows = attestationsForBead(state.storage.sql, syntheticBeadId);
      expect(rows.length).toBe(1);
      expect(rows[0]!.bead_id).toBe(syntheticBeadId);
      expect(rows[0]!.content_hash).toBe(result.content_hash);
      expect(rows[0]!.peer_fingerprint).toBe(peerFp);
    });
  });

  it("rsry-mode: an attestation the chain does not take waits in TrustStore, and lands naming the bead rosary wrote", async () => {
    const peerFp = `sha256:rsry-waits-${Math.random()}`;
    const beadId = `cloister-rsry-${Math.random().toString(36).slice(2, 10)}`;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await refuseRows(trust, "peer_attestations", `NEW.peer_fingerprint = '${peerFp}'`);

    const result = await runBeadCreateOrchestrator({
      toolArgs: { repo: "/tmp/rsry-waits", title: "its attestation waits" },
      env: { ...env, BEAD_STORAGE_BACKEND: "rsry", ROSARY_BUNDLE: makeRsryStub(beadId).fetcher } as unknown as Env,
      context: ctx(peerFp),
      nowMs: Date.now(),
      afterAnswer: createExecutionContext(),
    });
    expect(result.id).toBe(beadId);
    const waiting = () => runInDurableObject(trust, (_, state) =>
      state.storage.sql.exec("SELECT bead_id, content_hash FROM pending_attestations WHERE peer_fp = ?", peerFp).toArray());
    expect(await waiting()).toEqual([{ bead_id: beadId, content_hash: result.content_hash }]);

    await takeRows(trust, "peer_attestations");
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runAlarmAfter(trust, RETRY_BACKOFF_MS[0]!)).toBe(true);
    expect(await waiting()).toEqual([]);
    const landed = await trust.attestationsForBead(beadId);
    expect(landed.map(({ peer_fingerprint, content_hash }) => [peer_fingerprint, content_hash])).toEqual([[peerFp, result.content_hash]]);
  });

  it("rsry-mode: a call whose attestation TrustStore takes nowhere is refused, -32603, and names the bead rosary wrote", async () => {
    const peerFp = `sha256:rsry-refused-${Math.random()}`;
    const beadId = `cloister-rsry-${Math.random().toString(36).slice(2, 10)}`;
    const { fetcher, created } = makeRsryStub(beadId);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await refuseRows(trust, "peer_attestations", `NEW.peer_fingerprint = '${peerFp}'`);
    await refuseRows(trust, "pending_attestations", `NEW.peer_fp = '${peerFp}'`);

    const refused = await runBeadCreateOrchestrator({
      toolArgs: { repo: "/tmp/rsry-refused", title: "attested nowhere" },
      env: { ...env, BEAD_STORAGE_BACKEND: "rsry", ROSARY_BUNDLE: fetcher } as unknown as Env,
      context: ctx(peerFp),
      nowMs: Date.now(),
      afterAnswer: createExecutionContext(),
    }).then(() => null, (error: unknown) => error);

    assert(refused instanceof JsonRpcInvocationError);
    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(created.length).toBe(1);
    expect(refused.message).toBe(
      `bead_create: rosary wrote bead ${beadId}, and TrustStore took no attestation of it ` +
      `(content_hash=${created[0]!["content_hash"]}): ${REFUSED}`,
    );
    expect(await trust.attestationsForBead(beadId)).toEqual([]);
  });

  it("do-mode (default): full chain ALSO lands a TrustStore attestation with bead_id (sub-bead 1 wired the legacy path too)", async () => {
    // Symmetry test: the bead_id column gets populated on the LEGACY path
    // too — sub-bead 1's orchestrator thread runs regardless of which
    // backend produced the bead row. Pin this so a future refactor that
    // forgets to thread bead_id through the "do" branch surfaces here.
    const peerFp = `sha256:do-mode-${Math.random()}`;
    // No BEAD_STORAGE_BACKEND set → defaults to "do". No ROSARY_BUNDLE
    // stub needed — the legacy path goes to BeadStore DO.
    const customEnv = env as unknown as Env;

    const result = await runBeadCreateOrchestrator({
      toolArgs: { repo: "/tmp/do-test", title: "legacy path bead" },
      env: customEnv,
      context: ctx(peerFp),
      nowMs: 2_000_000,
      afterAnswer: createExecutionContext(),
    });

    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    await runInDurableObject(trustStub, async (_, state) => {
      const rows = attestationsForBead(state.storage.sql, result.id);
      expect(rows.length).toBe(1);
      expect(rows[0]!.bead_id).toBe(result.id);
      expect(rows[0]!.content_hash).toBe(result.content_hash);
      expect(rows[0]!.peer_fingerprint).toBe(peerFp);
    });
  });

  it("rsry-mode honors §13.4 short-circuit: when rsry returns an error, NO TrustStore write happens", async () => {
    const peerFp = `sha256:rsry-short-circuit-${Math.random()}`;
    // Stub returns a JSON-RPC error — orchestrator should throw + skip Step 3.
    const broken: Fetcher = {
      async fetch(): Promise<Response> {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 0,
            error: { code: -32602, message: "rsry refused" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    } as unknown as Fetcher;
    const customEnv = {
      ...env,
      BEAD_STORAGE_BACKEND: "rsry",
      ROSARY_BUNDLE: broken,
    } as unknown as Env;

    await expect(
      runBeadCreateOrchestrator({
        toolArgs: { repo: "/tmp", title: "x" },
        env: customEnv,
        context: ctx(peerFp),
        nowMs: 3_000_000,
        afterAnswer: createExecutionContext(),
      }),
    ).rejects.toThrow(/rsry refused/);

    // Verify the peer has NO attestation chain entry — Step 3 was skipped.
    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    await runInDurableObject(trustStub, async (_, state) => {
      const rows = state.storage.sql.exec(
        "SELECT * FROM peer_attestations WHERE peer_fingerprint = ?",
        peerFp,
      ).toArray();
      expect(rows.length).toBe(0);
    });
  });

  // ── cloister-f34f7b: deprecation-warning fire on legacy do-mode ────────

  it("do-mode emits exactly ONE structured deprecation warning across multiple bead_create calls (c8b907 sub-bead 3 prep)", async () => {
    // Capture console.warn. Three back-to-back do-mode calls should
    // produce exactly ONE deprecation warning (module-level one-shot).
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: unknown) => {
      if (typeof arg === "string") warnings.push(arg);
    }) as typeof console.warn;
    try {
      const customEnv = env as unknown as Env;
      for (let i = 0; i < 3; i++) {
        await runBeadCreateOrchestrator({
          toolArgs: { repo: `/tmp/depwarn-${i}`, title: `bead ${i}` },
          env: customEnv,
          context: ctx(`sha256:depwarn-${Math.random()}-${i}`),
          nowMs: 4_000_000 + i,
          afterAnswer: createExecutionContext(),
        });
      }
    } finally {
      console.warn = orig;
    }

    // Filter to deprecation events only (other unrelated warnings may
    // appear in the workerd pool — rate-limit emits etc.).
    const deprecationEmits = warnings.filter((w) => {
      try {
        return JSON.parse(w).event === "bead_create.legacy_backend";
      } catch {
        return false;
      }
    });
    expect(deprecationEmits.length).toBe(1);

    // Structured payload pinned: operators alerting on this event need
    // the fields to remain stable.
    const emit = JSON.parse(deprecationEmits[0]!);
    expect(emit.event).toBe("bead_create.legacy_backend");
    expect(emit.backend).toBe("do");
    expect(emit.parent_epic).toBe("cloister-c8b907");
    expect(emit.deprecation).toMatch(/cloister-f34f7b/);
    expect(emit.actionable).toMatch(/BEAD_STORAGE_BACKEND="rsry"/);
    expect(emit.related_adr).toMatch(/ADR-0033/);
  });

  it("rsry-mode does NOT emit the deprecation warning (only do-mode triggers it)", async () => {
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: unknown) => {
      if (typeof arg === "string") warnings.push(arg);
    }) as typeof console.warn;
    try {
      const peerFp = `sha256:rsry-nowarn-${Math.random()}`;
      const syntheticId = `cloister-${Math.random().toString(36).slice(2, 10)}`;
      const { fetcher } = makeRsryStub(syntheticId);
      const customEnv = {
        ...env,
        BEAD_STORAGE_BACKEND: "rsry",
        ROSARY_BUNDLE: fetcher,
      } as unknown as Env;
      await runBeadCreateOrchestrator({
        toolArgs: { repo: "/tmp/rsry-nowarn", title: "should-not-warn" },
        env: customEnv,
        context: ctx(peerFp),
        nowMs: 5_000_000,
        afterAnswer: createExecutionContext(),
      });
    } finally {
      console.warn = orig;
    }

    const deprecationEmits = warnings.filter((w) => {
      try {
        return JSON.parse(w).event === "bead_create.legacy_backend";
      } catch {
        return false;
      }
    });
    expect(deprecationEmits.length).toBe(0);
  });
});
