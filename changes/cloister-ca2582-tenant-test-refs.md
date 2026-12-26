### 2026-12 — The threat model's entries on tenants name the tests that hold them

- Each entry of `docs/security/threat-model.md` §13.7 names the tests that
  hold it, a file and the titles in it, and says **OPEN** where no test shows
  a part of it. So do its rows on the disclosure's cursors, on rosary's
  socket and on the encrypted volume.
- The gate runs two tenants' gateways behind the one the multi-tenant recipe
  renders, each with a store and an authority of its own
  (`gen/test/emit-workerd-code.test.mjs`). Each discloses the peers of its own
  store alone, and refuses the other's certificates. One is killed while four
  clients write to it: started again, it discloses every write it answered,
  each linked to the one before it, and the other answers throughout.
- A connection's `appProtocol` label changes nothing a gateway is given: its
  config, its declaration and its start are the same under each label a
  binding carries (`cli/test/cluster/gateway-config.test.mjs`).
- The tests of the tenant table count what a lookup reads: each row once,
  whichever row matches, and one lookup a request
  (`test/routes/tenant-dispatch.test.ts`).
