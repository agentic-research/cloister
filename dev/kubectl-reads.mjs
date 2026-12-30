#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/kubectl-reads.mjs — hold how cloister reads a manifest to the kubectl that
// is installed (dev/lowered-kind.sh).
//
// `cluster k8s` reads an operator's manifest as kubectl does, or refuses it
// (cli/lib/cluster/manifest-objects.mjs). Its test holds it to what one kubectl
// read, which cli/test/fixtures/kubectl-reads.mjs records. This asks the kubectl
// that is installed about each of those again, and about manifests made by chance
// (cli/test/fixtures/generated-manifests.mjs): each that cloister reads, kubectl
// reads alike, or refuses. Nothing is applied: kubectl prints what it has read. It
// asks a cluster which kinds there are, so it is given one.
//
//   node dev/kubectl-reads.mjs <context> [seed [times]]
//
// It prints each manifest that is read otherwise, and exits 1 when there is one.
// A seed always makes the same manifests, and `times` as many of them, or a part
// where it is less than one.

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { manifestObjects } from "../cli/lib/cluster/manifest-objects.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { generated } from "../cli/test/fixtures/generated-manifests.mjs";
import { READS, probesOf } from "../cli/test/fixtures/kubectl-reads.mjs";

/** How many manifests are made of each kind, unless `times` says otherwise. */
const COUNTS = Object.freeze({
  numbers: 6_000, keys: 4_000, characters: 5_000, words: 8_000, lines: 8_000, brackets: 10_000, quotes: 5_000, blocks: 8_000, merges: 8_000, streams: 15_000, lists: 3_000,
});

/** How many calls of kubectl the manifests are divided among. */
const CALLS = 4;

/** The object that kubectl prints after what it has read of a manifest. */
const END = JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "end-of-manifest" } });

/** The objects in what `kubectl … -o json` prints of several: each ends with a line that is `}` alone, and has no other. */
const printedObjects = (stdout) => stdout.split(/(?<=^\}\n)/m).filter((text) => text !== "").map((text) => JSON.parse(text));

/**
 * What `kubectl` makes of each of `texts`, a manifest each: the objects it reads,
 * or its words where it refuses one.
 *
 * @param {string[]} texts
 * @param {string} context
 * @returns {Promise<Array<object[] | string>>}
 */
export async function kubectlReads(texts, context, kubectl = "kubectl") {
  const dir = mkdtempSync(join(tmpdir(), "kubectl-reads-"));
  try {
    // It reads the files of a directory in the order of their names, and goes on after one it refuses.
    for (const [i, text] of texts.entries()) {
      const name = join(dir, String(i).padStart(6, "0"));
      writeFileSync(`${name}.yaml`, text);
      writeFileSync(`${name}.yaml.end.json`, END);
    }
    const args = ["--context", context, "create", "--dry-run=client", "--validate=false", "-o", "json", "-f", dir];
    const { stdout, stderr } = await promisify(execFile)(kubectl, args, { timeout: 120_000, maxBuffer: 2 ** 30 }).catch((error) => error);
    const read = [[]];
    for (const object of printedObjects(stdout ?? "")) {
      if (object.metadata?.name === "end-of-manifest") read.push([]);
      else read.at(-1).push(object);
    }
    if (read.length !== texts.length + 1) throw new Error(`kubectl has read ${read.length - 1} of ${texts.length} manifests: ${stderr}`);
    const refusals = new Map(stderr.split("\n").flatMap((line) => {
      const [, i] = /\/([0-9]{6})\.yaml\b/.exec(line) ?? [];
      return i === undefined ? [] : [[Number(i), line]];
    }));
    return texts.map((_, i) => refusals.get(i) ?? read[i]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Each of the recorded `reads` that `ask` reads otherwise, in words. */
export async function recordedOtherwise(reads, ask) {
  const now = await ask(reads.map(({ text }) => text));
  return reads.flatMap(({ what, read }, i) => {
    const found = typeof now[i] === "string" ? now[i] : probesOf(now[i]);
    return isDeepStrictEqual(found, read) ? [] : [`${JSON.stringify(what)}: ${JSON.stringify(read)} is recorded, and this kubectl gives ${JSON.stringify(found)}`];
  });
}

/** What is compared of an object: all but the namespace, which kubectl adds to what it prints. */
function compared({ metadata, ...rest }) {
  const { namespace: _, ...own } = metadata ?? {};
  return { ...rest, metadata: own };
}

/**
 * Of `texts`, a manifest each: how many cloister and `ask` both read, how many of
 * those cloister reads `ask` refuses, and each they read otherwise, in words.
 */
export async function generatedOtherwise(texts, ask) {
  const readable = texts.flatMap((text) => {
    try {
      // JSON has no other number for minus zero than zero.
      return [{ text, read: JSON.parse(JSON.stringify(manifestObjects(text, "generated").map(compared))) }];
    } catch { // lint-allow-silent: a manifest that cloister refuses is not asked about
      return [];
    }
  });
  const now = await ask(readable.map(({ text }) => text));
  const both = readable.flatMap((one, i) => (typeof now[i] === "string" ? [] : [{ ...one, now: now[i].map(compared) }]));
  return {
    read: both.length,
    refused: readable.length - both.length,
    otherwise: both.filter(({ read, now }) => !isDeepStrictEqual(now, read))
      .map(({ text, read, now }) => `${JSON.stringify(text)}: cloister reads ${JSON.stringify(read)}, and this kubectl ${JSON.stringify(now)}`),
  };
}

if (startedAsScript(import.meta)) {
  const [context, seed = "1", times = "1"] = process.argv.slice(2);
  if (context === undefined || !Number.isSafeInteger(Number(seed)) || !(Number(times) > 0)) {
    console.error("usage: node dev/kubectl-reads.mjs <context> [seed [times]]");
    process.exit(2);
  }
  const counts = Object.fromEntries(Object.entries(COUNTS).map(([kind, count]) => [kind, Math.ceil(count * Number(times))]));
  const ask = async (texts) => {
    const each = Math.ceil(texts.length / CALLS);
    return (await Promise.all(Array.from({ length: CALLS }, (_, i) => kubectlReads(texts.slice(i * each, (i + 1) * each), context)))).flat();
  };
  const recorded = await recordedOtherwise(READS, ask);
  const { read, refused, otherwise } = await generatedOtherwise(generated(Number(seed), counts), ask);
  for (const line of [...recorded, ...otherwise]) console.error(line);
  console.log(`${READS.length - recorded.length} of ${READS.length} recorded manifests are read as recorded`);
  console.log(`${read - otherwise.length} of ${read} manifests made by chance (seed ${seed}) are read as cloister reads them, and this kubectl refuses ${refused} more`);
  if (recorded.length + otherwise.length > 0) process.exit(1);
}
