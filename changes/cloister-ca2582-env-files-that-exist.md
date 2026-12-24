### 2026-12 — Each file `wrangler dev` is named exists

`task cluster:dev` and the cold-start bench start the gateway in a checkout
with no `.env.local`: they name `wrangler dev` an empty file there, and the
launcher's plan says the checkout has none. A launch refuses to name a file
that does not exist, since the Node that runs wrangler ends at one before
wrangler starts (ADR-0042, amended 2026-12-24).
