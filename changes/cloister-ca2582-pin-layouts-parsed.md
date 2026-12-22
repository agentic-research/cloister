### 2026-12 — The demos' lock writer keeps the rows of images it is not given

- `tools/dolt-grpc-demo/microvm/pin-layouts.mjs`, which pins the demos' image
  digests into `cluster.lock.toml`, read `cluster.toml` as TOML alone. A
  bundle writes its kind as a word there, where the parser's cluster holds a
  table, so the lock writer found no image the cluster declares, and pinning
  one bundle dropped the row of every other, with its rootfs rows. It now
  reads the file through the parser (`parseTomlToCluster`), as every command
  does, and refuses a bundle that names no image to pin.
- `operatorImages` (`cli/lib/oci-artifact.mjs`), which the lock's writers ask
  for the images a cluster declares, refuses a cluster read as TOML alone,
  naming the parser.
- `pin-layouts` reads each argument as `<bundle>=<source>` split at its first
  `=`, so a layout whose path holds one is read whole, and refuses one with no
  bundle.
