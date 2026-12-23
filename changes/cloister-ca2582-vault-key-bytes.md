### 2026-12 — The vault's key is the bytes its source gives

- **The vault takes its key as the bytes its source gives**
  ([ADR-0014](docs/adr/0014-pluggable-kek-source.md), amended 2026-12-23).
  `KekSource.resolve` returns bytes: an `env://` text's UTF-8, and the key
  helper's answer as it was sent, which the vault no longer reads as text or
  trims. A key that is UTF-8 derives the key it did, and so does each
  tenant's key under a root that is UTF-8.
- **A key that does not unseal every credential the vault holds is
  refused.** Each time the vault derives its key, it unwraps each stored data
  key under it (`unseals`, `vault/src/crypto.ts`). A key that unseals fewer
  than all is logged with the counts (`derive_kek`, `key_does_not_unseal`),
  refused, and not kept.
- **The vault pins the source of a key it takes, and of no other.** It
  refuses a source other than the pinned one before it reads a key, and pins
  the source once it takes the key (`#holdKeySource`, `src/vault-store.ts`),
  so a source whose key it refuses or cannot read leaves no pin. The spec and
  `VAULT_KEK_TENANT_SCOPED` are each pinned on their own, so a cleared pin is
  pinned again when the vault next takes a key, and the other is kept.
- The refusal of a key source other than the pinned one names neither.
- Tests: the helper's answer as sent and an `env://` text's UTF-8
  (`vault/src/__tests__/kek-source.test.ts`); a key given as text against a
  credential sealed apart from this code, and `unseals`
  (`vault/src/__tests__/encryption.test.ts`); each tenant's key against known
  answers (`vault/src/__tests__/kek-scope.test.ts`); the vault's refusal of a
  key and of a spec other than the pinned one, and the sources it pins
  (`test/vault-store.test.ts`).
