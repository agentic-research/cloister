#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/schema-bridge.mjs — the files LLO's schema-bridge writes of the schemas
// in manifest/, each by one of its generators: zod, jsonschema and go. The
// fourth, tooldefs, writes the operations of LLO's own execution schema, for
// gen/vendor-llo-spec.mjs.
//
//   node gen/schema-bridge.mjs <generator>…          write its files
//   node gen/schema-bridge.mjs --check <generator>…  fail when one is stale
//
// `task schemas` writes every one, and `task lint` checks them
// (`schemas:check`), but for the Go types. Those need gofmt, which the gate
// runs without, so the generated-drift workflow checks them
// (`schemas:go:check`).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { commandOnPath } from "../cli/lib/executable.mjs";
import { ensureBinary } from "../cli/lib/runtime/llo-release.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/** The files each generator writes here, and the schema each one is of. */
export const GENERATED = {
  zod: {
    "src/generated/cluster.zod.ts": "manifest/cluster.capnp",
    "src/generated/cloister.zod.ts": "manifest/cloister.capnp",
    "src/generated/cli.zod.ts": "manifest/cli.capnp",
  },
  jsonschema: {
    "src/generated/cluster.schema.json": "manifest/cluster.capnp",
    "schema/cli.schema.json": "manifest/cli.capnp",
  },
  go: {
    "pkg/cluster/cluster.go": "manifest/cluster.capnp",
  },
};

/** Runs a program a checkout does not bring, and names it when it is not there. */
function run(program, args, options) {
  if (commandOnPath(program, process.env) === null) throw new Error(`${program} is not on PATH`);
  return execFileSync(program, args, options);
}

/**
 * What is done to a generator's text before it is kept. The go one leaves the
 * layout to gofmt. The zod one imports `{ z }`, of which esbuild keeps all of
 * zod, its messages in every language too; of a namespace it keeps what is used.
 */
const FINISHED = {
  zod: (text) => {
    const kept = text.replace('import { z } from "zod";\n', 'import * as z from "zod";\n');
    if (kept === text) throw new Error("the zod generator no longer imports `{ z }`: keep its text as it writes it");
    return kept;
  },
  go: (text) => run("gofmt", ["-s"], { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }),
};

/**
 * The text of the one file a generator writes of a schema. capnp fails when
 * the generator does, so one that refuses a construct throws here, with what it
 * said on standard error. One that ends well and wrote no file is refused too.
 *
 * @param {string} name the generator's
 * @param {string} schema the schema's path in `root`
 * @param {string} [root] the directory the schema is in, this checkout's unless given
 * @returns {Promise<string>}
 */
export async function generatedText(name, schema, root = ROOT) {
  const generator = await ensureBinary(`capnpc-schema-bridge-${name}`, { root: ROOT });
  const dir = mkdtempSync(join(tmpdir(), "schema-bridge-"));
  try {
    // capnp takes the name of its working directory from PWD.
    run("capnp", ["compile", `-o${generator}:${dir}`, schema], { cwd: root, env: { ...process.env, PWD: root }, stdio: ["ignore", "inherit", "inherit"] });
    const files = readdirSync(dir);
    if (files.length !== 1) throw new Error(`${basename(generator)} wrote ${files.join(" and ") || "no file"} of ${schema}, where it writes one`);
    return readFileSync(join(dir, files[0]), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Each of a generator's files, as [path, text] of what it writes now. */
async function written(name) {
  const finished = FINISHED[name] ?? ((text) => text);
  const files = [];
  for (const [file, schema] of Object.entries(GENERATED[name])) files.push([file, finished(await generatedText(name, schema))]);
  return files;
}

async function main(args) {
  const check = args[0] === "--check";
  const names = check ? args.slice(1) : args;
  if (names.length === 0 || !names.every((name) => Object.hasOwn(GENERATED, name))) {
    console.error(`usage: node gen/schema-bridge.mjs [--check] <${Object.keys(GENERATED).join("|")}>…`);
    return 2;
  }
  let stale = 0;
  for (const name of names) {
    for (const [file, text] of await written(name)) {
      const path = join(ROOT, file);
      if (!check) {
        writeGeneratedFile(path, text);
        console.log(`schema-bridge: wrote ${file}`);
      } else if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
        stale++;
        console.error(`schema-bridge: ${file} is not what ${GENERATED[name][file]} generates. Run \`task schemas\``);
      } else {
        console.log(`schema-bridge: ${file} is what ${GENERATED[name][file]} generates`);
      }
    }
  }
  return stale === 0 ? 0 : 1;
}

if (startedAsScript(import.meta)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`schema-bridge: ${e.message}`);
    process.exitCode = 1;
  }
}
