### 2026-12 — The trust rails read the gateway's code with TypeScript's checker

- `lint:lease-gate-source` and `lint:trust-env-locality` matched `env.NAME`
  in each line of `src/`, so a read by destructuring or by an element access
  went unseen, and the name in a comment or a string was refused. They now
  take the reads TypeScript's checker finds, the ones `lint:binding-parity`
  reads (`envReads`), through one function both share
  (`lint/lib/env-locality.mjs`). A file the table lists that no longer reads
  its binding is refused, and so is a declaration that names one, which
  `bindingNamed` would read anywhere.
- `lint:silent-swallow` and `lint:log-shape` each walked their own list of
  files, and the lists differed: the trust Durable Objects were on one and
  not the other. Both read one surface, `lint/lib/trust-surface.mjs`, in the
  gateway's program, and refuse a script on it that the program does not
  hold. `lint:silent-swallow` counted braces and matched `return null` in the
  text; it now reads each catch clause, and what it runs itself, by the
  checker's types. `lint:log-shape` looked at the first character of a log's
  first argument; it now holds every use of the console to the shape its
  description states, one `JSON.stringify` of an object, so a value, a second
  argument and the console under another name are refused too. Nothing on
  the surface changes.
- The comments that exempt a line are read by one function
  (`lint/lib/markers.mjs`), and the gateway's program is built in one place
  (`lint/lib/gateway-program.mjs`). The opt-in mutation probe's mutants of
  the four rails name the new code.
