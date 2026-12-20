### 2026-12 — `task cluster:dev` relays each process's output a line at a time

- The launcher put a bundle's name at the start of each read from its
  process, not of each line. A line that reached it in two reads had the
  name in its middle, a character split between the reads was printed as
  two replacement characters, and a line of another process could land
  inside it. A line is now relayed once its newline arrives, with the bytes
  the process wrote.
- A process's last line, written with no newline, was printed with none, so
  what came next was printed on the same line. It is printed with one, when
  the process's output ends or the run is over.
- A line is held to 48 KiB, journald's `LineMax=` default: past that, what
  is held is printed as a line of its own, cut where a character ends.
