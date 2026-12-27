/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A text the gateway gives a client to bring back opens as what was given, to
// whom and as what it was given, and nowhere else (src/routes/sealed-text.ts;
// ADR-0015, amended 2026-12-26; ADR-0007, amended 2026-12-27).

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { openedText, sealedText, type GivenAs } from "../../src/routes/sealed-text.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

const PEER = "sha256:a-peer";
const STATE: GivenAs = ["request-state/v1", PEER, "a_tool"];
const CURSOR: GivenAs = ["disclosure-cursor/v1", PEER];

describe("a text the gateway gives a client to bring back", () => {
  it.each([
    ["no text at all", ""],
    ["a number", "42"],
    ["a text with dots of its own", ".a..b."],
    ["a lone surrogate", "\ud800"],
    ["100,000 characters", "x".repeat(100_000)],
  ])("opens as it was given: %s", async (_what, text) => {
    for (const as of [STATE, CURSOR]) {
      const given = await sealedText(env, text, as);

      expect(given.slice(given.indexOf(".") + 1)).toBe(text);
      expect(await openedText(env, given, as)).toBe(text);
    }
  });

  it("opens for no other client, as no other kind, and with nothing changed", async () => {
    const cursor = await sealedText(env, "42", CURSOR);
    const state = await sealedText(env, "42", STATE);
    const seal = cursor.slice(0, cursor.indexOf("."));
    const refused: Array<[what: string, given: string, as: GivenAs]> = [
      ["another peer's cursor", cursor, ["disclosure-cursor/v1", "sha256:another-peer"]],
      ["another peer's state", state, ["request-state/v1", "sha256:another-peer", "a_tool"]],
      ["another tool's state", state, ["request-state/v1", PEER, "another_tool"]],
      ["a cursor brought as a state", cursor, STATE],
      ["a state brought as a cursor", state, CURSOR],
      ["another text under the seal", `${seal}.43`, CURSOR],
      ["the seal of a longer text", `${seal}.420`, CURSOR],
      ["a seal cut short", `${seal.slice(0, -1)}.42`, CURSOR],
      ["another seal", `${seal[0] === "A" ? "B" : "A"}${seal.slice(1)}.42`, CURSOR],
      ["an empty seal", ".42", CURSOR],
      ["a text with no seal", "42", CURSOR],
      ["no text", "", CURSOR],
    ];

    for (const [what, given, as] of refused) expect(await openedText(env, given, as), what).toBeUndefined();
    // The two are good where they were given.
    expect(await openedText(env, cursor, CURSOR)).toBe("42");
    expect(await openedText(env, state, STATE)).toBe("42");
  });

  it("is sealed as one JSON list: its kind, whom it is given to, and the text", async () => {
    // A client may hold a text the gateway gave it before an upgrade, and what
    // is sealed is what the gateway checks then.
    const sealOf = async (list: string): Promise<string> =>
      trustStoreStub(env).seal(await digestBytes(new TextEncoder().encode(list)));

    expect(await sealedText(env, "42", STATE)).toBe(`${await sealOf('["request-state/v1","sha256:a-peer","a_tool","42"]')}.42`);
    expect(await sealedText(env, "42", CURSOR)).toBe(`${await sealOf('["disclosure-cursor/v1","sha256:a-peer","42"]')}.42`);
  });

  it("opens at no other gateway: the key is its own trust store's", async () => {
    const cursor = await sealedText(env, "42", CURSOR);

    expect(await openedText(withTrustStoreOfItsOwn(env), cursor, CURSOR)).toBeUndefined();
    expect(await openedText(env, cursor, CURSOR)).toBe("42");
  });
});
