### 2026-12 — A receipt is read key by key, as its bytes write it

- A commitment holds the keys the receipt spec names, and no other
  ([RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md) §2.1). The reader
  gives a map every key its bytes hold, `__proto__` included, which an object
  of JavaScript's has by itself, and reads each text whole, a byte order mark
  that starts it included. So what it reads of a receipt is written back as the
  same bytes, and a key the spec does not name is refused, whichever it is. A
  compromise notice is read the same way.
