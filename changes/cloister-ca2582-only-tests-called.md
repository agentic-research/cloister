### 2026-12 — Code that only tests called leaves the gateway

- **The gateway verifies no CMS signature, and no longer says it can.**
  [`src/wire/signet-verify.ts`](src/wire/signet-verify.ts) wrapped two functions
  of ley-line-open's wasm: a CMS signature's check, which only its tests called,
  and a certificate's, which every lease is held to. The first is gone, with the
  helpers its tests reached the wasm's memory by.
- **A test of that wrapper holds what it says.** It allowed the wasm's memory to
  grow by more than its 25 calls could have left behind. It makes enough calls
  now, and allows none.
- The smaller functions and types of `src/` that only tests used, or nothing
  did, are gone too. The tests ask the functions the gateway calls.
