### 2026-12 — The vault's proxy alone writes the headers kept for it

- credential-isolation/v1 keeps two response headers for the proxy, `Server` and
  `Interlace-Receipt` (`proxy-envelope.md`, "Response"). An answer that comes
  through the vault carries either only as the gateway writes it: whatever an
  upstream wrote under those names is left out, with the vault's credential and
  in an audit passthrough. The gateway writes its `Server`, and no receipt there
  yet ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-23).
  Every other header returns as before
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
