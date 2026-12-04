// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A plan's changes, for a test that builds or rewrites a plan (ADR-0073,
// amendment of 2026-12-04).
//
// The importer refuses a plan that describes no change for a planned
// resource: a plan's changes say what it knows only after apply, and without
// them nothing absent can be told from unknown. A test about what a resource
// holds gives it a change that knows every value before apply. A test about
// what is not known yet writes `after_unknown` itself.

/** A change for `resource` whose `after_unknown` is as given: by default, one that knows every value before apply. */
export const changeOf = (resource, afterUnknown = {}) => ({
  address: resource.address,
  mode: resource.mode ?? "managed",
  type: resource.type,
  name: resource.name,
  change: { after_unknown: afterUnknown },
});

/**
 * `doc`, given a change that knows every value before apply for each managed
 * resource it plans and describes no change for. The changes it has are kept,
 * and a change for a resource it no longer plans is dropped. Returns `doc`.
 */
export function withChanges(doc) {
  const planned = [];
  const walk = (module) => {
    for (const resource of module?.resources ?? []) if (resource?.mode === "managed") planned.push(resource);
    for (const child of module?.child_modules ?? []) walk(child);
  };
  walk(doc.planned_values?.root_module);
  const addresses = new Set(planned.map((r) => r.address));
  const kept = (doc.resource_changes ?? []).filter((c) => addresses.has(c.address));
  const has = new Set(kept.map((c) => c.address));
  doc.resource_changes = [...kept, ...planned.filter((r) => !has.has(r.address)).map((r) => changeOf(r))];
  return doc;
}
