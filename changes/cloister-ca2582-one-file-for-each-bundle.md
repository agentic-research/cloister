### 2027-01 — `cluster lower` refuses two bundles that name one manifest file (`cloister-ca2582`)

Where the placement rows of two bundles named one file, and it was not there
yet, `cloister cluster lower` wrote the first bundle's manifest and then the
second's over it. It printed the file twice and exited 0, and the first bundle
had no manifest.

It now writes nothing, and names the two bundles and the file. A file that is
there is kept as it is, as before, whoever names it.

**Upgrade.** Nothing to do. If a file of yours holds only the second of two
bundles that name it, name another file in the first one's placement row and
run `cluster lower` again.
