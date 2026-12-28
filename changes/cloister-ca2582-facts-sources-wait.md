### 2026-12 — The facts check waits out a busy server

- CI fetches the source of every vendored facts projection on each pull request
  ([`gen/facts-sources.mjs`](gen/facts-sources.mjs)). A server's error, a rate
  limit or a dropped connection was tried again twice, within six seconds, and
  GitHub's file server said it was overloaded for longer than that. The source
  is asked for again five times now, after 2, 4, 8, 16 and 32 seconds, and each
  failure is printed as it happens. A refusal that says the file is not there is
  still final.
