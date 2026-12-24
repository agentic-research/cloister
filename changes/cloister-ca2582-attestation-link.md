### 2026-12 — An attestation links to its peer's last row in the step that writes it

- `TrustStore.applyAttestation` takes the write (`AttestationWrite`) and
  returns the row it wrote. The store reads the peer's last row and inserts
  the next one in one synchronous step (`appendAttestation`), the step a
  pending row's retry takes too. The `prevSelfRef` argument is gone, with
  `ApplyAttestationArgs`, `ApplyAttestationResult` and the store's
  `lastAttestationForPeer` method.
- The `bead_create` calls one peer has in flight together land in its chain
  one after another, each row linked to the one before.
- `peer_attestations` holds the chain's rule in two triggers: a row whose
  `seq` or `prev_self_ref` is not its peer's next is refused, and so is a
  change to a row. A store that starts on an earlier version's table adds
  both, and its rows stay as they are.
- A write that fails throws, writes nothing and leaves the trust store
  serving. `bead_create` enqueues the write through a new stub. A call whose
  enqueue fails too is refused (-32603), and the message names the bead whose
  row is written and the digest no attestation names.
- A test makes a trust store's write fail at its table (`refuseRows`,
  `test/helpers/refuse-rows.ts`), and the store's test hook is gone.

ADR-0012, amended 2026-12-24; threat model §8, §11 row H.7.
