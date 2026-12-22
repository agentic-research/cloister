// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Writes, as JSON, the text bindings wrangler gives a Worker of a config: its
// `[vars]` and the files it is named, read by `getPlatformProxy`, which binds
// a Worker's variables as `wrangler dev` does (`getVarsForDev`), with the
// environment this process is given. A test reads the file back
// (cli/test/dev/wrangler-env-files.test.mjs).
//
//   node wrangler-bound-text.mjs <out.json> <wrangler.toml> [<env file>...]

import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const { getPlatformProxy } = createRequire(import.meta.url)("wrangler");

const [out, configPath, ...envFiles] = process.argv.slice(2);
const proxy = await getPlatformProxy({ configPath, envFiles, persist: false, remoteBindings: false });
try {
  writeFileSync(out, JSON.stringify(Object.fromEntries(
    Object.entries(proxy.env).filter(([, value]) => typeof value === "string"),
  )));
} finally {
  await proxy.dispose();
}
