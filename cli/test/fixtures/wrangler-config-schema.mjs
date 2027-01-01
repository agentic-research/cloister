// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pinned wrangler's own schema of its config, for a test that holds what
// cloister says of a wrangler config to it. The package has the file at its
// root and exports no path to it, so it is read from the package's directory.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** @returns {{definitions: Record<string, any>}} */
export const wranglerConfigSchema = () =>
  JSON.parse(readFileSync(join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "config-schema.json"), "utf8"));
