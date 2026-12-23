/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A caller that goes away stops the vault's request to the upstream (ADR-0082,
// amended again 2026-12-23).
//
// The gateway hands the vault's Durable Object a lifeline with each call, a
// stream it never writes, which workerd breaks when the gateway's request
// ends: lint/test/workerd-caller-departure.test.mjs holds workerd to that.
// These tests call the object over RPC with a lifeline of their own and break
// it themselves, against a test upstream that holds its answer until the
// test releases it (`stream.test`, vitest.config.ts). That upstream is a
// function the pool hands no signal, so it cannot see a request stopped: a
// test reads what the vault made of its request, the outcome it returned and
// the line it logged. A request's lifeline holds until the work it keeps
// under `waitUntil` has ended, and a call through the gateway's router keeps
// none.
//
// A test breaks a lifeline by aborting it, and the lifeline is workerd's own
// stream (`IdentityTransformStream`): a JS `TransformStream` aborted so
// leaves a rejection unhandled in workerd's pump of it over RPC, in the
// test's isolate. The gateway never aborts its lifeline; workerd breaks it.

import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { DeclaredService } from "../vault/src/inject.ts";
import { RATE_LIMITS } from "../vault/src/rate-bucket.ts";
import { Router } from "../src/router.ts";
import type { VerifiedLease } from "../src/routes/lease-middleware.ts";
import type { VaultOutcome, VaultProxyService } from "../src/routes/vault-proxy.ts";
import { VaultProxyRoute, type LeaseVerifier } from "../src/routes/vault-proxy-route.ts";
import type { Env } from "../src/types.ts";
import { lifelineSignal } from "../src/vault-store.ts";
import { answer, refusal } from "./helpers/vault-outcome.ts";
import { NOT_AFTER } from "./wire/fixtures/cert-chain.ts";

const STREAM_BASE = "https://stream.test";
const SECRET = "sk-vaulted-departure-secret";
const VAULT_NAME = "caller-departure";

/** A lifeline the test holds, and breaks by aborting it. */
function lifeline(): IdentityTransformStream {
  return new IdentityTransformStream();
}

// Each test calls as a peer of its own, so none spends another's slots or
// rate budget, which the vault keeps for each peer.
let peers = 0;
function nextPeer(): string {
  peers += 1;
  return peers.toString(16).padStart(64, "5");
}

function vault() {
  return env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(VAULT_NAME));
}

/** Store a credential for `peer`'s calls of `service`, at the test upstream. */
async function stored(peer: string, service: string): Promise<void> {
  await vault().putCredential(peer, service, { upstream: STREAM_BASE, credential: SECRET, allowedSubs: ["*"] });
}

function declaredAt(upstreamPath: string): DeclaredService {
  return {
    injection: { kind: "headerNamed", name: "x-api-key" },
    upstreamBaseUrl: STREAM_BASE,
    upstreamPath,
    rateLimitPerMinute: 0,
  };
}

/** `peer`'s call of `path` beneath the test upstream, with `line`. */
function call(peer: string, service: string, path: string, line: ReadableStream): Promise<VaultOutcome> {
  return vault().proxyRequest(
    peer, service, "anybody", new Request(`https://gateway.test/vault/proxy/${service}${path}`), declaredAt(path), line,
  );
}

/** Wait until the test upstream holds the request of `id`. */
async function arrived(id: string): Promise<void> {
  const res = await fetch(`${STREAM_BASE}/arrived/${id}`);
  expect(await res.text(), `the upstream's request ${id}`).toBe("arrived");
}

/** Let the test upstream answer the request of `id`, if it still holds it. */
async function release(id: string): Promise<void> {
  await (await fetch(`${STREAM_BASE}/release/${id}`)).text();
}

/** The structured lines the vault logs while `body` runs. */
async function logged(body: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    await body();
  } finally {
    spy.mockRestore();
  }
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("lifelineSignal", () => {
  /** The signal for `stream`, and the watch it hands the object to keep. */
  function watched(stream: ReadableStream): { signal: AbortSignal; watch: Promise<void> } {
    let watch: Promise<void> | undefined;
    const signal = lifelineSignal(stream, (kept) => { watch = kept; });
    if (watch === undefined) throw new Error("lifelineSignal handed the object no watch to keep");
    return { signal, watch };
  }

  it("aborts when its lifeline breaks, with the break's error", async () => {
    const line = lifeline();
    const { signal, watch } = watched(line.readable);
    const broke = new Error("the gateway's request ended");
    await line.writable.abort(broke);
    await watch;
    expect(signal.aborted).toBe(true);
    // workerd's stream hands the read the error as an error of its own,
    // with the same name and message.
    expect(signal.reason).toEqual(broke);
  });

  it("stops nothing when its lifeline closes", async () => {
    const line = lifeline();
    const { signal, watch } = watched(line.readable);
    await line.writable.close();
    await watch;
    expect(signal.aborted).toBe(false);
  });
});

describe("CredentialVault DO — a call's lifeline", () => {
  it("stops its request when the lifeline breaks before the upstream answers, and logs the call as stopped", async () => {
    const peer = nextPeer();
    const service = "departure-before-answer";
    await stored(peer, service);
    const id = crypto.randomUUID();
    const line = lifeline();
    let outcome: VaultOutcome | undefined;
    const lines = await logged(async () => {
      try {
        const made = call(peer, service, `/held/${id}`, line.readable);
        await arrived(id);
        await line.writable.abort(new Error("the gateway's request ended"));
        outcome = await made;
      } finally {
        await release(id);
      }
    });
    expect(outcome).toEqual({ kind: "stopped" });
    expect(lines.filter((entry) => entry.outcome === "stopped")).toEqual([
      expect.objectContaining({ target: "vault", op: "proxy_request", outcome: "stopped", subject_fp: peer, service }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it("frees the caller's slot as soon as a call is stopped", async () => {
    const peer = nextPeer();
    const service = "departure-slots";
    await stored(peer, service);
    const held = Array.from({ length: RATE_LIMITS.MAX_INFLIGHT }, () => ({ id: crypto.randomUUID(), line: lifeline() }));
    const over = { id: crypto.randomUUID(), line: lifeline() };
    const next = { id: crypto.randomUUID(), line: lifeline() };
    const lines = await logged(async () => {
      try {
        const calls = held.map(({ id, line }) => call(peer, service, `/held/${id}`, line.readable));
        for (const { id } of held) await arrived(id);
        // Every slot is held, so one call more is refused, and asks nothing.
        expect(refusal(await call(peer, service, `/held/${over.id}`, over.line.readable)).status).toBe(429);

        await held[0]!.line.writable.abort(new Error("the gateway's request ended"));
        expect(await calls[0]).toEqual({ kind: "stopped" });

        // Its slot is free: the next call is made, and answered.
        const made = call(peer, service, `/held/${next.id}`, next.line.readable);
        await arrived(next.id);
        await release(next.id);
        expect(await answer(await made).text()).toBe("released-by-request");

        for (const { id } of held.slice(1)) await release(id);
        for (const made of calls.slice(1)) expect(await answer(await made).text()).toBe("released-by-request");
      } finally {
        for (const { id } of [...held, over, next]) await release(id);
        // A lifeline that closes stops nothing, and ends the object's watch.
        for (const { line } of [...held.slice(1), over, next]) await line.writable.close();
      }
    });
    expect(lines.filter((entry) => entry.event === "rate_limited_burst")).toHaveLength(1);
    expect(lines.filter((entry) => entry.outcome === "stopped")).toHaveLength(1);
  });

  it("stops the answer's body when the lifeline breaks while a streamed answer is read", async () => {
    const peer = nextPeer();
    const service = "departure-mid-body";
    await stored(peer, service);
    const id = crypto.randomUUID();
    const line = lifeline();
    try {
      const body = answer(await call(peer, service, `/stream/${id}`, line.readable)).text();
      await line.writable.abort(new Error("the gateway's request ended"));
      await expect(body).rejects.toThrow();
    } finally {
      await release(id);
    }
  });
});

describe("the vault's route — the request keeps nothing under waitUntil", () => {
  /** A verifier that passes every call as `peerFp`'s. */
  function verifierFor(peerFp: string): LeaseVerifier {
    const lease: VerifiedLease = {
      peerFp,
      scope:    "vault-proxy:test",
      epoch:    1,
      notAfter: NOT_AFTER,
      certFp:   "test-cert-fp",
      nonce:    new Uint8Array(16),
      requestCanon: new Uint8Array(),
      certDer:  new Uint8Array(0),
      sig:      new Uint8Array(64),
    };
    return async () => ({ ok: true, lease });
  }

  // Work a request keeps under `waitUntil` holds its lifeline until it ends,
  // whenever the caller went, so the vault's request would run on that long.
  it("keeps nothing under the request's waitUntil for a call the vault answers", async () => {
    const peer = nextPeer();
    const service = "departure-router";
    await stored(peer, service);
    const declared: VaultProxyService = {
      name: service,
      upstreamBaseUrl: STREAM_BASE,
      injection: { kind: "headerNamed", name: "x-api-key" },
      defaultAllowedSubs: ["*"],
      rateLimitPerMinute: 0,
    };
    const router = new Router([new VaultProxyRoute({
      leaseVerifier: verifierFor(peer),
      services:      (name) => (name === service ? declared : null),
      bundleIdName:  VAULT_NAME,
    })]);
    const kept: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => { kept.push(promise); },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    const id = crypto.randomUUID();
    try {
      const res = await router.handle(
        new Request(`https://gateway.test/vault/proxy/${service}/stream/${id}`),
        env as unknown as Env,
        ctx,
      );
      expect(res.status).toBe(200);
      await release(id);
      expect(await res.text()).toBe("data: first\n\ndata: released-by-request\n\n");
    } finally {
      await release(id);
    }
    expect(kept).toEqual([]);
  });
});
