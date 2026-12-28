### 2026-12 — The draft rule for a signed URL holds behind a proxy that strips a prefix

- [interlace-spec 0.2.0-draft's URL canonicalization](interlace-spec/0.2.0-draft/URL-CANONICALIZATION.md)
  has a lease sign the path and the query beneath a published prefix, so that
  a request verifies through a proxy that rewrites the rest. Both sides took
  off the published prefix. Behind a proxy that strips it, the recipient's
  requests no longer carry it, so the rule had the recipient refuse each of
  them. Now each side takes off the prefix its own requests carry (§4.1).
- A path is put in its normal form before the prefix comes off, by steps in
  the one order that gives RFC 3986's answer and a browser's URL parser's
  (§4.2), and the recipient acts on what it verified (§4.3).
- The draft's vectors run with the worker tests, from both sides, with a new
  table of what one side derives. The unused sketch of the rule is out of the
  gateway's lease check: cloister signs and verifies 0.1.0's bytes, over the
  full URL, as before.
