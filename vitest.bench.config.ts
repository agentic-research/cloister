// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Opt-in vitest config for the benches in test/perf/ (cloister-747d98,
// cloister-e4daae). Invoked by the `task bench:*` tasks; NOT part of
// `task lint` / `task test`.
//
// A bench runs against the Worker the tests run against: the worker config
// is the one vitest.config.ts exports, with its code, its configuration and
// its stubs. Only `include` differs, scoped to `test/perf/**`, so a bench
// doesn't drag the whole suite along.

import { defineConfig } from "vitest/config";
import { cloudflarePool, cloudflareTest } from "@cloudflare/vitest-pool-workers";

import { workerConfig } from "./vitest.config.ts";

export default defineConfig({
  plugins: [cloudflareTest(workerConfig)],
  test: {
    pool: cloudflarePool(workerConfig),
    include: ["test/perf/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    // Long-running bench iterations — give the suite a generous deadline.
    testTimeout: 120_000,
  },
});
