/// <reference types="@cloudflare/vitest-pool-workers/types" />
// Unit tests for `VaultDoCredentialStore` — the production
// CredentialStore impl that delegates to `env.VAULT_STORE.proxyRequest`.
//
// Per cloister-e26ea8 (D1 of the DO saga). The CredentialStore seam
// in `vault-proxy-credential-store.ts:48` ships two impls:
//
//   - `InMemoryCredentialStore` — dev/test backing, plaintext credentials in a Map.
//   - `VaultDoCredentialStore` — production backing, delegates the entire
//     Request to vault DO so plaintext bytes never cross the trust boundary.
//
// These tests pin the wiring of the production impl: that it calls
// `idFromName(bundleIdName)` faithfully, threads args + body, returns what
// the vault says the call came to (`VaultOutcome`) as it came, and reads a
// DO RPC throw as `unknown`. Integration against a REAL vault DO is D3
// (cloister-e2d38a).

import { describe, expect, it } from "vitest";
import { VaultDoCredentialStore } from "../../src/routes/vault-do-credential-store.ts";
import type { VaultOutcome } from "../../src/routes/vault-proxy.ts";
import type { Env } from "../../src/types.ts";
import type { DeclaredService } from "../../vault/src/inject.ts";
import { answer, refusal } from "../helpers/vault-outcome.ts";

const TEST_PEER_FP = "sha256:test-peer-d1";
const TEST_SERVICE = "openai";
const TEST_CALLER  = "skill/openai/chat";
// What the declaration says of the service, which the store hands the vault.
const TEST_DECLARED: DeclaredService = {
  injection: { kind: "authorizationBearer" },
  upstreamBaseUrl: "https://api.openai.example",
  upstreamPath: "/v1/chat/completions",
};

// ── Test doubles for the vault DO namespace + stub ──────────────────────

interface ProxyRequestCall {
  subjectFp:        string;
  service:          string;
  callerSub:        string;
  incomingRequest:  Request;
  declared:         DeclaredService;
}

interface FakeStubBehavior {
  respondWith?: VaultOutcome;
  throwWith?:   Error;
}

function fakeNamespace(behavior: FakeStubBehavior): {
  ns:    DurableObjectNamespace;
  calls: ProxyRequestCall[];
  idNamesSeen: string[];
} {
  const calls: ProxyRequestCall[] = [];
  const idNamesSeen: string[] = [];
  const ns = {
    idFromName(name: string): DurableObjectId {
      idNamesSeen.push(name);
      return { name } as unknown as DurableObjectId;
    },
    get(_id: DurableObjectId): DurableObjectStub {
      return {
        async proxyRequest(
          subjectFp: string,
          service: string,
          callerSub: string,
          incomingRequest: Request,
          declared: DeclaredService,
        ): Promise<VaultOutcome> {
          calls.push({ subjectFp, service, callerSub, incomingRequest, declared });
          if (behavior.throwWith) throw behavior.throwWith;
          return behavior.respondWith ?? { kind: "answered", response: new Response("ok", { status: 200 }) };
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
  return { ns, calls, idNamesSeen };
}

function envWith(ns: DurableObjectNamespace | undefined): Env {
  return { VAULT_STORE: ns } as unknown as Env;
}

describe("VaultDoCredentialStore.resolve", () => {
  it("always returns null — vault DO never returns plaintext bytes (use forward instead)", async () => {
    const { ns } = fakeNamespace({});
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });
    const result = await store.resolve(TEST_PEER_FP, TEST_SERVICE);
    expect(result).toBeNull();
  });
});

describe("VaultDoCredentialStore.forward — delegation", () => {
  it("calls idFromName(bundleIdName) and delegates proxyRequest with all args", async () => {
    const { ns, calls, idNamesSeen } = fakeNamespace({});
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });

    const incoming = new Request("https://x.example/foo", { method: "POST", body: "hello" });
    await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, incoming, TEST_DECLARED);

    expect(idNamesSeen).toEqual(["router"]);
    expect(calls.length).toBe(1);
    expect(calls[0].subjectFp).toBe(TEST_PEER_FP);
    expect(calls[0].service).toBe(TEST_SERVICE);
    expect(calls[0].callerSub).toBe(TEST_CALLER);
    expect(calls[0].incomingRequest).toBe(incoming);
    expect(calls[0].declared).toBe(TEST_DECLARED);
  });

  it("returns the upstream's answer as the vault gave it (200 + body)", async () => {
    const upstreamBody = JSON.stringify({ choices: [{ text: "ok" }] });
    const { ns } = fakeNamespace({
      respondWith: {
        kind:     "answered",
        response: new Response(upstreamBody, { status: 200, headers: { "x-foo": "bar" } }),
      },
    });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });

    const res = answer(await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-foo")).toBe("bar");
    expect(await res.text()).toBe(upstreamBody);
  });
});

describe("VaultDoCredentialStore.forward — failure propagation", () => {
  it("returns the vault's 404 refusal as it came (the route collapses it)", async () => {
    const body = JSON.stringify({ error: "not_found" });
    const { ns } = fakeNamespace({ respondWith: { kind: "refused", response: new Response(body, { status: 404 }) } });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });

    const res = refusal(await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(body);
  });

  it("returns the vault's 429 refusal as it came (preserves retry-after)", async () => {
    const { ns } = fakeNamespace({
      respondWith: {
        kind:     "refused",
        response: new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "7" },
        }),
      },
    });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });

    const res = refusal(await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
  });

  // The RPC may fail after the vault made its request, so whether one was
  // sent is not known. The outcome carries nothing of the error; the route
  // writes Shape U's 502 for it (`wireResponse`).
  it("reads a vault DO RPC throw as unknown, carrying nothing of the error", async () => {
    const { ns } = fakeNamespace({ throwWith: new Error("DO RPC: connection reset by peer") });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });

    const orig = console.error;
    console.error = () => {};
    try {
      const outcome = await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
      expect(outcome).toEqual({ kind: "unknown" });
    } finally {
      console.error = orig;
    }
  });

  it("emits a structured console.error capturing the exception class + message on RPC throw (Obs O-OBS-4 + cloister-938b32)", async () => {
    const { ns } = fakeNamespace({ throwWith: new TypeError("DO eviction during fetch") });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });
    const errs: string[] = [];
    const orig = console.error;
    console.error = (line: string) => { errs.push(line); };
    try {
      await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    } finally {
      console.error = orig;
    }
    expect(errs.length).toBe(1);
    const parsed = JSON.parse(errs[0]);
    expect(parsed.kind).toBe("error");
    expect(parsed.source).toBe("cloister/credential-isolation/v1");
    expect(parsed.location).toBe("VaultDoCredentialStore.forward");
    // cloister-938b32 (C5 / §13.7.6): bundleIdName MUST NOT appear in plaintext.
    // A stable short fingerprint is emitted instead so operators can match
    // back to a known bundle by recomputing the same hash locally.
    expect(parsed.bundleIdName).toBeUndefined();
    expect(typeof parsed.bundleIdFp).toBe("string");
    expect(parsed.bundleIdFp).toMatch(/^[0-9a-f]{8}$/);
    expect(errs[0]).not.toContain("router");
    expect(parsed.service).toBe(TEST_SERVICE);
    expect(parsed.error_class).toBe("TypeError");
    expect(parsed.error_message).toBe("DO eviction during fetch");
    expect(parsed.bead).toBe("cloister-6e6bfb");
    expect(parsed.c5_bead).toBe("cloister-938b32");
  });

  it("distinct bundleIdName values produce distinct stable fingerprints (FNV-1a 32-bit)", async () => {
    // The fingerprint is the join key for operator triage when the
    // plaintext name is elided. Two stores must NOT collide on the same
    // fingerprint by accident under any realistic bundle-name choice.
    const errs: string[] = [];
    const orig = console.error;
    console.error = (line: string) => { errs.push(line); };
    try {
      const { ns: nsA } = fakeNamespace({ throwWith: new Error("RPC down") });
      const { ns: nsB } = fakeNamespace({ throwWith: new Error("RPC down") });
      const storeA = new VaultDoCredentialStore({ env: envWith(nsA), bundleIdName: "router" });
      const storeB = new VaultDoCredentialStore({ env: envWith(nsB), bundleIdName: "notme" });
      await storeA.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
      await storeB.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    } finally {
      console.error = orig;
    }
    const fpA = JSON.parse(errs[0]!).bundleIdFp;
    const fpB = JSON.parse(errs[1]!).bundleIdFp;
    expect(fpA).not.toBe(fpB);
    // Determinism: same name → same fingerprint across stores.
    const { ns: nsAprime } = fakeNamespace({ throwWith: new Error("RPC down") });
    const storeAprime = new VaultDoCredentialStore({ env: envWith(nsAprime), bundleIdName: "router" });
    const errs2: string[] = [];
    const orig2 = console.error;
    console.error = (line: string) => { errs2.push(line); };
    try {
      await storeAprime.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    } finally {
      console.error = orig2;
    }
    expect(JSON.parse(errs2[0]!).bundleIdFp).toBe(fpA);
  });

  it("redacts bundleIdName from error_message if the upstream error happens to echo it back (defensive)", async () => {
    // Defensive: stub error paths normally don't include constructor args, but a
    // future custom upstream could ("no DO with id-name 'router-prod'"). The
    // redaction guarantees the plaintext doesn't smuggle into error_message.
    const { ns } = fakeNamespace({
      throwWith: new Error("no DO instance with id-name 'router-prod' — check binding"),
    });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router-prod" });
    const errs: string[] = [];
    const orig = console.error;
    console.error = (line: string) => { errs.push(line); };
    try {
      await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    } finally {
      console.error = orig;
    }
    expect(errs.length).toBe(1);
    const parsed = JSON.parse(errs[0]);
    expect(parsed.error_message).not.toContain("router-prod");
    expect(parsed.error_message).toContain("<bundleIdName>");
    expect(errs[0]).not.toContain("router-prod");
  });

  it("structured log captures non-Error throws (string / object / undefined) safely", async () => {
    const { ns } = fakeNamespace({ throwWith: { weird: true } as unknown as Error });
    const store = new VaultDoCredentialStore({ env: envWith(ns), bundleIdName: "router" });
    const errs: string[] = [];
    const orig = console.error;
    console.error = (line: string) => { errs.push(line); };
    try {
      await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    } finally {
      console.error = orig;
    }
    expect(errs.length).toBe(1);
    const parsed = JSON.parse(errs[0]);
    // Non-Error throws coerce to `new Error(String(err))` — class is "Error", message is the toString
    expect(parsed.error_class).toBe("Error");
    expect(typeof parsed.error_message).toBe("string");
  });
});

describe("VaultDoCredentialStore — per-bundle isolation seam", () => {
  it("two stores with distinct bundleIdName values call idFromName with distinct names", async () => {
    const { ns: nsA, idNamesSeen: namesA } = fakeNamespace({});
    const { ns: nsB, idNamesSeen: namesB } = fakeNamespace({});

    const storeA = new VaultDoCredentialStore({ env: envWith(nsA), bundleIdName: "router" });
    const storeB = new VaultDoCredentialStore({ env: envWith(nsB), bundleIdName: "notme" });

    await storeA.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);
    await storeB.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED);

    expect(namesA).toEqual(["router"]);
    expect(namesB).toEqual(["notme"]);
  });
});

describe("VaultDoCredentialStore — missing binding", () => {
  it("refuses with 503 when env.VAULT_STORE is unset (defensive: composition should not build this in that case)", async () => {
    const store = new VaultDoCredentialStore({ env: envWith(undefined), bundleIdName: "router" });
    const res = refusal(await store.forward(TEST_PEER_FP, TEST_SERVICE, TEST_CALLER, new Request("https://x/"), TEST_DECLARED));
    expect(res.status).toBe(503);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("vault_unavailable");
  });
});
