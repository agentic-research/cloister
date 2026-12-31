### 2026-12 — a command whose reader has gone ends quietly (`cloister-ca2582`)

- A command that wrote where nobody reads any more, as `cloister cluster graph | head -1`
  may, ended with a Node stack trace, `--help` among them. It ends with 141 and says
  nothing, as a program that SIGPIPE ends does. A command that listens for a request to
  stop already ended with 141, once it had stopped what it started.
- One whose output cannot be written for another reason, such as a full disk, says why in
  one line and ends with 1.
- Both hold of the one-file build too.
