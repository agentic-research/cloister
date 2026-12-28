/**
 * ToolCall wire codec — the request payload (encrypted within the wire frame).
 *
 * Schema source: `wire/cloister.capnp` struct ToolCall. ADR-0005 §"ToolCall".
 *
 * Three pointer fields, zero data words:
 *   - upstreamId    :Text  — companion's logical upstream id
 *   - toolName      :Text  — MCP tool name (e.g. "rsry_decompose")
 *   - argumentsJson :Data  — canonical JSON args, opaque to the wire
 *
 * Capnp `Text` is a NUL-terminated UTF-8 byte list — its on-wire count is
 * `utf8_byte_length + 1`. `Data` is plain List(UInt8) with no terminator.
 * The codec writes and reads both (`./codec.ts`).
 *
 * Encoded length is variable (depends on string lengths). Layout:
 *
 *     bytes  0.. 7  : segment table (count-1=0, segWords variable)
 *     bytes  8..15  : root struct pointer (0d/3p, target offset 0)
 *     bytes 16..23  : pointer 0 — list ptr to upstreamId (Text)
 *     bytes 24..31  : pointer 1 — list ptr to toolName (Text)
 *     bytes 32..39  : pointer 2 — list ptr to argumentsJson (Data)
 *     bytes 40..    : payloads, each padded to 8-byte boundary
 */

import { WORD, WireBuilder, WireReader } from "./codec.ts";

export interface ToolCall {
  /** Logical upstream id the companion routes by (e.g. "rosary"). */
  upstreamId:    string;
  /** MCP tool name (e.g. "rsry_decompose"). */
  toolName:      string;
  /** Canonical JSON-encoded args; opaque to the wire. */
  argumentsJson: Uint8Array;
}

// ── Encode ────────────────────────────────────────────────────────────────

export function encodeToolCall(tc: ToolCall): Uint8Array {
  const b = new WireBuilder();
  // Root pointer at byte 0; struct starts at byte 8 with 0 data + 3 ptrs.
  const rootPtr = b.reserveWords(1);   //  0
  const p0Off   = b.reserveWords(1);   //  8 — pointer section starts here
  const p1Off   = b.reserveWords(1);   // 16
  const p2Off   = b.reserveWords(1);   // 24

  // Struct pointer: target is the START of the struct's data section, which
  // for a 0-data-word struct is the same as the start of the pointer
  // section (p0Off). Offset from end-of-pointer (byte 8) to p0Off (byte 8) = 0.
  b.writeStructPointer(rootPtr, p0Off, /*data*/ 0, /*ptr*/ 3);

  // An empty Text is a payload of one byte, its NUL.
  b.writeText(p0Off, tc.upstreamId);
  b.writeText(p1Off, tc.toolName);

  // Data field: no NUL terminator. Empty Data is a NULL pointer, as capnp's
  // own encoder writes it, not a zero-length list: leyline-net/v1
  // `reference/tool-call-empty.bin` is the reference bytes, and a
  // zero-length list is a third encoding the spec does not pin. The pointer
  // word is already zero (reserveWords zero-fills).
  if (tc.argumentsJson.length > 0) b.writeData(p2Off, tc.argumentsJson);

  return b.finalize();
}

// ── Decode ────────────────────────────────────────────────────────────────

export function decodeToolCall(bytes: Uint8Array): ToolCall {
  const r = new WireReader(bytes);
  const segStart = r.readSegmentStart();
  const root = r.readStructPointer(segStart);

  // Pointer section follows the data section. dataWords may be > 0 if the
  // sender is a future version that added data fields — skip past them.
  const ptrSection = root.target + root.dataWords * WORD;

  // Capnp encodes default-valued pointer fields as null pointers (8 zero
  // bytes). For Text/Data fields, null = empty. Detect the null case
  // BEFORE strict-kind-checking the pointer.
  //
  // A pointer may also be ABSENT: a canonical writer drops trailing null
  // pointers, so a call with no arguments arrives with two pointer words,
  // not three (leyline-net/v1 `canonical/tool-call-empty.bin`, which the
  // spec requires decoders to accept). Absent reads as null.
  const isNull = (i: number) => i >= root.ptrWords || r.isNullPointer(ptrSection + i * WORD);
  const at = (i: number) => ptrSection + i * WORD;

  return {
    upstreamId:    isNull(0) ? "" : r.readText("ToolCall.upstreamId", at(0)),
    toolName:      isNull(1) ? "" : r.readText("ToolCall.toolName", at(1)),
    argumentsJson: isNull(2) ? new Uint8Array(0) : r.readData("ToolCall.argumentsJson", at(2)),
  };
}
