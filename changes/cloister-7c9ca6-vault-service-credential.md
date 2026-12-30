### 2026-12 — A vault service names the secret that holds its key (cloister-7c9ca6)

Only `cloister run` could give the vault a key, through a seed that dev mode
alone read, so a deployed gateway could use none of its vault services. A
`[[gateway.vaultProxyServices]]` row names the binding that holds its key now,
`credentialBinding`, and the deployment gives that binding as a secret
([ADR-0058](docs/adr/0058-vault-credential-source.md), Accepted as amended
2026-12-29).

- **Under workerd** (the image, `task serve:local`, compose, Kubernetes), the
  bundle that runs the gateway declares an env row of that name with a
  `secret`, and lists it in `holdsCredential`. `cloister cluster generate`
  refuses the row written as a literal.
- **On Cloudflare**, `wrangler secret put` gives it.
- The vault reads the binding at each call and stores nothing of it, so a key
  is changed where the deployment keeps it.
- `cloister cluster generate`, `cloister cluster up` and `cloister init` name
  each service that admits callers and has no key.
- A run in custody gives its key under the same binding, and the dev seed
  (`DEV_VAULT_SEED`) is gone.

A `cluster.toml` of your own with a harness target that declares custody needs
`credentialBinding` on that target's service: `cloister run` refuses it
otherwise, and names the service. This repository's `anthropic` and `openai`
name `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`
([GETTING-STARTED §10](GETTING-STARTED.md#10-hardening-for-prod)).
