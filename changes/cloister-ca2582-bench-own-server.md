### 2026-12 — Each run of the cold-start bench times the server it started (`cloister-ca2582`)

- `task bench:cold-start` stopped a run's server by stopping `pnpm`, whose end
  leaves wrangler and workerd running, so runs 2 to 5 timed the first run's
  server. A run starts wrangler with Node now, as `task dev` does, in a
  process group of its own, and stops the group before the next run starts.
- The bench starts nothing while something holds port 8787, and says what
  does.
