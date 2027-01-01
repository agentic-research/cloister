// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What every file that `cluster lower` writes says of its bundle, whichever
// placement runs it (ADR-0074 §7): the image, and what pins it, and where each
// part of the file came from. What the placement runs is its own module's to
// write (emit-workload.mjs, emit-cloud-run.mjs).

import { decidedImage, parseImageRef } from "../oci-artifact.mjs";
import { bundleLimits } from "./limits.mjs";

/**
 * A bundle's workload and the image it runs, which every placement runs
 * (`decidedImage`, ADR-0083 §1): refused when the bundle is not external, or
 * nothing decides its image.
 */
export function requireWorkload(bundle, lock, declared) {
  const external = bundle.kind?.external;
  if (!external) throw new Error(`bundle "${bundle.name}" is not an external bundle; only an external bundle has a workload to write`);
  const { source, why } = decidedImage(lock, bundle.name, declared);
  if (source === null) throw new Error(why);
  return { external, source };
}

/**
 * The image a workload runs (ADR-0083 §1), and which file pins its digest:
 * cluster.toml when the operator's image writes it, otherwise the lock.
 */
export function workloadImage(source) {
  if (!parseImageRef(source.ref).digest) return { image: source.ref, pinnedBy: null };
  const written = source.by === "operator" && parseImageRef(source.declared).digest;
  return { image: source.ref, pinnedBy: written ? "cluster.toml writes" : "cluster.lock.toml pins" };
}

/** The limits a bundle declares, by field, each as declared (ADR-0088). */
export function limitsOf(bundle) {
  const { cpu, memory } = bundleLimits(bundle);
  return { ...(cpu ? { cpu: cpu.text } : {}), ...(memory ? { memory: memory.text } : {}) };
}

/** The addresses a text names (`connectionsNamedIn`), in words. */
export const addressesOf = (names) => (names.length === 1 ? `the address of connection "${names[0]}"` : `the addresses of connections ${names.map((name) => `"${name}"`).join(" and ")}`);

/** What a row bound to a connection holds, in words. */
export const boundTo = (row) => `the address of connection "${row.connection}"${row.path ? `, with "${row.path}" appended` : ""}`;

/** What the header says of a secret that, by cluster.toml, holds an address of the connections `named`, or "". */
export const addressInSecret = (row, named) => (row.connection || named.length > 0
  ? `. cluster.toml says ${row.connection ? `it holds ${boundTo(row)}` : `its text names ${addressesOf(named)}`}: write the address for this placement into it`
  : "");

/**
 * The header every lowered file starts with, a comment line each: where each
 * part came from. Each list is of parts of the file, in words.
 *
 * @param {object} said the bundle's `name`, its `external` table and the image
 *   it runs (`source`, `pinnedBy`), `what` it is written as for `env`, when a
 *   tag is read (`starts`), and
 * @param {string[]} said.declared what it holds as cluster.toml declares it,
 *   beside the image and what starts it
 * @param {string[]} said.written what it holds as this placement has it, such
 *   as an address
 * @param {string[]} said.unwritten what it does not hold, and why
 * @param {string[]} said.provide what its operator is to provide
 * @param {string[]} said.tail the lines after those lists
 */
export function headerOf({ name, env, what, external, source, pinnedBy, starts, declared, written, unwritten, provide, tail }) {
  const section = (title, items) => (items.length ? [title, ...items.map((i) => `  - ${i}`)] : []);
  // An image an input names is not declared in cluster.toml, so a bundle may
  // have nothing in these.
  const sections = [
    ...section("As cluster.toml declares it:", [
      ...(source.by === "operator" ? ["image"] : []), ...(external.entryPoint ? ["command"] : []), ...(external.args?.length ? ["args"] : []), ...declared,
    ]),
    ...section("Written for this placement:", written),
    ...section("Nothing written here:", unwritten),
    ...section("For you to provide:", provide),
  ];
  return [
    `LOWERED. Written by \`cloister cluster lower\` from cluster.toml, for env "${env}".`,
    `"${name}" as ${what}. Read it before you apply it.`,
    "",
    ...imageLines(source, pinnedBy, starts),
    "",
    ...(sections.length ? [...sections, ""] : []),
    ...tail,
  ];
}

/**
 * What the header says of the image: where it is named when cluster.toml does
 * not name it (ADR-0038), and which file pins its digest (ADR-0083).
 */
function imageLines(source, pinnedBy, starts) {
  const named = {
    operator: [],
    producer: [
      `Its image is the one input "${source.input}" publishes for it: cluster.lock.toml records`,
      `it at [[inputs.${source.input}.ociBundles]] (ADR-0038).`,
    ],
    input: [
      "Its image is the one the inputs that run in it name: cluster.lock.toml records it",
      `at [inputs.${source.input}.oci] (ADR-0038, ADR-0089 §5).`,
    ],
  }[source.by];
  return [
    ...named,
    ...(pinnedBy
      ? [`Its image runs by the digest ${pinnedBy} (ADR-0083).`]
      : [
        `Its image ${source.ref} is not pinned by digest: it runs whatever its tag names`,
        `${starts}. \`cloister cluster resolve\` pins one that names a registry (ADR-0083).`,
      ]),
  ];
}
