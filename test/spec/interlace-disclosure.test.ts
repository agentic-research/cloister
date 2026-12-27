/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import certVectors from "../../interlace-spec/0.1.0/test-vectors/cert-vectors.json";
import disclosure01 from "../../interlace-spec/0.1.0/test-vectors/disclosure.json";
import counterVectors from "../../interlace-spec/0.1.0/test-vectors/lease-counter.json";
import envelopeVectors from "../../interlace-spec/0.1.0/test-vectors/lease-envelope.json";
import vector from "../../interlace-spec/0.2.0-draft/test-vectors/disclosure.json";
import { blobStoreStub } from "../../src/blob-store.ts";
import { DisclosureRoute } from "../../src/routes/disclosure.ts";
import { RETRY_BACKOFF_MS } from "../../src/storage/pending-attestations.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { base64Decode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { MAX_CLOCK_SKEW_MS } from "../../src/wire/lease-envelope.ts";
import { sha256 } from "../../src/wire/receipts.ts";
import { ADMITTED_SKEW_MS, admittedTimestamps, checkAttestationRecord } from "../helpers/disclosure-check.ts";
import { GOLDEN_GATEWAY } from "../helpers/signed-request.ts";
import { holdPending, retryFailed, withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

// interlace-spec 0.2.0-draft DISCLOSURE.md §6: the vector of a page that a
// verifier who holds its cluster's master key checks. Three things are held
// here. The vector is built from 0.1.0's vectors, value for value. §5's
// steps, as a holder of a page runs them (test/helpers/disclosure-check.ts),
// read from its record what it says they read, pass each page and record it
// lists as accepted, refuse each it lists as refused at the step it names,
// and check none it lists as not checkable. And the gateway's route writes
// the vector's page from the rows it describes, and 0.1.0's pending record
// from a write that failed as that record says.

type Line = Readonly<Record<string, unknown>>;

/** One entry of the vector's lists: the keys its verifier holds, the key its page's header names, and a record. */
interface Case {
  readonly name: string;
  readonly description: string;
  readonly held_master_public_keys: readonly string[];
  readonly master_public_key: string;
  readonly record: Line;
  /** The request's timestamp, on a case that sits at step 5's bound. */
  readonly ts_ms?: number;
  /** The answer an `answer/v1` record's `content_hash` is the digest of. */
  readonly answer_body?: string;
}
interface Rejection extends Case { readonly failing_step: number }

const PAGE: readonly Line[] = vector.body_lines;
const ACCEPTED: readonly Case[] = vector.accepted;
const REJECTIONS: readonly Rejection[] = vector.rejections;
const NOT_CHECKABLE: readonly Case[] = vector.not_checkable;
const READS = vector.verification;

/** The vector's entry of that name in one of 0.1.0's lists. */
function named<T extends { readonly name: string }>(list: readonly T[], name: string): T {
  const found = list.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`0.1.0's vectors hold no entry named ${name}`);
  return found;
}

/** A page's line of that type. */
function lineOf(lines: readonly Line[], type: string): Line {
  const found = lines.find((line) => line["type"] === type);
  if (found === undefined) throw new Error(`the page holds no ${type} line`);
  return found;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error(`expected text, read ${JSON.stringify(value)}`);
  return value;
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const byValue = (a: number, b: number): number => a - b;
/** The timestamp a case states, for the cases that sit at step 5's bound. */
const timestampOf = (entry: Case): number[] => (entry.ts_ms === undefined ? [] : [entry.ts_ms]);
const sha256Hex = async (bytes: Uint8Array): Promise<string> => hexEncode(await sha256(bytes));

const HEADER = lineOf(PAGE, "header");
const COUNTER = lineOf(PAGE, "lease_counter");
const RECORD = lineOf(PAGE, "attestation");
/** The one key the page's own verifier holds: the vectors' master. */
const HELD: readonly string[] = [vector.inputs.master_public_key_b64];
/** RFC 8032 §7.1 TEST 1's public key, the vector's other master (`sources.another_master`). */
const ANOTHER_MASTER_HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

/** §5 run on one entry: its verifier's keys, a page whose header names its key, and its record. */
const checked = (entry: Case) =>
  checkAttestationRecord(entry.held_master_public_keys, { type: "header", master_public_key: entry.master_public_key }, entry.record);

// 0.1.0's entries the vector says it is built from (`sources`).
const SAMPLE = named(envelopeVectors.vectors, "sample_envelope");
const CERT_FULL = named(certVectors.vectors, "cert_full");
const CERT_OTHER = named(certVectors.vectors, "cert_wrong_master");
const GENESIS = named(counterVectors.vectors, "genesis");

describe("the disclosure vector is built from 0.1.0's vectors (DISCLOSURE.md §6)", () => {
  it("its certificate, master key, request and signature are theirs", () => {
    expect(base64Decode(vector.inputs.cert_der_b64)).toEqual(base64UrlDecode(text(CERT_FULL.input_cert_b64url_no_pad)));
    expect(vector.inputs.master_public_key_b64).toBe(certVectors.fixed_inputs.master_pubkey_b64_standard);
    expect(hexEncode(base64Decode(vector.inputs.request_b64))).toBe(SAMPLE.expected_canonical_bytes_hex);
    expect(base64Decode(vector.inputs.sig_b64)).toEqual(base64UrlDecode(text(SAMPLE.expected_signature_b64url_no_pad)));
    expect(vector.inputs.peer_fingerprint).toBe(CERT_FULL.expected_claims?.peer_fp);
  });

  it("its page is 0.1.0's first attestation with the request it now carries, under the header and the counter's genesis row", () => {
    const first = lineOf(
      disclosure01.success_response.body_lines.filter((line: Line) => line["seq"] === 1),
      "attestation",
    );
    expect(PAGE.map((line) => line["type"])).toEqual(["header", "lease_counter", "attestation"]);
    expect(HEADER).toEqual({
      type: "header",
      version: "v1",
      peer_fingerprint: vector.inputs.peer_fingerprint,
      master_public_key: vector.inputs.master_public_key_b64,
    });
    expect(COUNTER).toEqual({
      type: "lease_counter",
      seq: GENESIS.seq,
      last_chain_hash: GENESIS.expected_last_chain_hash,
      last_cert_fp: GENESIS.inputs.cert_fp,
      updated_at: vector.inputs.actor_clock_ms,
    });
    // 0.1.0 writes the certificate and the signature of its record as
    // placeholder text (README erratum 6); every other field is the record's.
    expect(RECORD).toEqual({
      ...first,
      cert_b64: vector.inputs.cert_der_b64,
      sig_b64: vector.inputs.sig_b64,
      request_hash: SAMPLE.expected_canonical_bytes_sha256_hex,
      request_b64: vector.inputs.request_b64,
    });
    expect(Object.keys(RECORD)).toEqual([...Object.keys(first), "request_hash", "request_b64"]);
    expect(vector.trailing_newline).toBe(disclosure01.success_response.trailing_newline);
  });

  it("the three vectors it joins share one request: the certificate binds the key, and the counter's genesis step is the request's", () => {
    expect(GENESIS.inputs.cert_fp).toBe(CERT_FULL.expected_cert_fp_sha256_hex);
    expect(GENESIS.inputs.nonce_b64).toBe(SAMPLE.inputs.nonce_b64url_no_pad);
    expect(GENESIS.inputs.ts_ms).toBe(SAMPLE.inputs.ts_ms);
    expect(CERT_FULL.expected_claims?.ephemeral_pubkey_b64url_no_pad).toBe(certVectors.fixed_inputs.ephemeral_pubkey_b64url_no_pad);
  });
});

describe("checking a page's attestation record with a key the verifier holds (DISCLOSURE.md §5)", () => {
  it("each step reads from the page what the vector says it reads", async () => {
    const check = await checkAttestationRecord(HELD, HEADER, RECORD);
    if (check.outcome !== "passed") throw new Error(`the page's record did not pass: ${JSON.stringify(check)}`);

    // Step 1: the header names the key the verifier holds.
    expect(HEADER["master_public_key"]).toBe(HELD[0]);
    // Step 2: the digest that names the request.
    expect(RECORD["request_hash"]).toBe(READS.request_sha256_hex);
    expect(await sha256Hex(base64Decode(text(RECORD["request_b64"])))).toBe(READS.request_sha256_hex);
    // Step 3: the certificate's claims.
    expect(base64UrlEncode(check.claims.ephemeralPubkey)).toBe(READS.ephemeral_pubkey_b64url_no_pad);
    expect(check.claims.notBefore).toBe(READS.cert_not_before);
    expect(check.claims.notAfter).toBe(READS.cert_not_after);
    expect(check.claims.peerFp).toBe(HEADER["peer_fingerprint"]);
    // Step 5: the request the bytes write.
    expect(check.request).toEqual({
      method: READS.request_fields.method,
      url:    READS.request_fields.url,
      tsMs:   READS.request_fields.ts_ms,
      nonce:  READS.request_fields.nonce_b64url_no_pad,
      body:   utf8(READS.request_fields.body),
    });
    expect({ skew_ms: ADMITTED_SKEW_MS, ...admittedTimestamps(check.claims) }).toEqual({
      skew_ms:  READS.timestamp_bound.skew_ms,
      earliest: READS.timestamp_bound.earliest_ts_ms,
      latest:   READS.timestamp_bound.latest_ts_ms,
    });
  });

  it("the page's counter row is the chain's first step for the record's request, under the record's certificate (§3)", async () => {
    const check = await checkAttestationRecord(HELD, HEADER, RECORD);
    if (check.outcome !== "passed") throw new Error(`the page's record did not pass: ${JSON.stringify(check)}`);
    const certFp = await sha256Hex(base64Decode(text(RECORD["cert_b64"])));

    expect(certFp).toBe(READS.cert_fp_sha256_hex);
    expect(COUNTER["last_cert_fp"]).toBe(certFp);
    // 0.1.0 §4.1: sha256_hex(prev || cert_fp || nonce || ts), from 64 zeros.
    expect(COUNTER["seq"]).toBe(1);
    expect(COUNTER["last_chain_hash"]).toBe(
      await sha256Hex(utf8(`${"0".repeat(64)}${certFp}${check.request.nonce}${check.request.tsMs}`)),
    );
  });

  it.each(ACCEPTED.map((entry) => [entry.name, entry] as const))("passes %s", async (_name, entry) => {
    const check = await checked(entry);
    if (check.outcome !== "passed") throw new Error(`refused: ${JSON.stringify(check)}`);
    // A case at step 5's bound states its timestamp; any other carries the page's request.
    expect(check.request.tsMs).toBe(entry.ts_ms ?? READS.request_fields.ts_ms);
  });

  it.each(REJECTIONS.map((entry) => [entry.name, entry.failing_step, entry] as const))(
    "refuses %s at step %i",
    async (_name, step, entry) => {
      const check = await checked(entry);
      expect({ outcome: check.outcome, step: check.outcome === "refused" ? check.step : null })
        .toEqual({ outcome: "refused", step });
    },
  );

  it.each(NOT_CHECKABLE.map((entry) => [entry.name, entry] as const))("does not check %s, and does not pass it", async (_name, entry) => {
    expect(await checked(entry)).toEqual({ outcome: "not_checkable" });
  });

  it("the rows of an attested call name the page's request and an answer to it (§2.1)", async () => {
    const asked = named(ACCEPTED, "request_row_of_an_attested_call").record;
    const answered = named(ACCEPTED, "answer_row_of_an_attested_call");
    expect([asked["content_type"], asked["content_hash"]]).toEqual(["request/v1", READS.request_sha256_hex]);
    expect([answered.record["content_type"], answered.record["content_hash"]])
      .toEqual(["answer/v1", await sha256Hex(utf8(text(answered.answer_body)))]);
    expect([asked["request_hash"], answered.record["request_hash"]]).toEqual([READS.request_sha256_hex, READS.request_sha256_hex]);
    expect(JSON.parse(text(answered.answer_body))).toMatchObject({ jsonrpc: "2.0", id: 1 });
  });

  it("the vector refuses at every step, and sits on each side of step 5's bound at both ends", () => {
    expect([...new Set(REJECTIONS.map((entry) => entry.failing_step))].sort(byValue)).toEqual([1, 2, 3, 4, 5, 6]);
    const { earliest_ts_ms: earliest, latest_ts_ms: latest } = READS.timestamp_bound;
    expect(ACCEPTED.flatMap(timestampOf).sort(byValue)).toEqual([earliest, latest]);
    expect(REJECTIONS.flatMap(timestampOf).sort(byValue)).toEqual([earliest - 1, latest + 1]);
  });

  it("each case differs from the page and its verifier only in what its description names", () => {
    // Each case is the page's record, its header's key and its verifier's
    // key with some of them changed, so a refusal is of the change and not
    // of a page that was never good.
    const page = text(HEADER["master_public_key"]);
    const key = (written: string): string => {
      if (written === page) return "the page's";
      if (written === "") return "none";
      return hexEncode(base64Decode(written)) === ANOTHER_MASTER_HEX ? "another" : `unknown ${written}`;
    };
    const changed = (entry: Case): string[] =>
      [...new Set([...Object.keys(RECORD), ...Object.keys(entry.record)])]
        .filter((field) => JSON.stringify(entry.record[field]) !== JSON.stringify(RECORD[field]))
        .sort();
    expect(Object.fromEntries([...REJECTIONS, ...ACCEPTED, ...NOT_CHECKABLE].map((entry) => [entry.name, {
      holds:  entry.held_master_public_keys.map(key),
      header: key(entry.master_public_key),
      fields: changed(entry),
    }]))).toEqual({
      another_master:                   { holds: ["the page's"], header: "another",    fields: [] },
      another_master_and_no_request:    { holds: ["the page's"], header: "another",    fields: ["request_b64", "request_hash"] },
      no_master:                        { holds: ["the page's"], header: "none",       fields: [] },
      master_held_by_another_verifier:  { holds: ["another"],    header: "the page's", fields: [] },
      request_changed:                  { holds: ["the page's"], header: "the page's", fields: ["request_b64"] },
      request_unnamed:                  { holds: ["the page's"], header: "the page's", fields: ["request_hash"] },
      certificate_of_another_master:    { holds: ["the page's"], header: "the page's", fields: ["cert_b64"] },
      request_changed_and_renamed:      { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash"] },
      signature_changed:                { holds: ["the page's"], header: "the page's", fields: ["sig_b64"] },
      not_a_request:                    { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash", "sig_b64"] },
      timestamp_before_the_earliest:    { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash", "sig_b64"] },
      timestamp_after_the_latest:       { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash", "sig_b64"] },
      request_row_of_another_content:   { holds: ["the page's"], header: "the page's", fields: ["content_type"] },
      timestamp_at_the_earliest:        { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash", "sig_b64"] },
      timestamp_at_the_latest:          { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash", "sig_b64"] },
      certificate_of_an_earlier_master: { holds: ["another", "the page's"], header: "another", fields: [] },
      request_row_of_an_attested_call:  { holds: ["the page's"], header: "the page's", fields: ["content_hash", "content_type"] },
      answer_row_of_an_attested_call:   { holds: ["the page's"], header: "the page's", fields: ["content_hash", "content_type"] },
      no_request:                       { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash"] },
      request_not_held:                 { holds: ["the page's"], header: "the page's", fields: ["request_b64"] },
      record_of_0_1_0:                  { holds: ["the page's"], header: "the page's", fields: ["request_b64", "request_hash"] },
    });
    // The other certificate is 0.1.0's, one another master signed.
    expect(base64Decode(text(named(REJECTIONS, "certificate_of_another_master").record["cert_b64"])))
      .toEqual(base64UrlDecode(text(CERT_OTHER.input_cert_b64url_no_pad)));
  });

  it("the bound step 5 reads is the one the gateway's lease check admits a timestamp by", () => {
    expect(MAX_CLOCK_SKEW_MS).toBe(READS.timestamp_bound.skew_ms);
  });

  it("a verifier with no key, or with one that is no key, is told so: it is no finding about a page", async () => {
    await expect(checkAttestationRecord([], HEADER, RECORD))
      .rejects.toThrow(new Error("a verifier holds at least one master public key"));
    await expect(checkAttestationRecord([...HELD, "AAAA"], HEADER, RECORD))
      .rejects.toThrow(new Error("a master public key the verifier holds is 32 bytes, written as base64"));
  });
});

describe("the gateway's page is the vector's (src/routes/disclosure.ts)", () => {
  /** A gateway that serves the page, whose trust store holds nothing yet. */
  const gateway = (): typeof env => withTrustStoreOfItsOwn(Object.assign({}, env, {
    INTERLACE_DISCLOSURE_HMAC_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  }) as typeof env);

  /** What `own` answers for the vector's peer. */
  const page = (own: typeof env): Promise<Response> =>
    new DisclosureRoute(GOLDEN_GATEWAY, () => vector.inputs.master_public_key_b64)
      .handle(new Request(`http://x/interlace/peers/${vector.inputs.peer_fingerprint}`), own);

  it("writes the vector's lines for a peer whose rows are the ones the vector describes", async () => {
    const own = gateway();
    const store = trustStoreStub(own);
    const inputs = vector.inputs;
    const request = base64Decode(inputs.request_b64);
    const cert = base64Decode(inputs.cert_der_b64);

    // What the gateway holds once it has admitted the request and made its
    // write: the request's bytes under their digest, the counter's step for
    // the request (0.1.0 §3.4 step 10), and the write's row.
    const requestHash = await blobStoreStub(own).put(request);
    expect(requestHash).toBe(READS.request_sha256_hex);
    await store.verifyLeaseAndAdvanceChain({
      peerFp:          inputs.peer_fingerprint,
      certFp:          await sha256Hex(cert),
      ephemeralPubkey: READS.ephemeral_pubkey_b64url_no_pad,
      nonce:           READS.request_fields.nonce_b64url_no_pad,
      signedTs:        READS.request_fields.ts_ms,
      nowMs:           inputs.actor_clock_ms,
    });
    await store.applyAttestation({
      peerFingerprint: inputs.peer_fingerprint,
      contentHash:     inputs.content_hash,
      contentType:     inputs.content_type,
      scope:           inputs.scope,
      cert,
      sig:             base64Decode(inputs.sig_b64),
      requestHash,
      prevPeerRef:     null,
      nowMs:           inputs.actor_clock_ms,
    });

    const res = await page(own);

    expect(res.status).toBe(disclosure01.success_response.status);
    expect({ "content-type": res.headers.get("content-type"), "cache-control": res.headers.get("cache-control") })
      .toEqual(disclosure01.success_response.headers);
    const body = await res.text();
    expect(body.endsWith("\n")).toBe(vector.trailing_newline);
    const lines = body.slice(0, -1).split("\n").map((line): Line => JSON.parse(line));
    expect(lines).toEqual(PAGE);
    expect(lines.map((line) => Object.keys(line))).toEqual(PAGE.map((line) => Object.keys(line)));
  });

  it("writes 0.1.0's pending record for a write whose first try and one retry failed when it says they did", async () => {
    const own = gateway();
    const store = trustStoreStub(own);
    const record = lineOf(disclosure01.success_response.body_lines, "pending");
    const contentHash = text(record["content_hash"]);
    const retriedAt = Number(record["last_attempt_at"]);
    await holdPending(store, {
      peerFingerprint: vector.inputs.peer_fingerprint,
      contentHash,
      contentType:     vector.inputs.content_type,
      scope:           text(record["scope"]),
      cert:            base64Decode(vector.inputs.cert_der_b64),
      sig:             base64Decode(vector.inputs.sig_b64),
      requestHash:     null,
      prevPeerRef:     null,
      nowMs:           Number(record["created_at"]),
    });
    await runInDurableObject(store, (_, state) => {
      retryFailed(state.storage.sql, vector.inputs.peer_fingerprint, contentHash, retriedAt);
    });

    const lines = (await (await page(own)).text()).trimEnd().split("\n").map((line): Line => JSON.parse(line));

    // When the next retry runs is the actor's own schedule, and the request
    // is 0.2.0's field (DISCLOSURE.md §2). Every other value is the record's.
    expect(lineOf(lines, "pending")).toEqual({
      ...record, next_retry_at: retriedAt + RETRY_BACKOFF_MS[1]!, request_hash: null,
    });
  });
});
