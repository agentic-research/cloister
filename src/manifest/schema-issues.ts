// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a value a capnp schema's generated zod refuses is refused for, read
// one way wherever such a value is read: cluster.toml's parser and the lock's
// reader (cli/lib/cluster/cluster-schema.mjs), and the gateway's declaration
// reader (src/manifest/declaration.ts).

/** An issue as zod reports it: a union's carries each member's issues. */
export interface SchemaIssue {
  readonly code: string;
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly errors?: readonly (readonly SchemaIssue[])[];
}

/** One problem with a value, at its path from the value's root. */
export interface ReadIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

/**
 * Each issue zod found, at its path from the value's root, read into the
 * member of each capnp union the value names.
 *
 * capnp's JSON writes a union as an object with one key, the member's name,
 * and the schema's zod holds each member as a strict object of that key. zod
 * reports a mistake inside the member as the union's own "Invalid input",
 * with each member's issues beside it, at paths inside the union; the member
 * the value names is the one whose issues say what is wrong, since every
 * other member reports the value's key as one it does not recognise, at the
 * union's own path. A value that names no member, or more than one, is
 * refused by the union's own issue.
 */
export function capnpIssues(issues: readonly SchemaIssue[], prefix: readonly PropertyKey[] = []): ReadIssue[] {
  return issues.flatMap((issue): ReadIssue[] => {
    const path = [...prefix, ...issue.path];
    if (issue.code === "invalid_union" && issue.errors !== undefined) {
      const named = issue.errors.filter(
        (member) => !member.some((i) => i.code === "unrecognized_keys" && i.path.length === 0),
      );
      if (named.length === 1) return capnpIssues(named[0], path);
    }
    return [{ path, message: issue.message }];
  });
}
