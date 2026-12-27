### 2026-12 — building cloister on Linux needs no libdbus (`cloister-ca2582`)

- `libdbus-1-dev` and `pkg-config` are no longer asked for: by the README, by CI's
  `lint` and `verify` jobs, or by the image the install test builds. ley-line-open's
  key helper reads the Linux keyring over a D-Bus client written in Rust, and each
  Rust program here builds with neither package.
