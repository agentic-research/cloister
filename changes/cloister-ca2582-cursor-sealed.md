### 2026-12 — A disclosure page's cursor needs no key from the operator

- A page that does not hold a peer's whole chain gives a cursor for the next
  one. The gateway signed it under `INTERLACE_DISCLOSURE_HMAC_KEY`, and answered
  404 to every request for a page until that was set, which no cluster here
  does. The trust store seals it now, under the key it makes for a tool's
  request state, so a gateway that declares the route, and can check a lease,
  serves its pages.
- **The setting is gone.** `cloister cluster generate` refuses an env row of its
  name, as it does any value the gateway does not read, so take the row out. On
  Cloudflare, one left over does nothing.
- A cursor an earlier version gave is refused: ask for the first page again. What
  a cursor holds is the gateway's own, and a peer returns it as it got it
  ([DISCLOSURE.md](interlace-spec/0.2.0-draft/DISCLOSURE.md#41-a-cursors-form-is-its-actors)).
