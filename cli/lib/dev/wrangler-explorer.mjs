// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What wrangler serves at a Worker's port beside the Worker, and keeps of each
// request it answers (ADR-0042, amended twice 2027-01-01).
//
// `wrangler dev` serves its local explorer at each Worker's own port, beneath
// `/cdn-cgi/`, unless X_LOCAL_EXPLORER is "false". It is a page, and the API
// the page calls, that list what the Worker is bound to, read it and change
// it: a Durable Object's tables take any SQL. It asks for no credential, where
// the gateway's own routes ask for a lease (ADR-0053).
//
// What the explorer shows of past requests wrangler keeps beside the Worker's
// stores, in its state directory, unless X_LOCAL_OBSERVABILITY is "false": the
// URL of each request and of each `fetch` the Worker makes, and each line it
// logs. A URL is kept whole, and the vault writes a credential into one where
// its service takes it there (`queryParam`, ADR-0082).
//
// So each `wrangler dev` that cloister starts is told to do neither.
// cli/test/harness/run-wrangler.test.mjs asks the pinned wrangler both ways.

/** What wrangler reads each from: "true" or "false", and on where it is not set. */
const EXPLORER = "X_LOCAL_EXPLORER";
const RECORD = "X_LOCAL_OBSERVABILITY";

/**
 * The explorer's settings for a `wrangler dev` whose shell holds `env`: off,
 * unless that shell says otherwise, and so is the record it shows, which
 * follows the explorer where the shell does not say.
 *
 * A run hands no variable of its operator's on, so it asks for an empty shell's
 * (`WRANGLER_RUN_SETTINGS`, cli/lib/harness/environment.mjs). A developer's
 * launcher asks for its own shell's, which may turn the explorer on.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function explorerSettings(env) {
  const explorer = env[EXPLORER] ?? "false";
  return { [EXPLORER]: explorer, [RECORD]: env[RECORD] ?? explorer };
}
