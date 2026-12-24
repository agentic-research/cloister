// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/emit-workerd-code.mjs — build the gateway's code as the image carries it
// (ADR-0090 §1): the Worker wrangler bundles from src/index.ts, the workerd
// entry, each wasm module it imports, and code.capnp beside them, which
// exports the Worker's code as constants a rendered config imports.
//
//   node gen/emit-workerd-code.mjs [<dir>]
//
// Run it from the checkout's root. <dir> (default dist/cloister) must be
// absent or empty: code.capnp names every wasm module in it, so a directory
// an earlier build wrote into would carry that build's modules too.
// melange.yaml builds the image's code with it and installs the directory at
// /usr/share/cloister, where a config `cloister cluster generate` renders
// reads it, as `import "/cloister/code.capnp"` with -I/usr/share. `task
// build:local` builds it into dist/cloister for a run on this host, which
// gives workerd -Idist (dev/serve-local.mjs). cli/lib/cluster/gateway-config.mjs
// writes code.capnp, from config.capnp at the checkout's root, the template
// of the gateway's Worker; its tests evaluate what it writes, and
// gen/test/emit-workerd-code.test.mjs runs this build and serves what it
// builds.
//
// The entry is named: wrangler.toml's `main` is the Cloudflare entry, which
// imports gateway/gateway.json, and the image runs src/index.ts, which reads
// the declaration from the config it is served (ADR-0090 §2).
//
// Why a build step writes the modules (ADR-0017, cloister-273533):
//   cloister is an ES-module Worker, and an ES-module Worker loads wasm only
//   through `import wasmModule from "*.wasm"` plus a `[[rules]] type =
//   "CompiledWasm"` entry. wrangler bundles each such import under a
//   content-hashed file name, and workerd has no module glob: every module a
//   Worker embeds is named in its config. So the names wrangler chose are
//   written into code.capnp after each build. `[[wasm_modules]]` is no way
//   around it: wrangler refuses it for an ES-module Worker ("You cannot
//   configure [wasm_modules] with an ES module worker"), and workerd's
//   `wasmModule` binding is annotated "Only supported when using Service
//   Workers syntax".
//
// wrangler has no standalone `build`: `deploy --dry-run --outdir` bundles and
// exits before it deploys, and reports a wrangler.toml it cannot read. It is
// named the checkout's wrangler.toml: named none, it reads a config from the
// entry's directory or one above it, a `wrangler.json` above before the
// checkout's own (cli/lib/dev/wrangler-config.mjs).
//
// It stops, saying why, before wrangler runs: on a template that marks no
// built Worker or leaves out a field of its code, and on a <dir> that holds
// anything. After: when wrangler fails, or writes no index.js or no wasm
// module (the Worker imports leyline-sign's, through src/wire/signet-verify.ts,
// so none means wrangler is misconfigured).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { WORKER_ENTRY, WORKER_MODULE, codeCapnp, templateCode } from "../cli/lib/cluster/gateway-config.mjs";
import { wranglerBin } from "../cli/lib/dev/wrangler-bin.mjs";
import { checkoutWranglerConfig } from "../cli/lib/dev/wrangler-config.mjs";

const ROOT = process.cwd();
const DIR = path.resolve(ROOT, process.argv[2] ?? path.join("dist", "cloister"));
const SHOWN = path.relative(ROOT, DIR) || ".";
const TEMPLATE = path.join(ROOT, "config.capnp");

function die(msg) {
  console.error(`emit-workerd-code: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(TEMPLATE)) die(`${TEMPLATE} not found: run this from the checkout's root`);
const template = fs.readFileSync(TEMPLATE, "utf8");
try {
  templateCode(template);
} catch (e) {
  die(e.message);
}

if (fs.existsSync(DIR) && fs.readdirSync(DIR).length > 0) {
  die(`${SHOWN} holds files already. code.capnp names every wasm module in it, so build into an empty directory (\`task build:local\` empties ${path.join("dist", "cloister")} first)`);
}
fs.mkdirSync(DIR, { recursive: true });

// wrangler's own bin, run with this node, as a run runs it (`wranglerBin`):
// no package manager's wrapper, so a build needs no pnpm on PATH.
let wrangler = null;
try {
  wrangler = wranglerBin(ROOT);
} catch (e) {
  die(`wrangler under ${ROOT} could not be read (run pnpm install): ${e.message}`);
}
if (wrangler === null) die(`wrangler is not installed under ${ROOT} (run pnpm install)`);
// The build asks nothing of the network. wrangler sends no metrics, which
// wrangler.toml says (`send_metrics`), and prints no banner: the banner's
// update check asks the npm registry for wrangler's latest release, and keeps
// the answer in the temp directory.
// The lockfile decides which wrangler runs, and the build names it here.
// The banner's other line, a warning that Node is older than wrangler
// supports, is not lost: wrangler's bin refuses that Node before it starts.
console.log(`emit-workerd-code: wrangler ${wrangler.version} bundles ${WORKER_ENTRY}`);
const built = spawnSync(process.execPath, [wrangler.bin, "deploy", "--dry-run", "--config", checkoutWranglerConfig(ROOT), "--outdir", DIR, WORKER_ENTRY], {
  cwd: ROOT,
  stdio: ["ignore", "inherit", "inherit"],
  env: { WRANGLER_HIDE_BANNER: "true", ...process.env },
});
if (built.error) die(`wrangler could not be run: ${built.error.message}`);
if (built.status !== 0) die(`wrangler exited ${built.status ?? built.signal} building ${WORKER_ENTRY}`);

if (!fs.existsSync(path.join(DIR, WORKER_MODULE.file))) {
  die(`wrangler wrote no ${SHOWN}/${WORKER_MODULE.file}`);
}
const wasm = fs.readdirSync(DIR).filter((f) => f.endsWith(".wasm")).sort();
if (wasm.length === 0) {
  die(
    `no *.wasm file in ${SHOWN}/. wrangler writes one for each wasm module the Worker imports, and ` +
      `it imports leyline-sign's (src/wire/signet-verify.ts): check wrangler.toml's [[rules]] CompiledWasm`,
  );
}

fs.writeFileSync(path.join(DIR, "code.capnp"), codeCapnp(template, wasm));
console.log(`emit-workerd-code: wrote ${SHOWN}/code.capnp (${WORKER_MODULE.file} + ${wasm.length} wasm module${wasm.length === 1 ? "" : "s"})`);
