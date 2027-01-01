### 2026-12 — The gateway can ask for an https:// URL under workerd, and the service it asks through is read

- **The gateway's own requests had no TLS under workerd.** `config.capnp`
  declared the service `internet` by its addresses alone, and a `network`
  service that sets no `tlsOptions` has none: every `https://` URL the
  gateway asked for failed before anything was dialled, on the image and
  under `task serve:local`. That is the request the vault makes when it
  sends a credential to the upstream it was stored for
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
  The config now declares `internet` as workerd's schema writes the service
  it defines itself, `tlsOptions = (trustBrowserCas = true)` included.
  Cloudflare and `wrangler dev` were not affected.
- **`lint:bundle-isolation` Inv 22** holds every rendered config to that
  definition, compared whole, and every hypervisor-tier Worker's
  `globalOutbound` to `internet` or the no-network Worker
  ([ADR-0013](docs/adr/0013-slice-grant-enforcement.md), amended
  2026-12-20). Nothing read where a hypervisor-tier Worker's own requests
  went before.
- **Where workerd reads the certificates it trusts is watched.** It looks where
  systems keep them, or else reads the file `SSL_CERT_FILE` names and the
  directory `SSL_CERT_DIR` does, and nothing else
  (`lint/test/workerd-outbound-tls.test.mjs`). The image names its file by
  `SSL_CERT_FILE` (`apko.yaml`), and `task serve:local` now hands workerd
  those two variables from the shell, and still nothing else of it.
- **Still open:** no CI job builds the image, so that the certificate
  package puts a file where the image names one is checked by
  `melange test` alone; and a deployment whose upstream is signed by a
  private authority has no declared way to trust it.
