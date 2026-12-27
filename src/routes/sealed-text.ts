// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A text the gateway gives a client to bring back (ADR-0015, amended
// 2026-12-26; ADR-0007, amended 2026-12-27).
//
// An answer may give a client a text that its next request brings back, and
// the gateway keeps nothing of it between the two. What the client gets is
//
//   <seal>.<the text>
//
// The seal is a MAC over the text, what kind of text it is and whom it is
// given to, under a key TrustStore makes and holds (src/storage/seal-key.ts).
// So a text that comes back is one the gateway gave, to that client and as
// that kind, or it is refused. The text itself is what follows the first dot,
// as it was given.

import { digestBytes } from "../storage/canonical.ts";
import type { Digest } from "../storage/types.ts";
import { trustStoreStub } from "../trust-store.ts";
import type { Env } from "../types.ts";

/** What kind of text it is, and whom it is given to. A text given as one of these is given as no other. */
export type GivenAs =
  /**
   * The state a tool gives with its request for input (`requestState`, MCP
   * 2026-07-28 `InputRequiredResult`). An upstream sees one client, the
   * gateway, so it cannot tell which peer brings a state back (threat model
   * §13.12). `peerFp` is the calling peer's fingerprint, or the anonymous
   * sentinel with the gate off, and `tool` the name the gateway lists the tool
   * by.
   */
  | readonly [kind: "request-state/v1", peerFp: string, tool: string]
  /**
   * The `seq` the next page of a peer's disclosure starts at (`next_cursor`,
   * interlace-spec 0.2.0-draft DISCLOSURE.md §4.1). Where a page starts is the
   * gateway's to say (threat model §9.4). `peerFp` is the peer the page is of,
   * whoever reads it.
   */
  | readonly [kind: "disclosure-cursor/v1", peerFp: string];

/**
 * The digest that is sealed. The texts are written as a JSON array, which says
 * where each ends, and writes a lone surrogate as its escape, so no two texts,
 * and no one text given two ways, have one digest.
 */
function sealed(text: string, as: GivenAs): Promise<Digest> {
  return digestBytes(new TextEncoder().encode(JSON.stringify([...as, text])));
}

/** `text` as the client gets it. */
export async function sealedText(env: Env, text: string, as: GivenAs): Promise<string> {
  return `${await trustStoreStub(env).seal(await sealed(text, as))}.${text}`;
}

/**
 * The text in `given`, which a client brought, when the gateway gave it so.
 * `undefined` for any other, whatever is wrong with it.
 */
export async function openedText(env: Env, given: string, as: GivenAs): Promise<string | undefined> {
  const dot = given.indexOf(".");
  if (dot === -1) return undefined;
  const text = given.slice(dot + 1);
  return await trustStoreStub(env).sealHolds(await sealed(text, as), given.slice(0, dot)) ? text : undefined;
}
