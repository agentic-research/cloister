### 2026-12 — A pending record counts every try of its write

- On a disclosure page, a pending record's `attempts` counts the write that
  failed first and each retry since, so it is 1 or more, as interlace-spec
  0.1.0 writes it. The stored row still counts its retries.

interlace-spec 0.1.0, README erratum 7.
