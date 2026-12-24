### 2026-12 — The trust store's alarm lands a pending attestation as the row its write would have made

- A write to `peer_attestations` that fails is enqueued whole: a
  `pending_attestations` row keeps its write's content type, bead, origins and
  peer reference beside its request, certificate and signature
  (`AttestationWrite`), and `bead_create` enqueues the object it wrote from.
- The trust store's alarm lands the rows that are due, a batch of 32 a run,
  and sweeps the nonce ledger as before. It then sets itself for an hour on or
  for the earliest retry, whichever is sooner. An enqueue brings it forward to
  its row's first retry, 30 s on, and so does a start that finds a retry
  sooner than the alarm.
- Each row lands in one transaction: the store appends it to the peer's head
  and deletes the pending row. A write that is in the chain already, found by
  its peer, content and signature, is not written again.
- A retry that fails logs `land_pending` / `attempt_failed` with the error,
  counts an attempt and waits out its backoff. The alarm's log line carries
  `pending_landed`, `pending_already_landed` and `pending_failed`.
- The trust store's methods `commitPendingAttestation`,
  `recordPendingFailedAttempt`, `drainPendingRetries` and
  `findAttestationByContent` are gone. A store that starts on an earlier
  version's table adds the four columns, and a row in it reads as a bead's.

ADR-0012, amended 2026-12-24; threat model §8, §11 rows H.2 and H.6.
