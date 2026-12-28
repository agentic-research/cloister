### 2026-12 — A body is read once the gate admits its certificate

- The lease gate checks a request's certificate, which the request's head holds
  whole, before it reads the body. It reads the body itself, up to the route's
  bound, checks the signature over it, and hands the route those bytes. No
  route reads a body first
  ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended
  2026-12-28).
- A message is read once its sender's signature verifies. A caller the gate
  refuses is answered the same whatever its message holds, and one whose
  message the edge does not take is counted as no call.
- What a refused request still sends is read past, up to 256 MiB, and not held,
  so its sender reads the refusal. An answer written while its client is still
  sending can be lost: Node's and Go's clients met a reset connection in place
  of one, for some bodies of a mebibyte and more. A 413 for a declared length was
  written so.
- A `GET` or a `HEAD` that brings content is answered as one that brings none,
  which is what its lease signs. The registry had answered one that asks after an
  upload with 413.
