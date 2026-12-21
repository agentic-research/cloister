### 2026-12 — The CLI runs the gateway's TypeScript with Node alone, and tsx leaves its dependencies

- `src/` names each file it imports as the file is named (`./x.ts`, where it
  wrote `./x.js` for a `.ts` file) and holds only syntax Node strips: the
  constructors' parameter properties are fields assigned in the constructor.
  `tsconfig.json` holds both for all of `src/` and `vault/src/`
  (`allowImportingTsExtensions`, `erasableSyntaxOnly`,
  `verbatimModuleSyntax`), and the shim's config the same.
- So Node loads the gateway's declaration reader as written, and the CLI
  imports it as it imports the generated schemas. A run starts the harness
  shim with the Node the CLI runs on, with no loader. Neither goes through
  tsx, which is now a development dependency: the Node tests' loader, which
  an install of the CLI does not need.
- `cli/test/generated-typescript.test.mjs` lists no file Node does not load.
  It imports each TypeScript file a CLI module imports with no loader, every
  file beneath each included, starts the shim as a run does, and refuses an
  import of tsx anywhere in the CLI. The one-file build's tsx plugin is gone
  with the branch it guarded.
- `lint:layers` and the read flow of `lint:structured-parse` resolve an
  import as Node does: the file the specifier names, with no extension added
  or swapped. A `./x.js` that means `./x.ts` is refused as naming no tracked
  file.
- `lint/test/tsx-invocation.test.mjs` is gone. It required tsx's loader for a
  Taskfile command whose script imports TypeScript, because `src/` held
  syntax and imports Node refuses; `tsconfig.json` and `lint:layers` hold it
  to neither now.
- `lint:binding-parity` reads a `readonly` field its constructor sets once
  from a parameter as that parameter, whose callers it reads: a parameter
  property written out, as `HttpProxyRoute` now holds its `urlBinding`
  (ADR-0090 §8, amended 2026-12-21). A field set otherwise is refused, as
  before.
- The stub companion and its smoke import `src/wire` as written, so the
  separate compile they ran first (`tsconfig.verify.json`, into
  `dist-verify/`) is gone.
- The install image reads the CLI's dependencies from `package.json` before
  and after the install, where it named two by hand.
