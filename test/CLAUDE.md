# The worker tests: `test/`

What a test here needs, beside the root's [`CLAUDE.md`](../CLAUDE.md) and the
rules of the code it tests ([`src/CLAUDE.md`](../src/CLAUDE.md)).
[`README.md`](README.md) says what each file is for. The tests run inside
workerd, on the gateway's real Durable Objects.

- **A declaration is read, not built.** A test writes the part it is about, and
  the declaration's reader gives every other field (`declared` and
  `declaredProxy`, `test/helpers/declared.ts`): a gateway that lacks one is a
  gateway no declaration makes (ADR-0025, amended 2026-12-30).
- **A pending attestation** is put in the store with `holdPending` or
  `leavePending`, or the test runs the alarm with `runAlarmAfter`
  (`test/helpers/trust-store.ts`): the pool runs an alarm by the machine's
  clock.
- **A store's write that fails** is one its table refuses, or whose removal it
  refuses (`refuseRows` and `refuseRemoval`, `test/helpers/refuse-rows.ts`), and
  a test that needs a read to fail takes the table away (`loseTable`). So the
  gateway's code holds no path for a test.
- **A request through the Router names `localhost`.** Any host but the gateway's
  own names and its tenants' gets the 404 (ADR-0002, amended 2026-12-26).
- **A new sequence that changes state in more than one Durable Object** has a
  test that makes each of its steps fail
  (`test/security/cross-do-recovery.test.ts`; threat model §13.4).
