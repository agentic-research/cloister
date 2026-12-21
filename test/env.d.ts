// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The `env` a test takes from `cloudflare:test` is the pool's
// `Cloudflare.Env`, which is empty until a project declares its bindings. The
// pool's Worker is the gateway's, configured by test/wrangler.vitest.toml, so
// its bindings are the gateway's `Env` (src/types.ts).
//
// Declared through an alias: an interface extends only a name, and the
// project sets `skipLibCheck`, which checks no declaration file, this one
// included. An `extends import(...)` here would be refused without a word,
// and every binding would read as missing.
type GatewayEnv = import("../src/types.ts").Env;

declare namespace Cloudflare {
  interface Env extends GatewayEnv {}
}
