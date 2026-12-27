// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The state a tool gives with its request for input, as the gateway carries it
// to the client and back (ADR-0015, amended 2026-12-26; threat model §13.12).
//
// A tool that asks its client for input may give the client a text of its own,
// `requestState`, to bring back with the answers (MCP 2026-07-28,
// `InputRequiredResult`). An upstream sees one client, the gateway, so it
// cannot tell which peer brings a state back. The gateway can, and writes it
// into what the client gets:
//
//   <seal>.<the upstream's state>
//
// The seal is a MAC over the state, the peer it is given to and the tool that
// wrote it, under a key TrustStore makes and holds (src/storage/seal-key.ts).
// The upstream's own text is what follows the first dot, as it wrote it.

import { digestBytes } from "../storage/canonical.ts";
import type { Digest } from "../storage/types.ts";
import { trustStoreStub } from "../trust-store.ts";
import type { Env } from "../types.ts";

/** Whom a state is given to, and who wrote it. */
export interface StateHolder {
  /** The calling peer's fingerprint, or the anonymous sentinel with the gate off. */
  readonly peerFp: string;
  /** The tool that was called, by the name the gateway lists it by. */
  readonly tool: string;
}

/**
 * The digest that is sealed. The four texts are written as a JSON array, which
 * says where each ends, and writes a lone surrogate as its escape, so no two
 * states of any two holders are one text.
 */
function sealed(state: string, { peerFp, tool }: StateHolder): Promise<Digest> {
  return digestBytes(new TextEncoder().encode(JSON.stringify(["request-state/v1", peerFp, tool, state])));
}

/** `state`, the upstream's own text, as the client `holder` names gets it. */
export async function sealedState(env: Env, state: string, holder: StateHolder): Promise<string> {
  return `${await trustStoreStub(env).seal(await sealed(state, holder))}.${state}`;
}

/**
 * The upstream's own text in `given`, a `requestState` a client brought, when
 * the gateway gave it to `holder`: the same peer, for the same tool.
 * `undefined` for any other text, whatever is wrong with it.
 */
export async function openedState(env: Env, given: string, holder: StateHolder): Promise<string | undefined> {
  const dot = given.indexOf(".");
  if (dot === -1) return undefined;
  const state = given.slice(dot + 1);
  return await trustStoreStub(env).sealHolds(await sealed(state, holder), given.slice(0, dot)) ? state : undefined;
}
