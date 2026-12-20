### 2026-12 — The wire fixtures are one list, and both directions of the proof read it

- **The fixtures are one list in `wire/cross-check-fixtures.capnp`, and capnp
  reads it** ([ADR-0005](docs/adr/0005-internal-wire-leyline-net.md),
  `cloister-5183bc`). The generator kept its own list of the file's twelve
  const names, so a fixture added to the capnp file and not to the script was
  never generated. The roundtrip script kept nine values of its own, written
  a second time by hand, and nothing held them to the capnp file. The file
  now declares one `fixtures` list of named values, `gen/wire-fixtures.mjs`
  asks capnp for it (`capnp eval … -o json`), and no script lists a fixture.
  `test/wire/fixtures/canonical.ts` holds the same bytes as before.
- **Direction 2 is a test the gate runs.** `dev/test/wire-roundtrip.test.mjs`
  takes every fixture through our encoder, capnp's decoder and encoder, and
  our decoder. It fails when the value does not come back, when capnp refuses
  our bytes, and when a fixture's wire type has no codec listed. It replaces
  `dev/verify-wire-roundtrip.mjs` and `task wire:verify-roundtrip`, which
  `task verify` ran and `task lint` did not. Three fixtures the script did
  not hold are now taken through.
- **Direction 1 says what every fixture decodes to.**
  `test/wire/cross-check.test.ts` fails on a fixture it has no expectation
  for, and on an expectation whose fixture is gone.
