### 2026-12 — `task cluster:dev` keeps two sockets of one file name apart

- `task cluster:dev` runs each bundle on this machine, and gives each unix
  socket a bundle declares a path in its run directory. It kept the socket's
  file name alone, so two bundles that each declared a `server.sock`, in a
  directory of its own container, were given one path. The socket is named for
  its bundle and its port now, `<bundle>.<port>.sock`, as `cloister cluster up`
  names one.
- A run directory (`CLUSTER_DEV_RUN_DIR`) that leaves a socket's path over 103
  bytes, the most macOS takes, stops the run before anything starts, and the
  message gives the path. `cluster up` holds its own directory to the same.
- This repository's own cluster declares no socket today.
