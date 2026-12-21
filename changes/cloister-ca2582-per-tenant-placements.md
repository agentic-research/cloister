### 2026-12 — A `perTenant` bundle runs only where each tenant is given an instance of its own

- Compose runs a bundle declared `perTenant = true` once per tenant, as a
  service per tenant. Every other placement ran it once: every tenant
  reached that one instance, and nothing said so. The parser now refuses a
  `perTenant` bundle placed `microvm`, `kubernetes`, `knative` or
  `cloudRun`, including the `microvm` placement `executionMode = "microvm"`
  gives a bundle with no placement row, and names the placement and its env.
- `cloister runtime plan` refuses a `perTenant` bundle: a launch plan starts
  one instance, whatever places the bundle.
- [ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §6 records an instance per tenant as a need every placement gives or
  refuses, and names what ends each refusal: a guest per tenant, and a
  workload per tenant.
- The schema's and the hand types' notes on `perTenant` said compose's part
  was still to come. They now say what each placement does.
