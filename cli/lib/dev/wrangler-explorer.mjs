// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a Worker's port answers beside the Worker, where wrangler serves it
// (ADR-0042, amended 2027-01-01).
//
// `wrangler dev` serves its local explorer at each Worker's own port, beneath
// `/cdn-cgi/`, unless X_LOCAL_EXPLORER is "false". It is a page, and the API
// the page calls, that list what the Worker is bound to, read it and change
// it: a Durable Object's tables take any SQL. It asks for no credential, where
// the gateway's own routes ask for a lease (ADR-0053). So each `wrangler dev`
// that cloister starts is told to serve none.
//
// cli/test/harness/run-wrangler.test.mjs asks the pinned wrangler both ways.

/** The variable wrangler reads it from: "true" or "false", and on where it is not set. */
const VARIABLE = "X_LOCAL_EXPLORER";

/**
 * The explorer's setting for a `wrangler dev` whose shell holds `env`: off,
 * unless that shell says otherwise.
 *
 * A run hands no variable of its operator's on, so it asks for an empty shell's
 * (`WRANGLER_RUN_SETTINGS`, cli/lib/harness/environment.mjs). A developer's
 * launcher asks for its own shell's, which may turn the explorer on.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export const explorerSetting = (env) => ({ [VARIABLE]: env[VARIABLE] ?? "false" });
