### 2026-12 — The vault's rate-budget test holds its bucket empty however long it takes

- The test that a proxy call to an empty bucket is refused with a 429 emptied
  the bucket at the time it seeded it. The bucket refills 10 tokens a second
  and a proxy call costs 5, so when half a second passed between the seed and
  the call, as it can on a loaded machine, the call went through to the test's
  upstream, which answered 404, and the test failed. The test now stamps the
  empty bucket with a refill time no clock reaches, and the vault adds no
  tokens for time before the stamp, so the bucket is empty when the call
  comes.
