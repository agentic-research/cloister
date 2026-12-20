### 2026-12 — What an upstream base is, is one rule, and one function writes an upstream's URL

- **A vault proxy service's upstream base is held to one rule, where it is
  declared and where a credential is stored for it**
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended 2026-12-20, `cloister-7c9312`). The vault's library had a check of
  an upstream's URL that its tests ran and no code called, so the declaration
  admitted an `http://` base, and one that held a username and a password.
  `upstreamBaseRefusal` (`vault/src/inject.ts`) is the rule now: `https://`,
  no username or password, no query or fragment, and written as a URL parser
  writes it. `cloister cluster generate` refuses a declaration that breaks
  it, the gateway refuses one when it starts, and the vault refuses to store
  a credential for such an upstream. A refusal repeats neither a username
  nor a password, written with a scheme or without one.
- **The rule reads no address.** The check that went read a host's spelling,
  which says nothing of what a name resolves to. Where a request may go is
  the gateway's way out, workerd's `internet` service, which allows public
  addresses and is held whole by Inv 22.
  `lint/test/workerd-outbound-addresses.test.mjs` asks a Worker sent that way
  for 27 addresses that are not public, for five spellings of loopback that
  only the system's resolver reads, and for a name that resolves to a local
  address, and watches workerd dial none of them. This is workerd's rule: on
  Cloudflare a request is made on Cloudflare's network, which the tests here
  do not reach.
- **One function writes the URL of every request to an upstream**
  (`upstreamUrl`). The audit passthrough wrote its own and left the caller's
  query string out, so a request sent with `?beta=true` reached the upstream
  without it. The injection and the passthrough now write the same URL. Both
  refuse a path that does not begin with `/`, and one a URL parser reads as
  climbing out of the declared base's own path, however its `..` is spelled.
- **The published `cluster.toml` schema describes `upstreamBaseUrl`**, so an
  editor shows the rule where the value is written.
