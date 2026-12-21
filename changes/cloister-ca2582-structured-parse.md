### 2026-12 — lint:structured-parse follows a read's text to where it is matched

- The rail looked for a read of a `.toml`, `.json` or `.yaml` file and a
  matching call within twelve lines below it, by a pattern over the script's
  text. So it refused a read whose text was hashed beside an unrelated
  `.slice(`, passed a text matched thirteen lines down, never read a file
  another function listed, and passed every match on a file whose name the
  script did not say.
- Every tracked script is now read with TypeScript's parser as one program,
  and `lint/lib/read-flow.mjs` follows each file a script reads to each place
  its text is matched, as a taint analysis does: through variables, lists,
  objects and maps, the places of a list a pattern destructures, functions in
  any file, dynamic imports, and the modules of Node's however a script
  reaches them. It says what the program says of the file's name: a string, a
  path made from one, the endings a condition or a pattern gives it
  (`lint/lib/name-patterns.mjs` reads regular expressions, globs and git
  pathspecs), and what lists it. A match is refused on a file whose name may
  end in a parser's ending, and on one whose name the program does not say.
- A `lint-allow-rawparse:` marker exempts the matches below it that no nearer
  marker does, and stays only where a parser will not do: a comment the
  parser drops, bytes compared as bytes, a file named outside the program.
  The tests that matched emitted YAML, edited TOML fixtures as text or read
  Taskfile and workflow text now parse what they read, through
  `cli/test/fixtures/parsed.mjs` (which keeps a YAML file's comments as the
  parser does) and `taskGraph` (`lint/lib/taskfiles.mjs`).
