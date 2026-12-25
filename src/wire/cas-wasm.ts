// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cas-wasm.ts — the calls into LLO's BLAKE3 through the in-tree cloister-cas
// wasm32 bridge (rs/crates/cas/), which re-exports leyline-cas-ffi's FFI, given
// an instance's exports.
//
// Two programs instantiate the bridge, each from where it finds the module:
// the gateway from the module workerd gives it (cas-hash.ts), and a dev run's
// launcher from the file the build writes (cli/lib/harness/dev-authority.mjs),
// which hashes the confinement document a run's certificate commits to. One
// copy of the calls serves both, so the digest a run's certificate commits and
// the digest the gateway computes are one function's.
//
//   - Linear memory is shared; each call allocs input + output buffers,
//     copies the input in, hashes, copies output back, frees. try/finally
//     guards the free path on throw.
//   - The FFI hashes one buffer, so content given in parts is joined there,
//     and the memory keeps the size of the largest content it has hashed.
//   - Symbols exported by the wasm: `memory`, `cloister_cas_alloc`,
//     `cloister_cas_free`, `leyline_hash_bytes` (the FFI surface from
//     leyline-cas-ffi, carried through by the bridge crate's `pub use`).

// ── wasm exports — must match rs/crates/cas/src/lib.rs + leyline-cas-ffi ─

export interface CasWasmExports {
  /** WebAssembly linear memory the wasm operates on. */
  memory: WebAssembly.Memory;

  /** Allocate `size` bytes in wasm linear memory; returns pointer (offset). */
  cloister_cas_alloc: (size: number) => number;

  /** Free a buffer previously returned by cloister_cas_alloc. Pair every alloc. */
  cloister_cas_free: (ptr: number, size: number) => void;

  /**
   * Compute BLAKE3-256 of `in_ptr..in_ptr+in_len`. Writes 32 bytes to
   * `out_buf`. Returns 32 on success, -1 on error (null ptr, out_len < 32).
   */
  leyline_hash_bytes: (
    in_ptr: number, in_len: number,
    out_buf: number, out_len: number,
  ) => number;
}

// ── The error and the digest's length ──────────────────────────────────

export class CasWasmError extends Error {
  override readonly name = "CasWasmError";
}

/** BLAKE3 digest length in bytes — substrate fixed at 256 bits per Σ §3.4. */
export const BLAKE3_DIGEST_LEN = 32;

// ── Buffer marshaling helpers ─────────────────────────────────────────

/**
 * Allocate `length` bytes in wasm memory. Returns the pointer (caller must
 * free via cloister_cas_free).
 */
function alloc(exports: CasWasmExports, length: number): number {
  // Empty-slice case: cloister_cas_alloc(0) returns a sentinel non-null
  // pointer from Vec::with_capacity(0), and the bridge crate guards
  // size > 0 on free, so a 0-length call is safe to pass through.
  const ptr = exports.cloister_cas_alloc(length);
  if (ptr === 0 && length > 0) {
    throw new CasWasmError(`cloister_cas_alloc returned null for ${length} bytes`);
  }
  return ptr;
}

/**
 * Copy `parts` into the `length` bytes at `ptr`, one after the other. The
 * view is of those bytes alone, so a part that would run past them is refused
 * (a RangeError) and not written.
 */
function copyIn(exports: CasWasmExports, ptr: number, length: number, parts: Iterable<Uint8Array>): void {
  const buffer = new Uint8Array(exports.memory.buffer, ptr, length);
  let filled = 0;
  for (const part of parts) {
    buffer.set(part, filled);
    filled += part.length;
  }
  if (filled !== length) {
    throw new CasWasmError(`content of ${length} bytes came as ${filled}`);
  }
}

/**
 * Read `length` bytes from wasm memory at `ptr` and return a copy.
 * The slice ensures the result outlives wasm memory grow/free.
 */
function copyOut(exports: CasWasmExports, ptr: number, length: number): Uint8Array {
  return new Uint8Array(exports.memory.buffer, ptr, length).slice();
}

/** BLAKE3-256 of `bytes`: `blake3OfParts` of the one part. */
export function blake3With(exports: CasWasmExports, bytes: Uint8Array): Uint8Array {
  return blake3OfParts(exports, bytes.length, [bytes]);
}

/**
 * Compute BLAKE3-256 of the `length` bytes `parts` hold, one after the other,
 * with the bridge whose exports are `exports`. Returns the 32-byte digest as
 * a Uint8Array. Throws on wasm-side failure (allocator OOM or unexpected FFI
 * error code), and on parts that hold another number of bytes.
 *
 * Substrate guarantee: the algorithm is BLAKE3 per Σ §3.4. The
 * implementation comes from LLO's `leyline-cas-ffi` crate, pinned by
 * SHA in `rs/crates/cas/Cargo.toml` — same hash function every consumer
 * of the substrate sees, byte-for-byte.
 */
export function blake3OfParts(exports: CasWasmExports, length: number, parts: Iterable<Uint8Array>): Uint8Array {
  // Always free; pair every alloc with exactly one free even on throw — an
  // instance can outlive the call, and its leaks with it.
  const inPtr = alloc(exports, length);
  try {
    copyIn(exports, inPtr, length, parts);
    const outPtr = alloc(exports, BLAKE3_DIGEST_LEN);
    try {
      const rc = exports.leyline_hash_bytes(
        inPtr, length,
        outPtr, BLAKE3_DIGEST_LEN,
      );
      if (rc !== BLAKE3_DIGEST_LEN) {
        throw new CasWasmError(`leyline_hash_bytes returned ${rc}, expected ${BLAKE3_DIGEST_LEN}`);
      }
      return copyOut(exports, outPtr, BLAKE3_DIGEST_LEN);
    } finally {
      exports.cloister_cas_free(outPtr, BLAKE3_DIGEST_LEN);
    }
  } finally {
    exports.cloister_cas_free(inPtr, length);
  }
}
