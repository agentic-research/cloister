// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The record the gateway keeps of a call of a tool its route attests
// (`AttestedTool`, manifest/cloister.capnp; ADR-0012, amended 2026-12-27):
// two rows in the calling peer's chain, written around the call.
//
//   1. Before the tool's backend is asked, what was asked: the request the
//      lease signed.
//   2. Before the client is answered, what was answered: the body it is sent,
//      with the id of the bead the tool's answer names.
//
// BlobStore holds each content before its row is written. The two digests are
// the ones the answer's receipt commits to (`request_hash` and `body_hash`,
// RECEIPTS.md §2.1), so what the peer holds of the call and what the gateway
// holds of it name the same bytes.
//
// The tool may be another server's, whose store shows what it writes as it
// writes it. The gateway cannot have it wait, as the bead store waits for a
// bead's attestation, so it records what it knows before the tool can have
// written anything. A gateway that ends before it has the answer leaves the
// first row alone, which says what is known: the peer asked, and the record
// holds no answer.

import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  asksForInput,
  boundedQuote,
  toolValue,
  type ToolResult,
} from "../backends.ts";
import { blobStoreStub } from "../blob-store.ts";
import type { AttestedTool } from "../manifest/types.ts";
import { logEvent } from "../obs/log.ts";
import type { AttestationWrite } from "../storage/peer-attestations.ts";
import { attest } from "../trust-store.ts";
import type { Env, JsonRpcResponse } from "../types.ts";
import { isRecord } from "../wire/json-object.ts";
import { atPointer } from "../wire/json-pointer.ts";
import { serializeOrigins, type OriginSet } from "../wire/origin.ts";
import type { VerifiedLease } from "./lease-middleware.ts";

/** What the content of each row is (interlace-spec 0.2.0-draft DISCLOSURE.md §2.1). */
const REQUEST_CONTENT = "request/v1";
const ANSWER_CONTENT  = "answer/v1";

/** An answer the edge writes, and the text it is sent as. */
export interface WrittenAnswer {
  out:  JsonRpcResponse;
  text: string;
}

/** `out`, with the one text of it that is sent, and that its record names. */
export function writtenAnswer(out: JsonRpcResponse): WrittenAnswer {
  return { out, text: JSON.stringify(out) };
}

/** A call the gateway attests. */
export interface AttestedCall {
  env:     Env;
  /** The lease that admitted the request. */
  lease:   VerifiedLease;
  /** The route's declaration of the tool. */
  tool:    AttestedTool;
  /** When the gateway took the request. */
  nowMs:   number;
  /** Where the answer's content comes from, as its receipt states it. */
  origins: OriginSet;
}

/**
 * Make `call` and record it, and return its answer, which `answer` makes: it
 * asks the tool's backend and writes what the client is sent.
 *
 * Rejects with a `JsonRpcInvocationError` (-32603) where the stores do not
 * take a row. Where that is the request's, `answer` has not run. Where it is
 * the answer's, the tool has: the message says so, and names the bead.
 */
export async function attestedCall(call: AttestedCall, answer: () => Promise<WrittenAnswer>): Promise<WrittenAnswer> {
  const { env, lease, tool } = call;
  const row = {
    peerFingerprint: lease.peerFp,
    scope:           lease.scope,
    cert:            lease.certDer,
    sig:             lease.sig,
    prevPeerRef:     null,
  } satisfies Partial<AttestationWrite>;

  const requestHash = await recorded(`the gateway could not record the call, and did not ask ${tool.tool}`, async () => {
    const digest = await blobStoreStub(env).put(lease.requestCanon);
    await attest(env, { ...row, requestHash: digest, contentHash: digest, contentType: REQUEST_CONTENT, nowMs: call.nowMs });
    return digest;
  });

  const answered = await answer();
  const beadId = namedBead(tool, answered.out);
  const named = beadId === null ? "" : `, which names bead ${boundedQuote(beadId)}`;
  await recorded(`${tool.tool} was asked, and the gateway could not record its answer${named}`, async () => {
    const digest = await blobStoreStub(env).put(new TextEncoder().encode(answered.text));
    await attest(env, {
      ...row, requestHash, contentHash: digest, contentType: ANSWER_CONTENT, nowMs: Date.now(),
      beadId, origins: serializeOrigins(call.origins),
    });
  });
  return answered;
}

/** Run `step`, whose failure refuses the call with `said` and what failed. */
async function recorded<T>(said: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${said}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The id of the bead `out` says `tool` wrote, read where the tool's
 * declaration has it (`beadId`), or null. A refusal, a tool's own failure and
 * a request for input name none. A result that holds no text there is logged,
 * since either the declaration or the tool is not what the other takes it to
 * be. The call is answered all the same: the tool has run.
 */
function namedBead(tool: AttestedTool, out: JsonRpcResponse): string | null {
  if (tool.beadId === "" || !isRecord(out.result)) return null;
  const result = out.result as ToolResult;
  if (asksForInput(result) || result.isError === true) return null;
  const id = atPointer(toolValue(result), tool.beadId);
  if (typeof id === "string" && id !== "" && id.isWellFormed()) return id;
  logEvent("warn", { target: "attested_call", op: "bead_id", outcome: "not_named", tool: tool.tool, pointer: tool.beadId });
  return null;
}
