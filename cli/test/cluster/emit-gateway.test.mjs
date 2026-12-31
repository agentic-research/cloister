// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gateway/gateway.json, the gateway's declaration (ADR-0090): what `cloister
// cluster generate` renders from cluster.toml and cluster.lock.toml, and what
// it refuses. Each case runs the path a user takes, `generateClusterArtifacts`
// on a directory, and reads the file back with the function the gateway reads
// it with when it starts.
//
// These cases came from the tests of the pipeline ADR-0090 retired
// (build-manifest.mjs and emit-cloister-capnp.mjs), restated on the
// declaration the gateway now reads.
//
// Run with: node --test cli/test/cluster/emit-gateway.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import {
  GATEWAY_DECLARATION,
  loadGatewayCode,
  lockedGeneratedBackends,
  minimalForm,
} from "../../lib/cluster/emit-gateway.mjs";
import { ClusterGenerationError, generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { LOCK_SCHEMA, readLock } from "../../lib/cluster/lockfile.mjs";
import { stringsIn } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// ── Directories ───────────────────────────────────────────────────────────

function clusterDir(files, t) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-gateway-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/**
 * Generate `files` as `cloister cluster generate` does: the file it writes,
 * as text and as data, and what the gateway reads from it.
 */
async function generated(files, t) {
  const dir = clusterDir(files, t);
  const warnings = [];
  await generateClusterArtifacts({ root: dir, env: {}, warn: (line) => warnings.push(line) });
  const text = readFileSync(join(dir, GATEWAY_DECLARATION), "utf8");
  const written = JSON.parse(text);
  const { readGatewayDeclaration, toolSchemas } = await loadGatewayCode();
  return { dir, text, written, gateway: readGatewayDeclaration(written, toolSchemas), warnings };
}

/** Whether any key or string value of the declaration `written` holds `word`. */
const mentions = (written, word) => stringsIn(written).some((s) => s.includes(word));

/** The message `cloister cluster generate` refuses `files` with. Nothing is written. */
async function refusal(files, t) {
  const dir = clusterDir(files, t);
  let caught;
  try {
    await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ClusterGenerationError, `expected a refusal, got ${caught ?? "none"}`);
  assert.equal(existsSync(join(dir, GATEWAY_DECLARATION)), false, "a refused declaration is not written");
  return caught.message;
}

// ── cluster.toml and cluster.lock.toml ────────────────────────────────────

const HEALTH = `
[[routes]]
kind = "health"
path = "/health"
`;
const MCP = `
[[routes]]
kind = "mcp"
path = "/mcp"

[routes.mcp]
`;
const VAULT_ROUTE = `
[[routes]]
kind = "vaultProxy"
path = "/vault/proxy"

[routes.vaultProxy]
bundleIdName = ""
`;
const clusterToml = (...parts) => `[metadata]\nname = "gateway-test"\nversion = "0.0.0"\n${parts.join("")}`;
const lockToml = (...rows) => `schema = "${LOCK_SCHEMA}"\n${rows.join("")}`;

/**
 * The cluster.toml of `parts` and its lock, whose generated backends are
 * `rows`: each input the rows name is declared, reached as its row says, and
 * has a row of its own, as the resolver writes them (ADR-0026).
 */
function locked(parts, rows) {
  const inputs = new Map(parseToml(rows.join("")).generatedBackends.map((row) => [row.input, row]));
  const source = (name) => `file:///${name}/server.json`;
  const declared = [...inputs].map(([name, { urlBinding = "", serviceBinding = "", vaultService = "", socketPath = "" }]) => [
    `\n[inputs.${name}]`, `ref = "${source(name)}"`,
    ...(urlBinding === "" ? [] : [`urlBinding = "${urlBinding}"`]),
    ...(serviceBinding === "" ? [] : [`serviceBinding = "${serviceBinding}"`]),
    ...(vaultService === "" ? [] : [`vaultService = "${vaultService}"`]),
    ...(socketPath === "" ? [] : [`[inputs.${name}.connection]`, 'transport = "uds"', `socketPath = "${socketPath}"`]),
    "",
  ].join("\n"));
  const recorded = [...inputs.keys()].map((name) => `\n[inputs.${name}]\nref = "${source(name)}"\nfetchedFrom = "${source(name)}"\n`);
  return { "cluster.toml": clusterToml(...parts, ...declared), "cluster.lock.toml": lockToml(...recorded, ...rows) };
}

const VALID_ROW = `
[[generatedBackends]]
input = "llo"
name = "probe"
handlesPrefix = "probe_"
stripPrefix = ""
urlBinding = "LLO_MCP_URL"
serviceBinding = ""
dynamicTools = true
requiresSession = false
claims = ["probe_a_tool"]
`;

const generatedRow = ({ input, name, handlesPrefix, stripPrefix = "", claims, urlBinding = "LLO_MCP_URL", serviceBinding = "LSP_MCP" }) => `
[[generatedBackends]]
input = "${input}"
name = "${name}"
handlesPrefix = "${handlesPrefix}"
stripPrefix = "${stripPrefix}"
claims = [${claims.map((c) => `"${c}"`).join(", ")}]
dynamicTools = true
urlBinding = "${urlBinding}"
serviceBinding = "${serviceBinding}"
`;

const mcpBackends = (gateway) => gateway.routes.find((r) => "mcp" in r.kind).kind.mcp.backends;
const backendNamed = (gateway, name) => mcpBackends(gateway).find((b) => b.name === name);

// ── A [[generatedBackends]] row is read by its schema (cloister-71a9f4) ──
//
// Each field was once read as `typeof x === "string" ? x : ""`, which made a
// typo'd key (`handlesPrefixx`) and a wrong type (`handlesPrefix = 42`) both
// read as a legitimate empty prefix: a clean build, and a backend matching
// nothing. A row is now read by `struct GeneratedBackend` in
// manifest/cluster.capnp, as schema-bridge generates it, where every command
// reads the lock (`heldLock`), so `cluster generate` refuses it as each does.

test("a well-formed row is an mcpProxy backend on /mcp, with the fields the row writes", async (t) => {
  const { gateway } = await generated(locked([HEALTH, MCP], [VALID_ROW]), t);
  const backend = backendNamed(gateway, "probe");
  assert.equal(backend.handlesPrefix, "probe_");
  assert.deepEqual(Object.keys(backend.kind), ["mcpProxy"]);
  const proxy = backend.kind.mcpProxy;
  assert.equal(proxy.urlBinding, "LLO_MCP_URL");
  assert.equal(proxy.serviceBinding, "");
  assert.equal(proxy.dynamicTools, true);
  assert.equal(proxy.requiresSession, false);
  assert.equal(proxy.stripPrefix, "");
  assert.deepEqual(proxy.claims, ["probe_a_tool"]);
  // Its tools are listed from the upstream when the gateway runs.
  assert.deepEqual(proxy.tools, []);
});

test("a row that leaves fields out takes the schema's defaults, so a lock written before a field existed still reads", async (t) => {
  // handlesPrefix is written because a row with neither a prefix nor claims
  // is unroutable, and serviceBinding because one that names no binding has no
  // upstream. Each is refused on its own grounds (below).
  const row = `\n[[generatedBackends]]\ninput = "llo"\nname = "probe"\nhandlesPrefix = "probe_"\nserviceBinding = "LSP_MCP"\n`;
  const { gateway } = await generated(locked([HEALTH, MCP], [row]), t);
  const proxy = backendNamed(gateway, "probe").kind.mcpProxy;
  // cluster.capnp defaults `dynamicTools` to true, not to its type's zero.
  assert.equal(proxy.dynamicTools, true);
  assert.deepEqual(proxy.claims, []);
  assert.equal(proxy.urlBinding, "");
});

for (const [what, from, to, message] of [
  ["a typo'd field name", "handlesPrefix =", "handlesPrefixx =", 'generatedBackends.0: Unrecognized key: "handlesPrefixx"'],
  ["`claim` for `claims`", "claims =", "claim =", 'generatedBackends.0: Unrecognized key: "claim"'],
  ["a handlesPrefix that is not a string", 'handlesPrefix = "probe_"', "handlesPrefix = 42", "generatedBackends.0.handlesPrefix: Invalid input: expected string, received number"],
  ["a claims that is not an array", 'claims = ["probe_a_tool"]', 'claims = "probe_a_tool"', "generatedBackends.0.claims: Invalid input: expected array, received string"],
  ["a claim that is not a string", 'claims = ["probe_a_tool"]', 'claims = ["probe_a_tool", 7]', "generatedBackends.0.claims.1: Invalid input: expected string, received number"],
  ["a dynamicTools that is a string", "dynamicTools = true", 'dynamicTools = "false"', "generatedBackends.0.dynamicTools: Invalid input: expected boolean, received string"],
  ["a kind no backend is", 'serviceBinding = ""', 'serviceBinding = ""\nkind = "tcp"', 'generatedBackends.0.kind: Invalid option: expected one of "mcpProxy"|"udsForward"'],
  ["a socket on a row reached by a binding", 'serviceBinding = ""', 'serviceBinding = ""\nsocketPath = "/run/probe.sock"',
    '[[generatedBackends]] row 1 (name "probe"): it writes socketPath, which only a udsForward row reads, and it is an mcpProxy row (it names no kind)'],
]) {
  test(`${what} in a row is refused, naming the lock and the row`, async (t) => {
    const lock = VALID_ROW.replace(from, () => to);
    assert.notEqual(lock, VALID_ROW, `the case must change the row: ${from}`);
    const files = { "cluster.toml": clusterToml(HEALTH, MCP), "cluster.lock.toml": lockToml(lock) };
    const text = await refusal(files, t);
    assert.ok(text.includes(`cluster.lock.toml is not read: no writer of the lock writes this row`), text);
    assert.ok(text.includes(`\n  - ${message}\n`), text);
  });
}

test("a row with no name is refused rather than left out", async (t) => {
  const row = `\n[[generatedBackends]]\ninput = "llo"\nhandlesPrefix = "probe_"\n`;
  const text = await refusal({ "cluster.toml": clusterToml(HEALTH, MCP), "cluster.lock.toml": lockToml(row) }, t);
  assert.ok(text.includes("cluster.lock.toml is not read: "), text);
  assert.ok(text.includes("\n  - [[generatedBackends]] row 1: it names no backend\n"), text);
});

test("the shipped cluster.lock.toml's rows read", async () => {
  // The shape must be one the real lock has, or the check refuses nothing
  // anyone writes.
  const path = join(ROOT, "cluster.lock.toml");
  const rows = await lockedGeneratedBackends(readLock(path), path);
  assert.ok(rows.length > 0, "the shipped lock generates backends");
  for (const row of rows) assert.notEqual(row.name, "");
});

test("no lock reads as no rows", async (t) => {
  const path = join(clusterDir({}, t), "cluster.lock.toml");
  assert.equal(readLock(path), null);
  // Each caller reads a lock that is not there as one with no rows.
  assert.deepEqual(await lockedGeneratedBackends(readLock(path) ?? {}, path), []);
});

// ── The lock's backends on the /mcp route (cloister-05334b) ──────────────

test("an /mcp route with no backends gets one per row, each with the row's bindings and claims", async (t) => {
  const { gateway, warnings } = await generated(locked([HEALTH, MCP], [
    generatedRow({ input: "llo", name: "lsp", handlesPrefix: "lsp_", claims: ["lsp_hover", "lsp_defs"] }),
    generatedRow({ input: "llo", name: "lifecycle", handlesPrefix: "", claims: ["status", "enrich", "reparse"] }),
  ]), t);
  assert.deepEqual(warnings, []);
  assert.deepEqual(mcpBackends(gateway).map((b) => b.name), ["lsp", "lifecycle"]);
  const lsp = backendNamed(gateway, "lsp");
  assert.equal(lsp.handlesPrefix, "lsp_");
  assert.equal(lsp.kind.mcpProxy.urlBinding, "LLO_MCP_URL");
  assert.equal(lsp.kind.mcpProxy.serviceBinding, "LSP_MCP");
  assert.equal(lsp.kind.mcpProxy.dynamicTools, true);
  assert.deepEqual(lsp.kind.mcpProxy.claims, ["lsp_hover", "lsp_defs"]);
  // A group with no advertised prefix dispatches by its claims (cloister-8ede3f).
  assert.deepEqual(backendNamed(gateway, "lifecycle").kind.mcpProxy.claims, ["status", "enrich", "reparse"]);
});

test("a row with no prefix and no claims is refused where it is generated, not when the gateway starts (cloister-3b8cd6)", async (t) => {
  // The shape `cloister cluster resolve` writes for a server.json with no
  // _meta.art.cloister/v1 groups.
  const text = await refusal(locked([HEALTH, MCP], [
    generatedRow({ input: "canonical-hours", name: "canonical-hours", handlesPrefix: "", claims: [], serviceBinding: "" }),
  ]), t);
  assert.match(text, /backend "canonical-hours" has dynamicTools=true but empty handlesPrefix AND empty claims/);
});

test("a backend cluster.toml declares under a generated row's name is replaced by the generated one, with a warning naming it", async (t) => {
  const declared = `
[[routes.mcp.backends]]
handlesPrefix = "lsp_"
kind = "mcpProxy"
name = "lsp"

[routes.mcp.backends.mcpProxy]
urlBinding = "HAND_BINDING"
dynamicTools = false
`;
  const { gateway, written, warnings } = await generated(locked([HEALTH, MCP, declared], [
    generatedRow({ input: "llo", name: "lsp", handlesPrefix: "lsp_", claims: ["lsp_hover", "lsp_defs"] }),
  ]), t);
  assert.deepEqual(mcpBackends(gateway).map((b) => b.name), ["lsp"]);
  const proxy = backendNamed(gateway, "lsp").kind.mcpProxy;
  assert.equal(proxy.urlBinding, "LLO_MCP_URL");
  assert.equal(proxy.dynamicTools, true);
  assert.equal(mentions(written, "HAND_BINDING"), false, "the declared backend does not survive");
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /backend "lsp" is declared in cluster\.toml and generated by cluster\.lock\.toml; the generated one is used/);
});

test("two inputs generating a backend of one name both keep it: the later input's is named <input>/<name> (cloister-2d987e)", async (t) => {
  // meta-groups.md makes a group's name unique only within one server.json.
  // Keyed by name alone, mache's "lsp" replaced llo's, and llo's tools left
  // the gateway with no build failure.
  const { gateway, warnings } = await generated(locked([HEALTH, MCP], [
    generatedRow({ input: "llo", name: "lsp", handlesPrefix: "lsp_", claims: ["lsp_hover", "lsp_defs"] }),
    generatedRow({ input: "mache", name: "lsp", handlesPrefix: "mache_", stripPrefix: "mache_", claims: ["get_type_info", "get_diagnostics"], urlBinding: "MACHE_MCP_URL", serviceBinding: "MACHE_MCP" }),
  ]), t);
  assert.deepEqual(mcpBackends(gateway).map((b) => b.name), ["lsp", "mache/lsp"]);
  assert.deepEqual(backendNamed(gateway, "lsp").kind.mcpProxy.claims, ["lsp_hover", "lsp_defs"]);
  assert.deepEqual(backendNamed(gateway, "mache/lsp").kind.mcpProxy.claims, ["get_type_info", "get_diagnostics"]);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /generated backend "lsp" comes from input "llo" and input "mache"; the second is named "mache\/lsp"/);
});

// ADR-0051 §3: an input whose connection is a unix socket writes a udsForward
// row. The lock declares it, so it reads, and the gateway could not list the
// backend's tools, so generate refuses it by its input.
test("a udsForward row reads, and generate refuses it by its input rather than render a backend that lists no tool", async (t) => {
  const row = `
[[generatedBackends]]
input = "local"
name = "local"
handlesPrefix = ""
claims = []
dynamicTools = true
kind = "udsForward"
socketPath = "/run/local/mcp.sock"
`;
  const files = locked([HEALTH, MCP], [row]);
  const dir = clusterDir(files, t);
  const path = join(dir, "cluster.lock.toml");
  assert.deepEqual(
    (await lockedGeneratedBackends(readLock(path), path)).map(({ kind, socketPath }) => ({ kind, socketPath })),
    [{ kind: "udsForward", socketPath: "/run/local/mcp.sock" }],
  );
  const text = await refusal(files, t);
  assert.ok(!text.includes("is not read"), text);
  assert.ok(text.includes('cluster.lock.toml generates backend "local" for input "local", whose connection is a unix socket (ADR-0051 §3), and the gateway cannot list that backend\'s tools'), text);
});

test("a row whose input gives no name its tools are reached by is refused by its input, and one that gives either is taken", async (t) => {
  const row = (bindings) => generatedRow({ input: "tools", name: "a-group", handlesPrefix: "group_", claims: ["group_one"], ...bindings });
  const text = await refusal(locked([HEALTH, MCP], [row({ urlBinding: "", serviceBinding: "" })]), t);
  assert.ok(text.endsWith(
    'cluster.toml: cluster.lock.toml generates backend "a-group" for input "tools", which does not say how its tools are ' +
    "reached: it gives neither serviceBinding, the service binding workerd reaches them through, nor urlBinding, the " +
    "variable that holds their URL on Cloudflare (ADR-0005, amended 2026-12-27), nor vaultService, the vault service that " +
    "makes its requests (ADR-0092 §6)",
  ), text);
  for (const names of [{ urlBinding: "", serviceBinding: "TOOLS" }, { urlBinding: "TOOLS_URL", serviceBinding: "" }]) {
    const { gateway } = await generated(locked([HEALTH, MCP], [row(names)]), t);
    const { urlBinding, serviceBinding } = backendNamed(gateway, "a-group").kind.mcpProxy;
    assert.deepEqual({ urlBinding, serviceBinding }, names);
  }
});

test("a backend an input brings through a vault service is the one cluster.toml would declare by hand (ADR-0092 §6)", async (t) => {
  const SERVICE = `
[[gateway.vaultProxyServices]]
name = "tickets"
upstreamBaseUrl = "https://mcp.tickets.example/mcp"
credentialBinding = "TICKETS_TOKEN"
injection = "authorizationBearer"
`;
  const row = `
[[generatedBackends]]
input = "tickets"
name = "tickets"
handlesPrefix = "tickets_"
stripPrefix = "tickets_"
claims = ["open", "close"]
dynamicTools = true
requiresSession = true
vaultService = "tickets"
`;
  const byHand = `
[[routes.mcp.backends]]
name = "tickets"
handlesPrefix = "tickets_"
kind = "mcpProxy"

[routes.mcp.backends.mcpProxy]
stripPrefix = "tickets_"
claims = ["open", "close"]
dynamicTools = true
requiresSession = true
vaultService = "tickets"
`;
  const { written, gateway, warnings } = await generated(locked([HEALTH, MCP, SERVICE], [row]), t);
  assert.deepEqual(warnings, []);
  const proxy = backendNamed(gateway, "tickets").kind.mcpProxy;
  assert.equal(proxy.vaultService, "tickets");
  for (const field of ["serviceBinding", "urlBinding"]) assert.equal(field in proxy, false, field);
  assert.deepEqual(written, (await generated({ "cluster.toml": clusterToml(HEALTH, MCP, SERVICE, byHand) }, t)).written);
});

test("one input generating a backend of one name twice is refused", async (t) => {
  const row = generatedRow({ input: "llo", name: "lsp", handlesPrefix: "lsp_", claims: ["lsp_hover"] });
  const text = await refusal(locked([HEALTH, MCP], [row, row]), t);
  assert.match(text, /cluster\.lock\.toml generates backend "lsp" twice for input "llo"/);
});

test("with no lock, the /mcp route has the backends cluster.toml declares, here none", async (t) => {
  const { gateway, warnings } = await generated({ "cluster.toml": clusterToml(HEALTH, MCP) }, t);
  assert.deepEqual(mcpBackends(gateway), []);
  assert.deepEqual(warnings, []);
});

test("rows with no /mcp route to go on are left out, with a warning", async (t) => {
  const { gateway, warnings } = await generated(locked([HEALTH], [VALID_ROW]), t);
  assert.deepEqual(gateway.routes.map((r) => r.path), ["/health"]);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /generates 1 backend\(s\), and the gateway has no \/mcp route to add them to: they are left out/);
});

// ── The vault proxy's services (ADR-0024) ─────────────────────────────────

const VAULT_SERVICES = `
[gateway.metadata]
name = "vault-proxy-test"
version = "0.0.0"

[[gateway.vaultProxyServices]]
name = "openai"
upstreamBaseUrl = "https://api.openai.test"
defaultAllowedSubs = ["sha256:bundle-a:*"]
rateLimitPerMinute = 60
injection = "authorizationBearer"

[[gateway.vaultProxyServices]]
name = "internal-basic"
upstreamBaseUrl = "https://internal.test"
rateLimitPerMinute = 120
injection = "authorizationBasic"

[[gateway.vaultProxyServices]]
name = "anthropic"
upstreamBaseUrl = "https://api.anthropic.test"
injection = "headerNamed"

[gateway.vaultProxyServices.headerNamed]
name = "x-api-key"

[[gateway.vaultProxyServices]]
name = "google-search"
upstreamBaseUrl = "https://search.googleapis.test"
injection = "queryParam"

[gateway.vaultProxyServices.queryParam]
name = "key"

[[gateway.vaultProxyServices]]
name = "oauth-svc"
upstreamBaseUrl = "https://oauth.test"
injection = "bodyField"

[gateway.vaultProxyServices.bodyField]
path = "auth.client_secret"
`;

test("a vault proxy service of each injection reaches the gateway as declared", async (t) => {
  const { gateway } = await generated({ "cluster.toml": clusterToml(HEALTH, VAULT_ROUTE, VAULT_SERVICES) }, t);
  assert.deepEqual(
    gateway.vaultProxyServices.map((s) => [s.name, s.injection]),
    [
      ["openai", { authorizationBearer: null }],
      ["internal-basic", { authorizationBasic: null }],
      ["anthropic", { headerNamed: { name: "x-api-key" } }],
      ["google-search", { queryParam: { name: "key" } }],
      ["oauth-svc", { bodyField: { path: "auth.client_secret" } }],
    ],
  );
  assert.deepEqual(gateway.vaultProxyServices[0].defaultAllowedSubs, ["sha256:bundle-a:*"]);
  assert.equal(gateway.vaultProxyServices[1].rateLimitPerMinute, 120);
});

for (const [what, from, to, message] of [
  ["a service name declared twice", 'name = "internal-basic"', 'name = "openai"', /"openai" is declared more than once/],
  ["an upstreamBaseUrl that is not a URL", '"https://internal.test"', '"definitely-not-a-url"', /internal-basic[\s\S]*is not a valid URL|is not a valid URL[\s\S]*internal-basic/],
  // What a service may be named is the vault's rule (`serviceNameRefusal`,
  // vault/src/vault.ts): a request's path names it by no other.
  ["a service name no request can give", 'name = "internal-basic"', 'name = "Internal-Basic"', /"Internal-Basic" must be 1 to 63 of a-z/],
  // What an upstream base is, is the vault's rule (`upstreamBaseRefusal`,
  // vault/src/inject.ts), and the declaration is held to it where it is
  // written: a credential is not sent in clear text, and a base is written
  // one way.
  ["an upstreamBaseUrl that is not https://", '"https://internal.test"', '"http://internal.test"', /internal-basic[\s\S]*must be an https:\/\/ URL/],
  ["an upstreamBaseUrl that holds a password", '"https://internal.test"', '"https://operator:sesame@internal.test"', /internal-basic[\s\S]*must not hold a username or a password/],
  ["an upstreamBaseUrl with a query", '"https://internal.test"', '"https://internal.test?"', /internal-basic[\s\S]*must not have a query string or fragment/],
  ["an upstreamBaseUrl a URL parser writes otherwise", '"https://internal.test"', '"https://INTERNAL.test:443"', /internal-basic[\s\S]*is not written as a URL parser writes it: write "https:\/\/internal\.test"/],
  ["an empty headerNamed name", 'name = "x-api-key"', 'name = ""', /headerNamed\.name "" is not a valid HTTP header token/],
]) {
  test(`${what} is refused`, async (t) => {
    const services = VAULT_SERVICES.replace(from, () => to);
    assert.notEqual(services, VAULT_SERVICES, `the case must change the services: ${from}`);
    assert.match(await refusal({ "cluster.toml": clusterToml(HEALTH, VAULT_ROUTE, services) }, t), message);
  });
}

// ── [gateway]: the gateway's identity and policy (cloister-c919d7) ────────

const FINGERPRINT = `sha256:${"d".repeat(64)}`;

test("with no [gateway], the gateway takes the default identity and policy", async (t) => {
  const { gateway } = await generated({ "cluster.toml": clusterToml(HEALTH) }, t);
  assert.equal(gateway.metadata.name, "cloister-art");
  assert.equal(gateway.metadata.version, "0.1.0");
  // An empty fingerprint is the Interlace opt-out: a non-empty one is
  // published on /.well-known/interlace/index.json, so a placeholder default
  // once advertised an identity nobody holds.
  assert.equal(gateway.actor.fingerprint, "");
  assert.equal(gateway.actor.pubkeyBinding, "INTERLACE_MASTER_PUBKEY");
  // The algorithm and the policy are the schema's: cluster.capnp declares
  // each default once (ADR-0031, amended 2026-12-23 and 2026-12-24).
  assert.equal(gateway.actor.algorithm, "ed25519");
  assert.deepEqual(gateway.policy, { maxCertLifetimeSeconds: 300, requireInterlock: false, minAlgorithm: "ed25519" });
});

test("a [gateway] that sets each field to the schema's default declares nothing, and takes the default identity", async (t) => {
  // The TOML writer leaves a default out, so a file that writes one reads
  // as the file that does not.
  const { gateway } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[gateway.actor]
algorithm = "ed25519"

[gateway.policy]
maxCertLifetimeSeconds = 300
minAlgorithm = "ed25519"
`),
  }, t);
  assert.equal(gateway.metadata.name, "cloister-art");
  assert.equal(gateway.actor.pubkeyBinding, "INTERLACE_MASTER_PUBKEY");
});

test("a [gateway] that sets only its policy is the operator's, and the policy's other fields are the schema's defaults", async (t) => {
  const { gateway } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[gateway.policy]
maxCertLifetimeSeconds = 600
`),
  }, t);
  assert.equal(gateway.metadata.name, "", "nothing is merged from the default identity");
  assert.deepEqual(gateway.policy, { maxCertLifetimeSeconds: 600, requireInterlock: false, minAlgorithm: "ed25519" });
});

test("a [gateway] that sets any one field is the operator's: a field is not read as unset because nothing lists it", async (t) => {
  // A field-by-field list of [gateway]'s members once decided whether
  // [gateway] was empty. It did not list metaNamespace, so a [gateway] that
  // set only it took the default and lost it.
  const { gateway } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[gateway.metadata]
metaNamespace = "example"

[gateway.actor]

[gateway.policy]
`),
  }, t);
  assert.equal(gateway.metadata.metaNamespace, "example");
  assert.equal(gateway.metadata.name, "", "nothing is merged from the default");
});

test("a [gateway] that declares only a skill, which `cloister run` reads, says nothing of the gateway", async (t) => {
  const { written, gateway } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[[gateway.skills]]
name = "a-skill"
digest = "sha256:${"a".repeat(64)}"
`),
  }, t);
  assert.equal(mentions(written, "a-skill"), false, "the declaration has no field for it");
  assert.equal(gateway.metadata.name, "cloister-art", "nothing of the declaration's own is set, so the default identity stands");
});

test("a [gateway] reaches the gateway verbatim, with nothing merged from the default", async (t) => {
  const { gateway } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[gateway.metadata]
name = "cloister-custom"
version = "1.2.3"

[gateway.actor]
fingerprint = "${FINGERPRINT}"
algorithm = "ed25519"
pubkeyBinding = "MY_PUBKEY"
attestationRepo = "https://example.com/chain"
tunnelEndpoint = "tunnel.example.com"

[gateway.policy]
maxCertLifetimeSeconds = 600
requireInterlock = false
minAlgorithm = "ed25519"
`),
  }, t);
  assert.equal(gateway.metadata.name, "cloister-custom");
  assert.equal(gateway.metadata.version, "1.2.3");
  assert.deepEqual(gateway.actor, {
    fingerprint: FINGERPRINT,
    algorithm: "ed25519",
    pubkeyBinding: "MY_PUBKEY",
    attestationRepo: "https://example.com/chain",
    tunnelEndpoint: "tunnel.example.com",
  });
  assert.deepEqual(gateway.policy, { maxCertLifetimeSeconds: 600, requireInterlock: false, minAlgorithm: "ed25519" });
});

test("an actor the gateway cannot publish is refused, and nothing is written", async (t) => {
  // The gateway publishes its actor's key as an Ed25519 key, under the
  // fingerprint that names it (ADR-0007, amended 2026-12-24). The parser
  // refuses the fingerprint, naming cluster.toml's key, and the
  // declaration's check the algorithm.
  for (const [actor, message] of [
    ['algorithm = "ml-dsa-44"',
      /: manifest: actor\.algorithm is "ml-dsa-44", but the gateway publishes the actor's key as an Ed25519 key, so the one it takes is "ed25519"$/],
    ['algorithm = ""',
      /: manifest: actor\.algorithm is "", but the gateway publishes the actor's key as an Ed25519 key, so the one it takes is "ed25519"$/],
    ['fingerprint = "sha256:abc123"',
      /: toml-to-cluster: \[gateway\.actor\] fingerprint is malformed: "sha256:abc123"\n/],
  ]) {
    const dir = clusterDir({ "cluster.toml": clusterToml(HEALTH, `\n[gateway.actor]\n${actor}\n`) }, t);
    await assert.rejects(generateClusterArtifacts({ root: dir, env: {}, warn: () => {} }), (error) => {
      assert.ok(error instanceof ClusterGenerationError);
      assert.match(error.message, message);
      assert.ok(error.message.startsWith(`${resolve(dir, "cluster.toml")}: `), error.message);
      return true;
    });
    assert.equal(existsSync(join(dir, GATEWAY_DECLARATION)), false, "a refused declaration is not written");
  }
});

test("a policy the lease check cannot apply is refused, and nothing is written", async (t) => {
  // The gateway applies the policy it declares (ADR-0007, amended
  // 2026-12-23), so a value it could only publish is refused where the
  // declaration is checked, which generate runs before it writes one.
  for (const [policy, message] of [
    ['minAlgorithm = "ml-dsa-44"',
      'manifest: policy.minAlgorithm is "ml-dsa-44", but the lease check verifies Ed25519 certificates alone, ' +
        'so the minimum it applies is "ed25519"'],
    ["requireInterlock = true",
      "manifest: policy.requireInterlock is true, but the lease envelope carries no interlock peer-ref " +
        "(interlace-spec 0.1.0 §3.1), so the lease check cannot require one"],
  ]) {
    const dir = clusterDir({ "cluster.toml": clusterToml(HEALTH, `\n[gateway.policy]\n${policy}\n`) }, t);
    await assert.rejects(generateClusterArtifacts({ root: dir, env: {}, warn: () => {} }), (error) => {
      assert.ok(error instanceof ClusterGenerationError);
      assert.equal(error.message, `${resolve(dir, "cluster.toml")}: ${message}`);
      return true;
    });
    assert.equal(existsSync(join(dir, GATEWAY_DECLARATION)), false, "a refused declaration is not written");
  }
});

test("a [gateway] that names no binding for its actor's key has none, whether it writes one empty or leaves it out (oss-launch-minimal)", async (t) => {
  // A field-by-field merge with the default identity would name one.
  const { gateway, written } = await generated({
    "cluster.toml": clusterToml(HEALTH, `
[gateway.metadata]
name = "cloister-oss-minimal"
version = "0.1.0"

[gateway.actor]
fingerprint = ""
algorithm = "ed25519"
pubkeyBinding = ""

[gateway.policy]
maxCertLifetimeSeconds = 300
requireInterlock = false
minAlgorithm = "ed25519"
`),
  }, t);
  assert.equal(gateway.actor.fingerprint, "");
  assert.equal(gateway.actor.pubkeyBinding, "");
  assert.equal(gateway.policy.requireInterlock, false);
  assert.equal(mentions(written, "INTERLACE_MASTER_PUBKEY"), false);
});

// ── The gateway's own tools get their schemas from its code (cloister-7ca96c)

const beadBackend = (tool, inputSchemaJson = "") => `
[[routes.mcp.backends]]
handlesPrefix = "bead_"
kind = "durableObject"
name = "bead"

[routes.mcp.backends.durableObject]
binding = "BEAD_STORE"
keyArg = "repo"

[[routes.mcp.backends.durableObject.tools]]
description = "A bead tool."
inputSchemaJson = ${JSON.stringify(inputSchemaJson)}
name = "${tool}"
`;

test("a tool the gateway's code registers is written with no schema, and read with the code's", async (t) => {
  const { gateway, written } = await generated({ "cluster.toml": clusterToml(HEALTH, MCP, beadBackend("bead_create")) }, t);
  const { toolSchemas } = await loadGatewayCode();
  assert.equal(mentions(written, "inputSchemaJson"), false, "the file leaves the schema to the code");
  const tool = backendNamed(gateway, "bead").kind.durableObject.tools[0];
  assert.equal(tool.inputSchemaJson, JSON.stringify(toolSchemas.bead_create));
});

test("a tool declaring a schema other than the one its code registers is refused", async (t) => {
  const text = await refusal({ "cluster.toml": clusterToml(HEALTH, MCP, beadBackend("bead_create", '{"type":"object"}')) }, t);
  assert.match(text, /tool "bead_create" declares an input schema that differs from the one its code registers in src\/tool-schemas\//);
});

test("a tool no code registers and that declares no schema is refused", async (t) => {
  const text = await refusal({ "cluster.toml": clusterToml(HEALTH, MCP, beadBackend("bead_unregistered")) }, t);
  assert.match(text, /tool "bead_unregistered" has no input schema: register it in src\/tool-schemas\/, or declare its inputSchemaJson in cluster\.toml/);
});

// ── The file ──────────────────────────────────────────────────────────────

test("generating twice writes the same bytes, and a check of the directory then finds nothing to change", async (t) => {
  const files = locked([HEALTH, MCP, VAULT_ROUTE, VAULT_SERVICES], [VALID_ROW]);
  const first = await generated(files, t);
  const again = await generateClusterArtifacts({ root: first.dir, env: {}, warn: () => {} });
  assert.deepEqual(again.changed, []);
  assert.equal(readFileSync(join(first.dir, GATEWAY_DECLARATION), "utf8"), first.text);
  const check = await generateClusterArtifacts({ root: first.dir, env: {}, check: true, warn: () => {} });
  assert.deepEqual(check.changed, []);
});

test("the file leaves out each field whose value is its default", async (t) => {
  const { written: json } = await generated(locked([HEALTH, MCP], [VALID_ROW]), t);
  // The row's empty stripPrefix and serviceBinding, false requiresSession,
  // empty tools list and protocol mode, current, the enum's default, are all
  // left out; its true dynamicTools is not.
  assert.deepEqual(json.routes[1].kind.mcp.backends[0], {
    name: "probe",
    handlesPrefix: "probe_",
    kind: { mcpProxy: { urlBinding: "LLO_MCP_URL", dynamicTools: true, claims: ["probe_a_tool"] } },
  });
  assert.equal("fingerprint" in json.actor, false);
});

test("the file writes a protocol mode that is not the default, and leaves out one that is", async (t) => {
  // A backend that can list no tool is refused, so this one lists its
  // upstream's under its prefix.
  const declared = (mode) => `
[[routes.mcp.backends]]
handlesPrefix = "lsp_"
kind = "mcpProxy"
name = "lsp"

[routes.mcp.backends.mcpProxy]
urlBinding = "LLO_MCP_URL"
dynamicTools = true
protocolMode = "${mode}"
`;
  const proxyOf = async (mode) => {
    const { written, gateway } = await generated({ "cluster.toml": clusterToml(HEALTH, MCP, declared(mode)) }, t);
    assert.equal(backendNamed(gateway, "lsp").kind.mcpProxy.protocolMode, mode, "the gateway reads the mode declared");
    return written.routes[1].kind.mcp.backends[0].kind.mcpProxy;
  };
  assert.deepEqual(await proxyOf("next"), { urlBinding: "LLO_MCP_URL", dynamicTools: true, protocolMode: "next" });
  assert.deepEqual(await proxyOf("auto"), { urlBinding: "LLO_MCP_URL", dynamicTools: true, protocolMode: "auto" });
  assert.deepEqual(await proxyOf("current"), { urlBinding: "LLO_MCP_URL", dynamicTools: true });
});

test("the minimal form leaves out the value the reader gives a key it leaves out, whatever that value is", () => {
  // Few of the defaults a declaration's schema states are not their type's
  // zero, so readers of the writer's own show the rest.
  const reader = (json) => ({ port: json.port ?? 8080, name: json.name ?? "" });
  assert.deepEqual(minimalForm({ port: 8080, name: "gw" }, reader), { name: "gw" });
  assert.deepEqual(minimalForm({ port: 0, name: "gw" }, reader), { port: 0, name: "gw" });
  // A struct is written, its keys left out by the same rule, and so is a list's element.
  const nested = (json) => ({ kind: { health: json.kind?.health ?? null }, tags: (json.tags ?? []).map((t) => ({ on: t.on ?? true })) });
  assert.deepEqual(minimalForm({ kind: { health: null }, tags: [{ on: true }, { on: false }] }, nested), {
    kind: { health: null },
    tags: [{}, { on: false }],
  });
});

test("the minimal form is refused when the value the reader gives a key depends on the others", () => {
  const dependent = (json) => ({ name: json.name ?? "", port: json.port ?? (json.name === undefined ? 0 : 8080) });
  assert.throws(() => minimalForm({ name: "gw", port: 0 }, dependent), {
    message: "the gateway's declaration does not read back from its minimal form: the value the reader gives a key " +
      "the file leaves out depends on the declaration's other keys. Write every field, whatever its value.",
  });
});

test("a directory generated before ADR-0090 is told its cloister.capnp is no longer read, and the file is kept", async (t) => {
  const dir = clusterDir({ "cluster.toml": clusterToml(HEALTH), "cloister.capnp": "# generated before ADR-0090\n" }, t);
  const warnings = [];
  await generateClusterArtifacts({ root: dir, env: {}, warn: (line) => warnings.push(line) });
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /cloister\.capnp is no longer read: the gateway reads gateway\/gateway\.json, which this command writes \(ADR-0090\)\. Remove it\./);
  assert.equal(existsSync(join(dir, "cloister.capnp")), true);
});
