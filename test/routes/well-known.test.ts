/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:test";
import { WellKnownInterlaceRoute, synthesize } from "../../src/routes/well-known.ts";
import { declaredActor } from "../../src/routes/published-actor.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import type { Env } from "../../src/types.ts";
import { loseTable } from "../helpers/refuse-rows.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";
import {
  ACTOR_FINGERPRINT, ACTOR_KEY_B64, ACTOR_KEY_B64URL, MISCONFIGURED_ACTORS, OTHER_FINGERPRINT, OTHER_KEY_B64,
} from "../helpers/actor.ts";
import { MISCONFIGURED_RUNS, RUN_EPOCH, RUN_ISSUED_AT_MS, RUN_MASTER, inRun, runFingerprint } from "../helpers/run-authority.ts";
import type { Gateway } from "../../src/manifest/types.ts";

// ── Fixtures ──────────────────────────────────────────────────────────────

function makeManifest(overrides: Partial<Gateway> = {}): Gateway {
  return {
    metadata: { name: "cloister-test", version: "0.0.0" },
    actor: {
      fingerprint:     ACTOR_FINGERPRINT,
      algorithm:       "ed25519",
      pubkeyBinding:   "INTERLACE_MASTER_PUBKEY",
      attestationRepo: "",
      tunnelEndpoint:  "",
    },
    policy: {
      maxCertLifetimeSeconds: 300,
      requireInterlock:       false,
      minAlgorithm:           "ed25519",
    },
    routes: [
      { path: "/health", kind: { health: null } },
      { path: "/.well-known/interlace/index.json", kind: { wellKnownInterlace: null } },
      {
        path: "/mcp",
        kind: {
          mcp: {
            backends: [
              {
                name:          "bead",
                handlesPrefix: "bead_",
                kind: {
                  durableObject: {
                    binding: "BEAD_STORE",
                    keyArg:  "repo",
                    tools: [
                      {
                        name:            "bead_create",
                        description:     "Create a bead",
                        inputSchemaJson: "{}",
                      },
                      {
                        name:            "bead_close",
                        description:     "Close a bead",
                        inputSchemaJson: "{}",
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
    ],
    ...overrides,
  };
}

function fakeEnv(extras: Record<string, string> = {}): Env {
  return { INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64, ...extras } as unknown as Env;
}

/** `fakeEnv` with a trust store no other test writes, which an index that names an actor reads its epochs from. */
const gatewayEnv = (extras: Record<string, string> = {}): Env =>
  withTrustStoreOfItsOwn(Object.assign({}, env, fakeEnv(extras)) as Env);

/** The document for the actor `manifest` declares, as the route writes it outside a run (`declaredActor`). */
async function synthesizeDeclared(manifest: Gateway, at: Env, epochs: Parameters<typeof synthesize>[2] = []) {
  const actor = await declaredActor(manifest, at);
  if (actor === null) throw new Error("the manifest and the environment give no fingerprint");
  return synthesize(manifest, actor, epochs);
}

/** Another actor, as the environment gives one where the manifest declares none. */
const ENV_ACTOR = { INTERLACE_ACTOR_FP: OTHER_FINGERPRINT, INTERLACE_MASTER_PUBKEY: OTHER_KEY_B64 };

// ── Body synthesis ────────────────────────────────────────────────────────

describe("WellKnownInterlaceRoute / synthesize", () => {
  it("emits Interlace §4.1 schema with version + actor + capabilities + policy", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());

    expect(body.version).toBe("0.2.0");
    expect(body.actor.fingerprint).toBe(ACTOR_FINGERPRINT);
    expect(body.actor.algorithm).toBe("ed25519");
    expect(body.actor.master_public_key).toBe(ACTOR_KEY_B64);

    expect(body.policy.max_cert_lifetime_seconds).toBe(300);
    expect(body.policy.require_interlock).toBe(false);
    expect(body.policy.min_algorithm).toBe("ed25519");

    expect(Array.isArray(body.capabilities)).toBe(true);
  });

  it("aggregates capabilities from every mcp backend's tools", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    const names = body.capabilities.map((c) => c.name);
    expect(names).toContain("bead_create");
    expect(names).toContain("bead_close");
    expect(body.capabilities.length).toBe(2);
  });

  it("each capability carries the scope that covers every call of its tool (SCOPES.md §4)", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    const create = body.capabilities.find((c) => c.name === "bead_create");
    expect(create?.scopes).toEqual(["tool:bead_create:*"]);
  });

  it("excludes non-mcp routes from capabilities", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    // /health and /.well-known/* are not mcp routes — must not produce capabilities.
    for (const cap of body.capabilities) {
      expect(cap.name.startsWith("bead_")).toBe(true);
    }
  });

  it("omits attestation_repo when empty", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    expect(body.actor).not.toHaveProperty("attestation_repo");
  });

  it("includes attestation_repo when set", async () => {
    const m = makeManifest();
    const body = await synthesizeDeclared(
      { ...m, actor: { ...m.actor, attestationRepo: "https://example.com/attest.git" } },
      fakeEnv(),
    );
    expect(body.actor.attestation_repo).toBe("https://example.com/attest.git");
  });

  it("omits tunnel block when endpoint empty", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    expect(body.actor).not.toHaveProperty("tunnel");
  });

  it("includes tunnel block when endpoint set", async () => {
    const m = makeManifest();
    const body = await synthesizeDeclared(
      { ...m, actor: { ...m.actor, tunnelEndpoint: "tunnel.example.com" } },
      fakeEnv(),
    );
    expect(body.actor.tunnel).toEqual({ endpoint: "tunnel.example.com" });
  });

  it("publishes the fingerprint INTERLACE_ACTOR_FP gives where the manifest declares none, and the declared one where it declares one", async () => {
    const m = makeManifest();
    const undeclared: Gateway = { ...m, actor: { ...m.actor, fingerprint: "" } };
    expect((await synthesizeDeclared(undeclared, fakeEnv(ENV_ACTOR))).actor).toEqual({
      fingerprint: OTHER_FINGERPRINT, master_public_key: OTHER_KEY_B64, algorithm: "ed25519",
    });
    expect((await synthesizeDeclared(m, fakeEnv({ INTERLACE_ACTOR_FP: OTHER_FINGERPRINT }))).actor).toEqual({
      fingerprint: ACTOR_FINGERPRINT, master_public_key: ACTOR_KEY_B64, algorithm: "ed25519",
    });
    expect(await declaredActor(undeclared, fakeEnv())).toBeNull();
  });

  it("writes the key in base64 (RFC 4648 §4), padded, whatever form its binding holds it in", async () => {
    for (const written of [ACTOR_KEY_B64URL, `${ACTOR_KEY_B64}\n`]) {
      const body = await synthesizeDeclared(makeManifest(), fakeEnv({ INTERLACE_MASTER_PUBKEY: written }));
      expect(body.actor.master_public_key, JSON.stringify(written)).toBe(ACTOR_KEY_B64);
    }
  });

  it("emits empty master_public_key when env binding is unset", async () => {
    const body = await synthesizeDeclared(makeManifest(), {} as Env);
    expect(body.actor.master_public_key).toBe("");
  });

  // ── cloister-c13fa5: epoch index synthesis (RECEIPTS.md §2.3) ───────────

  it("bumps version to 0.2.0 (Interlace 0.2.0 receipts capability)", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv());
    expect(body.version).toBe("0.2.0");
  });

  it("emits empty epochs[] + null current_epoch when TrustStore is empty", async () => {
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), []);
    expect(body.epochs).toEqual([]);
    expect(body.current_epoch).toBeNull();
  });

  it("projects a single active-only epoch from ActorCaBundleEntry", async () => {
    const epochs = [{
      epoch:                   3,
      signing_key_pubkey_b64u: "pk-three-b64u",
      cert_der_b64u:           null,
      issued_at_ms:            1_700_000_000_000,
      retired_at_ms:           null,
      status:                  "active" as const,
      compromise_notice_b64u:  null,
      external_anchor_uri:     null,
    }];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.current_epoch).toBe(3);
    expect(body.epochs).toEqual([{
      epoch:               3,
      pubkey:              "pk-three-b64u",
      status:              "active",
      issued_at_ms:        1_700_000_000_000,
      retired_at_ms:       null,
      compromise_notice:   null,
    }]);
  });

  it("projects mixed retired + active epochs and identifies current_epoch by status='active'", async () => {
    const epochs = [
      {
        epoch: 3, signing_key_pubkey_b64u: "pk-three", cert_der_b64u: null,
        issued_at_ms: 1_750_000_000_000, retired_at_ms: null,
        status: "active" as const, compromise_notice_b64u: null, external_anchor_uri: null,
      },
      {
        epoch: 2, signing_key_pubkey_b64u: "pk-two", cert_der_b64u: null,
        issued_at_ms: 1_700_000_000_000, retired_at_ms: 1_750_000_000_000,
        status: "retired" as const, compromise_notice_b64u: null, external_anchor_uri: null,
      },
      {
        epoch: 1, signing_key_pubkey_b64u: "pk-one", cert_der_b64u: null,
        issued_at_ms: 1_650_000_000_000, retired_at_ms: 1_700_000_000_000,
        status: "retired" as const, compromise_notice_b64u: null, external_anchor_uri: null,
      },
    ];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.current_epoch).toBe(3);
    expect(body.epochs.length).toBe(3);
    expect(body.epochs.map((e) => e.epoch)).toEqual([3, 2, 1]); // most-recent first
    expect(body.epochs[1].status).toBe("retired");
    expect(body.epochs[1].retired_at_ms).toBe(1_750_000_000_000);
  });

  it("emits compromise_notice (b64u opaque blob) when an epoch carries one (§2.7)", async () => {
    const epochs = [{
      epoch: 2, signing_key_pubkey_b64u: "pk-two", cert_der_b64u: null,
      issued_at_ms: 1_700_000_000_000, retired_at_ms: 1_750_000_000_000,
      status: "retired" as const,
      compromise_notice_b64u: "signed-notice-b64u-blob",
      external_anchor_uri: null,
    }];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.epochs[0].compromise_notice).toBe("signed-notice-b64u-blob");
  });

  it("includes external_anchor_uri on epochs that have one (§2.3 lost-bundle defense)", async () => {
    const epochs = [{
      epoch: 1, signing_key_pubkey_b64u: "pk-one", cert_der_b64u: null,
      issued_at_ms: 1_700_000_000_000, retired_at_ms: null,
      status: "active" as const, compromise_notice_b64u: null,
      external_anchor_uri: "https://anchors.example/cloister/epoch-1.json",
    }];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.epochs[0].external_anchor_uri).toBe("https://anchors.example/cloister/epoch-1.json");
  });

  it("omits external_anchor_uri on epochs that don't have one (no null key noise)", async () => {
    const epochs = [{
      epoch: 1, signing_key_pubkey_b64u: "pk-one", cert_der_b64u: null,
      issued_at_ms: 1_700_000_000_000, retired_at_ms: null,
      status: "active" as const, compromise_notice_b64u: null, external_anchor_uri: null,
    }];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.epochs[0]).not.toHaveProperty("external_anchor_uri");
  });

  it("backwards-compat: 0.1.0 readers still see actor.fingerprint + actor.master_public_key + capabilities + policy", async () => {
    const epochs = [{
      epoch: 1, signing_key_pubkey_b64u: "pk-one", cert_der_b64u: null,
      issued_at_ms: 1_700_000_000_000, retired_at_ms: null,
      status: "active" as const, compromise_notice_b64u: null, external_anchor_uri: null,
    }];
    const body = await synthesizeDeclared(makeManifest(), fakeEnv(), epochs);
    expect(body.actor.fingerprint).toBe(ACTOR_FINGERPRINT);
    expect(body.actor.master_public_key).toBe(ACTOR_KEY_B64);
    expect(body.capabilities.length).toBe(2);
    expect(body.policy.max_cert_lifetime_seconds).toBe(300);
  });
});

// ── Route handler ─────────────────────────────────────────────────────────

describe("WellKnownInterlaceRoute.handle", () => {
  const PATH = "/.well-known/interlace/index.json";

  it("matches GET on the configured path", () => {
    const route = new WellKnownInterlaceRoute(makeManifest());
    expect(route.match(new Request(`http://x${PATH}`))).toBe(true);
    expect(route.match(new Request(`http://x${PATH}`, { method: "POST" }))).toBe(false);
    expect(route.match(new Request(`http://x/other`))).toBe(false);
  });

  it("returns 200 + Interlace doc when actor.fingerprint is set", async () => {
    const route = new WellKnownInterlaceRoute(makeManifest());
    const res = await route.handle(new Request(`http://x${PATH}`), gatewayEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await res.json() as { version: string; actor: { fingerprint: string } };
    expect(body.version).toBe("0.2.0");
    expect(body.actor.fingerprint).toBe(ACTOR_FINGERPRINT);
  });

  it("serves the fingerprint INTERLACE_ACTOR_FP gives where the manifest declares none", async () => {
    const m = makeManifest();
    const route = new WellKnownInterlaceRoute({ ...m, actor: { ...m.actor, fingerprint: "" } });
    const res = await route.handle(new Request(`http://x${PATH}`), gatewayEnv(ENV_ACTOR));
    expect(res.status).toBe(200);
    const body = await res.json() as { actor: { fingerprint: string } };
    expect(body.actor.fingerprint).toBe(OTHER_FINGERPRINT);
  });

  it("returns 404 when actor.fingerprint is empty (Interlace disabled)", async () => {
    const m = makeManifest();
    const disabled: Gateway = { ...m, actor: { ...m.actor, fingerprint: "" } };
    const route = new WellKnownInterlaceRoute(disabled);
    const res = await route.handle(new Request(`http://x${PATH}`), fakeEnv());
    expect(res.status).toBe(404);
  });

  it("answers a reader whose copy lacks a notice of an epoch's compromise with the page, not a 304 (RECEIPTS.md §2.7)", async () => {
    const at = gatewayEnv();
    const trust = trustStoreStub(at);
    expect(await trust.recordReceiptKey(1, new Uint8Array(32).fill(1))).toEqual({ recorded: true });
    const route = new WellKnownInterlaceRoute(makeManifest());
    const read = async (held?: string) => {
      const res = await route.handle(new Request(`http://x${PATH}`, held === undefined ? {} : { headers: { "if-none-match": held } }), at);
      return { status: res.status, etag: res.headers.get("etag") ?? "", text: await res.text() };
    };
    const before = await read();
    expect(await read(before.etag)).toEqual({ status: 304, etag: before.etag, text: "" });

    expect(await trust.attachCompromiseNoticeToEpoch(1, "the-notice-b64u")).toBe(true);
    const after = await read(before.etag);
    expect(after.status).toBe(200);
    expect(JSON.parse(after.text)).toMatchObject({ epochs: [{ epoch: 1, compromise_notice: "the-notice-b64u" }] });
    expect(await read(after.etag)).toEqual({ status: 304, etag: after.etag, text: "" });
  });

  it("indexes the epochs the gateway records its receipt keys at: the newest as current_epoch, the one before retired (RECEIPTS.md §2.2.1 step 7, §2.3)", async () => {
    const at = gatewayEnv();
    const trust = trustStoreStub(at);
    expect(await trust.recordReceiptKey(1, new Uint8Array(32).fill(1))).toEqual({ recorded: true });
    expect(await trust.recordReceiptKey(2, new Uint8Array(32).fill(2))).toEqual({ recorded: true });
    const route = new WellKnownInterlaceRoute(makeManifest());
    const res = await route.handle(new Request(`http://x${PATH}`), at);
    const body = await res.json() as { current_epoch: number | null; epochs: Array<{ epoch: number; status: string }> };
    expect(body.current_epoch).toBe(2);
    expect(body.epochs.map(({ epoch, status }) => ({ epoch, status }))).toEqual([
      { epoch: 2, status: "active" },
      { epoch: 1, status: "retired" },
    ]);
    expect((await trust.getCaBundle(2))?.signing_key_pubkey_b64u).toBe(base64UrlEncode(new Uint8Array(32).fill(2)));
  });

  it("indexes no epoch, and no current one, before the gateway records a receipt key", async () => {
    const res = await new WellKnownInterlaceRoute(makeManifest()).handle(new Request(`http://x${PATH}`), gatewayEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ current_epoch: null, epochs: [] });
  });

  // RECEIPTS.md §2.3: the index keeps every epoch it has listed, so one that
  // lists none says the gateway has recorded none.
  it.each([
    ["its trust store cannot read them", async () => {
      const at = gatewayEnv();
      expect(await trustStoreStub(at).recordReceiptKey(1, new Uint8Array(32).fill(1))).toEqual({ recorded: true });
      await loseTable(trustStoreStub(at), "actor_ca_bundle");
      return at;
    }, { type: "Error", message: "no such table: actor_ca_bundle: SQLITE_ERROR" }],
    ["it has no trust store", async () => fakeEnv(), { type: "TypeError", message: "Cannot read properties of undefined (reading 'get')" }],
  ])("answers 503, and no index without its epochs, when %s, and logs why", async (_what, deployed, cause) => {
    const at = await deployed();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await new WellKnownInterlaceRoute(makeManifest()).handle(new Request(`http://x${PATH}`), at);
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("etag")).toBeNull();
      expect(await res.json()).toEqual({ error: "epochs_unavailable" });
      expect(error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([{
        target: "well_known", op: "publish_actor", outcome: "epochs_unavailable",
        err: { type: "EpochsUnavailableError", message: "the trust store's epochs cannot be read", cause },
      }]);
    } finally {
      error.mockRestore();
    }
  });
});

// Settings that name no actor: the gateway cannot say who it is, so it
// publishes nothing (ADR-0007, amended 2026-12-24).
describe("WellKnownInterlaceRoute.handle with settings that name no actor", () => {
  const PATH = "/.well-known/interlace/index.json";

  it.each(MISCONFIGURED_ACTORS)("answers %s with a 503, logged by the setting's name", async (_what, { declared, env: given, message, unsaid }) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const m = makeManifest();
      const route = new WellKnownInterlaceRoute({ ...m, actor: { ...m.actor, fingerprint: declared } });
      const res = await route.handle(new Request(`http://x${PATH}`), fakeEnv(given));
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "actor_misconfigured" });
      const logged = error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
      expect(logged).toEqual([
        { target: "well_known", op: "publish_actor", outcome: "actor_misconfigured", err: { type: "ActorConfigError", message } },
      ]);
      for (const text of unsaid) expect(JSON.stringify(logged).includes(text), text).toBe(false);
    } finally {
      error.mockRestore();
    }
  });
});

// A run's gateway publishes the run's authority, which signs the run's
// receipts, and its one epoch (ADR-0042, amended 2026-12-24).
describe("WellKnownInterlaceRoute.handle in a run", () => {
  const PATH = "/.well-known/interlace/index.json";

  it("publishes the run's authority and its one epoch, whatever the manifest, the environment and TrustStore say, and the deployment's facts the manifest declares", async () => {
    const at = gatewayEnv(ENV_ACTOR);
    expect(await trustStoreStub(at).recordReceiptKey(1, new Uint8Array(32).fill(1))).toEqual({ recorded: true });
    const m = makeManifest();
    const route = new WellKnownInterlaceRoute({ ...m, actor: { ...m.actor, attestationRepo: "github.com/example/attestations" } });

    const res = await route.handle(new Request(`http://x${PATH}`), inRun(at));

    expect(res.status).toBe(200);
    const body = await res.json() as { actor: unknown; current_epoch: unknown; epochs: unknown };
    const fingerprint = await runFingerprint();
    expect(body.actor).toEqual({
      fingerprint,
      master_public_key: base64Encode(RUN_MASTER),
      algorithm: "ed25519",
      attestation_repo: "github.com/example/attestations",
    });
    expect(body.current_epoch).toBe(RUN_EPOCH);
    expect(body.epochs).toEqual([{
      epoch: RUN_EPOCH,
      pubkey: base64UrlEncode(RUN_MASTER),
      status: "active",
      issued_at_ms: RUN_ISSUED_AT_MS,
      retired_at_ms: null,
      compromise_notice: null,
    }]);
  });

  it("publishes the run's authority though the manifest and the environment give no fingerprint", async () => {
    const m = makeManifest();
    const route = new WellKnownInterlaceRoute({ ...m, actor: { ...m.actor, fingerprint: "" } });
    const res = await route.handle(new Request(`http://x${PATH}`), inRun(fakeEnv()));
    expect(res.status).toBe(200);
    expect((await res.json() as { actor: { fingerprint: string } }).actor.fingerprint).toBe(await runFingerprint());
  });

  it.each(MISCONFIGURED_ACTORS)("publishes the run's authority beside %s, which it does not read", async (_what, { declared, env: given }) => {
    const m = makeManifest();
    const route = new WellKnownInterlaceRoute({ ...m, actor: { ...m.actor, fingerprint: declared } });
    const res = await route.handle(new Request(`http://x${PATH}`), inRun(fakeEnv(given)));
    expect(res.status).toBe(200);
    expect((await res.json() as { actor: { fingerprint: string } }).actor.fingerprint).toBe(await runFingerprint());
  });

  it("is not a run without a run's signer: dev mode alone publishes the declared actor", async () => {
    const res = await new WellKnownInterlaceRoute(makeManifest()).handle(
      new Request(`http://x${PATH}`), inRun(gatewayEnv(), { DEV_RECEIPT_SIGNER: undefined }));
    expect(res.status).toBe(200);
    expect((await res.json() as { actor: { fingerprint: string } }).actor.fingerprint).toBe(ACTOR_FINGERPRINT);
  });

  it.each(MISCONFIGURED_RUNS)("answers a run whose variables give %s with a 503, logged by the setting's name and not its value", async (_what, more, type, message) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await new WellKnownInterlaceRoute(makeManifest()).handle(new Request(`http://x${PATH}`), inRun(fakeEnv(), more));
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await res.json()).toEqual({ error: "run_misconfigured" });
      const logged = error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
      expect(logged).toEqual([{ target: "well_known", op: "publish_actor", outcome: "run_misconfigured", err: { type, message } }]);
      for (const value of Object.values(more)) {
        if (value) expect(JSON.stringify(logged).includes(value), value).toBe(false);
      }
    } finally {
      error.mockRestore();
    }
  });
});
