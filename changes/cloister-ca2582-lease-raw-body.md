### 2026-12 — The lease signs the body's bytes

- **A lease-gated route verifies the body's bytes as they arrived**
  (`src/routes/lease-middleware.ts`), as interlace-spec 0.1.0 §3.2 has it,
  and acts on those bytes: the MCP edge dispatches their text, the token
  endpoint reads its form from their text, and the OCI registry stores them,
  so a blob pushed under the lease gate verifies. The text is read as
  `request.text()` read it (`bodyText`, `src/wire/body-text.ts`), so a
  leading byte order mark is kept, as before. `canonicalRequestBytes`,
  `verifyAndUpsertLease` and `gateAndVerify` take the body as a
  `Uint8Array`.
- **The vault forwards the bytes the lease verified, and counts them**
  (`receivedBody`, `src/routes/vault-proxy-route.ts`). A receipt's
  `requestSizeBytes` is the body's length on every path, with or without a
  `Content-Length`; `VaultProxyRequest` carries it, and
  `requestSizeFromHeaders` is removed.
- **The harness shim signs the bytes the harness sent, and sends them on**
  (`src/harness-shim/index.ts`, `src/harness-shim/lease-signer.ts`).
- ADR-0007 records the decision in its second 2026-12-22 amendment, spec
  §3.2 says the body is appended as its bytes (erratum 5), and the threat
  model adds rows 6.2.9, L.17 and W.11. The test network's echo returns the
  bytes it received as well as their text (`vitest.config.ts`).
- **Tests:** a body that is not UTF-8 is verified over its bytes, and
  refused under a signature over a decoded copy, at the lease middleware
  and through the MCP edge, and one that starts with a byte order mark is
  refused under a signature over the body without it. `bodyText` reads each
  of a set of bodies as workerd's `text()` reads it, and through the MCP
  edge and the token endpoint a leading byte order mark is read as before:
  a body that is not JSON, a form whose first name is not `grant_type`. A
  signed blob is stored and a changed one refused. Through each of the
  vault's three paths a body that is not UTF-8, and one sent with no
  `Content-Length`, reach the upstream byte for byte and are counted. The
  token endpoint asks the gate about the bytes sent, a byte UTF-8 does not
  read included. The shim sends a body that is not UTF-8 unchanged, under a
  signature over it (`lint/test/harness-shim-body.test.mjs`).
