### 2026-12 — A run writes its sandbox's policy in its own directory

- A confined `cloister run` wrote the policy its sandbox reads in the checkout,
  as `.harness-policy.json`, and a stop while the certificate the policy
  carries was issued left it there. The run looks for a stop before it writes,
  and writes the policy in the directory it gives the gateway's variables in,
  which no grant reaches and which it removes whole.
- The run removes that directory while the processes it started end, and again
  once they have ended, so nothing one of them wrote there meanwhile stays. It
  says so only when the directory is still there after the second.
- [ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-24.
