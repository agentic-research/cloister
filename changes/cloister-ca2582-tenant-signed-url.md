### 2026-12 — The threat model says which URL a tenant's lease check reads

- Since [ADR-0075](docs/adr/0075-one-graph.md) §18 the router addresses a
  tenant by the authority it dials it at, so a tenant observes neither the
  host nor, in path-prefix mode, the path the caller called, and two
  tenants on unix sockets observe the same URL for the same path. The
  [threat model](docs/security/threat-model.md) did not say so. §13.7.9
  now does, with what ties a signed request to one tenant: the tenant
  scope [ADR-0034](docs/adr/0034-multi-tenant-access-spec.md) plans, which
  is not built, and not the host. No tenant is a gateway in a cluster
  cloister renders today, so nothing checks a lease behind the router yet.
- The interlace 0.2.0
  [URL canonicalization draft](interlace-spec/0.2.0-draft/URL-CANONICALIZATION.md)
  names the router as one of the proxies it is written for, and asks, as
  an open question, what names the recipient once the host is unsigned.
- `recipes/multi-tenant-smoke`'s README said an SNI request reaches its
  tenant unchanged. It says what the tenant reads as its host.
