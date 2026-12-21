### 2026-12 — The Confidence rail reads the gateway's string literals

- `lint:origin-derivation` reads the gateway's code as the gate's tsc reads
  it (`gatewayCode`, `lint/lib/gateway-program.mjs`), and a Confidence is a
  string literal whose value, as the parser reads it, is one of the three. It
  matched each line of `src/` with a pattern after cutting the line at its
  first `//`, so a literal after a URL on its line went unread, a Confidence
  quoted in a comment was refused, and one written with an escape, or in
  `vault/src/`, went unread. A script of the gateway's code that its program
  does not hold is refused rather than left unread.
- Its marker, `lint-allow-confidence-literal:`, exempts a literal when it is a
  comment on the literal's line or the one above (`markersIn`,
  `lint/lib/markers.mjs`), where the marker's words anywhere in the line's
  text did, a string's included.
