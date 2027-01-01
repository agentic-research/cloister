### 2027-01 — One more advisory is recorded for ley-line-open's key helper (`cloister-ca2582`)

- `task rs:audit` lists RUSTSEC-2026-0752 (zbus) as an exception, beside
  RUSTSEC-2026-0724, RUSTSEC-2026-0740 and RUSTSEC-2026-0741. It was published on
  2026-12-31. On Linux, ley-line-open's key helper reads the Secret Service
  through `keyring` 3, which takes no fixed release. The exception ends when
  ley-line-open moves off it (`ley-line-open-275db8`), and `cargo deny` refuses
  it once nothing needs it.
- What it names is a deadlock of a program that serves objects on the bus. The
  helper serves none ([threat model](docs/security/threat-model.md) §17, row
  17.14).
