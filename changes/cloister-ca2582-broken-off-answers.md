### 2026-12 — A test that reads an answer says when it breaks off (`cloister-ca2582`)

- Node emits no `end` for an HTTP answer whose connection closes in the middle
  of it, so a test that waited for one ran until its time was up. The test that
  kills a tenant's gateway while four clients write to it did so on a run in
  which the kill came inside an answer. `wholeAnswer`
  (`lint/lib/whole-answer.mjs`) reads an answer to its end, or says what
  arrived of it before it broke off. Each script and Node test here that read
  one by hand reads it so, and that test takes a broken-off answer as none.
