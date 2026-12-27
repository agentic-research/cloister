/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The key the gateway seals with what a client is to bring back
// (src/storage/seal-key.ts; ADR-0015, amended 2026-12-26; threat model
// §13.12): TrustStore makes it, keeps it, and makes and checks each seal with
// it. What is sealed, and for whom, is held in
// test/routes/input-requests.test.ts.

import { abortAllDurableObjects, env as poolEnv, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { digestBytes } from "../../src/storage/canonical.ts";
import type { Digest } from "../../src/storage/types.ts";
import { trustStoreStub, type TrustStore } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

const digestOf = (text: string): Promise<Digest> => digestBytes(new TextEncoder().encode(text));

/** A store that has sealed nothing. */
const freshStore = () => withTrustStoreOfItsOwn(poolEnv as unknown as Env);

/** The keys a store holds, as its table has them. */
const keysOf = (stub: DurableObjectStub<TrustStore>): Promise<Uint8Array[]> =>
  runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ key: ArrayBuffer }>("SELECT key FROM seal_key").toArray().map(({ key }) => new Uint8Array(key)));

describe("TrustStore's seal", () => {
  it("holds for the digest it was made over, and for no other", async () => {
    const store = trustStoreStub(freshStore());
    const [digest, other] = await Promise.all([digestOf("a"), digestOf("b")]);
    const seal = await store.seal(digest);
    expect(await store.sealHolds(digest, seal)).toBe(true);
    expect(await store.sealHolds(other, seal)).toBe(false);
    expect(await store.sealHolds(digest, await store.seal(other))).toBe(false);
  });

  it("is an HMAC-SHA-256 of the digest's text under the store's key, in base64url", async () => {
    const store = trustStoreStub(freshStore());
    const digest = await digestOf("a");
    const seal = await store.seal(digest);
    const [key] = await keysOf(store);
    const hmac = await crypto.subtle.importKey("raw", key!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(digest)));
    expect(seal).toBe(base64UrlEncode(mac));
  });

  it("holds whole, and written one way", async () => {
    const store = trustStoreStub(freshStore());
    const digest = await digestOf("a");
    const seal = await store.seal(digest);
    const mac = base64UrlDecode(seal);
    const flipped = mac.slice();
    flipped[31]! ^= 1;
    const others: Record<string, string> = {
      "none":                   "",
      "its last byte changed":  base64UrlEncode(flipped),
      "its last byte left out": base64UrlEncode(mac.slice(0, 31)),
      "a byte more":            base64UrlEncode(new Uint8Array([...mac, 0])),
      "padded":                 `${seal}=`,
      "a line's end after it":  `${seal}\n`,
      "a space before it":      ` ${seal}`,
      "text that is no base64": "not a seal",
      "text beyond ASCII":      `${seal.slice(0, -1)}\u00e9`,
    };
    for (const [what, text] of Object.entries(others)) expect(await store.sealHolds(digest, text), what).toBe(false);
    expect(await store.sealHolds(digest, seal)).toBe(true);
  });
});

describe("the key of the seal", () => {
  it("is made by the store the first time it is asked for, one for two calls that arrive together, or for a check that comes first", async () => {
    const store = trustStoreStub(freshStore());
    expect(await keysOf(store)).toEqual([]);
    const digest = await digestOf("a");
    const [held, ...seals] = await Promise.all([store.sealHolds(digest, "A".repeat(43)), store.seal(digest), store.seal(digest)]);
    expect(held).toBe(false);
    expect(seals[0]).toBe(seals[1]);
    const keys = await keysOf(store);
    expect(keys.map(({ length }) => length)).toEqual([32]);
    expect(await store.sealHolds(digest, seals[0]!)).toBe(true);
    expect(await keysOf(store)).toEqual(keys);
  });

  it("is kept when the store starts again, so a seal it gave holds", async () => {
    const own = freshStore();
    const digest = await digestOf("a");
    const seal = await trustStoreStub(own).seal(digest);
    await abortAllDurableObjects();
    expect(await trustStoreStub(own).sealHolds(digest, seal)).toBe(true);
    expect(await trustStoreStub(own).seal(digest)).toBe(seal);
  });

  it("is each store's own, so another store's seal does not hold", async () => {
    const [one, two] = [trustStoreStub(freshStore()), trustStoreStub(freshStore())];
    const digest = await digestOf("a");
    const seal = await one.seal(digest);
    expect(await two.sealHolds(digest, seal)).toBe(false);
    expect(await two.seal(digest)).not.toBe(seal);
    expect((await keysOf(one))[0]).not.toEqual((await keysOf(two))[0]);
  });

  it("is one: the table takes no second, and none of another length", async () => {
    const store = trustStoreStub(freshStore());
    await store.seal(await digestOf("a"));
    await runInDurableObject(store, (_, state) => {
      const insert = (one: number, length: number) => () =>
        state.storage.sql.exec("INSERT INTO seal_key (one, key) VALUES (?, ?)", one, new Uint8Array(length));
      expect(insert(1, 32)).toThrow(/UNIQUE constraint failed: seal_key\.one/);
      expect(insert(2, 32)).toThrow(/CHECK constraint failed: one = 1/);
      state.storage.sql.exec("DELETE FROM seal_key");
      expect(insert(1, 16)).toThrow(/CHECK constraint failed: length\(key\) = 32/);
    });
  });
});
