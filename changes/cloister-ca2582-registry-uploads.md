### 2026-12 — An upload to the registry says how much of it has arrived

- A push to the OCI registry can go on after its connection breaks. A `GET` or
  a `HEAD` of an upload answers 204, and its `Range` says how much has arrived
  ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md), amended
  2026-12-25).
- A `PATCH` or a `PUT` that says which bytes of the upload its body is
  (`Content-Range: <first>-<last>`) is held to it. One that does not begin
  where the upload ends is refused with 416 and told where that is. The
  registry had appended the body whatever the header said, so a chunk sent
  twice failed the push at its end. A range that is not as long as the body is
  refused with 400 and `SIZE_INVALID`. A request that says nothing of where its
  body goes is taken as before.
- `DELETE` of an upload ends it, with 204. It was 405.
- Each needs a lease that covers `oci:write:<name>`, as the rest of a push
  does.
