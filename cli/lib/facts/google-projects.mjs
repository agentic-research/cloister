// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The two names of a project of Google's: the ID its owner chose, and the
// number Google gave it (ADR-0074 §4, amendment of 2027-01-01).
//
// A plan names the project of a resource by its ID. The address of a Cloud Run
// service has the project's number, and the full name of a secret may have
// either. So that two texts differ does not say that two projects are meant.
// Which number is whose is known where the inputs show both of one project.

/** A project's number. Its ID "must start with a letter" (https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects). */
const NUMBER = /^[0-9]+$/;

/**
 * A function that gives a project by its ID or its number, as `{id, number}`,
 * each "" where the inputs do not show it. `shown` is the ID and the number of
 * each project that they show both of.
 */
export function projectsOf(shown) {
  const numbers = new Map(shown);
  const ids = new Map(shown.map(([id, number]) => [number, id]));
  return (name) => (NUMBER.test(name) ? { id: ids.get(name) ?? "", number: name } : { id: name, number: numbers.get(name) ?? "" });
}

/** Whether two are one project, or null where the inputs do not show enough to say. */
export function sameProject(a, b) {
  if (a.id !== "" && b.id !== "") return a.id === b.id;
  return a.number !== "" && b.number !== "" ? a.number === b.number : null;
}
