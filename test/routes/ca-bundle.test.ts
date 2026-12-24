/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { CaBundleRoute } from "../../src/routes/ca-bundle.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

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
});
