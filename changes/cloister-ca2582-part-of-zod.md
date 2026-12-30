### 2026-12 — The gateway carries the part of zod it uses

- The gateway's code is a third smaller: `index.js` goes from 1,426,700 bytes to
  946,073. It carried all of zod, with its messages in every language, and now
  carries what it uses, with the English ones.
- A gateway starts sooner and holds less. Over twelve starts each on one
  machine, the first answer came after 99 ms in place of 112, with 69 MiB held
  in place of 77.
- The one-file `cloister` command is a fifth smaller, 2,640 KiB in place of
  3,250.
- `task schemas` writes the import of zod in the files it generates the same
  way, as a namespace.
