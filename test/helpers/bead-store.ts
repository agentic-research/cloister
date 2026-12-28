// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A test's reach into a repository's bead store: MCP's `tools/call`, which
// the store answers for the tools it serves (src/beads.ts), sent as the
// gateway's `durableObject` backend sends it. A test reads the store through
// the tools a client is given, so it reads what a client would.

import { runInDurableObject } from "cloudflare:test";
import { beadStoreStub } from "../../src/beads.ts";
import { beadCanonicalBytesV1 } from "../../src/storage/bead-canonical.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import type { AttestationWrite } from "../../src/storage/peer-attestations.ts";
import type { Digest } from "../../src/storage/types.ts";
import type { Bead, Env, JsonRpcResponse } from "../../src/types.ts";

/**
 * A version 4 UUID as RFC 9562 writes one (§4) and `crypto.randomUUID` gives
 * it, in lowercase: the version digit 4 and the variant bits 10 (§5.4). A
 * bead's id is one (`newBeadId`, src/beads.ts).
 */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A tool's result as the store writes it: MCP's `CallToolResult`. */
export interface StoreToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

/** The digest that names `bead`: SHA-256 over its canonical bytes, as the blob store names them (ADR-0012). */
export async function beadDigest(bead: Bead): Promise<Digest> {
  return digestBytes(beadCanonicalBytesV1(bead));
}

/**
 * The attestation `bead` is owed, as the orchestrator hands it to the bead's
 * store: `peerFp`'s, made at `nowMs`, over the bead's own digest. The bytes a
 * lease would give it are a test's.
 */
export async function attestationOf(bead: Bead, peerFp: string, nowMs = Date.now()): Promise<Omit<AttestationWrite, "beadId">> {
  return {
    peerFingerprint: peerFp, contentHash: await beadDigest(bead), contentType: "bead/v1",
    scope: "tool:bead_create:*", cert: new Uint8Array([1, 2]), sig: new Uint8Array([3, 4]),
    requestHash: null, prevPeerRef: null, nowMs,
  };
}

/** The store's JSON-RPC answer to a `tools/call` of `name` with `args`. */
export async function storeToolCall(env: Env, repo: string, name: string, args: unknown): Promise<JsonRpcResponse> {
  return storeRequest(env, repo, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
}

/** The store's answer to a request body, whatever it holds. */
export async function storeRequest(env: Env, repo: string, body: unknown): Promise<JsonRpcResponse> {
  const res = await beadStoreStub(env, repo).fetch(new Request("https://durable-object.invalid/", {
    method:  "POST",
    headers: { "content-type": "application/json" },
    body:    typeof body === "string" ? body : JSON.stringify(body),
  }));
  return res.json<JsonRpcResponse>();
}

/**
 * The value a tool answered with: the JSON of its one text block. An error,
 * and a result whose `isError` is set, fail the test with what the store said.
 */
export async function storeToolValue<T>(env: Env, repo: string, name: string, args: unknown): Promise<T> {
  const answer = await storeToolCall(env, repo, name, args);
  if (answer.error !== undefined) throw new Error(`${name} answered ${JSON.stringify(answer.error)}`);
  const result = answer.result as StoreToolResult;
  if (result.isError === true) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  return JSON.parse(result.content[0]!.text) as T;
}

/** A page of beads, as `bead_list` and `bead_search` return one. */
export interface BeadPage {
  beads:       Bead[];
  nextCursor?: string;
}

/** The most pages `storedBeads` reads: a store a test fills holds far fewer. */
const MAX_PAGES = 100;

/** The beads a repository's store holds, as `bead_list` reads them: every page, in order. */
export async function storedBeads(env: Env, repo: string): Promise<Bead[]> {
  const beads: Bead[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const page = await storeToolValue<BeadPage>(env, repo, "bead_list", cursor === undefined ? { repo } : { repo, cursor });
    beads.push(...page.beads);
    if (page.nextCursor === undefined) return beads;
    cursor = page.nextCursor;
  }
  throw new Error(`bead_list: ${repo} gave a cursor on each of ${MAX_PAGES} pages`);
}

/** A bead a repository's store has staged, as its row names it. */
export interface StagedBead extends Record<string, SqlStorageValue> {
  id:           string;
  title:        string;
  content_hash: string;
}

/**
 * The beads a repository's store has staged, by title, read from its table:
 * a bead waits there until TrustStore has its attestation, and no tool reads
 * it (`BeadStore.writeBead`, src/beads.ts).
 */
export function stagedBeads(env: Env, repo: string): Promise<StagedBead[]> {
  return runInDurableObject(beadStoreStub(env, repo), (_, state) =>
    state.storage.sql.exec<StagedBead>("SELECT id, title, content_hash FROM staged_beads ORDER BY title").toArray());
}

/** The bead `id` a repository's store holds, or `undefined` when it holds none. */
export async function storedBead(env: Env, repo: string, id: string): Promise<Bead | undefined> {
  return (await storedBeads(env, repo)).find((bead) => bead.id === id);
}
