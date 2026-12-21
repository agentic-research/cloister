### 2026-12 — Every script asks Node whether it was started, through one helper

- A module that is both a library and a script runs its `main` only when node
  was started with it. Forty-six scripts decided that for themselves, by
  comparing `process.argv[1]`, the path node was given, with their own path.
  Each comparison but `bin/cloister.mjs`'s, which resolved links on both
  sides, is wrong through a symbolic link, and the ones that wrote the path
  into a URL by hand were wrong from a path holding a space. A
  script whose `main` does not run exits 0, and `node dev/tree-stamp.mjs
  check` is Task's `status:` for the slow checks, so from a checkout reached
  that way Task skipped each of them as passed.
- Each now asks `startedAsScript(import.meta)`
  (`cli/lib/started-as-script.mjs`), which reads Node's own answer,
  `import.meta.main`, in every release `engines.node` admits, refuses a Node
  that gives none, and answers no in the one-file build.
  `cli/test/started-as-script.test.mjs` reads every tracked script with
  TypeScript's parser and refuses one that reads the path, Node's answer or
  CommonJS's for itself.
- The harness shim is started by an entry of its own,
  `src/harness-shim/main.ts`. It started whenever the script node was given
  was named `index.ts` or `index.js`, so a program of that name that imported
  it started a shim too.
