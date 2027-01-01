// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The worker tests' pool's process, for dev/test/worker-test-config.test.mjs.
// `wrangler <path>` reads the Wrangler config at the path. `vitest <file>`
// imports the vitest config as vitest does, before anything else, and reads
// the Wrangler config it gives the pool. Then it reads what wrangler and
// Miniflare read in this process, each by the call the pool makes, and
// writes it as JSON to descriptor 3, since wrangler writes what it logs to
// stdout: the names wrangler binds (never a value), and the colo of
// `Request.cf` as a Worker run by the pool's Miniflare sees it.

import { lstatSync, readdirSync, readlinkSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

/** Each vitest config that runs the worker tests' pool, imported as vitest imports it. */
const VITEST_CONFIGS = {
  "vitest.config.ts": () => import("../../../vitest.config.ts"),
  "vitest.bench.config.ts": () => import("../../../vitest.bench.config.ts"),
};

const [kind, given] = process.argv.slice(2);
let workerConfig;
if (kind === "vitest") {
  if (!Object.hasOwn(VITEST_CONFIGS, given)) throw new Error(`${given} is no vitest config the worker tests run`);
  await VITEST_CONFIGS[given]();
  ({ workerConfig } = await import("../../../vitest.config.ts"));
} else if (kind !== "wrangler") {
  throw new Error(`usage: worker-test-pool.mjs wrangler <config> | vitest <file>`);
}
const configPath = workerConfig?.wrangler.configPath ?? given;

const { default: wrangler } = await import("wrangler");
const { workerOptions } = wrangler.unstable_getMiniflareWorkerOptions(configPath, undefined, {
  overrides: { enableContainers: false },
});

const { Miniflare } = createRequire(import.meta.resolve("@cloudflare/vitest-plugin"))("miniflare");
const contents = "export default { fetch: (request) => Response.json(request.cf) }";
const miniflare = new Miniflare({
  workers: [{
    config: {
      name: "worker",
      compatibilityDate: "2025-01-01",
      manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents } } },
    },
  }],
});
let cf;
try {
  cf = await (await miniflare.dispatchFetch("http://localhost/")).json();
} finally {
  await miniflare.dispose();
}

writeSync(3, JSON.stringify({
  names: Object.keys(workerOptions.bindings ?? {}).sort(),
  colo: cf.colo,
  ...(workerConfig === undefined ? {} : {
    configPath,
    entries: readdirSync(dirname(configPath)),
    link: lstatSync(configPath).isSymbolicLink() ? readlinkSync(configPath) : null,
    remoteBindings: workerConfig.remoteBindings,
  }),
}));
