### 2026-12 — A log writes a caught error one way

- `logEvent` (`src/obs/log.ts`) takes a caught value whole, as `err`, and
  writes it as `{type, message, cause}` (`describeError`): an Error's `name`
  and `message`, read as `Error.prototype.toString` reads them, and its cause,
  written the same way; any other value as its kind and its text. It writes
  nothing else of an Error, no stack and none of its own properties, and it
  never throws. pino's `err` serializer is the prior art.
- JSON writes an Error as its enumerable properties, which for most is `{}`.
  `logEvent` writes an Error in any other field, at any depth, as it writes
  `err`.
- Its callers wrote a caught value three ways: `err: String(e)`, `err_name`
  and `err_message`, or `detail` with the message alone. Each passes it as
  `err`. The CA bundle's fetch failure is logged with what the fetch threw as
  `err`, and the `CaUnavailableError` keeps it as its cause.
- The vault's dev seed ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md))
  logs through `logEvent`: `seeded`, `failed` with the refusal as `err`, and
  `not_json` by its outcome alone, since `JSON.parse`'s message quotes the
  text where it stopped and the seed holds a credential. Workerd tests hold
  the three.
