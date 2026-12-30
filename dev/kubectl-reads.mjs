#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/kubectl-reads.mjs — hold what cli/test/fixtures/kubectl-reads.mjs records
// of kubectl to the kubectl that is installed (dev/lowered-kind.sh).
//
// `cluster k8s` reads an operator's manifest as kubectl does
// (cli/lib/cluster/manifest-objects.mjs), and its test holds it to that record.
// A kubectl that reads one otherwise is seen here. Nothing is applied: kubectl
// prints what it has read. It asks a cluster which kinds there are, so it is
// given one.
//
//   node dev/kubectl-reads.mjs <context>
//
// It prints each manifest that kubectl reads otherwise, and exits 1 when it does.

import { execFile } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { READS, probesOf } from "../cli/test/fixtures/kubectl-reads.mjs";

/** How many are asked at once: each is a process, and asks the cluster. */
const AT_ONCE = 6;

/** The objects in what `kubectl … -o json` prints of several: each ends with a line that is `}` alone, and has no other. */
const printedObjects = (stdout) => stdout.split(/(?<=^\}\n)/m).filter((text) => text !== "").map((text) => JSON.parse(text));

/**
 * What `kubectl` reads of the manifest `text`, as `READS` has it, or its words
 * where it refuses it.
 */
export function kubectlReads(text, context, kubectl = "kubectl") {
  const args = ["--context", context, "create", "--dry-run=client", "--validate=false", "-o", "json", "-f", "-"];
  return new Promise((resolve) => {
    const child = execFile(kubectl, args, { timeout: 60_000 }, (error, stdout, stderr) => {
      resolve(error ? stderr.trim() || error.message : probesOf(printedObjects(stdout)));
    });
    child.stdin.end(text);
  });
}

/** Each of `reads` that `ask` reads otherwise than it records, in words. */
export async function readOtherwise(reads, ask) {
  const otherwise = [];
  for (let i = 0; i < reads.length; i += AT_ONCE) {
    const some = reads.slice(i, i + AT_ONCE);
    const now = await Promise.all(some.map(({ text }) => ask(text)));
    for (const [j, { what, read }] of some.entries()) {
      if (!isDeepStrictEqual(now[j], read)) otherwise.push(`${JSON.stringify(what)}: ${JSON.stringify(read)} is recorded, and this kubectl gives ${JSON.stringify(now[j])}`);
    }
  }
  return otherwise;
}

if (startedAsScript(import.meta)) {
  const [context] = process.argv.slice(2);
  if (context === undefined) {
    console.error("usage: node dev/kubectl-reads.mjs <context>");
    process.exit(2);
  }
  const otherwise = await readOtherwise(READS, (text) => kubectlReads(text, context));
  for (const line of otherwise) console.error(line);
  console.log(`${READS.length - otherwise.length} of ${READS.length} manifests are read as recorded`);
  if (otherwise.length > 0) process.exitCode = 1;
}
