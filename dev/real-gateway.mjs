// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/real-gateway.mjs — what the checks that start a real gateway share: how they run
// `cloister` and say what they found, the authority that stands in notme's place, and the
// calls of a caller whom that authority's lease admits. dev/compose-serves.mjs starts the
// clusters this repository ships under compose, and dev/lowered-gateway.mjs places this
// checkout's gateway on Kubernetes.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { COMPOSE_ENV } from "../cli/lib/cluster/connections.mjs";
import { windowAt } from "../test/helpers/lease-cert.ts";
import { signedMcpRequest } from "../test/helpers/signed-request.ts";
import { pythonImage } from "./python-image.mjs";

const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "bin/cloister.mjs");
/** Runs the authority's page. */
export const PYTHON = await pythonImage();
// Serves the CA bundle its environment holds at the path a gateway asks its
// notme for it (NOTME_BUNDLE_PATH, src/storage/notme-bundle-fetcher.ts).
const AUTHORITY = `
import http.server, os
class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        page = os.environ["CA_BUNDLE"].encode() if self.path == "/internal/ca-bundle" else b""
        self.send_response(200 if page else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(page)))
        self.end_headers()
        self.wfile.write(page)
http.server.ThreadingHTTPServer(("0.0.0.0", 8788), Page).serve_forever()
`;

/** How the check `name` says what it found: `check` a line that holds or does not, and `ended` its last line and its exit status. */
export function reportOf(name) {
  const failures = [];
  const say = (line) => console.log(`${name}: ${line}`);
  const check = (ok, line) => {
    if (ok) return say(`ok    ${line}`);
    console.error(`${name}: FAIL: ${line}`);
    failures.push(line);
  };
  const ended = (passed) => {
    if (failures.length > 0) {
      console.error(`${name}: ${failures.length} of its checks failed:\n${failures.map((line) => `  - ${line.split("\n")[0]}`).join("\n")}`);
      return 1;
    }
    say(`PASS: ${passed}`);
    return 0;
  };
  return { say, check, failures, ended };
}

/** Runs the CLI in the cluster's directory `dir`, shows what it says, and throws where it fails. */
export const cloisterIn = (dir, env = process.env) => (...args) => {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, cwd: dir });
  const said = `${run.stdout}${run.stderr}`.trim();
  if (said) console.log(said.replace(/^/gm, "    | "));
  if (run.status !== 0) throw new Error(`cloister ${args.slice(0, 2).join(" ")} ended with ${run.status}`);
};

/** What `ask` answers once `enough` holds of it, or its last answer when `ms` have passed. */
export async function until(ms, ask, enough) {
  for (const deadline = Date.now() + ms; ; await new Promise((done) => setTimeout(done, 1000))) {
    const answer = await ask();
    if (enough(answer) || Date.now() > deadline) return answer;
  }
}

/** GET a page of the gateway at `address`: its status and its text, or why there is none. */
export async function page(address, path) {
  try {
    const answer = await fetch(`${address}${path}`, { signal: AbortSignal.timeout(10_000) });
    return { status: answer.status, text: await answer.text() };
  } catch (error) {
    return { status: 0, text: String(error.cause ?? error) };
  }
}

/**
 * The declaration with an authority of the check's in its notme's place: the
 * bundle the gateway's host reaches under NOTME serves `bundle`, a CA bundle's
 * text, and the host is given the authority's public key, `key`, as an
 * operator gives it one.
 */
export function withAuthority(document, hostName, { key, bundle }) {
  const host = document.bundles.find(({ name }) => name === hostName);
  const { connection } = host.external.env.find(({ name }) => name === "NOTME");
  const { targets } = document.connections.find(({ from, name }) => from === hostName && name === connection);
  const notme = document.bundles.find(({ name }) => name === targets.find(({ env }) => env === COMPOSE_ENV).bundle);
  notme.external = { ...notme.external, image: PYTHON, args: ["python3", "-c", AUTHORITY], env: [{ name: "CA_BUNDLE", value: bundle }] };
  host.external.env.push({ name: "INTERLACE_ROOT_PUBKEY", value: key });
  return document;
}

/** What two of the gateway's own tools answer once each has done its work, in the order they are called: one writes a bead, and one finds it. */
export const TITLE = "a check of a real gateway writes a bead";
export const BEADS = [
  ["bead_create", { repo: "greet", title: TITLE }, (said) => said.includes(TITLE)],
  ["bead_search", { repo: "greet", query: TITLE }, (said) => said.includes(TITLE)],
];

/**
 * A caller of the gateway at `address` whom a lease of `authority`'s admits:
 * `ask` makes one request and gives the message that answers it, and `does`
 * calls one tool, as a row of BEADS says, and gives whether it did its work,
 * and what it said.
 */
export function callerOf(address, authority) {
  const ask = async (method, params) => {
    const { request } = await signedMcpRequest({
      url: `${address}/mcp`, method, params, tsMs: Date.now(), nonce: randomBytes(16),
      certB64: await authority.mint({ scope: "*" }, windowAt(Date.now(), 300)),
    });
    const answer = await fetch(request, { signal: AbortSignal.timeout(60_000) });
    return JSON.parse(await answer.text());
  };
  const does = async ([name, args, done]) => {
    const { result, error } = await ask("tools/call", { name, arguments: args });
    const said = (result?.content ?? []).map(({ text }) => text ?? "").join("\n");
    return { ok: error === undefined && result.isError !== true && done(said), line: `${name} ${JSON.stringify(args)} answers ${JSON.stringify(error ?? said).slice(0, 400)}` };
  };
  return { ask, does };
}

/** The names of the tools a listing holds, sorted. */
export const namesIn = ({ result }) => (result?.tools ?? []).map(({ name }) => name).sort();
