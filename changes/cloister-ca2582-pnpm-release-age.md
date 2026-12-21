### 2026-12 — pnpm holds its one-day release-age cutoff strictly, and the tests that run pnpm run the pinned release

- pnpm 12 waits a day after a version is published before it installs it,
  but holds that default loosely: where only a younger version satisfies a
  range, it installs that version and writes it into
  `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, the list of versions a
  frozen install, as CI makes, lets through. `pnpm-workspace.yaml` now
  states the cutoff, `minimumReleaseAge: 1440`, which pnpm holds strictly: it
  refuses the younger version, and in a terminal asks first.
- `lint/test/pnpm-release-age.test.mjs` refuses an entry in that list, and
  runs the pinned pnpm with the repository's settings against a registry it
  serves on loopback: pnpm refuses a version published a day ago less an
  hour and writes nothing, and a frozen install refuses a lockfile that holds
  one.
- A test that runs pnpm on a project of its own ran the shell's `pnpm`,
  which outside the repository is the shell's own release, often a pnpm 10.
  `lint/lib/pinned-pnpm.mjs` asks pnpm in the repository for its path
  (`npm_execpath`, as npm-run-all finds the package manager that runs it),
  and the Node-range test and the new one run that pnpm.
