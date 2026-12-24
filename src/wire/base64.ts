// SPDX-License-Identifier: AGPL-3.0-or-later
//
// base64 — the gateway's one base64 codec (RFC 4648). The platform's `atob`
// and `btoa` read and write base64 as text of one byte per character; these
// take and give bytes, in the two alphabets the gateway's formats use: §4's
// (`+`, `/`, padded) and §5's url alphabet (`-`, `_`), which the formats here
// write without padding (§3.2).
//
// Two readers are as lenient as the readers they replaced, each of which
// `atob` sits under: `base64Decode` reads what `atob` reads, and
// `base64UrlDecode` reads either alphabet with or without padding. The third,
// `canonicalBase64UrlBytes`, reads only the one url text of its bytes, as the
// lease headers are read, so no other text of them is taken for it. The vault
// library keeps its own (`vault/src/`): it imports nothing of `src/`, which
// imports it.
//
// Its exit is the language's own codec, `Uint8Array.fromBase64` and
// `toBase64`, which the pinned workerd has. The harness shim imports this
// module and runs on Node, and Node 22, which `engines.node` admits, has
// neither method; nor does the TypeScript the gate checks with declare them.
// `fromBase64` reads one alphabet a call, so taking the exit decides which
// alphabet each format's reader takes.

/**
 * How many bytes `base64Encode` gives `String.fromCharCode` in one call. A
 * call's arguments lie on the stack, so the count is one an engine takes at
 * any depth, and a longer run writes no faster.
 */
const RUN = 4096;

/** RFC 4648 §4 base64 of `bytes`, padded. */
export function base64Encode(bytes: Uint8Array): string {
  // `btoa` reads text of one byte per character, which is made a run of
  // bytes at a time: a disclosure page writes megabytes of requests
  // (ADR-0007, amended 2026-12-24), and text made a character at a time
  // costs about twenty times as much to make.
  let binary = "";
  for (let at = 0; at < bytes.length; at += RUN) {
    const run: string = Reflect.apply(String.fromCharCode, null, bytes.subarray(at, at + RUN));
    binary += run;
  }
  return btoa(binary);
}

/** RFC 4648 §5 base64url of `bytes`, without padding (§3.2). */
export function base64UrlEncode(bytes: Uint8Array): string {
  return base64ToBase64Url(base64Encode(bytes));
}

/**
 * The base64url text of base64 `text`: each of §4's two characters written as
 * §5's, and the padding dropped. It reads no bytes, so text that is not base64
 * comes back as it was but for those three characters.
 */
export function base64ToBase64Url(text: string): string {
  return text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The bytes of base64 `text`, read as `atob` reads it: §4's alphabet, the
 * padding optional, and ASCII whitespace skipped (the forgiving base64 decode
 * of the HTML standard). Throws `atob`'s `DOMException` on any other text.
 */
export function base64Decode(text: string): Uint8Array {
  return bytesOf(atob(text));
}

/**
 * The bytes of base64url `text`, or of base64 text: either alphabet, the
 * padding optional. Each of §5's two characters is read as §4's, the text is
 * padded by its length to whole four-character groups, and `atob` reads it, so
 * it throws `atob`'s `DOMException` on text that is neither.
 */
export function base64UrlDecode(text: string): Uint8Array {
  return bytesOf(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)));
}

/**
 * The bytes base64url `text` writes when it is the one base64url text of them:
 * §5's alphabet, no padding (§3.2), and the bits past the last whole byte zero
 * (§3.5), so the text reads back as written. Null for any other text, which
 * `base64UrlDecode` reads as the same bytes as that one: §4's alphabet,
 * padding, whitespace and other trailing bits. interlace-spec 0.1.0 §3.1
 * writes each lease header so, and LLO's reference validator reads one so
 * (credential-isolation/v1, `decode_canonical_base64url`).
 */
export function canonicalBase64UrlBytes(text: string): Uint8Array | null {
  // No text of a length one more than a multiple of four writes whole bytes.
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const bytes = base64UrlDecode(text);
  return base64UrlEncode(bytes) === text ? bytes : null;
}

/** The bytes of `binary`, a string of one byte per character as `atob` gives it. */
function bytesOf(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
