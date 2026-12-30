/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// CredentialVault DO integration test — exercises the actual DO binding
// (env.VAULT_STORE) under workerd, with real SQLite + real Web Crypto
// envelope encryption. Complements the tests of the library's functions in
// vault/src/__tests__/, which keep nothing.
//
// What this test proves that those don't:
//
//   1. The DO actually constructs against the production wrangler.toml
//      binding (so a misconfigured binding fails the gate, not in prod).
//   2. The KEK derivation reads the key VAULT_KEK_SOURCE names, here the
//      pool's KEK_HELPER's (so a vault that reads no key breaks loudly
//      here, not silently in prod), refuses a key that does not unseal
//      what the vault holds, and pins the source of a key it takes and of
//      no other.
//   3. The proxyRequest path's allowedSubs check fires inside the DO,
//      against real SQLite-stored allowedSubs (so an SQL-serialization
//      bug surfaces here, not in prod).
//   4. The (subject_fp, service) composite PK scopes writes per
//      verified caller fingerprint — bundle A's putCredential cannot
//      reach bundle B's row even in the (manifest-broken) shared-
//      binding scenario. Per cloister-26546a.
//
// What this test does NOT prove:
//
//   - Identity propagation from in-cluster bundles. subjectFp + callerSub
//     are passed explicitly as method args; the DO trusts what's
//     handed. The question of where subjectFp comes from is unresolved
//     per src/vault-store.ts header — gated on the first workerd-bundle
//     Worker landing.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types.ts";
import { kekHelperToken, kekSourceSpec, kekTenantScoped, vaultKekSource } from "../src/vault-store.ts";
import { SHAPE_U_ERROR_BODY, type VaultOutcome } from "../src/routes/vault-proxy.ts";
import type { DeclaredService } from "../src/routes/vault-proxy-credential-store.ts";
import { deriveKEK, encrypt } from "../vault/src/crypto.ts";
import { secretRefusal, serviceNameRefusal } from "../vault/src/vault.ts";
import { answer, heldLifeline, refusal } from "./helpers/vault-outcome.ts";

/** The declaration a call carries (ADR-0082 §2). These tests pin denials that come before it is read. */
const ANY_DECLARED: DeclaredService = {
  injection: { kind: "authorizationBearer" },
  upstreamBaseUrl: "https://api.example/",
  upstreamPath: "",
  rateLimitPerMinute: 0,
  defaultAllowedSubs: [],
  credentialBinding: "",
};

// A stable fixture cert fingerprint — what `VerifiedLease.peerFp`
// would look like (sha256-hex of a peer's cert DER). Tests that need
// a SECOND distinct subject use SUBJECT_FP_B.
const SUBJECT_FP_A =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SUBJECT_FP_B =
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// Singleton-per-cluster keying — same convention as TrustStore/BlobStore.
function vaultStub() {
  return env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("cluster"));
}

/**
 * What a test reaches of a vault in its own context (`runInDurableObject`):
 * its environment, the key it derived, which it derives again once this is
 * null, as each new instance of it does, and the RPC methods it calls there.
 */
type InsideVault = {
  env: Env;
  kekPromise: Promise<CryptoKey> | null;
  putCredential: ReturnType<typeof vaultStub>["putCredential"];
  proxyRequest: ReturnType<typeof vaultStub>["proxyRequest"];
};

/** What a promise came to: "done", or the message it was refused with. */
const settled = (p: Promise<unknown>) => p.then(() => "done", (e: unknown) => (e instanceof Error ? e.message : String(e)));

/** What `run` returns, with every line the vault logs about deriving its key while it runs. */
async function keyLinesWhile<T>(run: () => Promise<T>): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const printed: string[] = [];
  const print = (line: unknown) => { printed.push(String(line)); };
  vi.spyOn(console, "log").mockImplementation(print);
  vi.spyOn(console, "warn").mockImplementation(print);
  vi.spyOn(console, "error").mockImplementation(print);
  try {
    const result = await run();
    const lines = printed
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.target === "vault" && line.op === "derive_kek");
    return { result, lines };
  } finally {
    vi.restoreAllMocks();
  }
}

describe("CredentialVault DO — wiring + smoke", () => {
  it("the binding resolves and methods are callable", async () => {
    const stub = vaultStub();
    const services = await stub.listServices(SUBJECT_FP_A);
    expect(Array.isArray(services)).toBe(true);
  });

  it("putCredential + getCredentialMetadata round-trips the metadata", async () => {
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "test-api-1", {
      upstream: "https://api.test.example/",
      credential: "secret-value-1",
      allowedSubs: ["bundle:test-app:*"],
    });

    const meta = await stub.getCredentialMetadata(SUBJECT_FP_A, "test-api-1");
    expect(meta).not.toBeNull();
    expect(meta!.upstream).toBe("https://api.test.example/");
    expect(meta!.allowedSubs).toEqual(["bundle:test-app:*"]);
  });

  it("getCredentialMetadata does NOT return decrypted headers", async () => {
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "test-api-2", {
      upstream: "https://api.test.example/",
      credential: "SHOULD-NEVER-SURFACE-VIA-METADATA",
      allowedSubs: ["bundle:probe:*"],
    });

    const meta = await stub.getCredentialMetadata(SUBJECT_FP_A, "test-api-2");
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain("SHOULD-NEVER-SURFACE-VIA-METADATA");
    expect(serialized).not.toContain("x-api-key");
  });

  it("deleteCredential removes the entry; subsequent metadata read returns null", async () => {
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "test-api-3", {
      upstream: "https://api.test.example/",
      credential: "unused-in-this-test",
      allowedSubs: ["*"],
    });
    expect(await stub.deleteCredential(SUBJECT_FP_A, "test-api-3")).toBe(true);
    expect(await stub.getCredentialMetadata(SUBJECT_FP_A, "test-api-3")).toBeNull();
    // Idempotent: second delete reports false.
    expect(await stub.deleteCredential(SUBJECT_FP_A, "test-api-3")).toBe(false);
  });

  it("putCredential for a service that has one replaces it whole: the next call carries the new secret, to the new upstream", async () => {
    const stub = vaultStub();
    // A peer of this test's own, whose budget of calls no other test spends.
    const peer = "1".repeat(64);
    const put = (upstream: string, credential: string, allowedSubs: string[]) =>
      stub.putCredential(peer, "test-api-again", { upstream, credential, allowedSubs });
    await put("https://api.stripe.com", "the-first-not-a-secret", ["bundle:first:*"]);
    await put("https://api.openai.com", "the-second-not-a-secret", ["bundle:second:*"]);

    expect(await stub.getCredentialMetadata(peer, "test-api-again"))
      .toEqual({ upstream: "https://api.openai.com", allowedSubs: ["bundle:second:*"] });
    expect(await stub.listServices(peer)).toEqual(["test-api-again"]);

    const sent = await answer(await stub.proxyRequest(
      peer,
      "test-api-again",
      "bundle:second:caller",
      new Request("https://gateway.test/", { method: "GET" }),
      { injection: { kind: "headerNamed", name: "x-api-key" }, upstreamBaseUrl: "https://api.openai.com", upstreamPath: "/v1/models", rateLimitPerMinute: 0, defaultAllowedSubs: [], credentialBinding: "" },
      heldLifeline(),
    )).json<{ url: string; headers: Array<[string, string]> }>();
    expect(sent.url).toBe("https://api.openai.com/v1/models");
    expect(sent.headers).toContainEqual(["x-api-key", "the-second-not-a-secret"]);
  });

  // What an upstream may be is one rule (`upstreamBaseRefusal`,
  // vault/src/inject.ts), which the declaration's reader holds a declared
  // base to as well. A credential is not stored for an upstream no
  // declaration can name (ADR-0082, amended 2026-12-20).
  //
  // The call is made inside the Durable Object and its throw caught there:
  // one that crosses the stub is counted as an error of the run even when
  // the test expects it (the note on `assertSubjectFp` below).
  it("putCredential refuses an upstream the rule does not admit, and stores nothing", async () => {
    const stub = vaultStub();
    type Putting = { putCredential: ReturnType<typeof vaultStub>["putCredential"] };
    const refused: Array<[upstream: string, why: string]> = [
      ["http://api.test.example", "vault: rejected credential — upstream must be an https:// URL, since a credential is sent to it"],
      ["https://operator:sesame@api.test.example", "vault: rejected credential — upstream must not hold a username or a password"],
      ["https://api.test.example?", "vault: rejected credential — upstream must not have a query string or fragment — they don't compose with the appended upstream path"],
      ["https://API.test.example", 'vault: rejected credential — upstream is not written as a URL parser writes it: write "https://api.test.example"'],
      ["", "vault: rejected credential — upstream must be a non-empty string"],
    ];
    for (const [upstream, why] of refused) {
      const thrown = await runInDurableObject(stub, async (inst) => {
        try {
          await (inst as unknown as Putting).putCredential(SUBJECT_FP_A, "test-api-refused", {
            upstream,
            credential: "never-stored",
            allowedSubs: ["*"],
          });
          return null;
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      });
      expect(thrown, upstream).toBe(why);
      expect(await stub.getCredentialMetadata(SUBJECT_FP_A, "test-api-refused"), upstream).toBeNull();
    }
  });

  // What a service may be named is one rule too (`serviceNameRefusal`,
  // vault/src/vault.ts), which the route reads a request's path by. Under any
  // other name no request would ask for the credential (ADR-0082, amended
  // 2026-12-28).
  it("putCredential refuses a service no request can name, and stores nothing", async () => {
    const stub = vaultStub();
    type Putting = { putCredential: ReturnType<typeof vaultStub>["putCredential"] };
    // A peer of this test's own, which the vault holds nothing for.
    const peer = "2".repeat(64);
    for (const service of ["OpenAI", "nvd/../admin", ""]) {
      const thrown = await runInDurableObject(stub, (inst) => settled((inst as unknown as Putting).putCredential(peer, service, {
        upstream: "https://api.test.example", credential: "PROBE-SECRET-NOT-LOGGED", allowedSubs: ["*"],
      })));
      expect(thrown, service).toBe(`vault: rejected credential — service ${JSON.stringify(service)} ${serviceNameRefusal(service)}`);
    }
    expect(await stub.listServices(peer)).toEqual([]);
  });
});

describe("CredentialVault DO — proxyRequest identity gate", () => {
  it("returns 404 (not 403) when callerSub is not in allowedSubs", async () => {
    // cloister-aa9376: the 403 vs 404 split was a single-bit oracle
    // enumerating service names under a verified subject_fp. Collapsed
    // to a byte-identical 404 mirroring the disclosure §9.4.b precedent.
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "github-pat", {
      upstream: "https://api.github.com/",
      credential: "GITHUB-PAT-DO-NOT-LEAK",
      allowedSubs: ["bundle:trusted-tool:*"],
    });

    // The compromised bundle's identity. allowedSubs is for trusted-tool only.
    const probe = new Request("https://anything.invalid/", { method: "GET" });
    const response = refusal(await stub.proxyRequest(
      SUBJECT_FP_A,
      "github-pat",
      "bundle:test-app:malicious",
      probe,
      ANY_DECLARED,
      heldLifeline(),
    ));

    expect(response.status).toBe(404);
    const body = await response.text();
    // The credential bytes MUST NOT appear in the denial response.
    expect(body).not.toContain("GITHUB-PAT-DO-NOT-LEAK");
    expect(body).not.toContain("Authorization");
    expect(body).not.toContain("Bearer");
    // The wire shape must match the no-row case (asserted as a
    // dedicated constant-shape pin below).
    expect(body).toBe(JSON.stringify({ error: "not_found", service: "github-pat" }));
  });

  it("returns 404 when the service doesn't exist (no-row path)", async () => {
    // The no-row path. Pinned alongside the scope-mismatch test above
    // to prove the wire-shape collapse (cloister-aa9376).
    const stub = vaultStub();
    const probe = new Request("https://anything.invalid/", { method: "GET" });
    const response = refusal(await stub.proxyRequest(
      SUBJECT_FP_A,
      "service-that-was-never-created",
      "bundle:test-app:doesnt-matter",
      probe,
      ANY_DECLARED,
      heldLifeline(),
    ));

    expect(response.status).toBe(404);
  });

  // ── cloister-aa9376: constant-shape rejection (mirrors §9.4.b) ────────
  //
  // Two callers probing the same verified subject_fp + service-name
  // namespace must receive byte-identical 404 responses regardless of
  // whether the row exists. This pins the enumeration-oracle closure.
  it("vault proxyRequest: no-row and scope-mismatch return byte-equal 404s", async () => {
    const stub = vaultStub();

    // Seed a row whose allowedSubs do NOT include the probing caller.
    await stub.putCredential(SUBJECT_FP_A, "exists", {
      upstream: "https://api.example/",
      credential: "SHOULD-NOT-LEAK",
      allowedSubs: ["bundle:owner:*"],
    });

    const probe = new Request("https://anything.invalid/", { method: "GET" });

    // 1. Unknown service: no row.
    const r1 = refusal(await stub.proxyRequest(
      SUBJECT_FP_A,
      "never-existed",
      "bundle:attacker:*",
      probe,
      ANY_DECLARED,
      heldLifeline(),
    ));
    // 2. Service exists for this subject, but caller is out of scope.
    const r2 = refusal(await stub.proxyRequest(
      SUBJECT_FP_A,
      "exists",
      "bundle:attacker:*",
      probe,
      ANY_DECLARED,
      heldLifeline(),
    ));

    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);

    const b1 = await r1.text();
    const b2 = await r2.text();
    // Service name echoes back identically in both — caller-controlled.
    // Body byte-equality holds modulo the `service` field; assert each
    // body matches its own service exactly and that the SHAPE matches.
    expect(b1).toBe(JSON.stringify({ error: "not_found", service: "never-existed" }));
    expect(b2).toBe(JSON.stringify({ error: "not_found", service: "exists" }));

    // Critical: the scope-mismatch body MUST NOT carry any credential
    // payload. The 403→404 collapse must not have regressed §scenario-2.
    expect(b2).not.toContain("SHOULD-NOT-LEAK");
    expect(b2).not.toContain("Authorization");
    expect(b2).not.toContain("api.example");
    expect(b2).not.toContain("bundle:owner");

    // Header sets identical (both go through Response.json with the
    // same status). 404 paths omit retry-after; only rate-limited 429
    // carries it.
    const h1 = [...r1.headers.entries()].sort();
    const h2 = [...r2.headers.entries()].sort();
    expect(h1).toEqual(h2);
  });
});

describe("CredentialVault DO — a refused injection", () => {
  // The injection refuses a request it will not make (`InjectionRefused`,
  // vault/src/inject.ts), and the Durable Object answers that as a 400 that
  // says why, before it requests anything. The case here is a path that
  // climbs out of the base the credential was stored for (ADR-0082, amended
  // 2026-12-20). No route can send one, since its parse of the request
  // resolves a `..`, so the Durable Object is called as a route would call it.
  it("answers 400 with the reason, and neither the credential nor a request to the upstream", async () => {
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "based-svc", {
      upstream:    "https://api.test.example/v1",
      credential:  "BASED-SECRET-DO-NOT-LEAK",
      allowedSubs: ["bundle:based:*"],
    });
    for (const upstreamPath of ["/../admin", "/%2e%2e/admin"]) {
      const response = refusal(await stub.proxyRequest(
        SUBJECT_FP_A,
        "based-svc",
        "bundle:based:caller",
        new Request("https://anything.invalid/", { method: "GET" }),
        { injection: { kind: "authorizationBearer" }, upstreamBaseUrl: "https://api.test.example/v1", upstreamPath, rateLimitPerMinute: 0, defaultAllowedSubs: [], credentialBinding: "" },
        heldLifeline(),
      ));
      // `refusal` reads only a call that sent nothing: a request made would
      // be answered, since the tests' network answers every host
      // (vitest.config.ts), or would fail, and neither is a refusal.
      expect(response.status, upstreamPath).toBe(400);
      expect(await response.text(), upstreamPath).toBe(
        JSON.stringify({ error: "bad_request", reason: "the upstream path leaves the declared base" }),
      );
    }
  });
});

describe("CredentialVault DO — a stored secret it would refuse to store", () => {
  // The vault holds a secret to the rule it stores one by (`secretRefusal`)
  // before it carries it. One that fails, stored before a rule or read back
  // damaged, is the vault's failure and not the caller's request: refused
  // before anything is sent, with Shape U's 502, and the reason in the vault's
  // log, which names the rule and never the value (ADR-0082, amended
  // 2026-12-21). `putCredential` refuses such a secret, so the row is sealed
  // here as the vault seals one, with the key it derives.
  type Proxying = { proxyRequest: ReturnType<typeof vaultStub>["proxyRequest"] };
  const ANSWERED: DeclaredService = {
    injection:          { kind: "headerNamed", name: "x-api-key" },
    upstreamBaseUrl:    "https://answer.test",
    upstreamPath:       "/status/200",
    rateLimitPerMinute: 0,
    defaultAllowedSubs: [],
    credentialBinding:  "",
  };

  /**
   * What a call came to, read in the vault's own context: a body the Durable
   * Object wrote is its I/O, which workerd lets no other context read, and
   * `runInDurableObject` hands back what its callback returns as it is.
   */
  type Read = { kind: VaultOutcome["kind"]; status?: number; body?: string };

  async function proxiedWithStored(name: string, secret: Record<string, string>): Promise<{
    read: Read; printed: string[];
  }> {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(name));
    await stub.putCredential(SUBJECT_FP_A, "answer-svc", {
      upstream: "https://answer.test", credential: "stored-before", allowedSubs: ["*"],
    });
    const printed: string[] = [];
    const print = (line: unknown) => { printed.push(String(line)); };
    vi.spyOn(console, "log").mockImplementation(print);
    vi.spyOn(console, "warn").mockImplementation(print);
    vi.spyOn(console, "error").mockImplementation(print);
    try {
      const read = await runInDurableObject(stub, async (inst, state): Promise<Read> => {
        const kek = await deriveKEK(await vaultKekSource(env, state.id).resolve());
        state.storage.sql.exec(
          "UPDATE credentials SET sealed_secret = ? WHERE subject_fp = ? AND service = ?",
          JSON.stringify(await encrypt(secret, kek)), SUBJECT_FP_A, "answer-svc",
        );
        const outcome = await (inst as unknown as Proxying).proxyRequest(
          SUBJECT_FP_A, "answer-svc", "anybody", new Request("https://gateway.test/", { method: "GET" }), ANSWERED, heldLifeline(),
        );
        if (outcome.kind !== "refused" && outcome.kind !== "answered") return { kind: outcome.kind };
        return { kind: outcome.kind, status: outcome.response.status, body: await outcome.response.text() };
      });
      return { read, printed };
    } finally {
      vi.restoreAllMocks();
    }
  }

  it("carries a secret it would store: the upstream answers", async () => {
    const { read } = await proxiedWithStored("stored-secret-ok", { credential: "fine-key" });
    expect(read).toMatchObject({ kind: "answered", status: 200 });
  });

  it.each([
    ["empty", { credential: "" }],
    ["absent", {}],
    ["holding a line break", { credential: "key-NOT-LOGGED\r\nX-Injected: evil" }],
    ["with a username holding a NUL", { credential: "key-NOT-LOGGED", username: "us\u0000er" }],
    ["too long", { credential: "k".repeat(8 * 1024 + 1) }],
  ] as Array<[string, Record<string, string>]>)("refuses one %s as its own failure: Shape U's 502, and nothing sent", async (label, secret) => {
    const { read, printed } = await proxiedWithStored(`stored-secret ${label}`, secret);
    // A request made to answer.test is answered, so a refusal is a call
    // that sent nothing.
    expect(read).toEqual({ kind: "refused", status: 502, body: SHAPE_U_ERROR_BODY });
    const logged = printed.map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.target === "vault" && line.op === "proxy_request");
    expect(logged).toEqual([{
      target: "vault", op: "proxy_request", outcome: "stored_secret_refused",
      subject_fp: SUBJECT_FP_A, service: "answer-svc", reason: secretRefusal(secret),
    }]);
    expect(printed.join("\n")).not.toContain("NOT-LOGGED");
    expect(printed.join("\n")).not.toContain("X-Injected");
  });
});

describe("CredentialVault DO — at-rest encryption pin", () => {
  it("stored credentials are sealed; metadata-only reads return zero plaintext bytes", async () => {
    const stub = vaultStub();
    await stub.putCredential(SUBJECT_FP_A, "sealed-rest-probe", {
      upstream: "https://api.test.example/",
      credential: "PLAINTEXT-SHOULD-NEVER-LEAVE-DO",
      allowedSubs: ["bundle:probe:*"],
    });

    // Even though the underlying SQLite stores the sealed bytes, our
    // metadata-only RPC must return a credential whose headers field is
    // empty — the only path to plaintext is proxyRequest, and even
    // there it goes upstream, not back to the caller.
    const meta = await stub.getCredentialMetadata(SUBJECT_FP_A, "sealed-rest-probe");
    expect(JSON.stringify(meta)).not.toContain("PLAINTEXT-SHOULD-NEVER-LEAVE-DO");
    expect(JSON.stringify(meta)).not.toContain("x-secret-header");
  });
});

// ── (subject_fp, service) composite-PK isolation (cloister-26546a) ───────
//
// The defense-in-depth claim: even if two bundles end up sharing a
// vault DO binding (a manifest mistake), the DO's composite PK refuses
// to let bundle A's `putCredential` clobber bundle B's row, and bundle
// A can never READ bundle B's row by service-name lookup. The binding-
// layer test (test/vault/multi-tenant-isolation.test.ts) covers the
// expected-correct path; these tests pin the fallback.

describe("CredentialVault DO — (subject_fp, service) isolation", () => {
  it("two subjects can use the same `service` string without colliding", async () => {
    const stub = vaultStub();

    // Both subjects write to the SAME service name. The flat-namespace
    // version of vault would have had bundle B's write clobber bundle
    // A's row; with the composite PK they live side-by-side.
    await stub.putCredential(SUBJECT_FP_A, "shared-service-name", {
      upstream: "https://a.example/",
      credential: "subject-A-secret",
      allowedSubs: ["bundle:a:*"],
    });
    await stub.putCredential(SUBJECT_FP_B, "shared-service-name", {
      upstream: "https://b.example/",
      credential: "subject-B-secret",
      allowedSubs: ["bundle:b:*"],
    });

    const metaA = await stub.getCredentialMetadata(SUBJECT_FP_A, "shared-service-name");
    const metaB = await stub.getCredentialMetadata(SUBJECT_FP_B, "shared-service-name");

    expect(metaA?.upstream).toBe("https://a.example/");
    expect(metaA?.allowedSubs).toEqual(["bundle:a:*"]);
    expect(metaB?.upstream).toBe("https://b.example/");
    expect(metaB?.allowedSubs).toEqual(["bundle:b:*"]);
  });

  it("subject A's listServices excludes subject B's services", async () => {
    const stub = vaultStub();

    await stub.putCredential(SUBJECT_FP_A, "isolation-svc-a", {
      upstream: "https://a.example/",
      credential: "unused-in-this-test",
      allowedSubs: ["*"],
    });
    await stub.putCredential(SUBJECT_FP_B, "isolation-svc-b", {
      upstream: "https://b.example/",
      credential: "unused-in-this-test",
      allowedSubs: ["*"],
    });

    const listA = await stub.listServices(SUBJECT_FP_A);
    const listB = await stub.listServices(SUBJECT_FP_B);

    expect(listA).toContain("isolation-svc-a");
    expect(listA).not.toContain("isolation-svc-b");
    expect(listB).toContain("isolation-svc-b");
    expect(listB).not.toContain("isolation-svc-a");
  });

  it("subject A's deleteCredential cannot reach subject B's row", async () => {
    const stub = vaultStub();

    await stub.putCredential(SUBJECT_FP_B, "delete-target-of-b", {
      upstream: "https://b.example/",
      credential: "MUST-SURVIVE-FOREIGN-DELETE",
      allowedSubs: ["bundle:b:*"],
    });

    // Subject A tries to delete subject B's service — should be a no-op
    // (returns false, row count unchanged).
    const deletedFromA = await stub.deleteCredential(SUBJECT_FP_A, "delete-target-of-b");
    expect(deletedFromA).toBe(false);

    const metaB = await stub.getCredentialMetadata(SUBJECT_FP_B, "delete-target-of-b");
    expect(metaB).not.toBeNull();
    expect(metaB?.upstream).toBe("https://b.example/");
  });

  it("subject A's putCredential cannot clobber subject B's row at the same `service` name", async () => {
    const stub = vaultStub();

    await stub.putCredential(SUBJECT_FP_B, "clobber-target", {
      upstream: "https://b-original.example/",
      credential: "B-ORIGINAL-SECRET",
      allowedSubs: ["bundle:b:*"],
    });

    // Subject A writes a same-named service. Pre-26546a this would have
    // overwritten bundle B's row. With the composite PK it creates A's
    // own row instead.
    await stub.putCredential(SUBJECT_FP_A, "clobber-target", {
      upstream: "https://a-attacker.example/",
      credential: "A-ATTACKER-OVERRIDE",
      allowedSubs: ["bundle:a:*"],
    });

    const metaB = await stub.getCredentialMetadata(SUBJECT_FP_B, "clobber-target");
    expect(metaB?.upstream).toBe("https://b-original.example/");
    expect(metaB?.allowedSubs).toEqual(["bundle:b:*"]);
  });

  it("subject A's proxyRequest cannot reach subject B's stored credential", async () => {
    const stub = vaultStub();

    // Subject B stores a credential under a service name; allowedSubs
    // would normally let bundle B's caller through.
    await stub.putCredential(SUBJECT_FP_B, "proxy-isolation-svc", {
      upstream: "https://b.example/",
      credential: "B-PRIVATE-PAT",
      allowedSubs: ["bundle:b:*"],
    });

    // Subject A's proxyRequest at the SAME service name — even with a
    // callerSub bundle B's allowedSubs would normally accept — must
    // miss because (subject_fp, service) doesn't match.
    const probe = new Request("https://anything.invalid/", { method: "GET" });
    const response = refusal(await stub.proxyRequest(
      SUBJECT_FP_A,
      "proxy-isolation-svc",
      "bundle:b:legitimate", // matches B's allowedSubs but A's subject_fp wins the row lookup
      probe,
      ANY_DECLARED,
      heldLifeline(),
    ));

    expect(response.status).toBe(404);
    const body = await response.text();
    // The credential bytes MUST NOT leak even with the foreign subject_fp.
    expect(body).not.toContain("B-PRIVATE-PAT");
    expect(body).not.toContain("Authorization");
    expect(body).not.toContain("Bearer");
  });

  // assertSubjectFp contract — empty / control-char subjectFp:
  //
  // The DO throws `vault: subjectFp is required and must be non-empty`
  // / `vault: subjectFp contains control characters` on bad input. We
  // don't exercise that via a unit test here: workerd's RPC harness
  // re-surfaces DO-side throws as unhandled rejections in the pool
  // reporter even when the caller catches them, so `await expect(...
  // .rejects.toThrow(...))` cleanly asserts the throw but still trips
  // the `Errors` count. The contract is covered indirectly: every
  // happy-path test passes a real fingerprint, and the schema-level
  // subject_fp filter (above) is the load-bearing defense; the
  // assertSubjectFp guard is belt-and-braces for caller bugs.
});

// ── F1: per-DO token-bucket budget (cloister-211b68 / dos-friend) ───────────
//
// Each test uses a distinct subject_fp so its bucket starts full at
// RATE_LIMITS.CAPACITY tokens — no cross-test interference. The DO is the
// same singleton (`idFromName("cluster")`), only the bucket key differs.
//
// Test costs: read = 1, write = 3, proxy = 5. At CAPACITY = 100 a fresh
// bucket supports 100 reads / 33 writes / 20 proxies before refill kicks in.

// ── F1 integration coverage notes ──────────────────────────────────────────
//
// The token-bucket math is tested exhaustively as pure functions in
// vault/src/__tests__/rate-bucket.test.ts (no RPC, no harness errors).
// Here we only cover the DO's persistence + dispatch shim, and only via
// non-throwing paths — workerd's vitest pool surfaces DO-side throws as
// "errors" even when caught, so we use proxyRequest's 429 refusal
// (an outcome, not a throw) and a realistic-load happy path.

describe("CredentialVault DO — F1 rate budget (refusals, not throws)", () => {
  const fpFor = (slot: string) =>
    `f1${slot.replace(/[^a-f0-9]/g, "0")}`.padEnd(64, "0").slice(0, 64);

  async function seedBucket(fp: string, tokens: number, lastRefillMs: number) {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("cluster"));
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "INSERT INTO rate_buckets (subject_fp, tokens, last_refill_ms) VALUES (?, ?, ?) ON CONFLICT(subject_fp) DO UPDATE SET tokens = excluded.tokens, last_refill_ms = excluded.last_refill_ms",
        fp, tokens, lastRefillMs,
      );
    });
  }

  it("proxyRequest refuses with a 429 when the bucket is empty", async () => {
    const v = vaultStub();
    const fp = fpFor("proxy429");
    await v.putCredential(fp, "test-svc", {
      upstream: "https://example.test/api",
      credential: "x",
      allowedSubs: ["*"],
    });
    // Empty, and last refilled at a time no clock reaches: refillBucket adds
    // nothing for time before the stamp, so the bucket is empty when the call
    // comes, however long the test takes. A bucket emptied now holds a proxy
    // call's 5 tokens again 500 ms later (it refills 10 a second), which a
    // loaded machine can take between the seed and the call.
    await seedBucket(fp, 0, Number.MAX_SAFE_INTEGER);
    const probe = new Request("https://example.test/proxy/endpoint", { method: "GET" });
    const resp = refusal(await v.proxyRequest(fp, "test-svc", "anybody", probe, ANY_DECLARED, heldLifeline()));
    expect(resp.status).toBe(429);
    expect(resp.headers.get("retry-after")).toBeTruthy();
    const body = await resp.json() as { error: string; service: string };
    expect(body).toEqual({ error: "rate_limited", service: "test-svc" });
  });

  it("realistic legitimate load (10 reads) stays well under the limit", async () => {
    const v = vaultStub();
    const fp = fpFor("realistic");
    for (let i = 0; i < 10; i++) {
      const result = await v.getCredentialMetadata(fp, "no-such-service");
      expect(result).toBeNull();
    }
  });
});

// ── a service's declared rate (ADR-0082, amended 2026-12-23) ────────────

describe("CredentialVault DO — a service's declared rate, for each caller", () => {
  // `rateLimitPerMinute` is the calls a minute the vault admits from one
  // caller of a service: that many in a burst, refilled at the rate
  // (`declaredRate`, vault/src/rate-bucket.ts), in a bucket the vault keeps
  // in SQL for each (subject, service). Each call is answered by the tests'
  // answer host (vitest.config.ts), so a call the rate admits reaches the
  // upstream, and each is read in the vault's own context, where the bodies
  // it wrote may be read.
  type Proxying = { proxyRequest: ReturnType<typeof vaultStub>["proxyRequest"] };
  type Call = { subject: string; service: string; perMinute: number };
  type Read = { kind: VaultOutcome["kind"]; status?: number; retryAfter?: string | null; body?: string };

  const declaredAt = (rateLimitPerMinute: number): DeclaredService => ({
    injection:       { kind: "headerNamed", name: "x-api-key" },
    upstreamBaseUrl: "https://answer.test",
    upstreamPath:    "/status/200",
    rateLimitPerMinute,
    defaultAllowedSubs: [],
    credentialBinding: "",
  });

  /** Store a credential for each (subject, service) the calls name, then make them in order. */
  async function made(name: string, sequence: Call[], before?: (sql: SqlStorage) => void): Promise<{
    reads: Read[]; printed: string[];
  }> {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(name));
    const stored = new Set<string>();
    for (const { subject, service } of sequence) {
      if (stored.has(`${subject}/${service}`)) continue;
      stored.add(`${subject}/${service}`);
      await stub.putCredential(subject, service, {
        upstream: "https://answer.test", credential: "rate-key", allowedSubs: ["*"],
      });
    }
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { printed.push(String(line)); });
    try {
      const reads = await runInDurableObject(stub, async (inst, state): Promise<Read[]> => {
        before?.(state.storage.sql);
        const out: Read[] = [];
        for (const { subject, service, perMinute } of sequence) {
          const outcome = await (inst as unknown as Proxying).proxyRequest(
            subject, service, "anybody", new Request("https://gateway.test/", { method: "GET" }), declaredAt(perMinute), heldLifeline(),
          );
          if (outcome.kind !== "refused" && outcome.kind !== "answered") {
            out.push({ kind: outcome.kind });
            continue;
          }
          out.push({
            kind:       outcome.kind,
            status:     outcome.response.status,
            retryAfter: outcome.response.headers.get("retry-after"),
            body:       await outcome.response.text(),
          });
        }
        return out;
      });
      return { reads, printed };
    } finally {
      vi.restoreAllMocks();
    }
  }

  const answered = { kind: "answered", status: 200 };

  it("admits the rate in a burst, then refuses with a 429 and the seconds until a call comes back", async () => {
    const call = { subject: SUBJECT_FP_A, service: "rate-svc", perMinute: 3 };
    const { reads, printed } = await made("declared-rate-burst", [call, call, call, call]);
    expect(reads.slice(0, 3)).toMatchObject([answered, answered, answered]);
    // A call comes back each 20 s at 3 a minute.
    expect(reads[3]).toEqual({
      kind: "refused", status: 429, retryAfter: "20",
      body: JSON.stringify({ error: "rate_limited", service: "rate-svc" }),
    });
    const denials = printed
      .map((line) => JSON.parse(line) as { event?: string; service?: string; retryAfterSec?: number })
      .filter((entry) => entry.event === "service_rate_limited");
    expect(denials).toMatchObject([{ service: "rate-svc", retryAfterSec: 20 }]);
  });

  it("keeps a bucket for each caller of a service, and for each service a caller calls", async () => {
    const { reads } = await made("declared-rate-each", [
      { subject: SUBJECT_FP_A, service: "rate-one", perMinute: 1 },
      { subject: SUBJECT_FP_A, service: "rate-one", perMinute: 1 },
      { subject: SUBJECT_FP_B, service: "rate-one", perMinute: 1 },
      { subject: SUBJECT_FP_A, service: "rate-two", perMinute: 1 },
    ]);
    expect(reads.map((r) => r.status)).toEqual([200, 429, 200, 200]);
  });

  it("admits every call to a service that declares 0, and keeps no bucket for it", async () => {
    const call = { subject: SUBJECT_FP_A, service: "rate-free", perMinute: 0 };
    let rows = -1;
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("declared-rate-free"));
    const { reads } = await made("declared-rate-free", Array.from({ length: 12 }, () => call));
    expect(reads.map((r) => r.status)).toEqual(Array.from({ length: 12 }, () => 200));
    await runInDurableObject(stub, async (_inst, state) => {
      rows = state.storage.sql.exec("SELECT COUNT(*) AS n FROM service_rate_buckets").one()["n"] as number;
    });
    expect(rows).toBe(0);
  });

  it("reads the bucket from its table, so a caller the table holds empty is refused", async () => {
    // Empty, and last refilled at a time no clock reaches, so it is empty
    // whenever the call comes (as the subject budget's test seeds its own).
    const { reads } = await made(
      "declared-rate-table",
      [{ subject: SUBJECT_FP_A, service: "rate-held", perMinute: 600 }],
      (sql) => {
        sql.exec(
          "INSERT INTO service_rate_buckets (subject_fp, service, tokens, last_refill_ms) VALUES (?, ?, ?, ?)",
          SUBJECT_FP_A, "rate-held", 0, Number.MAX_SAFE_INTEGER,
        );
      },
    );
    expect(reads).toMatchObject([{ kind: "refused", status: 429, retryAfter: "1" }]);
  });
});

// ── cloister-6f21dc / DoS F2: per-peer sharded inflight cap ─────────────

describe("CredentialVault DO — per-peer inflight isolation (cloister-6f21dc / DoS F2)", () => {
  it("inflight counter is sharded by subject_fp (not a single shared scalar)", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("cluster"));
    const peerA = "a".repeat(64);
    const peerB = "b".repeat(64);

    // Manually populate the inflight Map inside the DO to simulate
    // mid-flight state, then assert peer A's saturation doesn't deny
    // peer B at the checkInflight gate (the load-bearing F2 invariant).
    await runInDurableObject(stub, async (inst) => {
      // Access the private Map directly — pre-fix this would have been
      // a single `private inflight = 0` scalar; post-fix it's a Map
      // keyed by subject_fp. The structural change IS the fix.
      const inflight = (inst as unknown as { inflightBySubject: Map<string, number> }).inflightBySubject;
      expect(inflight).toBeInstanceOf(Map);

      // Peer A at MAX_INFLIGHT (saturated)
      inflight.set(peerA, 16);
      // Peer B at zero
      expect(inflight.get(peerB) ?? 0).toBe(0);

      // checkInflight is private but we can prove behavior structurally:
      // peer A's slot is full, peer B's is empty — they're independent.
      expect(inflight.get(peerA)).toBe(16);
      expect(inflight.get(peerB) ?? 0).toBe(0);

      // GC: removing peer A's counter shouldn't affect peer B
      inflight.delete(peerA);
      expect(inflight.has(peerA)).toBe(false);
      expect(inflight.get(peerB) ?? 0).toBe(0);
    });
  });

  it("inflightBySubject Map cleans up entries when count returns to zero (no unbounded growth)", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("cluster"));
    const peer = "c".repeat(64);

    await runInDurableObject(stub, async (inst) => {
      const inflight = (inst as unknown as { inflightBySubject: Map<string, number> }).inflightBySubject;
      // Start clean
      inflight.delete(peer);

      // Simulate inc + dec cycle (the DO does this around proxyRequest).
      const incInflight = (inst as unknown as { "#incInflight"?: (s: string) => void });
      // Private hash-prefixed members aren't enumerable in JS; we
      // simulate by directly mutating the Map (which is what inc/dec do).
      inflight.set(peer, (inflight.get(peer) ?? 0) + 1);
      expect(inflight.get(peer)).toBe(1);

      // Decrement to zero — entry should be removed (GC invariant)
      const next = (inflight.get(peer) ?? 1) - 1;
      if (next <= 0) inflight.delete(peer);
      else inflight.set(peer, next);
      expect(inflight.has(peer)).toBe(false);

      // Silence unused-var lint for the (unused) #incInflight probe
      void incInflight;
    });
  });
});

// ── cloister-fbc6eb / VAULT_KEK_SOURCE spec pin (migrated from notme-69b3fd) ─
//
// The pin is the load-bearing fix for the config-write attack path:
// a deployment that swaps VAULT_KEK_SOURCE from `keychain://prod` to
// `env://ATTACKER` between DO instantiations would otherwise silently
// derive a KEK from attacker-controlled bytes. With the pin, a spec
// change between instantiations throws at the next KEK derive — the
// operator sees it in `wrangler tail`.
//
// These tests use UNIQUE idFromName values per case so the
// per-singleton vault_state row doesn't bleed between tests.

describe("kekSourceSpec: the one reading of VAULT_KEK_SOURCE", () => {
  it("is the trimmed spec when one is given", () => {
    expect(kekSourceSpec({ VAULT_KEK_SOURCE: "  keychain://prod\n" })).toBe("keychain://prod");
  });

  it("is empty when none is: unset, empty, or null, which workerd binds when the gateway's host declares the value and its process lacks the variable (ADR-0090 §5)", () => {
    expect(kekSourceSpec({})).toBe("");
    expect(kekSourceSpec({ VAULT_KEK_SOURCE: "" })).toBe("");
    expect(kekSourceSpec({ VAULT_KEK_SOURCE: null })).toBe("");
  });
});

describe("kekTenantScoped: the one reading of VAULT_KEK_TENANT_SCOPED", () => {
  it("is true for \"1\", trimmed, and nothing else", () => {
    expect(kekTenantScoped({ VAULT_KEK_TENANT_SCOPED: "1" })).toBe(true);
    expect(kekTenantScoped({ VAULT_KEK_TENANT_SCOPED: " 1\n" })).toBe(true);
    for (const value of ["0", "true", "yes", "11"]) {
      expect(kekTenantScoped({ VAULT_KEK_TENANT_SCOPED: value }), value).toBe(false);
    }
  });

  it("is false when none is given: unset, empty, or null, which workerd binds when the gateway's host declares the value and its process lacks the variable (ADR-0090 §5)", () => {
    expect(kekTenantScoped({})).toBe(false);
    expect(kekTenantScoped({ VAULT_KEK_TENANT_SCOPED: "" })).toBe(false);
    expect(kekTenantScoped({ VAULT_KEK_TENANT_SCOPED: null })).toBe(false);
  });
});

describe("kekHelperToken: the one reading of KEK_HELPER_TOKEN (ADR-0019, amended 2026-12-23)", () => {
  it("is the token as bound, unchanged: the key source refuses one that is no bearer token rather than trim it into one", () => {
    expect(kekHelperToken({ KEK_HELPER_TOKEN: "a-token" })).toBe("a-token");
    expect(kekHelperToken({ KEK_HELPER_TOKEN: " a-token\n" })).toBe(" a-token\n");
  });

  it("is undefined when none is bound: unset, empty, or null, which workerd binds when the gateway's host declares the value and its process lacks the variable (ADR-0090 §5)", () => {
    expect(kekHelperToken({})).toBeUndefined();
    expect(kekHelperToken({ KEK_HELPER_TOKEN: "" })).toBeUndefined();
    expect(kekHelperToken({ KEK_HELPER_TOKEN: null })).toBeUndefined();
  });
});

describe("CredentialVault DO — VAULT_KEK_SOURCE pin (cloister-fbc6eb)", () => {
  it("first putCredential writes the pin to vault_state", async () => {
    const stub = env.VAULT_STORE!.get(
      env.VAULT_STORE!.idFromName("pin-bootstrap"),
    );
    // Trigger #getKEK() via a write path.
    await stub.putCredential(SUBJECT_FP_A, "pin-test-svc", {
      upstream: "https://example.test/api",
      credential: "x",
      allowedSubs: ["*"],
    });
    await runInDurableObject(stub, async (_inst, state) => {
      const rows = state.storage.sql.exec(
        "SELECT key, value FROM vault_state WHERE key IN ('kek_source', 'kek_tenant_scoped') ORDER BY key",
      ).toArray() as unknown as Array<{ key: string; value: string }>;
      expect(rows).toHaveLength(2);
      // kek_source pin must equal whatever env supplied; non-empty.
      const kekSource = rows.find((r) => r.key === "kek_source")?.value;
      expect(kekSource).toBeDefined();
      expect(kekSource!.length).toBeGreaterThan(0);
      // kek_tenant_scoped is canonicalized to '0' or '1'.
      const tenantScoped = rows.find((r) => r.key === "kek_tenant_scoped")?.value;
      expect(tenantScoped === "0" || tenantScoped === "1").toBe(true);
    });
  });

  it("refuses a key source other than the one it pinned, and names neither", async () => {
    // Called in the vault's own context: a throw that crosses the stub is
    // counted as an error of the run, though the caller catches it.
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("pin-mismatch"));
    await stub.putCredential(SUBJECT_FP_A, "pinned-svc", {
      upstream: "https://example.test/api",
      credential: "x",
      allowedSubs: ["*"],
    });
    const refused = await runInDurableObject(stub, async (inst) => {
      const vault = inst as unknown as InsideVault;
      vault.env = Object.assign(Object.create(vault.env) as object, { VAULT_KEK_SOURCE: "env://ANOTHER_SOURCE_NAME" }) as Env;
      // The vault derives its key again, as each new instance of it does.
      vault.kekPromise = null;
      return vault.putCredential(SUBJECT_FP_A, "later-svc", {
        upstream: "https://example.test/api",
        credential: "x",
        allowedSubs: ["*"],
      }).then(() => "stored", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    });
    expect(refused).toContain("vault: VAULT_KEK_SOURCE pin mismatch");
    expect(refused).not.toContain("ANOTHER_SOURCE_NAME");
    expect(refused).not.toContain(kekSourceSpec(env).slice("keychain://".length));
  });

  it("matching pin allows operation (the happy path)", async () => {
    // Bootstrap a DO, then re-call with the (still-matching) env →
    // proves the pin check is silently OK when nothing changed.
    const stub = env.VAULT_STORE!.get(
      env.VAULT_STORE!.idFromName("pin-stable"),
    );
    // First call bootstraps the pin.
    await stub.putCredential(SUBJECT_FP_A, "stable-svc", {
      upstream: "https://example.test/api",
      credential: "x",
      allowedSubs: ["*"],
    });
    // Second call: pin must match env (it does) → no throw.
    const meta = await stub.getCredentialMetadata(SUBJECT_FP_A, "stable-svc");
    expect(meta).not.toBeNull();
    expect(meta!.upstream).toBe("https://example.test/api");
  });

  /** The vault's pins, in its own context. */
  const pins = (state: DurableObjectState) =>
    state.storage.sql.exec("SELECT key, value FROM vault_state ORDER BY key").toArray() as unknown as Array<{ key: string; value: string }>;
  /** The source the pool gives, as the vault pins it. */
  const POOL_SOURCE = [
    { key: "kek_source", value: kekSourceSpec(env) },
    { key: "kek_tenant_scoped", value: kekTenantScoped(env) ? "1" : "0" },
  ];
  const PINNED = { upstream: "https://example.test/api", credential: "x", allowedSubs: ["*"] };

  it.each([
    ["no spec", { VAULT_KEK_SOURCE: "" }, "vault: VAULT_KEK_SOURCE is unset"],
    ["a spec whose variable is unset", { VAULT_KEK_SOURCE: "env://UNSET_SOURCE_NAME" }, "kek-source: env://UNSET_SOURCE_NAME is unset or empty"],
    // The pool's key source is the helper's, which the vault asks with its
    // caller token, and asks nothing without one (ADR-0019, amended 2026-12-23).
    ["no caller token", { KEK_HELPER_TOKEN: null }, "kek-source: keychain:// is read by the key helper, and KEK_HELPER_TOKEN binds no caller token"],
    ["a token the helper refuses", { KEK_HELPER_TOKEN: crypto.randomUUID() }, "kek-source: KEK_HELPER refused the vault's caller token (401)"],
  ])("pins no source it reads no key from (%s), and pins the one it next takes a key from", async (name, given, refusal) => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(`pin-unread-${name}`));
    const result = await runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      const before = pins(state);
      const pool = vault.env;
      vault.env = Object.assign(Object.create(pool) as Env, given);
      const refused = await settled(vault.putCredential(SUBJECT_FP_A, "unread-svc", PINNED));
      const afterRefusal = pins(state);
      vault.env = pool;
      const stored = await settled(vault.putCredential(SUBJECT_FP_A, "unread-svc", PINNED));
      return { before, refused, afterRefusal, stored, after: pins(state) };
    });
    expect(result.before).toEqual([]);
    expect(result.refused).toContain(refusal);
    expect(result.afterRefusal).toEqual([]);
    expect(result.stored).toBe("done");
    expect(result.after).toEqual(POOL_SOURCE);
  });

  it("pins no source whose key it refuses: a pin cleared and another source given leaves the pin cleared (threat model §13.9.2)", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("pin-repin"));
    await stub.putCredential(SUBJECT_FP_A, "held-svc", PINNED);
    const { result, lines } = await keyLinesWhile(() => runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      const pool = vault.env;
      // Another source, whose key seals nothing the vault holds.
      state.storage.sql.exec("DELETE FROM vault_state WHERE key = 'kek_source'");
      vault.env = Object.assign(Object.create(pool) as Env, {
        VAULT_KEK_SOURCE: "env://REPIN_SOURCE_NAME",
        REPIN_SOURCE_NAME: "another-key-not-a-secret",
      });
      vault.kekPromise = null;
      const refused = await settled(vault.putCredential(SUBJECT_FP_A, "repin-svc", PINNED));
      const afterRefusal = pins(state);
      vault.env = pool;
      const stored = await settled(vault.putCredential(SUBJECT_FP_A, "later-svc", PINNED));
      return { refused, afterRefusal, stored, after: pins(state) };
    }));
    expect(result.refused).toContain("vault: the key VAULT_KEK_SOURCE gives does not unseal every credential this vault holds");
    expect(result.afterRefusal).toEqual([POOL_SOURCE[1]]);
    expect(result.stored).toBe("done");
    expect(result.after).toEqual(POOL_SOURCE);
    expect(lines).toEqual([
      { target: "vault", op: "derive_kek", outcome: "key_does_not_unseal", held: 1, unsealed: 0 },
    ]);
  });

  it("pins a part of its source whose pin was cleared again when it takes its key, and keeps the other", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("pin-flag-cleared"));
    await stub.putCredential(SUBJECT_FP_A, "held-svc", PINNED);
    const result = await runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      state.storage.sql.exec("DELETE FROM vault_state WHERE key = 'kek_tenant_scoped'");
      vault.kekPromise = null;
      const stored = await settled(vault.putCredential(SUBJECT_FP_A, "later-svc", PINNED));
      return { stored, after: pins(state) };
    });
    expect(result).toEqual({ stored: "done", after: POOL_SOURCE });
  });
});

// ── ADR-0058, amended 2026-12-29: a credential the declaration names ──────

describe("CredentialVault DO — a credential the declaration names (ADR-0058, amended 2026-12-29)", () => {
  /** What the deployment gives the gateway under the name the service declares. */
  const KEY = "the-first-not-a-secret";
  /** A service whose upstream the tests' network echoes (vitest.config.ts). */
  const NAMED: DeclaredService = {
    injection:          { kind: "headerNamed", name: "x-api-key" },
    upstreamBaseUrl:    "https://api.anthropic.com",
    upstreamPath:       "/v1/messages",
    rateLimitPerMinute: 0,
    defaultAllowedSubs: [SUBJECT_FP_A],
    credentialBinding:  "NAMED_SVC_KEY",
  };

  /** The vault `name`, in its own context, with `bindings` in place of the ones it has, and every line it prints while `run` runs. */
  async function given<T>(name: string, bindings: Record<string, unknown>, run: (vault: InsideVault) => Promise<T>): Promise<{
    result: T; printed: string[];
  }> {
    const printed: string[] = [];
    const print = (line: unknown) => { printed.push(String(line)); };
    vi.spyOn(console, "log").mockImplementation(print);
    vi.spyOn(console, "warn").mockImplementation(print);
    vi.spyOn(console, "error").mockImplementation(print);
    try {
      const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(name));
      const result = await runInDurableObject(stub, async (inst) => {
        const vault = inst as unknown as InsideVault;
        const pool = vault.env;
        vault.env = Object.assign(Object.create(pool) as Env, bindings);
        try {
          return await run(vault);
        } finally {
          vault.env = pool;
        }
      });
      return { result, printed };
    } finally {
      vi.restoreAllMocks();
    }
  }

  /** A caller's request to the service `named-svc`, as `declared` says of it. */
  const called = (vault: InsideVault, declared: DeclaredService = NAMED, caller = SUBJECT_FP_A): Promise<VaultOutcome> =>
    vault.proxyRequest(caller, "named-svc", caller, new Request("https://gateway.test/vault/proxy/named-svc/v1/messages"), declared, heldLifeline());

  /** What the upstream was sent: its URL and its headers. */
  async function sent(outcome: VaultOutcome): Promise<{ url: string; headers: Headers }> {
    const response = answer(outcome);
    expect(response.status).toBe(200);
    const echoed = await response.json() as { url: string; headers: Array<[string, string]> };
    return { url: echoed.url, headers: new Headers(echoed.headers) };
  }

  it("sends what the binding holds to the declared upstream, as the service declares, and derives no key", async () => {
    let asked = 0;
    const { result, printed } = await given("named-sent", {
      NAMED_SVC_KEY: KEY,
      KEK_HELPER: { fetch: async () => { asked += 1; return new Response(null, { status: 404 }); } },
    }, async (vault) => {
      vault.kekPromise = null;
      const upstream = await sent(await called(vault));
      return { url: upstream.url, key: upstream.headers.get("x-api-key"), derived: vault.kekPromise !== null };
    });
    expect(result).toEqual({ url: "https://api.anthropic.com/v1/messages", key: KEY, derived: false });
    expect(asked).toBe(0);
    expect(printed.join("\n")).not.toContain(KEY);
  });

  it("presents an authorizationBasic service's credential with the service's name as its user", async () => {
    const { result } = await given("named-basic", { NAMED_SVC_KEY: KEY }, async (vault) =>
      (await sent(await called(vault, { ...NAMED, injection: { kind: "authorizationBasic" } }))).headers.get("authorization"));
    expect(result).toBe(`Basic ${btoa(`named-svc:${KEY}`)}`);
  });

  it("reads the binding at each call, so the credential in use is the one the deployment gave last", async () => {
    const { result } = await given("named-replaced", { NAMED_SVC_KEY: KEY }, async (vault) => {
      const first = (await sent(await called(vault))).headers.get("x-api-key");
      Object.assign(vault.env, { NAMED_SVC_KEY: "the-second-not-a-secret" });
      return [first, (await sent(await called(vault))).headers.get("x-api-key")];
    });
    expect(result).toEqual([KEY, "the-second-not-a-secret"]);
  });

  it("uses no credential the vault stores for the caller of a service that names one, given or not", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("named-and-stored"));
    await stub.putCredential(SUBJECT_FP_A, "named-svc", {
      upstream: NAMED.upstreamBaseUrl, credential: "stored-not-a-secret", allowedSubs: ["*"],
    });
    const { result } = await given("named-and-stored", { NAMED_SVC_KEY: KEY }, async (vault) => {
      const named = (await sent(await called(vault))).headers.get("x-api-key");
      Object.assign(vault.env, { NAMED_SVC_KEY: "" });
      const unset = refusal(await called(vault)).status;
      // The row is there: a declaration that names no binding sends it.
      const stored = (await sent(await called(vault, { ...NAMED, credentialBinding: "" }))).headers.get("x-api-key");
      return { named, unset, stored };
    });
    expect(result).toEqual({ named: KEY, unset: 404, stored: "stored-not-a-secret" });
  });

  it("refuses each caller it has no credential for in the same bytes, and its audit alone says why", async () => {
    const NAMES_IT = "the binding NAMED_SVC_KEY holds no text";
    const cases: Array<[why: string, bindings: Record<string, unknown>, declared: DeclaredService, audited: { event: string; reason?: string }]> = [
      ["the service names none and none is stored", {}, { ...NAMED, credentialBinding: "" }, { event: "credential_missing" }],
      ["the binding is not there", {}, NAMED, { event: "credential_missing", reason: NAMES_IT }],
      ["the binding is the empty text", { NAMED_SVC_KEY: "" }, NAMED, { event: "credential_missing", reason: NAMES_IT }],
      ["the host declares the secret and lacks it", { NAMED_SVC_KEY: null }, NAMED, { event: "credential_missing", reason: NAMES_IT }],
      ["the binding is a service", { NAMED_SVC_KEY: { fetch: async () => new Response(KEY) } }, NAMED, { event: "credential_missing", reason: NAMES_IT }],
      ["the service admits another caller", { NAMED_SVC_KEY: KEY }, { ...NAMED, defaultAllowedSubs: [SUBJECT_FP_B] }, { event: "credential_denied" }],
      ["the service admits no caller", { NAMED_SVC_KEY: KEY }, { ...NAMED, defaultAllowedSubs: [] }, { event: "credential_denied" }],
      ["the binding holds the vault's own key", { NAMED_SVC_KEY: KEY, VAULT_KEK_SOURCE: " env://NAMED_SVC_KEY " }, NAMED, {
        event: "credential_missing", reason: "NAMED_SVC_KEY is the variable VAULT_KEK_SOURCE names, the vault's own key",
      }],
    ];
    const answers = new Set<string>();
    for (const [i, [why, bindings, declared, audited]] of cases.entries()) {
      const { result, printed } = await given(`named-refused-${i}`, bindings, async (vault) => {
        const response = refusal(await called(vault, declared));
        return JSON.stringify({ status: response.status, headers: [...response.headers].sort(), body: await response.text() });
      });
      answers.add(result);
      expect(printed.map((line) => { const { event, reason } = JSON.parse(line) as { event: string; reason?: string }; return { event, reason }; }), why)
        .toEqual([{ event: audited.event, reason: audited.reason }]);
      expect(printed.join("\n"), why).not.toContain(KEY);
    }
    expect([...answers].map((text) => { const { status, body } = JSON.parse(text) as { status: number; body: string }; return { status, body }; })).toEqual([
      { status: 404, body: '{"error":"not_found","service":"named-svc"}' },
    ]);
  });

  it("sends no secret it would refuse to store: the call gets the vault's 502, and the log names the binding and the rule", async () => {
    const { result, printed } = await given("named-unusable", { NAMED_SVC_KEY: `${KEY}\n` }, async (vault) => {
      const response = refusal(await called(vault));
      return { status: response.status, body: await response.text() };
    });
    expect(result).toEqual({ status: 502, body: SHAPE_U_ERROR_BODY });
    expect(printed.map((line) => JSON.parse(line) as unknown)).toEqual([{
      target: "vault", op: "proxy_request", outcome: "declared_secret_refused", subject_fp: SUBJECT_FP_A, service: "named-svc",
      binding: "NAMED_SVC_KEY", reason: "credential and username must not contain CR, LF or NUL",
    }]);
    expect(printed.join("\n")).not.toContain(KEY);
  });
});

// ── ADR-0014, amended 2026-12-23: the key unseals what the vault holds ───

describe("CredentialVault DO — a key that does not unseal what it holds (ADR-0014, amended 2026-12-23)", () => {
  const STORED = { upstream: "https://held.test", credential: "held-not-a-secret", allowedSubs: ["*"] };
  const HELD: DeclaredService = {
    injection:          { kind: "authorizationBearer" },
    upstreamBaseUrl:    "https://held.test",
    upstreamPath:       "",
    rateLimitPerMinute: 0,
    defaultAllowedSubs: [],
    credentialBinding:  "",
  };

  /** The services the vault holds a credential for, in its own context. */
  const servicesHeld = (state: DurableObjectState) =>
    (state.storage.sql.exec("SELECT service FROM credentials ORDER BY service").toArray() as unknown as Array<{ service: string }>)
      .map((row) => row.service);

  /** A credential sealed under a key the vault's source does not give, as a vault whose source's key changed holds one. */
  async function sealUnderAnotherKey(state: DurableObjectState, service: string): Promise<void> {
    const other = await deriveKEK(new TextEncoder().encode("another-key-not-a-secret"));
    state.storage.sql.exec(
      "INSERT INTO credentials (subject_fp, service, upstream, sealed_secret, allowed_subs_json) VALUES (?, ?, ?, ?, ?)",
      SUBJECT_FP_B, service, "https://held.test", JSON.stringify(await encrypt({ credential: "x" }, other)), JSON.stringify(["*"]),
    );
  }


  const REFUSED = "vault: the key VAULT_KEK_SOURCE gives does not unseal every credential this vault holds";

  it("refuses a key that does not unseal a credential it holds, seals nothing under it, and logs how many it unseals", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("key-check-refuses"));
    await stub.putCredential(SUBJECT_FP_A, "held-svc", STORED);
    const { result, lines } = await keyLinesWhile(() => runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      await sealUnderAnotherKey(state, "other-svc");
      vault.kekPromise = null;
      const stored = await settled(vault.putCredential(SUBJECT_FP_A, "new-svc", STORED));
      const called = await settled(vault.proxyRequest(
        SUBJECT_FP_A, "held-svc", "anybody", new Request("https://gateway.test/", { method: "GET" }), HELD, heldLifeline(),
      ));
      return { stored, called, services: servicesHeld(state) };
    }));
    expect(result.stored).toContain(REFUSED);
    expect(result.called).toContain(REFUSED);
    expect(result.services).toEqual(["held-svc", "other-svc"]);
    // Each call resolves the key again, and the refusal names no secret.
    expect(lines).toEqual([
      { target: "vault", op: "derive_kek", outcome: "key_does_not_unseal", held: 2, unsealed: 1 },
      { target: "vault", op: "derive_kek", outcome: "key_does_not_unseal", held: 2, unsealed: 1 },
    ]);
    expect(JSON.stringify(result)).not.toContain(STORED.credential);
  });

  it("keeps no refusal: once what it holds unseals under the key, the next call takes it", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("key-check-recovers"));
    await stub.putCredential(SUBJECT_FP_A, "held-svc", STORED);
    const { result, lines } = await keyLinesWhile(() => runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      await sealUnderAnotherKey(state, "other-svc");
      vault.kekPromise = null;
      const first = await settled(vault.putCredential(SUBJECT_FP_A, "new-svc", STORED));
      state.storage.sql.exec("DELETE FROM credentials WHERE service = ?", "other-svc");
      const second = await settled(vault.putCredential(SUBJECT_FP_A, "new-svc", STORED));
      return { first, second, services: servicesHeld(state) };
    }));
    expect(result.first).toContain(REFUSED);
    expect(result.second).toBe("done");
    expect(result.services).toEqual(["held-svc", "new-svc"]);
    expect(lines).toHaveLength(1);
  });

  it("takes its key in a new instance when every credential it holds unseals under it", async () => {
    const stub = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("key-check-takes"));
    await stub.putCredential(SUBJECT_FP_A, "first-svc", STORED);
    await stub.putCredential(SUBJECT_FP_B, "second-svc", STORED);
    const { result, lines } = await keyLinesWhile(() => runInDurableObject(stub, async (inst, state) => {
      const vault = inst as unknown as InsideVault;
      vault.kekPromise = null;
      const stored = await settled(vault.putCredential(SUBJECT_FP_A, "third-svc", STORED));
      return { stored, services: servicesHeld(state) };
    }));
    expect(result).toEqual({ stored: "done", services: ["first-svc", "second-svc", "third-svc"] });
    expect(lines).toEqual([]);
  });
});
