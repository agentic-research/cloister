### 2026-12 — Each row of the threat model's test contract names the tests that hold it, and a rail holds the names

- Each row of the test contract in `docs/security/threat-model.md` (§11, and
  the tables of §13 and §20–§22) cites what holds it by name: a test, or a
  group of them, by its file and its title, a rail, or a CI job. Where nothing
  in the gate holds a row, or not all of it, the row says **OPEN**, and names
  the work that closes it or the decision to leave it so.
- `task lint:test-contract` reads the document with a Markdown parser and holds
  each citation to the tree: the title is registered once, the test runs to its
  end, `task lint` runs the rail, and `ci-ok` fails when the CI job does. A test
  file named anywhere else in the document is one the gate runs. Renaming a test
  means changing the row that cites it. What counts as a citation is one
  module's to say (`lint/lib/evidence.mjs`), for this rail and `lint:guarantees`,
  and whether a test runs to its end is read with TypeScript's checker.
- No worker test returns before its last check: one that narrowed a type by
  returning early fails there instead.
- Rows that named a test there was none of have one: a bundle's token or proof
  signed by another key is refused, and so is a token whose header names another
  algorithm (`test/routes/bundle-dpop-auth.test.ts`); a tool call goes where the
  declaration says, whatever its arguments name
  (`test/manifest/mcp-proxy-dynamic.test.ts`); no cluster directory here ships a
  vault service that admits a caller
  (`test/manifest/vault-proxy-services.test.ts`); and a certificate whose own
  key is of another kind is refused (`test/wire/signet-verify.test.ts`).
- The refusal of an address that is not public is tried on every machine. What
  workerd dials is still watched where strace can watch it
  (`lint/test/workerd-outbound-addresses.test.mjs`).
