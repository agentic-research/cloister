### 2026-12 — The gateway serves a web page where its operator names the page's origin

- A browser writes whose page asked for a request in `Origin`. `/mcp` serves a
  page whose origin `ALLOWED_ORIGINS` names, answers its browser's preflight,
  and answers any other page 403, whether the lease gate is on or off. A lease
  gate that is off (dev mode with no authority) admits the programs that reach
  the gateway, and the pages the setting names.
- **`ALLOWED_ORIGINS` left empty names no page**, where it had named every one.
  Name the origin of a client that runs in a web page, as a browser writes it:
  `https://app.example`, or `http://localhost:*` for every port. `*` alone names
  every page. An entry with a path, or with a scheme's own port written out, is
  no origin: it names no page, and the log line of a page's refusal lists it. A
  client that is no web page sends no `Origin`, and nothing changes for it.
- The answer to a request without `Origin` no longer carries
  `Access-Control-Allow-Origin`.

  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md) and
  [ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended
  2026-12-26.)
