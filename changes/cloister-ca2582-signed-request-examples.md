### 2026-12 — ley-line-open's examples of a signed request run here (`cloister-ca2582`)

- **What a lease signs is held to ley-line-open's own examples too.** Its
  `cloister/credential-isolation/v1` states the bytes a signed call of the vault
  is made of, for three requests, and the digest of a fourth whose claimed one
  is another's. cloister kept the files and ran none of them.
  `test/wire/lease-envelope.test.ts` now writes each request with the function
  the gateway checks a signature with, and compares the bytes.
- Its examples of malformed headers and of error bodies wait for its next
  release, whose text and examples agree
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
