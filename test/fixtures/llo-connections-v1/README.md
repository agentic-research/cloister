# `test/fixtures/llo-connections-v1/`

Vendored, byte-for-byte, from ley-line-open v0.30.0 (`de638aea`),
`rs/ll-core/schema-spec/connections/v1/`. **Do not edit these files.**

| File | Pinned by |
|---|---|
| `test-vectors/connections-canonical.json` | `VECTORS.sha256`, `CONNECTIONS_DIGESTS.blake3` |
| `test-vectors/connections-multi.json` | `VECTORS.sha256`, `CONNECTIONS_DIGESTS.blake3` |
| `test-vectors/connections-cases.json` | `VECTORS.sha256`: accepted inputs with their canonical bytes and `connectionsDigest`, and one reject per refusal |
| `VECTORS.sha256` | it is the manifest: SHA-256 of each vector file |
| `CONNECTIONS_DIGESTS.blake3` | LLO's BLAKE3-256 `connectionsDigest` for the two canonical files |

Cloister CI has no ley-line-open checkout, so the vectors are copied here
under their upstream digests, as `test/fixtures/llo-execution-v1/` is. The
host runtime's `connections_vectors` test builds each accepted case through
cloister's own plan-to-document path and requires LLO's pinned bytes and
digest (cloister-55424e).
