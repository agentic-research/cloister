### 2026-12 — Under workerd, the vault reads its key from the variable its key source names

- The vault reads its key from where `VAULT_KEK_SOURCE` says: for
  `env://NAME`, the variable `NAME`. Under workerd a Worker reads a variable
  only through a binding, and `cloister cluster generate` refused a row of the
  gateway's host for that variable, as a value no binding reads. The key
  helper's schemes reached nothing either, since only `task serve:local`
  gives `KEK_HELPER` an address. So under compose, and wherever the gateway's
  image runs, the vault had no key source it could read.
  [ADR-0014](docs/adr/0014-pluggable-kek-source.md)'s amendment of 2026-12-09
  said `env://` takes the value from the host's environment, which was so
  under `wrangler dev` alone.
- The render binds `NAME` on the gateway's Worker, taken from the host's
  environment, when the host declares `VAULT_KEK_SOURCE` as the literal
  `env://NAME` (read trimmed, as the vault reads it) and `NAME` as a secret,
  which each placement gives from its store. It refuses a name the vault
  refuses, a name the config binds as something else, a host that declares no
  row of that name, and a row of it written as a literal, which would put the
  key in `cluster.toml`. The refusal of a secret row nothing takes says how to
  name it as the key.
- `lint:binding-parity` holds the binding on the workerd path as the variable
  the host's key source names, and Inv 2 of `lint:bundle-isolation` requires
  the host to list it in `holdsCredential`. A test runs workerd on a config
  rendered for such a host, with the vault's own key-source code: the key the
  shell holds reaches the vault, and the render reads each of a list of key
  sources as the vault does.
- The vault's message for an unset key source no longer offers an `env://`
  carrier that is not built, and says where each deployment sets it. The
  template's and `wrangler.toml`'s comments no longer list `file://` or an
  age-encrypted `env://` as supported, and `GETTING-STARTED.md` shows the
  declaration for a host that runs the image.
- ADR-0014 and [ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §5 and §8 carry amendments of 2026-12-20. The helper's schemes still reach
  no helper under compose or the image.
