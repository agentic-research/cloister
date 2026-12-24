// Two actors a test's gateway publishes: the Ed25519 public keys of RFC 8032
// §7.1's TEST 1 and TEST 2, in the forms a page writes a key in, and the
// fingerprint of each, `sha256:` and the hex of its SHA-256. Each is written
// out, not computed, so a test holds the gateway to values its own code did
// not make. The gateway a test declares is the first one's.

/** The declared actor's master public key. */
export const ACTOR_KEY_HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
export const ACTOR_KEY = fromHex(ACTOR_KEY_HEX);
export const ACTOR_KEY_B64 = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
export const ACTOR_KEY_B64URL = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
export const ACTOR_FINGERPRINT = "sha256:21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9";

/** Another actor's. */
export const OTHER_KEY = fromHex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
export const OTHER_KEY_B64 = "PUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw=";
export const OTHER_KEY_B64URL = "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw";
export const OTHER_FINGERPRINT = "sha256:39f713d0a644253f04529421b9f51b9b08979d08295959c4f3990ee617f5139f";

/**
 * Settings that name no actor. Each row is what is wrong, the fingerprint the
 * declaration gives, the values the environment gives, and the message of the
 * `ActorConfigError` the gateway reads them with, which holds no text of
 * `unsaid`.
 */
export const MISCONFIGURED_ACTORS: ReadonlyArray<
  readonly [string, { readonly declared: string; readonly env: Readonly<Record<string, string>>; readonly message: string; readonly unsaid: readonly string[] }]
> = [
  ["a fingerprint of another form", {
    declared: "",
    env: { INTERLACE_ACTOR_FP: "sha256:21fe31df", INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64 },
    message: 'INTERLACE_ACTOR_FP is not a fingerprint, which is "sha256:" and 64 lowercase hex digits',
    unsaid: ["21fe31df", ACTOR_KEY_B64],
  }],
  ["a key that is not base64", {
    declared: ACTOR_FINGERPRINT,
    env: { INTERLACE_MASTER_PUBKEY: "not a key!" },
    message: "INTERLACE_MASTER_PUBKEY is not base64 (RFC 4648 §4 or §5)",
    unsaid: ["not a key!"],
  }],
  ["a key of another length", {
    declared: ACTOR_FINGERPRINT,
    env: { INTERLACE_MASTER_PUBKEY: "bm90LWEta2V5" },
    message: "INTERLACE_MASTER_PUBKEY is 9 bytes, and an Ed25519 public key is 32",
    unsaid: ["bm90LWEta2V5"],
  }],
  ["another actor's key", {
    declared: ACTOR_FINGERPRINT,
    env: { INTERLACE_MASTER_PUBKEY: OTHER_KEY_B64 },
    message: `INTERLACE_MASTER_PUBKEY is not the actor's key: its fingerprint is ${OTHER_FINGERPRINT}, and the actor's is ${ACTOR_FINGERPRINT}`,
    unsaid: [OTHER_KEY_B64],
  }],
];

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16));
}
