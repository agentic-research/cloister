### 2026-12 — A tenant-scoped vault derives its key from the name it is reached by, or none

- Under `VAULT_KEK_TENANT_SCOPED` each vault's key is derived from the name
  it is reached by, its `bundleIdName`
  ([ADR-0030](docs/adr/0030-multi-workerd-tenant-isolation.md) §A3, amended
  2026-12-21). The vault reads the name from its id (`vaultKekSource`,
  `src/vault-store.ts`). workerd gives an instance woken through an id made by
  name (`idFromName`, `getByName`) that name, and one woken through
  `idFromString` or `newUniqueId` none. Such a vault now derives no key, and
  the call that needs one fails. `test/security/cross-tenant-vault.test.ts`
  runs the vault in workerd and holds both, where it asserted nothing.
- `lint:vault-id-source` matched the text `.newUniqueId(` in four files. It
  now reads the gateway's code with TypeScript's checker, and refuses a read
  of `newUniqueId` or `idFromString`, however it is written, from a value
  that may be the vault's namespace: a namespace of the vault's class or of a
  class not written, or a value of a type the vault's namespace is a value of
  or that extends it. It refuses a member of the namespace it has not
  classified, so a workers-types that adds a way to make an id fails until it
  is read. Seven mutants in `task mutate` hold its tests.
- The trust rails and `lint:binding-parity` read the gateway's code through
  one listing (`gatewayCode`, `lint/lib/gateway-program.mjs`).
