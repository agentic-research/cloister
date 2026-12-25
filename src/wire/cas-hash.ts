// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cas-hash.ts — TypeScript wrapper over the in-tree cloister-cas wasm32
// bridge (rs/crates/cas/) which re-exports leyline-cas-ffi's BLAKE3 FFI.
//
// Bead cloister-713b4e. Replaces the prior `@noble/hashes` BLAKE3
// implementation in src/storage/canonical.ts. The substrate guarantee
// (BLAKE3 lock, Σ §3.4) is now enforced by LLO's Rust source instead of
// pinned by a TS dependency that can semver-bump.
//
// Architecture:
//
//   - `cloister_cas.wasm` is bundled via wrangler's
//     `[[rules]] type = "CompiledWasm"` rule. Built by
//     `cloister dev wasm`; the artifact lives at
//     rs/target/wasm32-unknown-unknown/release/cloister_cas.wasm.
//   - The wasm module is instantiated synchronously via
//     `new WebAssembly.Instance(module)` (workerd supports this for
//     CompiledWasm imports). CAS hashing is on the attestation /
//     provenance path and must never yield mid-digest.
//   - The calls themselves are cas-wasm.ts's, which a dev run's launcher
//     makes too, with the module the build writes.

import wasmModule from "../../rs/target/wasm32-unknown-unknown/release/cloister_cas.wasm";
import { blake3OfParts, blake3With, type CasWasmExports } from "./cas-wasm.ts";
import { hexEncode } from "./hex.ts";

export { BLAKE3_DIGEST_LEN, CasWasmError } from "./cas-wasm.ts";

// ── Module instance — lazy, synchronous ──────────────────────────────
//
// workerd supports synchronous `new WebAssembly.Instance(module)` for
// CompiledWasm imports. CAS hashing is on the attestation / provenance
// path — it must be synchronous so callers never yield mid-digest.

let _instance: WebAssembly.Instance | null = null;

function casExports(): CasWasmExports {
  _instance ??= new WebAssembly.Instance(wasmModule);
  return _instance.exports as unknown as CasWasmExports;
}

/** Test-only — drop the cached instance so a re-instantiation happens. */
export function _resetInstance(): void {
  _instance = null;
}

// ── Public API ────────────────────────────────────────────────────────

/**
 * Compute BLAKE3-256 of `bytes`. Returns the 32-byte digest as a
 * Uint8Array. Throws on wasm-side failure (allocator OOM or unexpected
 * FFI error code).
 *
 * Substrate guarantee: the algorithm is BLAKE3 per Σ §3.4. The
 * implementation comes from LLO's `leyline-cas-ffi` crate, pinned by
 * SHA in `rs/crates/cas/Cargo.toml` — same hash function every consumer
 * of the substrate sees, byte-for-byte. The instance lives as long as the
 * isolate, so a leak would persist across requests: `blake3OfParts` pairs
 * every alloc with one free.
 */
export function blake3Hash(bytes: Uint8Array): Uint8Array {
  return blake3With(casExports(), bytes);
}

/** BLAKE3-256 of `bytes`, hex-encoded lowercase. */
export function blake3Hex(bytes: Uint8Array): string {
  return hexEncode(blake3Hash(bytes));
}

/** BLAKE3-256 of the `length` bytes `parts` hold, one after the other, hex-encoded lowercase. */
export function blake3HexOfParts(length: number, parts: Iterable<Uint8Array>): string {
  return hexEncode(blake3OfParts(casExports(), length, parts));
}
