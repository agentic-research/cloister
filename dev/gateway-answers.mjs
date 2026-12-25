#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask the gateway of this repository's cluster what it answers a caller with
// no lease, and say which answers are not the ones it should give.
//
//   node dev/gateway-answers.mjs http://localhost:8787
//   node dev/gateway-answers.mjs unix:/tmp/gateway.sock
//
// `task cluster:test` asks this of the cluster it started. The gate asks it
// of the code the image's build writes, serving the same cluster directory
// beside a stand-in for notme (gen/test/emit-workerd-code.test.mjs). So a
// change to one of these answers fails on the change that makes it, not in a
// later run that needs every image.
//
// It asks nothing with a lease: this cluster's gateway pins no authority, so
// it admits no call (ADR-0053). What a gateway lists for a caller it admits
// is held in that same test file, from stand-in servers, and by `task smoke`,
// from ley-line-open's and mache's own.
//
// Exits 0 when every answer is the expected one, 1 when one is not, and 2
// when it is given no address.

import { readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { GATEWAY_DIRECTORY, GATEWAY_FILES } from "../cli/lib/cluster/gateway-host.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const declaration = JSON.parse(readFileSync(join(ROOT, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8"));

/** The names the registry lists: one for each backend that reaches an MCP server (src/routes/well-known-mcp-registry.ts). */
const servers = declaration.routes
  .flatMap(({ kind }) => kind.mcp?.backends ?? [])
  .filter(({ kind }) => kind.mcpProxy ?? kind.leylineNet)
  .map(({ name }) => `art.agentic-research/cloister/${name}`);

/** Each request, the status it is answered with, and what the content says (`read`). */
const QUESTIONS = [
  { method: "GET", path: "/health", status: 200, says: "ok", read: (text) => JSON.parse(text).status },
  {
    method: "GET", path: "/.well-known/mcp-registry/v0.1/servers", status: 200, says: servers,
    read: (text) => JSON.parse(text).servers.map(({ server }) => server.name),
  },
  // notme's own health: the gateway reaches another bundle through its binding.
  { method: "GET", path: "/identity/health", status: 200, says: "ok", read: (text) => text },
  // Refused: the gateway has no authority's CA bundle to check a lease against.
  {
    method: "POST", path: "/mcp", message: { jsonrpc: "2.0", id: 1, method: "tools/list" }, status: 503, says: "CA bundle unavailable",
    read: (text) => JSON.parse(text).error.message,
  },
];

/** The status and the content that the server at `address`, an http URL, or `unix:` and a socket's path, answers a request with. */
function ask(address, { method, path, message }) {
  return new Promise((done, fail) => {
    const [base, socketPath] = address.startsWith("unix:") ? ["http://localhost", address.slice("unix:".length)] : [address];
    const headers = message ? { "content-type": "application/json" } : {};
    const asked = request(new URL(path, base), { socketPath, method, headers, signal: AbortSignal.timeout(10_000) }, (answer) => {
      const chunks = [];
      answer.on("data", (chunk) => chunks.push(chunk));
      answer.on("error", fail);
      answer.on("end", () => done({ status: answer.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    asked.on("error", fail);
    asked.end(message && JSON.stringify(message));
  });
}

/** Whether `text` says what `question` expects of it. Content `read` cannot read says something else. */
function expected({ says, read }, text) {
  try {
    return isDeepStrictEqual(read(text), says);
  } catch {
    return false;
  }
}

const [address] = process.argv.slice(2);
if (address === undefined) {
  console.error("usage: node dev/gateway-answers.mjs http://localhost:8787 | unix:<socket path>");
  process.exit(2);
}
for (const question of QUESTIONS) {
  const asked = `${question.method} ${question.path}`;
  try {
    const { status, text } = await ask(address, question);
    if (status === question.status && expected(question, text)) {
      console.log(`ok    ${asked}`);
      continue;
    }
    console.log(`FAIL  ${asked} is answered ${status} ${JSON.stringify(text.slice(0, 200))}, not ${question.status} saying ${JSON.stringify(question.says)}`);
  } catch (error) {
    console.log(`FAIL  ${asked} is not answered: ${error.cause?.message ?? error.code}`);
  }
  process.exitCode = 1;
}
