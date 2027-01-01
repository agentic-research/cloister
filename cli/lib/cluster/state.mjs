// SPDX-License-Identifier: AGPL-3.0-or-later
//
// State a bundle keeps across runs, as a need it declares once (ADR-0078 §4).
//
// `state = "<name>"` on a bundle's external facet means the bundle is given
// the state of that name at STATE_PATH, whatever runs it, and keeps there
// what must outlive a run. Every placement provides it or refuses by name;
// nothing starts the bundle without it, and nothing drops the declaration.
// This file is the declaration; how each placement gives the state is its
// driver's: compose mounts a volume (compose-state.mjs), Kubernetes a claim
// (manifest-state.mjs), a launch plan for a microvm or process refuses until
// the host runtime can give one (commands/runtime-plan.mjs), and every other
// placement is refused here, when cluster.toml is parsed (assertStates).
//
// The name is the state's, not the bundle's: renaming the bundle keeps its
// state, but on Kubernetes, where a bundle's claim is in a namespace of the
// bundle's name. A new name starts empty. A perTenant bundle keeps one per
// tenant, "<state>-<tenant>" (tenantStateName).
//
// It replaces a rule that gave state by name: compose mounted a store into
// the one bundle named "cloister-router", and one into each tenant's instance
// of every perTenant bundle, whether it kept anything or not, at the path a
// cluster-wide `[storage]` table named. The parser refuses that table and
// says which line keeps each store it gave (retiredStorageRefusal).

import { dnsLabelProblem } from "./names.mjs";

/**
 * Where every placement presents a bundle's state: where ley-line-open mounts
 * a microVM guest's state (confinement/v1 `guestState`), and the directory the
 * gateway's image keeps its Durable Object store in.
 */
export const STATE_PATH = "/data";

/** The placements that give a bundle its declared state (or, for microvm, refuse it by name in the plan). */
export const STATE_PLACEMENTS = Object.freeze(["compose", "microvm", "kubernetes"]);

/**
 * The bundle the retired rule mounted a store into by its name. Read only to
 * say what the retired rule gave, so that moving to a declaration loses none
 * of it: the parser names the line that keeps the store, and compose the
 * `mv` that keeps one under CLOISTER_DO_BIND. Nothing gives state by it.
 */
export const RETIRED_STORE_BUNDLE = "cloister-router";

/** Where the retired rule mounted a store when `[storage]` named no path. */
const RETIRED_DEFAULT_PATH = "/var/lib/cloister/do";

/** A bundle's declared state name, or "" for none. */
export function stateName(bundle) {
  const name = bundle?.kind?.external?.state;
  return typeof name === "string" ? name : "";
}

/**
 * The state a perTenant bundle's instance keeps for one tenant,
 * "<state>-<tenant>". Held to the rule its state's name is held to, since a
 * placement names a volume, a namespace or a claim by it.
 */
export function tenantStateName(bundle, tenant) {
  const name = `${stateName(bundle)}-${tenant}`;
  const problem = dnsLabelProblem(name);
  if (problem !== null) {
    throw new Error(
      `bundle ${JSON.stringify(bundle.name)} keeps state ${JSON.stringify(stateName(bundle))} for each tenant, and ` +
        `tenant ${JSON.stringify(tenant)}'s, ${JSON.stringify(name)}, ${problem}. A state's name is a DNS-1123 ` +
        `label (ADR-0078 §4): shorten the state's name or the tenant's`,
    );
  }
  return name;
}

/**
 * Refuse a state declaration no placement of the bundle can honour, a name
 * that is not a DNS-1123 label, and one state named by two bundles.
 *
 * The name is held to a DNS-1123 label because every placement's name for it
 * admits one: a compose volume, a ley-line-open state namespace
 * (`[a-z0-9][a-z0-9_-]*`, at most 64) and a Kubernetes claim. Two bundles
 * naming one state would be two processes writing one store at once, which
 * corrupts a SQLite file, and ley-line-open admits one guest per namespace.
 *
 * @param {Array<object>} bundles validated bundles (the parseTomlToCluster shape)
 */
export function assertStates(bundles) {
  const owners = new Map();
  for (const bundle of bundles) {
    const state = stateName(bundle);
    if (state === "") continue;
    const name = JSON.stringify(bundle.name);
    const problem = dnsLabelProblem(state);
    if (problem !== null) {
      throw new Error(
        `bundle ${name}: state ${JSON.stringify(state)} ${problem}. A state's name is a DNS-1123 label, ` +
          `which a compose volume, a microVM state namespace and a Kubernetes claim all admit (ADR-0078 §4)`,
      );
    }
    const other = owners.get(state);
    if (other !== undefined) {
      throw new Error(
        `bundles ${JSON.stringify(other)} and ${name} both declare state ${JSON.stringify(state)}: two processes ` +
          `would write one store at once. Each bundle keeps a state of its own (ADR-0078 §4)`,
      );
    }
    owners.set(state, bundle.name);
    for (const placement of bundle.placements ?? []) {
      if (STATE_PLACEMENTS.includes(placement.kind)) continue;
      throw new Error(
        `bundle ${name} declares state = ${JSON.stringify(state)}, and its "${placement.kind}" placement for env ` +
          `${JSON.stringify(placement.env)} does not give it one: of the placements, ${STATE_PLACEMENTS.map((k) => `"${k}"`).join(", ")} ` +
          `present a bundle's state at ${STATE_PATH} (ADR-0078 §4). Refusing rather than placing the bundle where what it ` +
          `keeps would end with each run`,
      );
    }
  }
}

/**
 * Why a `[storage]` table is refused (ADR-0078 §4), and which line keeps each
 * store it gave.
 *
 * It said where compose mounted the store the retired rule gave: the volume
 * "cloister-do" to the bundle named "cloister-router", and one volume per
 * tenant, "cloister-do-<bundle>-<tenant>", to each tenant's instance of a
 * perTenant bundle. Declaring `state = "cloister-do"` and
 * `state = "cloister-do-<bundle>"` keeps those volumes, under the names they
 * have. The table is refused whatever it holds, so a file written for the
 * retired rule is read once by a person before it is run without it.
 *
 * Reads the parsed TOML (`[bundles.external]` is `bundle.external`), before
 * anything else reads it.
 *
 * @param {object} raw the parsed cluster.toml, which writes `[storage]`
 * @returns {string} the refusal
 */
export function retiredStorageRefusal(raw) {
  const bundles = (Array.isArray(raw.bundles) ? raw.bundles : []).filter((b) => b?.kind === "external");
  const declared = (b) => typeof b?.external?.state === "string" && b.external.state !== "";
  const path = typeof raw.storage?.doStoragePath === "string" && raw.storage.doStoragePath !== ""
    ? raw.storage.doStoragePath
    : RETIRED_DEFAULT_PATH;
  const lines = [];
  for (const b of bundles) {
    if (declared(b)) continue;
    if (b.perTenant === true) {
      lines.push(
        `  bundle "${b.name}" is perTenant, and each tenant's instance was given a volume ` +
          `"cloister-do-${b.name}-<tenant>": write state = "cloister-do-${b.name}" in its [bundles.external] ` +
          `table to keep them`,
      );
    } else if (b.name === RETIRED_STORE_BUNDLE) {
      lines.push(
        `  bundle "${b.name}" was given the volume "cloister-do": write state = "cloister-do" in its ` +
          `[bundles.external] table to keep it`,
      );
    }
  }
  const head =
    `[storage] is retired (ADR-0078 §4): it said where compose mounted a store it gave by name, at ${path}. ` +
    `A bundle that keeps state declares it, and is given it at ${STATE_PATH} in every placement. Remove [storage]`;
  return lines.length === 0
    ? `${head}; it gave no bundle here a store that the bundle does not now declare.`
    : `${head}, and declare each store it gave that the bundle keeps:\n${lines.join("\n")}\n` +
        `The image then reads its state at ${STATE_PATH}, where it read ${path}.`;
}
