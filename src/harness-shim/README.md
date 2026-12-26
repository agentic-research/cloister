# harness-shim — run a stock agent harness against cloister's credential vault

A tiny host-side proxy that lets an **unmodified** agent harness (Claude Code,
Codex) reach cloister's `/vault/proxy/<name>` route. The harness points its
provider base URL at the shim; the shim attaches a valid Interlace lease to
each request and forwards to cloister, streaming the response back. An MCP
client that cannot sign reaches the gateway's `/mcp` through it the same way
([what it forwards](#what-it-forwards)), and there the shim relays a 2xx
answer once the receipt the gateway signs for it verifies
([what it checks](#what-it-checks)), keeping the receipt, when it is named a
file, before it relays the answer ([what it keeps](#what-it-keeps)). An OCI
client that cannot sign pushes to the gateway's registry through it too, where
its operator gives it that surface
([push an image through it](#push-an-image-through-it)).

The harness ends up holding a **localhost URL only** — not the LLM API key
(vaulted in cloister, injected inside the `CredentialVault` DO) and not the
lease signing key (held here in the shim). That is the credential isolation
[ADR-0040](../../docs/adr/0040-harness-in-cloister.md) asks for.

```
harness ──▶ shim (127.0.0.1) ──▶ cloister /vault/proxy/<name> ──▶ provider
            signs each request      verifies lease, injects       (SSE streamed
            with an Interlace        the vaulted key                back through)
            lease
```

## Why a shim exists

`/vault/proxy/<name>` is **lease-gated and safe-closed**: every request must
carry `Authorization: Signet <cert>` + `X-Signet-Sig` (Ed25519 over the
canonical request bytes) + `X-Signet-Ts` + `X-Signet-Nonce`, verified by
cloister's `verifyAndUpsertLease`. Stock harnesses set a base URL but never
mint a lease, so their bare requests bounce `401`. The shim is the adapter that
signs on the harness's behalf. (This is shape 1 of the three in ADR-0040's
"Implementation note"; the mTLS-edge and enterprise-gateway shapes are for
shared/hosted deployments.)

The per-request signature is **raw Ed25519 over canonical bytes** — see
`lease-signer.ts`. It is *not* `ley-line-sign`'s CMS envelope; `ley-line-sign`
is what cloister uses to verify the *cert chain*, a different operation.

## Run it

`cloister run` starts a shim for each run and gives it the run's certificates
([below](#where-its-certificates-come-from)). Started by hand, the shim reads
its settings from the environment (`settings.ts`):

| Env | Meaning |
|---|---|
| `CLOISTER_BASE_URL` | the gateway's origin, e.g. `https://cloister.example`: a scheme, a host and a port, with no path, query, fragment, username or password (the shim refuses one written otherwise, naming the setting and not its value). The host is one the gateway answers to: `localhost`, an address, or a name its `ALLOWED_HOSTS` holds |
| `HARNESS_SHIM_PORT` | local listen port, 1 to 65535 in decimal digits with no leading zero (`8799` when unset or empty; the shim refuses any other text at start) |
| `HARNESS_SHIM_SURFACES` | the surfaces of the gateway it forwards to: `mcp`, `vault` and `oci`, each at most once, with a comma and nothing else between two (`mcp,vault` when unset or empty, the two a harness uses; [what it forwards](#what-it-forwards)) |
| `HARNESS_SHIM_CERTIFICATE_COMMAND` | the absolute path of a program the shim runs, with no arguments, each time it needs a certificate |
| `HARNESS_SHIM_PRESERVE_AUTH` | set to any text to carry the harness's own `Authorization` on to the vault proxy, as an audit run does |
| `HARNESS_SHIM_RECEIPT_KEY` | the base64 of the 32-byte Ed25519 public key the gateway signs its receipts with, in either alphabet, padded or not; with none the shim answers `/mcp`, and a push to the registry, itself ([what it checks](#what-it-checks)) |
| `HARNESS_SHIM_RECEIPT_EPOCH` | the epoch the gateway signs at, in decimal digits with no leading zero (`1` when unset or empty, as the gateway reads `RECEIPT_EPOCH`) |
| `HARNESS_SHIM_RECEIPT_ACTOR_FP` | the fingerprint of the actor the gateway names, as the gateway publishes it: `sha256:` and 64 lowercase hex digits (the SHA-256 of the key when unset or empty, which the receipts of a gateway that names no actor name) |
| `HARNESS_SHIM_RECEIPT_LOG` | the absolute path of the file, in a directory that exists, the shim keeps each receipt it verifies in, which it makes readable and writable by its owner alone when there is none; with none it keeps no receipt ([what it keeps](#what-it-keeps)) |

The shim refuses at start an epoch, a fingerprint or a log set with no key, a
log it cannot keep receipts in, and a setting written any other way, naming
the setting and not its value.

The program prints one JSON object of three texts, each base64url without
padding: the certificate's DER, the 32-byte Ed25519 seed of the key it names,
and that key's 32-byte public key.

```json
{"certB64": "MIIB…", "privSeedB64": "…", "pubKeyB64": "…"}
```

It is asked as AWS's `credential_process` and kubectl's exec credential
plugins are: the shim holds a certificate while it is valid now and for the
60 seconds a signed request may take to reach the gateway, and runs the
program again when it is not, so a certificate the program prints is valid
for longer than that. The gateway publishes the longest lifetime it admits,
`[gateway.policy].maxCertLifetimeSeconds`. The shim refuses an identity that
is not those three texts, a certificate that is not X.509 or names another
key, and a seed that is not that key's, and it repeats nothing the program
printed.

```sh
export CLOISTER_BASE_URL="https://cloister.example"
export HARNESS_SHIM_CERTIFICATE_COMMAND=/usr/local/bin/print-lease-certificate
export HARNESS_SHIM_RECEIPT_KEY="<the base64 of the gateway's receipt public key>"
# Where the gateway names an actor
export HARNESS_SHIM_RECEIPT_ACTOR_FP="<the actor's fingerprint, sha256:...>"
node src/harness-shim/main.ts
```

Then point the harness at the shim (the path segment selects the cloister
`vaultProxyService`):

```sh
# Codex
export OPENAI_BASE_URL="http://127.0.0.1:8799/vault/proxy/openai"
# Claude Code
export ANTHROPIC_BASE_URL="http://127.0.0.1:8799/vault/proxy/anthropic"
```

The harness sets **no API key** — the key lives in the vault, keyed by the
service name, and is injected inside cloister.

## Push an image through it

The gateway's registry admits each request of a push by a lease that covers
`oci:write:<name>`, and a stock OCI client signs none. A shim given the
registry signs for it. It takes the settings above, with two of its own: the
surface, and a program that prints a certificate of that scope.

```sh
export HARNESS_SHIM_SURFACES=oci
export HARNESS_SHIM_CERTIFICATE_COMMAND=/usr/local/bin/print-push-certificate
node src/harness-shim/main.ts
```

Then name the shim's address as the registry's:

```sh
docker buildx imagetools create \
  --tag 127.0.0.1:8799/cloister/router:1.0 \
  ghcr.io/example/router:1.0
```

The shim holds each request whole while it signs it, so it needs memory for the
largest layer a client sends in one, up to the 256 MiB the registry takes. While
it runs, every program on the machine that reaches its port pushes with its
certificate, so start it for one repository and stop it after
([the pod guide](../../docs/deployment/cluster-in-a-pod.md#push-an-image) says
what the gateway needs, and what an error means).

## What it forwards

The shim takes a request that a program on its machine sends it by a loopback
name, and none that a web page asked for: it signs what it forwards, and a
browser sends what the pages it shows ask it to (ADR-0040, amended twice
2026-12-26). Every program on the machine that reaches its port is answered
alike, the harness or another.

It forwards a request to the surfaces of the gateway it is given, and to no
other (`HARNESS_SHIM_SURFACES`; ADR-0040, amended three times 2026-12-26):

| Surface | Its paths | Which requests it signs |
|---|---|---|
| `mcp` | the MCP edge, `/mcp` | each |
| `vault` | the vault proxy, every path beneath `/vault/proxy/` | each |
| `oci` | the registry, `/v2` and every path beneath it | the requests of a push: the `POST` that begins an upload, each request of that upload, and the `PUT` of a manifest (`OCI_PUSH_CLAIMS`, [`src/manifest/route-claims.ts`](../manifest/route-claims.ts)). The registry answers any other whoever asks, so the shim sends one on with no lease, and asks for no certificate for it |

They are the paths the gateway's own routes read
([`src/manifest/route-paths.ts`](../manifest/route-paths.ts)). `cloister run`
names its shim no surface, so a run's agent reaches the first two alone. The
shim reads a request's target onto the gateway's origin with the URL parser, so
a path's dot segments are resolved as the gateway resolves them, and answers any
other request itself, before it asks for a certificate:

| Request | Answer |
|---|---|
| one whose `Host` is not `127.0.0.1`, `localhost` or `[::1]`, at any port | `403 {"error":"shim_not_a_loopback_name","names":["127.0.0.1","localhost","[::1]"]}` |
| one a web page asked for, which a browser says by `Origin`, or by a `Sec-Fetch-Site` other than `none` | `403 {"error":"shim_sent_by_a_page"}` |
| a path on none of its surfaces | `404 {"error":"shim_not_a_surface","surfaces":["/mcp","/vault/proxy/"]}`, which names each it is given |
| a target that is not a path (absolute-form, `*`) | `400 {"error":"shim_not_a_path"}` |

It signs the URL it sends: the gateway's origin, then the path and the query
as the parser writes them, which is what Node's client writes on the request
line, so neither a fragment nor a `?` with no query after it is sent or
signed.

It relays each message as it is (ADR-0040, amended 2026-12-26): the harness's
request with each of its header lines, and the gateway's answer with its
status and each of its header lines, each message's content in the coding it
came in, with its length. Two kinds of line stay behind:

- What belongs to one connection
  ([`relayedFields`](../../vault/src/relayed-fields.ts), RFC 9110 §7.6.1):
  `Connection` and each field it names, `Keep-Alive`, `Proxy-Connection`,
  `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `Expect`, which the shim
  answers itself, `Proxy-Authenticate` and `Proxy-Authorization`. So do an
  interim (1xx) answer, the text beside an answer's status, and trailers.
- What the shim writes itself, which is never the harness's, on a request it
  signs or on one it does not: `Host`, `Content-Length`, the lease's
  `Authorization` and `X-Signet-*`, and `X-Harness-Authorization`, which carries
  the harness's own `Authorization` to the vault proxy in an audit run and is
  sent nowhere else.

A lease signs a `GET`'s content, and a `HEAD`'s, as empty (interlace-spec 0.1.0
§3.2), so the shim sends none on.

What becomes of an exchange that one end leaves, or that fails:

| What happens | On the vault proxy, and where the registry is read | On `/mcp`, and for a push |
|---|---|---|
| the harness leaves | the shim ends its request to the gateway, and the vault its request to the provider | once the harness's request is whole, the exchange is carried to its end: its receipt is the operator's record of what the gateway did |
| an answer breaks off | the harness's answer breaks off too, and the shim says so on stderr | `502 {"error":"shim_failure"}`, and no byte of the answer; the shim says why on stderr |
| the gateway cannot be reached | `502 {"error":"shim_failure"}`; the shim says why on stderr | the same |

It asks for a certificate once a request is whole, however long its content
takes to arrive, so a layer that a client reads from elsewhere as it sends it is
signed under a certificate that is valid then.

It asks the gateway with Node's own client, so Node's settings hold: the
certificates Node trusts, and a proxy from the environment where
`NODE_USE_ENV_PROXY=1` has Node read one. A run gives its shim no such
variable.

It follows no redirect. A 3xx the gateway answers with, an upstream's that the
vault relays among them, is the answer the shim relays, with its `Location` as
written, and the harness's client may follow it itself, as it would with no
shim. So the request, its lease and, in audit mode, the harness's own
`Authorization` go to the gateway alone (ADR-0040, amended 2026-12-23).

## What it checks

The gateway signs each 2xx answer it gives a request admitted by a lease: its
`Interlace-Receipt` commits to the request the lease signed and to the answer
as the gateway wrote it, its status, the headers
[RECEIPTS.md](../../interlace-spec/0.2.0-draft/RECEIPTS.md) §2.1 lists, and
its body. On `/mcp`, and for each request of a push, the shim holds each answer
to it as a peer of the gateway does (§2.2.1), with the verifier a peer runs
(`verifyReceiptPLive`,
[`src/wire/receipt-verify.ts`](../wire/receipt-verify.ts)), over the request
its lease signed and the answer as it arrived:

| Answer on `/mcp`, or to a push | What the harness receives |
|---|---|
| a 2xx whose receipt verifies | the answer as the gateway wrote it, its receipt with it, once the receipt is kept when the shim is named a log |
| a 2xx whose receipt verifies, from a shim that cannot keep it | `500 {"error":"shim_receipt_not_kept"}`, and no byte of the answer; the shim says why on stderr ([what it keeps](#what-it-keeps)) |
| a 2xx with no receipt, or one that fails | `502 {"error":"shim_receipt_refused","reason":"…"}`, and no byte of the answer; the shim says why on stderr |
| a 3xx, 4xx or 5xx | the answer as it is: none owes a receipt (§2.6) |
| any, from a shim given no key | `503 {"error":"shim_receipt_key_unset","setting":"HARNESS_SHIM_RECEIPT_KEY"}`, before a certificate is asked for |

It asks for the answer in the identity coding, whatever the harness asked
for, since a receipt commits to the answer as the gateway wrote it, and reads
it whole before it relays a byte. The vault proxy signs no receipt yet
(§2.6), so its answers stream back unchecked, from a shim with a key or none.
The registry signs none for a request no lease admitted, so what a client reads
there streams back too, and the client checks it by its digest.

`cloister run` gives its shim the key, epoch and fingerprint of the run's
authority, which signs the receipts of the run's gateway. Started by hand, the
shim is given the gateway's.

A gateway's receipts name its actor, whichever key signs them: the fingerprint
its declaration gives (`[gateway.actor].fingerprint`) or its
`INTERLACE_ACTOR_FP` does, which its discovery index publishes as
`actor.fingerprint`. Give the shim the same text. A shim that is given none
expects the key's SHA-256, which only the receipts of a gateway that names no
actor name, and it refuses any other receipt with `actor_fp mismatch`.

A gateway that signs with a key of its own, `RECEIPT_SIGNING_KEY` (the base64
of an Ed25519 seed and then its public key), signs at `RECEIPT_EPOCH`, which is
1 when unset, for the gateway and the shim alike. The public key is the last 32
of the 64 bytes the setting decodes to, which the shell takes without the
setting reaching a command line:

```sh
export HARNESS_SHIM_RECEIPT_KEY="$(printf %s "$RECEIPT_SIGNING_KEY" | base64 -d | tail -c 32 | base64)"
```

A gateway bound to notme's receipt signer (`NOTME_RECEIPTS`) signs through
notme instead, with notme's key and at notme's epoch. Its actor is notme, whose
fingerprint is that key's SHA-256, so the shim is given notme's key and epoch
and needs no fingerprint.

## What it keeps

A receipt is kept by the peer it is sent to (RECEIPTS.md §2.5): an auditor
checks it at any later time against the request it commits to and the answer
as it arrived (§2.2.2), which only the shim holds. A shim named a file by
`HARNESS_SHIM_RECEIPT_LOG` writes each receipt that verifies there, one record
a line (JSON Lines), and relays the answer once the record's line is written
whole and its data is on the disk (`receipt-log.ts`). So each 2xx answer the
harness receives on `/mcp`, or to a push, has its record in the file, and a last
line written in part, as a shim stopped while it wrote leaves, is a record whose
answer was not relayed. A whole record's answer may not have reached the
harness, which may have gone away once the record was written.

Each record is a JSON object of the format `cloister/kept-receipt/v1`, which
`kept-receipt.ts` writes and reads:

| Field | What it holds |
|---|---|
| `version` | `"cloister/kept-receipt/v1"` |
| `receipt` | the `Interlace-Receipt` header's value, as the answer carried it |
| `request` | the base64 of the canonical bytes the request's lease signed: its method, URL, time, nonce and body (interlace-spec §3.2), so a push's record holds what it pushed |
| `status` | the answer's status |
| `headers` | each header of the answer the receipt commits to (RECEIPTS.md §2.1), as it arrived |
| `body` | the base64 of the answer's body, as it arrived |
| `key` | the base64 of the public key the shim checked the receipt against |
| `arrivedMs` | the shim's clock as the answer arrived, in Unix milliseconds |

`cloister receipts verify` checks each record again, at any later time, as an
auditor does (RECEIPTS.md §2.2.2):

```sh
cloister receipts verify receipts.jsonl --key "$HARNESS_SHIM_RECEIPT_KEY"
```

You say whose receipts these should be, since whoever writes a log writes the
key in it too: by the key the gateway signs with, and `--epoch` and `--actor`
where the shim is given them, or, with `--index`, by a saved copy of the
gateway's discovery index, which holds the key of each epoch it has signed at.
It prints each line that does not verify and why, and ends with 3 when one does
not ([its reference](../../docs/reference/cli.md#cloister-receipts-verify)). It
cannot tell whether a line was taken out. A record is read whole, and a push's
holds what it pushed: checking the record of a 255 MiB push took 3.5 GiB of
memory where it was measured (ADR-0040, amended 2026-12-26).

A record the shim cannot write is its own failure: it answers the request
`500 {"error":"shim_receipt_not_kept"}`, with no byte of the answer, says why
on stderr, naming the system's code for the failure and not the file's path,
and refuses every later record the same way, so no record follows a line
written in part. A file that ends in part of a line when the shim starts is
given the line's end first.

`cloister run` names its shim a file of the run's own,
`~/.local/state/cloister/harness-receipts/<run id>.jsonl`
(`$CLOISTER_STATE_DIR/harness-receipts/` when that is set), which outlives the
run and no grant of a confined run reaches. When the run ends it says where
the receipts are kept and prints the command that checks them, or removes the
file when the shim has ended and kept none. A run's receipts are signed by the
run's own authority, which ends with the run, so the command it prints is where
the authority's public key stands outside the log.

## Where its certificates come from

A shim has one source (`certificate-source.ts`), and signs the same way
whichever it is:

- **The run that started it.** `cloister run` makes an authority for each run
  (`cli/lib/harness/dev-authority.mjs`, ADR-0042), held in memory, and starts
  the shim with a Node IPC channel. The shim asks over it when a request needs
  a certificate, and the run answers each request with one its authority
  issues, valid from that second for the gateway's declared maximum, or with
  the reason it issued none (`certificate-protocol.ts`). The shim ends when
  the channel closes, which Node does when the run ends, however it ends.
- **A program.** A shim no run started runs `HARNESS_SHIM_CERTIFICATE_COMMAND`
  ([above](#run-it)).

A shim a run started that also names a program is refused, and so is one
with neither.

## Custody vs. audit (be precise)

Per ADR-0040 "Scope of the credential claim":

- **API-key providers:** the key is vaulted; the harness never holds it. Custody
  claim holds.
- **OAuth Max/Pro subscriptions:** the OAuth token is minted into the client's
  keychain by design — cloister can't hold what the client mints. That shape
  gets **audit** (receipts), not **custody**.

The shim doesn't change that boundary; it only carries the lease.

## What's proven

- `lease-signer.ts` — pure Web Crypto signer, unit-tested
  (`test/harness-shim/lease-signer.test.ts`): the signature verifies over
  the canonical bytes and binds the body.
- **The signer against the real gate** —
  `test/routes/vault-proxy-lease-gate.test.ts` drives the *un-stubbed*
  `verifyAndUpsertLease` through `VaultProxyRoute`: a shim-signed request passes
  (200, vaulted key injected upstream), a tampered signature is rejected (401),
  a bare stock-harness request is rejected (401).
- **What it relays** — `lint/test/harness-shim-relay.test.mjs` puts the shim
  between Node's own client and server, which report header lines as they came,
  and watches each line of a message go on but its connection's and the ones the
  shim writes, content go on in its coding and with its length, and an answer's
  head and each part of its content as it arrives; a harness that leaves end
  the vault's request, and on `/mcp` leave its receipt kept; an answer that
  breaks off do so for the harness, the next request answered; and a gateway
  asked over TLS, on a connection the shim keeps for less time than workerd
  does.
- **Whose requests it takes** — `lint/test/harness-shim-callers.test.mjs` asks
  the shim by other names, and sends it each kind of request a web page can
  make, with the lines Chromium 158 was seen to write, and watches it answer
  each itself, asking for no certificate and sending nothing; a program's
  request by each loopback name, and one for an address a person typed, reach
  the gateway.
- **What it forwards** — `lint/test/harness-shim-surfaces.test.mjs` sends the
  shim other routes the gateway serves, and targets that are not paths, and
  watches it answer each itself, asking for no certificate and sending
  nothing; a request on a surface reaches the gateway at the URL it was
  signed over; a redirect the gateway answers with reaches the client as
  the gateway wrote it, while the place it names receives nothing; and a shim
  forward to the surfaces its setting names alone.
- **What it does for a push** — `lint/test/harness-shim-registry.test.mjs` puts
  the shim before a stand-in for the registry, and watches it sign each request
  of a push, relay the answer once its receipt verifies, and send any other
  request on with no lease and none of the client's credential;
  `gen/test/emit-workerd-code.test.mjs` pushes an image through it into the
  gateway's built code, to the one repository its certificate names, and pulls
  it with no lease.
- **What it checks** — `lint/test/harness-shim-receipts.test.mjs` puts the
  shim before a stand-in that signs with the gateway's receipt emitter, and
  watches it relay a 2xx whose receipt verifies, refuse one with none, one
  another key signed, one of another epoch or fingerprint, one whose body,
  header or status changed after it was signed, one compressed after it was
  signed and another request's receipt, relay a 4xx or 5xx as it is, ask for
  the identity coding, and read its settings as the gateway reads its own;
  `cli/test/harness/receipt-wire.test.mjs` puts it before `wrangler dev`.
- **What it keeps** — `lint/test/harness-shim-receipt-log.test.mjs` names the
  shim a log and watches it keep each verified answer's receipt with what an
  auditor checks it against, which V-archival verification accepts, before it
  relays the answer; keep nothing of an answer that owes no receipt, one whose
  receipt is refused, or the vault proxy's; answer 500 with no byte relayed
  when a record cannot be written, and refuse each later one; write records
  whole and in order; end a part line it finds; and refuse a log it cannot
  keep receipts in. `lint/test/harness-shim-kept-receipt.test.mjs` holds the
  format: a line is read back as what it was written from, and any other text
  is no record. `cli/test/harness/receipt-wire.test.mjs` has `cloister receipts
  verify` check the record of an answer from `wrangler dev`.
- **Its certificates** — `lint/test/harness-shim-cert-source.test.mjs` holds
  the identity checks, the renewal, the run's channel and the program, with
  certificates a run's authority issued, and that a certificate is asked for once
  the request is whole; `lint/test/harness-shim-lifeline.test.mjs`
  starts the shim as a run does, and watches it ask over its channel, sign with
  what it is given, ask the gateway through a proxy its Node is told of, and end
  when the channel closes.

## Type-checking

The shim is a Node program, outside the workers tsconfig. It type-checks under
its own `tsconfig.json` (`lib: DOM` + `node-shims.d.ts`) via `task lint:shim`,
which `task lint` runs.
