// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/input-connection.mjs — how cloister reaches an input: as its
// [inputs.<name>.connection] declares it (ADR-0051), or through the vault
// service it names (ADR-0092 §6).
//
// A connection is a transport, an endpoint and a credential, each a field of
// its own (ADR-0051 §1). Two programs read one: the parser holds every input
// to the rule below (toml-to-cluster.mjs), and the input resolver writes a uds
// connection's socket into the generated backend that dials it
// (resolve-inputs.mjs). The rule is stated once, here, so the two refuse the
// same connection in the same words (ADR-0051 §5).
//
// A vault service says all three of its server, so an input names the service
// and no part of a connection.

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
 * An input that names a vault service is reached through it alone, at the URL
 * the service declares (ADR-0092 §6), so a binding or a uds connection beside
 * it would be read by nothing.
 *
 * @param {{ name: string, connection?: object, serviceBinding?: string, urlBinding?: string, vaultService?: string }} input
 *   an InputSpec, as the parser or the resolver reads it
 * @returns {string|null}
 */
export function connectionProblem(input) {
  const who = `input ${JSON.stringify(input.name)}`;
  const transport = isTable(input.connection) ? transportOf(input) : "unset";
  const vaultService = input.vaultService ?? "";
  if (vaultService !== "") {
    const unread = ["serviceBinding", "urlBinding"].filter((field) => (input[field] ?? "") !== "");
    if (transport === "uds") unread.push("connection");
    if (unread.length > 0) {
      return (
        `${who} gives vaultService and ${unread.join(" and ")}: the vault makes its requests, at the URL the service ` +
        `${JSON.stringify(vaultService)} declares, so nothing would read ${unread.join(" or ")}. Give vaultService alone, ` +
        `or leave it out (ADR-0092 §6)`
      );
    }
  }
  if (!isTable(input.connection)) return null;
  const socketPath = input.connection.socketPath ?? "";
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
 * Why the vault service an input names cannot make its requests, or null for
 * one that can, and for an input that names none (ADR-0092 §6). The gateway
 * holds a backend cluster.toml declares to the last two when it reads its
 * declaration (`checkGateway`, src/manifest/check.ts). An input is held to
 * them where cluster.toml is read, by the name its operator gave it: its
 * backends have the names its server.json gives.
 *
 * @param {{ name: string, vaultService?: string }} input
 * @param {{ host: string | undefined, services: ReadonlyArray<{ name: string, credentialBinding: string }> }} cluster
 *   the bundle the input runs in, if it runs in one (`inputHosts`), and the vault services the gateway declares
 * @returns {string|null}
 */
export function vaultServiceProblem(input, { host, services }) {
  const vaultService = input.vaultService ?? "";
  if (vaultService === "") return null;
  const who = `input ${JSON.stringify(input.name)} names the vault service ${JSON.stringify(vaultService)}`;
  if (host !== undefined) {
    return (
      `${who}, and it runs in bundle ${JSON.stringify(host)} of this cluster. The vault asks a host outside, and the gateway ` +
      "reaches a bundle by a connection: give the input the connection's serviceBinding in place of vaultService, or, if it " +
      "runs outside the cluster, a name no bundle has and no tenancy.host (ADR-0092 §6)"
    );
  }
  const declared = services.find(({ name }) => name === vaultService);
  if (declared === undefined) {
    return (
      `${who}, which no [[gateway.vaultProxyServices]] entry declares ` +
      `(declared: ${services.map(({ name }) => name).sort().join(", ") || "none"}) (ADR-0092 §6)`
    );
  }
  if (declared.credentialBinding === "") {
    return (
      `${who}, which names no credentialBinding, so the vault has no credential to make its requests with: name the binding ` +
      "of the secret the input's server asks for (ADR-0092 §6)"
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
