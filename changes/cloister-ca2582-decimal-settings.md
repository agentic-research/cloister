### 2026-12 — The dev CA epoch, the CA bundle's epoch path and the shim's port are read as decimal text

- **`DEV_CA_EPOCH` is read as written** (`src/storage/ca-bundle-source.ts`),
  as `RECEIPT_EPOCH` is: the decimal text of a whole number, read by
  `canonicalDecimalValue`, with no sign, point, exponent, space or leading
  zero, and no value past `Number.MAX_SAFE_INTEGER`. A value that is set and is
  not one throws `CaUnavailableError`, which names the setting and never its
  value, so the lease gate refuses each request with `-32005` and records why
  (ADR-0085). It had been read with `Number.parseInt`, so `"7abc"` made a dev
  bundle of epoch 7, `"-1"` one of epoch -1, and a text with no digits one of
  epoch 1. Unset and empty still mean epoch 1.
- **`GET /interlace/ca-bundle/<epoch>` finds an epoch by the one text `String`
  writes of it** (`src/routes/ca-bundle.ts`), read by `canonicalDecimalValue`
  in place of the route's own check, and answers 404 to any other.
- **The harness shim reads `HARNESS_SHIM_PORT` as a TCP port from 1 to 65535
  written in decimal digits with no leading zero** (`tcpPortValue`,
  `src/wire/decimal.ts`), and listens on 8799 when it is unset or empty. Any
  other text stops the shim at start, by the setting's name. It had been read
  with `Number.parseInt`, so `"8799abc"` listened on 8799 and `"1e3"` on port
  1, and a text with no digits stopped it with an error that named no setting.
- **A run reads the shim's port once, by the same function, whether it is
  confined or not** (`cli/lib/harness/launch.mjs`), and so does its dry run.
  The port had been checked only when a confined run wrote its manifest, so an
  unconfined run handed the shim, and wrote into the harness's base URL, any
  text `harness:dev` was given. A plan holds the port as a number, and a run
  gives the shim the text `String` writes of it.
- **Tests:** the ports `tcpPortValue` reads and the texts it refuses; the dev
  bundle's epoch for each value, and each malformed one refused by name with
  the value in no message; the CA bundle route's 404 for every other text of a
  stored epoch; the shim's port as it starts and listens; and a run's and a dry
  run's refusal of a port, confined or not, in the same words.
