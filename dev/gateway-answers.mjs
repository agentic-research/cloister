// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a gateway answers a caller with no lease, held to its declaration.
//
// `task smoke:compose-serves` asks it of each cluster it starts from the
// images its lock pins. The gate asks it of the code the image's build writes,
// serving this repository's cluster directory beside a stand-in for notme
// (gen/test/emit-workerd-code.test.mjs). So a change to one of these answers
// fails on the change that makes it, and not only where every image is run.
//
// It asks nothing with a lease: a cluster as this repository ships it pins no
// authority, so its gateway admits no call (ADR-0053). What a gateway lists
// for a caller it admits is held in the same two places.

import { request } from "node:http";
import { isDeepStrictEqual } from "node:util";

import { wholeAnswer } from "../lint/lib/whole-answer.mjs";

/**
 * What a route of each kind is asked: the request, the status it is answered
 * with, and what the content says, as `read` reads it. A route of a kind that
 * is not here is asked nothing.
 */
const QUESTIONS = {
  health: ({ path }) => ({ method: "GET", path, status: 200, says: "ok", read: (text) => JSON.parse(text).status }),
  // It lists a server for each backend that reaches one (src/routes/well-known-mcp-registry.ts).
  wellKnownMcpRegistry: ({ path }, routes) => ({
    method: "GET",
    path: `${path}/v0.1/servers`,
    status: 200,
    says: routes
      .flatMap(({ kind }) => kind.mcp?.backends ?? [])
      .filter(({ kind }) => kind.mcpProxy ?? kind.leylineNet)
      .map(({ name }) => `art.agentic-research/cloister/${name}`),
    read: (text) => JSON.parse(text).servers.map(({ server }) => server.name),
  }),
  // notme's own health: the gateway reaches another bundle through its binding.
  serviceBindingProxy: ({ path, kind }) =>
    kind.serviceBindingProxy.binding === "NOTME" ? { method: "GET", path: `${path}/health`, status: 200, says: "ok", read: (text) => text } : [],
  // Refused: the gateway has no authority's CA bundle to check a lease against.
  mcp: ({ path }) => ({
    method: "POST",
    path,
    message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    status: 503,
    says: { code: -32005, message: "CA bundle unavailable" },
    read: (text) => JSON.parse(text).error,
  }),
};

/** The answer of the gateway at `address` to a question's request. */
function ask(address, { method, path, message }) {
  const [base, socketPath] = address.startsWith("unix:") ? ["http://localhost", address.slice("unix:".length)] : [address];
  const headers = message ? { "content-type": "application/json" } : {};
  const asked = request(new URL(path, base), { socketPath, method, headers, signal: AbortSignal.timeout(10_000) });
  return wholeAnswer(asked.end(message && JSON.stringify(message)));
}

/** Whether `text` says what `question` expects of it. Content `read` cannot read says something else. */
function expected({ says, read }, text) {
  try {
    return isDeepStrictEqual(read(text), says);
  } catch {
    return false;
  }
}

/**
 * Ask the gateway at `address`, an http URL, or `unix:` and a socket's path,
 * what it answers with no lease at each route its declaration gives it, and
 * say of each answer whether it is the one it should give.
 *
 * @param {string} address
 * @param {{ routes: { path: string, kind: Record<string, any> }[] }} declaration
 * @returns {Promise<{ ok: boolean, line: string }[]>}
 */
export async function answersWithNoLease(address, { routes }) {
  const answers = [];
  for (const question of routes.flatMap((route) => QUESTIONS[Object.keys(route.kind)[0]]?.(route, routes) ?? [])) {
    const asked = `with no lease, ${question.method} ${question.path} is`;
    try {
      const { status, text } = await ask(address, question);
      const ok = status === question.status && expected(question, text);
      const said = ok ? "" : ` ${JSON.stringify(text.slice(0, 200))}, not ${question.status} saying ${JSON.stringify(question.says)}`;
      answers.push({ ok, line: `${asked} answered ${status}${said}` });
    } catch (error) {
      answers.push({ ok: false, line: `${asked} not answered: ${error.cause?.message ?? error.code}` });
    }
  }
  return answers;
}
