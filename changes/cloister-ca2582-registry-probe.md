### 2026-12 — The registry probe asks once more after a failed request, and says what failed

- `cluster resolve` asks a registry for each image's digest, and a request
  that failed on the way, as a reset connection does, made the image
  `unreachable` with `fetch failed` for its reason. The probe now asks once
  more when a request fails before any response arrives, as HTTP lets a client
  repeat a `HEAD` or a `GET`, and does not repeat the repeat (RFC 9110
  §9.2.2). A response is the registry's answer, whatever its status. When both
  requests fail, the refusal names what failed each time, with the error's
  cause (`connect ECONNREFUSED …`).
- Only a registry that gave no answer is reported as `unreachable`. A fault in
  the probe's own reading is thrown. A token request that failed on the way
  was reported as a refused token exchange (`unauthorized`); it is
  `unreachable` now, as is a 5xx from the token service, and a token answer
  that is not JSON, or holds no token, says which. A challenge whose realm is
  not an http(s) URL, or names a username or password, and a token not written
  as RFC 6750 writes a bearer token, are `unauthorized` before any request
  carries them.
- Each refusal says what its state means and what to do: publish an image the
  registry does not have, write by digest an image an anonymous request cannot
  read ([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §2), and resolve again once the registry answers. Before, every state was
  told to publish the image or provide registry auth, which the probe does not
  read.
