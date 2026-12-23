### 2026-12 — A caller that goes away stops the vault's request to the upstream

- **The vault's request to an upstream stops when its caller goes away**
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended again 2026-12-23). The gateway hands the vault's Durable Object a
  lifeline with each call, a stream it never writes, which workerd breaks
  when the gateway's request ends, and the vault aborts its request when the
  lifeline breaks (`lifelineSignal`, `src/vault-store.ts`). A call stopped
  before the upstream answers frees its caller's slot at once and is logged
  as `stopped`, a new `VaultOutcome`; one stopped while its answer is read
  stops the body. The answer returns as the upstream framed it.
- The vault's route keeps nothing under `waitUntil`, which would hold the
  lifeline until that work ended.
- Tests: what the pinned workerd does with a request whose caller goes away
  (`lint/test/workerd-caller-departure.test.mjs`); the vault's Durable Object
  with a lifeline the test breaks, and a call through the router
  (`test/vault-caller-departure.test.ts`); the driver's lifeline
  (`test/routes/vault-do-credential-store.test.ts`).
