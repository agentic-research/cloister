### 2026-12 — The lease headers are read as LLO's reference validator reads them

- **`parseAuthHeaders` reads the four lease headers as the
  credential-isolation/v1 reference validator does** (LLO
  `validate_request_envelope`, interlace-spec 0.1.0 §3.1), in its order, and
  names a refusal by its kinds: `missing_required_header` (with the header),
  `malformed_nonce`, `malformed_ts`, `malformed_sig` and `malformed_cert`
  (bead `cloister-d9953a`). Each base64url value is read only as the one text
  of its bytes, with no padding, whitespace or stray bits; the nonce holds at
  least 16 bytes and the signature 64; the certificate is `Signet `, one space,
  and a non-empty base64url text. A request the parse refused before is
  refused still, with the validator's name for why.
- **`X-Signet-Ts` is read only as the decimal text of its value**, no sign,
  point, exponent or leading zero, and the signed bytes hold that text as sent
  (§3.2: "identical to the X-Signet-Ts header value"), where they held the
  number written again.
- **`canonicalBase64UrlBytes` and `canonicalDecimalValue`** (`src/wire/`) are
  the two readers: each gives the value of the one text that writes it, and
  null for any other.
- **The harness shim refuses a certificate text the gateway would refuse** when
  it starts, naming `HARNESS_SHIM_CERT_B64` and not the text, rather than
  having every call refused.
- **Tests:** each of LLO's malformed-envelope cases, each other text of a
  valid value, the order the checks run in, and a request whose timestamp is
  written other than as signed. The tests that send a certificate the parse
  reads but no master signed send a nonce and signature of the lengths it reads,
  so the certificate is what they refuse.
