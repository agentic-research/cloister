// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle declares of its isolation: its tier (ADR-0011), the mode the
// host runtime runs it in (ADR-0048, ADR-0062), and the credential bindings it
// may hold (ADR-0013). manifest/cluster.capnp says what each asks of the
// others, and capnp holds none of it: it has no required field, and checks no
// field by another. The parser does, for every cluster it reads
// (toml-to-cluster.mjs; ADR-0025, amended 2026-12-28).
//
// It declares no confinement grant: a bundle declares what it needs, and its
// placement gives it that or refuses it (ADR-0078 §9).

import { ConfinementSchema } from "../../../src/generated/cluster.zod.ts";

/**
 * The confinement that grants nothing, cluster.capnp's default. Every bundle the
 * parser reads has it, and a launch plan's begins with it.
 */
export const NO_GRANT = Object.freeze(ConfinementSchema.parse({ fs: {}, network: {}, port: {} }));

/**
 * The modes the host runtime implements. It runs a bundle in the mode the
 * bundle declares or refuses it, and never takes another in its place. A
 * bundle it does not run may declare none.
 */
export const EXECUTION_MODES = Object.freeze(["microvm", "process"]);

const blank = (text) => (text ?? "").trim() === "";

/** What `bundle` declares of its isolation that the schema does not allow, each said whole. */
function isolationProblems(bundle) {
  const said = `bundle ${JSON.stringify(bundle.name)}`;
  const problems = [];
  if (bundle.tier === "hypervisor" && blank(bundle.hypervisorRationale)) {
    problems.push(
      `${said} is of the hypervisor tier, as a bundle that declares no tier is, and gives no hypervisorRationale. ` +
        `Write tier = "cluster" for a tool bundle, or say why this one mediates between the others, or to the outside (ADR-0011)`,
    );
  }
  const held = bundle.holdsCredential ?? [];
  if (bundle.tier === "cluster" && held.length > 0) {
    problems.push(
      `${said} is of the cluster tier and lists credential bindings it may hold (${held.join(", ")}). A bundle of that tier ` +
        `holds none: the vault gives a request its credential on the way out (ADR-0013, ADR-0082). Remove holdsCredential`,
    );
  }
  const external = bundle.kind?.external;
  const mode = external?.executionMode ?? "";
  if (mode !== "" && !EXECUTION_MODES.includes(mode)) {
    problems.push(
      `${said} declares executionMode ${JSON.stringify(mode)}, which the host runtime does not implement. ` +
        `Write ${EXECUTION_MODES.map((m) => JSON.stringify(m)).join(" or ")}, or leave it out of a bundle the host runtime does not run (ADR-0048)`,
    );
  }
  if (mode === "process" && blank(external.executionModeRationale)) {
    problems.push(
      `${said} declares executionMode "process" and gives no executionModeRationale. Say what it needs that no guest ` +
        `placement gives it yet, and name the work that ends that (ADR-0062)`,
    );
  }
  return problems;
}

/**
 * Refuse a cluster in which a bundle declares an isolation the schema does
 * not allow, naming each such bundle and everything it is to change.
 *
 * @param {Array<object>} bundles validated bundles (the zod shape)
 */
export function assertIsolation(bundles) {
  const problems = bundles.flatMap(isolationProblems);
  if (problems.length > 0) throw new Error(problems.join("\n"));
}
