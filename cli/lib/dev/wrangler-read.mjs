// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Writes, as JSON on its standard output, what wrangler binds from the file
// that is its standard input: each name the file gives a value, with the value
// this checkout's wrangler reads, by the function `wrangler dev` binds a
// Worker's variables with (`getVarsForDev`). `wranglerReads`
// (./wrangler-env-files.mjs) runs the copy in the checkout whose file it
// reads, with the settings each launch gives wrangler, so it reads with the
// wrangler `wrangler dev` runs there; and in a process of its own, since
// loading wrangler adds its own listeners for a stop.
//
// The file is one the caller gives it under no name, and the values, which may
// be secrets, leave on standard output alone, which the caller reads from a
// pipe. A failure writes its message and none of them.

import { Console } from "node:console";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import wrangler from "wrangler";

// Whatever wrangler writes through the console goes to standard error, so
// standard output carries the answer alone.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

try {
  // wrangler binds nothing from a file it cannot open, and says so only in a
  // debug message: so the path it is named is the file, not a pipe or a
  // socket, which the system may give no path that opens.
  if (!statSync("/dev/stdin").isFile()) throw new Error("its standard input is not a file /dev/stdin opens");
  // Named a file, wrangler reads no other. Given no `[vars]` it returns the
  // file's values alone, and given no `secrets`, every one of them, as
  // `wrangler dev` binds them on this checkout's config, which declares none
  // (cli/test/dev/wrangler-env-files.test.mjs). Silent: it says nothing of
  // the file.
  const config = fileURLToPath(new URL("../../../wrangler.toml", import.meta.url));
  const bound = wrangler.unstable_getVarsForDev(config, ["/dev/stdin"], {}, undefined, true);
  const values = Object.fromEntries(Object.entries(bound).map(([name, binding]) => [name, binding.value]));
  process.stdout.write(JSON.stringify(values));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
