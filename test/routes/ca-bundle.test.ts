/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { CaBundleRoute } from "../../src/routes/ca-bundle.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { loseTable } from "../helpers/refuse-rows.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";
import { MISCONFIGURED_RUNS, RUN_EPOCH, RUN_ISSUED_AT_MS, RUN_MASTER, inRun } from "../helpers/run-authority.ts";

const route = new CaBundleRoute();

/** A public key of the test's for `epoch`, 32 bytes. */
const keyOf = (epoch: number): Uint8Array => new Uint8Array(32).fill(epoch % 256);

/**
 * A gateway of the test's own. The pool keeps the file's trust store across
 * its tests, and the gateway refuses an epoch older than one it has recorded,
 * so each test records its epochs in a store no other test writes.
 */
const deployment = (): Env => withTrustStoreOfItsOwn(env);

/** Record `keyOf(epoch)` at `epoch` in `at`'s trust store, as the gateway does before it signs. */
async function recordKey(at: Env, epoch: number): Promise<void> {
  expect(await trustStoreStub(at).recordReceiptKey(epoch, keyOf(epoch))).toEqual({ recorded: true });
}

describe("CaBundleRoute", () => {
  it("match() rejects POST", () => {
    expect(route.match(new Request("https://example.com/interlace/ca-bundle/1", { method: "POST" }))).toBe(false);
  });

  it("match() accepts GET on list and lookup paths", () => {
    expect(route.match(new Request("https://example.com/interlace/ca-bundle"))).toBe(true);
    expect(route.match(new Request("https://example.com/interlace/ca-bundle/42"))).toBe(true);
  });

  it("GET /interlace/ca-bundle lists every recorded epoch, newest first, the one before retired when the newer was recorded", async () => {
    const at = deployment();
    await recordKey(at, 1);
    await recordKey(at, 2);
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle"), at);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { epochs: Array<{ issued_at_ms: number }> };
    const [newer, older] = body.epochs;
    expect(body).toEqual({
      version: "v1",
      epochs: [
        {
          epoch: 2, status: "active", issued_at_ms: newer?.issued_at_ms, retired_at_ms: null,
          signing_key_pubkey: base64UrlEncode(keyOf(2)), external_anchor_uri: null, has_compromise_notice: false,
        },
        {
          epoch: 1, status: "retired", issued_at_ms: older?.issued_at_ms, retired_at_ms: newer?.issued_at_ms,
          signing_key_pubkey: base64UrlEncode(keyOf(1)), external_anchor_uri: null, has_compromise_notice: false,
        },
      ],
    });
    expect(older?.issued_at_ms).toBeLessThanOrEqual(newer?.issued_at_ms ?? 0);
  });

  it("GET /interlace/ca-bundle/<known-epoch> returns the key recorded at it", async () => {
    const at = deployment();
    await recordKey(at, 3);
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle/3"), at);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { issued_at_ms: number };
    expect(body).toEqual({
      version: "v1", epoch: 3, status: "active", signing_key_pubkey: base64UrlEncode(keyOf(3)),
      issued_at_ms: body.issued_at_ms, retired_at_ms: null, external_anchor_uri: null,
    });
  });

  it("GET /interlace/ca-bundle lists nothing before a key is recorded", async () => {
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle"), deployment());
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ version: "v1", epochs: [] });
  });

  it("GET /interlace/ca-bundle/<unknown> returns 404", async () => {
    const at = deployment();
    await recordKey(at, 1);
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle/2"), at);
    expect(resp.status).toBe(404);
    expect(await resp.json()).toEqual({ version: "v1", error: "not_found" });
  });

  it("GET /interlace/ca-bundle/<malformed> returns 404", async () => {
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle/abc"), deployment());
    expect(resp.status).toBe(404);
  });

  it("finds an epoch by the one text String writes of it, and by no other", async () => {
    const at = deployment();
    await recordKey(at, 401);
    const status = async (epoch: string): Promise<number> => {
      const resp = await route.handle(new Request(`https://example.com/interlace/ca-bundle/${epoch}`), at);
      await resp.text();
      return resp.status;
    };
    expect(await status("401")).toBe(200);
    for (const other of ["0401", "+401", "401.0", "4.01e2", "401abc", "0x191"]) {
      expect(await status(other), other).toBe(404);
    }
  });

  it("returns compromise notice in the body when attached", async () => {
    const at = deployment();
    await recordKey(at, 1);
    expect(await trustStoreStub(at).attachCompromiseNoticeToEpoch(1, "the-notice-b64u")).toBe(true);

    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle/1"), at);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { compromise_notice?: string };
    expect(body.compromise_notice).toBe("the-notice-b64u");
  });

  it("answers 503 when the epochs cannot be read, the list and an epoch alike, and logs why: neither says there is none", async () => {
    const at = deployment();
    await recordKey(at, 1);
    await loseTable(trustStoreStub(at), "actor_ca_bundle");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const path of ["/interlace/ca-bundle", "/interlace/ca-bundle/1"]) {
        const resp = await route.handle(new Request(`https://example.com${path}`), at);
        expect(resp.status, path).toBe(503);
        expect(resp.headers.get("content-type"), path).toBe("application/json; charset=utf-8");
        expect(resp.headers.get("cache-control"), path).toBe("no-store");
        expect(resp.headers.get("etag"), path).toBeNull();
        expect(await resp.json(), path).toEqual({ error: "epochs_unavailable" });
      }
      const record = {
        target: "ca_bundle", op: "publish_actor", outcome: "epochs_unavailable",
        err: {
          type: "EpochsUnavailableError", message: "the trust store's epochs cannot be read",
          cause: { type: "Error", message: "no such table: actor_ca_bundle: SQLITE_ERROR" },
        },
      };
      expect(error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([record, record]);
    } finally {
      error.mockRestore();
    }
  });
});

// A run's gateway publishes the run's one epoch, at which the run's authority
// signs every receipt of the run, and none TrustStore records: the store
// outlives the run, in the checkout (ADR-0042, amended 2026-12-24).
describe("CaBundleRoute in a run", () => {
  it("lists the run's one epoch, and no epoch TrustStore records", async () => {
    const at = deployment();
    await recordKey(at, 1);
    const resp = await route.handle(new Request("https://example.com/interlace/ca-bundle"), inRun(at));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      version: "v1",
      epochs: [{
        epoch: RUN_EPOCH, status: "active", issued_at_ms: RUN_ISSUED_AT_MS, retired_at_ms: null,
        signing_key_pubkey: base64UrlEncode(RUN_MASTER), external_anchor_uri: null, has_compromise_notice: false,
      }],
    });
  });

  it("serves the run's epoch, and no other, an epoch TrustStore records included", async () => {
    const at = deployment();
    await recordKey(at, 1);
    const run = inRun(at);
    const found = await route.handle(new Request(`https://example.com/interlace/ca-bundle/${RUN_EPOCH}`), run);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({
      version: "v1", epoch: RUN_EPOCH, status: "active", signing_key_pubkey: base64UrlEncode(RUN_MASTER),
      issued_at_ms: RUN_ISSUED_AT_MS, retired_at_ms: null, external_anchor_uri: null,
    });
    const recorded = await route.handle(new Request("https://example.com/interlace/ca-bundle/1"), run);
    expect(recorded.status).toBe(404);
    expect(await recorded.json()).toEqual({ version: "v1", error: "not_found" });
  });

  it.each(MISCONFIGURED_RUNS)("answers a run whose variables give %s with a 503, logged by the setting's name and not its value", async (_what, more, type, message) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const path of ["/interlace/ca-bundle", `/interlace/ca-bundle/${RUN_EPOCH}`]) {
        const resp = await route.handle(new Request(`https://example.com${path}`), inRun(deployment(), more));
        expect(resp.status, path).toBe(503);
        expect(resp.headers.get("cache-control"), path).toBe("no-store");
        expect(resp.headers.get("content-type"), path).toBe("application/json; charset=utf-8");
        expect(await resp.json(), path).toEqual({ error: "run_misconfigured" });
      }
      const logged = error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
      const record = { target: "ca_bundle", op: "publish_actor", outcome: "run_misconfigured", err: { type, message } };
      expect(logged).toEqual([record, record]);
      for (const value of Object.values(more)) {
        if (value) expect(JSON.stringify(logged).includes(value), value).toBe(false);
      }
    } finally {
      error.mockRestore();
    }
  });
});
