### 2026-12 — The gateway records each receipt key at its epoch

- A gateway that signs receipts with `RECEIPT_SIGNING_KEY` records the key's
  public half at `RECEIPT_EPOCH` before it signs, in TrustStore, and the
  discovery index (`/.well-known/interlace/index.json`, its `epochs` and
  `current_epoch`) and `GET /interlace/ca-bundle[/<epoch>]` serve it there,
  where a peer or an auditor finds a receipt's key by its epoch (RECEIPTS.md
  §2.2.1 steps 7-8, §2.2.2, §2.3).
- An epoch holds one key. A key at an epoch recorded with another, at an
  epoch whose key a compromise notice names, or at an epoch older than the
  newest recorded signs nothing, and the route logs why. A rotation is a new
  key at a higher epoch, set together: the new epoch is active from when it
  is recorded, and the one before it is retired then and stays listed.
- A gateway that delegates its signing, or signs through a run's signer,
  records nothing.
- ADR-0007 is amended, the threat model adds row L.29, and RECEIPTS.md's §9
  says so ([ADR-0007](docs/adr/0007-interlace-substrate.md)).
