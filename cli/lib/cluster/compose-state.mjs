// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How compose gives a bundle the state it declares (ADR-0078 §4).
//
// What a state is, its name, and which placements give one are the
// declaration's (state.mjs). This is compose's part: a named volume of the
// state's name, or, when CLOISTER_DO_BIND names a host directory, that name's
// directory in it, mounted at STATE_PATH. One state is mounted into one
// service, and a bind root still holding what the retired rule kept is
// refused, naming the `mv` that keeps it.

import { join } from "node:path";

import { RETIRED_STORE_BUNDLE, STATE_PATH, stateName, tenantStateName } from "./state.mjs";

/**
 * The volume line that gives `bundle`'s service its state at STATE_PATH, or
 * null when the bundle declares none. A tenant's instance is given its
 * tenant's state (tenantStateName).
 *
 * @param {object} bundle the bundle the service runs
 * @param {{name: string}|null} tenant the tenant, for a perTenant instance
 * @param {string} service the compose service's name
 * @param {Map<string, string>} claims state name → the service that keeps it
 * @param {string} bindRoot the host directory CLOISTER_DO_BIND names, or ""
 * @param {(path: string) => boolean} [exists] looks up a host path; required with a bind root
 */
export function composeStateMount(bundle, tenant, service, claims, bindRoot, exists) {
  if (stateName(bundle) === "") return null;
  const name = tenant ? tenantStateName(bundle, tenant.name) : stateName(bundle);
  claimState(claims, name, service);
  if (bindRoot === "") return `${name}:${STATE_PATH}`;
  const problem = retiredBindProblem(bundle, tenant ? tenant.name : null, name, bindRoot, exists);
  if (problem !== null) throw new Error(`emit-compose: ${problem}`);
  return `${join(bindRoot, name)}:${STATE_PATH}`;
}

/**
 * Record that `owner` (a compose service) keeps state `name`, refusing one
 * state kept by two: a tenant's state, "<state>-<tenant>", can spell another
 * bundle's.
 *
 * @param {Map<string, string>} claims state name → the service that keeps it
 */
export function claimState(claims, name, owner) {
  const other = claims.get(name);
  if (other !== undefined && other !== owner) {
    throw new Error(
      `services ${JSON.stringify(other)} and ${JSON.stringify(owner)} would both keep state ${JSON.stringify(name)}: ` +
        `two processes would write one store at once. Rename one bundle's state (ADR-0078 §4)`,
    );
  }
  claims.set(name, owner);
}

/**
 * Why compose must not start an instance on `<bindRoot>/<name>`, or null.
 *
 * Under CLOISTER_DO_BIND the retired rule kept the store it gave a bundle in
 * a directory named for the bundle (`cloister-router`, or `<bundle>-<tenant>`
 * for a tenant's instance), and a declared state is kept in one named for the
 * state. When the first exists and the second does not, the instance would
 * start on an empty directory beside what it kept, so this says which `mv`
 * keeps it. The test is two directory lookups, nothing inferred.
 *
 * @param {object} bundle a bundle that declares state
 * @param {string|null} tenant the tenant's name, for a perTenant instance
 * @param {string} name the state's name for this instance
 * @param {string} bindRoot the host directory CLOISTER_DO_BIND names
 * @param {(path: string) => boolean} exists
 */
export function retiredBindProblem(bundle, tenant, name, bindRoot, exists) {
  const retired = tenant !== null
    ? `${bundle.name}-${tenant}`
    : bundle.name === RETIRED_STORE_BUNDLE ? RETIRED_STORE_BUNDLE : null;
  if (retired === null || retired === name) return null;
  const was = join(bindRoot, retired);
  const now = join(bindRoot, name);
  if (!exists(was) || exists(now)) return null;
  const who = tenant !== null
    ? `tenant ${JSON.stringify(tenant)}'s instance of bundle ${JSON.stringify(bundle.name)}`
    : `bundle ${JSON.stringify(bundle.name)}`;
  return (
    `${who} keeps state ${JSON.stringify(name)}, which CLOISTER_DO_BIND keeps at ${now}, and ${was} holds the ` +
    `store the retired rule gave it (ADR-0078 §4). Move it there (mv ${was} ${now}). Refusing rather than ` +
    `starting it on an empty directory beside what it kept`
  );
}
