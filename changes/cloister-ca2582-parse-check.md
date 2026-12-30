### 2026-12 — The parse check takes 16 seconds, not 140 (`cloister-ca2582`)

- **`lint:structured-parse` reads the tree in about 16 seconds, where the same
  machine took about 140**, and refuses the same. Its test reads the whole tree
  too, so `task lint` ends there in a little over five minutes, from six and a
  half. The analysis under both (`lint/lib/read-flow.mjs`) walked a function's
  body each time a value came through the function, and where functions call one
  another it worked each value out again along every path between them. It now
  reads a body once, and works such values out together, a round at a time.
