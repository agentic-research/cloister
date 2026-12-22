// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/input-connection.mjs — how cloister reaches an input, as
// its [inputs.<name>.connection] declares it (ADR-0051).
//
// A connection is a transport, an endpoint and a credential, each a field of
// its own (ADR-0051 §1). Two programs read one: the parser holds every input
// to the rule below (toml-to-cluster.mjs), and the input resolver writes a uds
// connection's socket into the generated backend that dials it
// (resolve-inputs.mjs). The rule is stated once, here, so the two refuse the
// same connection in the same words (ADR-0051 §5).

import { CANONICAL_PATH_RULE, isCanonicalAbsolutePath } from "../canonical-path.mjs";
import { isTable } from "./toml-shape.mjs";

/**
 * The member of an input's transport union, or "unset" when it writes none.
 * The parser reads the union as capnp does (`{ uds: null }`), and the
 * resolver reads the word a file writes (`"uds"`).
 *
 * @param {{ name: string, connection: object }} input
 * @returns {string}
 */
function transportOf(input) {
  const t = input.connection.transport;
  if (t === undefined) return "unset";
  if (typeof t === "string") return t;
  const members = isTable(t) ? Object.keys(t) : [];
  if (members.length !== 1) {
    throw new Error(`input ${JSON.stringify(input.name)} declares connection.transport ${JSON.stringify(t)}, which is not one member of its union`);
  }
  return members[0];
}

/**
 * What is wrong with an input's connection, or null (ADR-0051 §5).
 *
 * A uds connection names the socket the companion dials, as a canonical
 * absolute path. There is no default socket, and falling back to mcpProxy
 * would turn the declared transport into another without a word. The path is
 * dialed as written, so a relative one would depend on where the companion
 * runs. No other transport dials a socket, so a socketPath beside one would be
 * read by nothing.
 *
 * @param {{ name: string, connection?: object }} input an InputSpec, as the parser or the resolver reads it
 * @returns {string|null}
 */
export function connectionProblem(input) {
  if (!isTable(input.connection)) return null;
  const transport = transportOf(input);
  const socketPath = input.connection.socketPath ?? "";
  const who = `input ${JSON.stringify(input.name)}`;
  if (transport === "uds") {
    if (socketPath === "") {
      return `${who} declares connection.transport = "uds" with no socketPath: a uds connection names the socket to dial (ADR-0051 §5)`;
    }
    if (!isCanonicalAbsolutePath(socketPath)) {
      return (
        `${who} declares connection.socketPath = ${JSON.stringify(socketPath)}, which is not a canonical absolute path: ` +
        `the socket is dialed as written, so name it ${CANONICAL_PATH_RULE} (ADR-0051 §5)`
      );
    }
    return null;
  }
  if (socketPath !== "") {
    return (
      `${who} declares connection.socketPath with transport = ${JSON.stringify(transport)}, which dials no socket: ` +
      `only a uds connection reads one. Write transport = "uds" beside it, or remove socketPath (ADR-0051 §5)`
    );
  }
  return null;
}

/**
 * The socket a uds connection dials, as written, or null for an input that
 * declares no uds connection. Throws what connectionProblem refuses.
 *
 * @param {{ name: string, connection?: object }} input
 * @returns {string|null}
 */
export function udsSocketPath(input) {
  const problem = connectionProblem(input);
  if (problem !== null) throw new Error(problem);
  return isTable(input.connection) && transportOf(input) === "uds" ? input.connection.socketPath : null;
}
