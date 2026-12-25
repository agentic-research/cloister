// Content no two parts of which are alike, so bytes stored or sent in one
// another's place are seen, and content no other test pushes.

/** The most `crypto.getRandomValues` fills in one call. */
const AT_ONCE = 65_536;

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length; at += AT_ONCE) crypto.getRandomValues(bytes.subarray(at, at + AT_ONCE));
  return bytes;
}
