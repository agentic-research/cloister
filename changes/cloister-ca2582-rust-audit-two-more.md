### 2026-12 — Two more advisories are recorded for ley-line-open's key helper (cloister-ca2582)

- `task rs:audit` lists RUSTSEC-2026-0740 (zbus) and RUSTSEC-2026-0741 (zvariant)
  as exceptions, beside RUSTSEC-2026-0724. Both were published on 2026-12-29. On
  Linux, ley-line-open's key helper reads the Secret Service through `keyring` 3,
  which takes no fixed release of either. They end when ley-line-open moves off
  it (`ley-line-open-275db8`), and `cargo deny` refuses each once nothing needs
  it. The [threat model](docs/security/threat-model.md) says what a message on
  the session bus can do (§17, row 17.14).
