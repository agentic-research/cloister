// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cluster input resolver — ADR-0026 Phase 1b + Phase 2 subpiece 1
// (cloister-cf7a3b + cloister-5f5aee) + Phase 3 (cloister-cb7263) —
// input resolver + cluster.lock.toml writer + `_meta.art.cloister/v1`
// → generated-backends emitter.
//
// Reads `cluster.toml` through the parser (`parseTomlToCluster`), resolves
// each input it declares via its ref scheme, computes a content-addressed
// digest, writes the resolved metadata to `cluster.lock.toml`. Operators
// commit the lockfile alongside cluster.toml so deploys are reproducible.
//
// Phase 3 layer (cloister-cb7263): the bytes a ref names are the input's MCP
// `server.json`, read once (`readServerJson`), and bytes that are not a JSON
// object are refused (ADR-0026, amended 2026-12-23). When the server.json
// carries a `_meta.art.cloister/v1.groups[]` block (per
// `leyline-schema-spec/mcp-tool/v1 (LLO rs/ll-core/schema-spec/mcp-tool/v1)/`), the resolver derives ONE backend
// declaration per group and records them in a `[[generatedBackends]]`
// section in the lockfile. Operators commit that, the downstream
// manifest emitter consumes it. When it carries no `_meta` block, the
// resolver falls back to a single backend with `claims=[]`,
// `handlesPrefix=""`, `dynamicTools=true` (legacy claim-all shape) and
// logs a warning so the operator can ask the upstream MCP server author
// to add a `_meta` block for finer-grained group composition.
//
// Resolver schemes today, each read by its grammar before anything is
// fetched (`readRef`, ADR-0026, amended 2026-12-23):
//
//   - file://<abs-path>             — local filesystem (dev escape hatch +
//                                     the simplest happy path for testing)
//   - https://<url>                 — direct HTTPS fetch (real deploy path)
//   - github://owner/repo@<ref>     — the repository's root server.json, the
//                                     file github://owner/repo/server.json@<ref>
//                                     names (ADR-0026, amended 2026-12-23)
//   - github://owner/repo/<p>@<ref> — single file via raw.githubusercontent.com
//
// github:// refs MUST pin a git ref (`@<sha|tag|branch>`); no
// default-branch sniffing — pinning is the whole point. The existing
// content-addressed sha256 digest pin in `cluster.lock.toml` is what makes
// the deploy reproducible regardless of branch-head drift.
//
// Phase 2 follow-up (cloister-cf7a3b): a registry name, `<namespace>/<name>`
// as a server.json's `name` writes it (`io.github.agentic-research/mache`),
// is resolved by asking a registry (ADR-0016). No ref names one yet.
// Phase 3 adds signature verification via Interlace receipts. The
// capability matchmaker (ADR-0027) walks provides/requires as the parser
// reads the file, so a file it refuses is refused before anything is fetched.
//
// Wire:
//
//   Exit 0 — all inputs resolved successfully; lockfile written.
//   Exit 1 — one or more inputs failed to resolve.
//   Exit 2 — toolchain error (cluster.toml missing, or refused by the parser).
//
// Env:
//
//   CLOISTER_CLUSTER_TOML — override path to cluster.toml (defaults
//                           to <repo-root>/cluster.toml).
//   CLOISTER_LOCKFILE     — override path to cluster.lock.toml.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCK_SCHEMA, writeLockfile } from "./lockfile.mjs";
import { imageName, imageRefProblem, isSha256Digest, operatorImages, parseImageRef, registryApi } from "../oci-artifact.mjs";
import { rejectionDetail } from "../rejection-detail.mjs";
import { startedAsScript } from "../started-as-script.mjs";
import { udsSocketPath } from "./input-connection.mjs";
import { parseTomlToCluster } from "./toml-to-cluster.mjs";
import { capnpSchema, resolve as resolveDefinition, taggedUnion } from "./toml-shape.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "../../..");

export class ToolchainError extends Error {}
class ResolveError extends Error {
  constructor(inputName, detail) {
    super(`input "${inputName}": ${detail}`);
    this.inputName = inputName;
    this.detail = detail;
  }
}

// ── What a lock says of a declaration ───────────────────────────────────────
//
// What the resolver writes into the lock from cluster.toml, rather than from
// the server.json it fetches, each by a function of the input alone. The
// lock's readers hold it to them (`lockDifferences`, ./cluster-lock.mjs), so
// what is written of a declaration and what is compared with it cannot differ
// (ADR-0026, amended 2026-12-27).

/**
 * Where an input's server.json is read from: its `from`, the dev-loop
 * override, which wins over its `ref` (ADR-0026, "Why filesystem from = ... is
 * the dev-loop escape only"), read by its grammar (`readRef`, which throws why
 * it refuses one).
 */
export function inputSource(spec) {
  return readRef(spec.from || spec.ref);
}

/**
 * What an input's row, `[inputs.<name>]`, says of its declaration: the ref and
 * the version as cluster.toml writes them, and the URL its server.json is read
 * from (`inputSource`).
 */
export function declaredRow(spec) {
  return { ref: spec.ref, resolved: spec.version || "", fetchedFrom: inputSource(spec).url };
}

/**
 * The digest cluster.toml says an input's server.json has, written as the lock
 * writes one, or "" when it says none.
 */
export function declaredDigest(spec) {
  const digest = spec.digest ?? "";
  return digest === "" || digest.startsWith("sha256:") ? digest : `sha256:${digest}`;
}

/** The sha256 digest of a server.json's bytes, as the lock writes one. */
export function serverJsonDigest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * How each backend of an input is reached, which its declaration says and its
 * server.json does not: the socket its connection names (ADR-0051 §3), on a
 * `udsForward` row, or the bindings that hold its upstream, on an `mcpProxy`
 * row, which names no kind. The socket is read by the rule the parser holds
 * every input to (input-connection.mjs, ADR-0051 §5).
 */
export function declaredTransport(spec) {
  const uds = udsSocketPath(spec);
  if (uds !== null) return { kind: "udsForward", socketPath: uds };
  const binding = (name) => (typeof name === "string" ? name : "");
  return { urlBinding: binding(spec.urlBinding), serviceBinding: binding(spec.serviceBinding) };
}

// ── Resolvers ───────────────────────────────────────────────────────────

/**
 * Resolve one InputSpec. Returns a `ResolvedInput` row for the lockfile:
 *
 *   {
 *     name:         "<from spec>",
 *     ref:          "<from spec>",
 *     resolved:     "<scheme-specific identifier>",
 *     sha256:       "<hex>",
 *     fetchedFrom:  "<absolute URL or path>",
 *     signer:       "" (Phase 3 will populate),
 *     bytes:        <integer>,
 *   }
 *
 * Throws `ResolveError` on failure. The CLI wrapper collects all
 * errors before exiting so the operator sees the full list.
 */
export async function resolveInput(spec, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const ref = spec.from || spec.ref;
  if (!ref) {
    throw new ResolveError(spec.name, "neither `ref` nor `from` provided");
  }

  // The ref is read by its grammar before anything is fetched (`readRef`),
  // so what is read is what the lock records as `fetchedFrom`.
  let read;
  let declared;
  try {
    read = inputSource(spec);
    declared = declaredRow(spec);
  } catch (error) {
    throw new ResolveError(spec.name, error.message);
  }
  const { fetchedFrom } = declared;
  const named = fetchedFrom === ref ? ref : `${fetchedFrom} (resolved from ${ref})`;
  let bytes;
  if (read.scheme === "file") {
    if (!existsSync(read.path)) {
      throw new ResolveError(spec.name, `file not found: ${read.path}`);
    }
    bytes = readFileSync(read.path);
  } else {
    const r = await fetchImpl(fetchedFrom);
    if (!r.ok) {
      throw new ResolveError(spec.name, `HTTP ${r.status} ${r.statusText} for ${named}`);
    }
    bytes = Buffer.from(await r.arrayBuffer());
  }

  const sha256 = serverJsonDigest(bytes);

  // Digest pin check (defense-in-depth): if the operator pre-committed
  // a digest, verify the fetched bytes match. A pinned-but-mismatched
  // input is a hard fail — the registry or the network tampered.
  const pinned = declaredDigest(spec);
  if (pinned !== "" && pinned !== sha256) {
    throw new ResolveError(spec.name, `digest mismatch — pinned ${spec.digest}, got ${sha256}`);
  }

  // The bytes are the input's server.json, read once: bytes that are not a
  // JSON object are refused (ADR-0026, amended 2026-12-23), and every reading
  // below reads the object. Phase 3 (cloister-cb7263): its
  // `_meta.art.cloister/v1.groups[]` block derives one backend declaration
  // per group, and without one the input is a single backend, with a warning.
  // The document also carries `remotes[].type`, from which session-ness is
  // derived.
  let doc;
  try {
    doc = readServerJson(bytes);
  } catch (error) {
    throw new ResolveError(spec.name, `${named} is not a server.json: ${error.message}`);
  }

  let meta = null;
  try {
    meta = parseServerJsonMeta(doc);
  } catch (e) {
    // Bytes parsed as JSON + carried _meta.art.cloister/v1 but the
    // block was malformed (missing required field, empty
    // upstreamNames, duplicate group name, etc.). Per the spec
    // constraint matrix this is a build failure, not a silent
    // fallback — the server author opted in, they need to opt in
    // correctly.
    throw new ResolveError(spec.name, e.message);
  }

  let generatedBackends;
  if (isArtifactOnly(doc)) {
    // An artifact publisher declares image identity and NOTHING else. It gets
    // no backends, no routes, no session state — cloister-02dd65's acceptance
    // says so explicitly, and the heuristic fallback below would otherwise
    // manufacture a single claim-all backend for a producer that serves no MCP
    // at all. That backend would then be wired to a urlBinding nothing answers.
    generatedBackends = [];
  } else if (meta) {
    try {
      generatedBackends = deriveGeneratedBackends(spec, meta, doc);
    } catch (e) {
      // deriveStripPrefix (cloister-2d987e, Bug 3) throws when a
      // group's upstreamNames mix bare + already-prefixed names — a
      // malformed group cloister can't safely derive routing for.
      // Wrap as ResolveError so the CLI's per-input failure list names
      // the input, matching the parseServerJsonMeta error handling above.
      throw new ResolveError(spec.name, e.message);
    }
  } else {
    generatedBackends = deriveGeneratedBackends(spec, null, doc);
    // Warn so the operator knows they're getting a single backend
    // rather than a partitioned set. README §"Heuristic fallback":
    // the fallback exists + emits a warning + does NOT fail the build.
    console.warn(
      `resolve-inputs: input ${spec.name}: no _meta.art.cloister/v1 — ` +
      `using single-backend fallback. For multi-group servers, ask the ` +
      `maintainer to add _meta.`,
    );
  }

  // ADR-0038: the tool's self-declared OCI image, if its server.json
  // carries a `packages[]` oci entry. null → the emit step falls back to
  // the operator's hand-set ext.image (or warns loudly if neither exists).
  let oci = null;
  try {
    oci = parsePackagesOci(doc);
  } catch (e) {
    throw new ResolveError(spec.name, e.message);
  }

  // ADR-0041: every artifact the lock records is pinned by its IMMUTABLE
  // DIGEST, not a mutable tag, or refused. The lock records the first artifact
  // (the input's own pin, `[inputs.<n>.oci]`) and each one a bundle in the
  // producer's topology block runs (`[[inputs.<n>.ociBundles]]`). A producer's
  // second image is as much a supply-chain input as its first, so each is held
  // to the same rule (`pinArtifact`). An artifact no row records is never run,
  // and no registry is asked for it.
  //
  // Which bundle runs which image is the producer's own statement, joined by the
  // identifier as the document writes it. It is not derivable from the
  // addresses: notme's bundle `notme-identity` runs image `.../notme`.
  let declarations;
  try {
    declarations = parseBundleDeclarations(doc);
  } catch (e) {
    throw new ResolveError(spec.name, e.message);
  }
  const claims = [...declarations].map(([bundle, decl]) => {
    const artifact = (oci?.all ?? []).find((e) => e.written === decl.package);
    if (!artifact) {
      throw new ResolveError(
        spec.name,
        `_meta.art.cloister/v1.bundles declares bundle ${JSON.stringify(bundle)} runs ` +
        `${JSON.stringify(decl.package)}, but no artifact with that identifier is declared. ` +
        `The topology block and the artifacts list disagree.`,
      );
    }
    return { bundle, decl, artifact };
  });
  const pins = new Map();
  for (const artifact of new Set([oci?.all[0], ...claims.map((c) => c.artifact)])) {
    if (artifact) pins.set(artifact, await pinArtifact(spec, artifact, fetchImpl));
  }
  if (oci) {
    const pinned = (artifact) => (pins.has(artifact) ? { ...artifact, ...pins.get(artifact) } : artifact);
    oci = { ...oci, ...pins.get(oci.all[0]), all: oci.all.map(pinned) };
  }
  const ociBundles = claims.map(({ bundle, decl, artifact }) => ({
    bundle,
    identifier: artifact.identifier,
    version: artifact.version,
    ...pins.get(artifact),
    // The producer's own declaration, carried so Inv 14 can compare it with
    // what cluster.toml restates by hand (cloister-d8e8fb).
    declared: { tier: decl.tier, kind: decl.kind, httpPort: decl.httpPort, ipcSocket: decl.ipcSocket },
  }));

  return {
    name:              spec.name,
    ...declared,
    sha256,
    signer:            "", // Interlace receipts will populate (future ADR-0026 phase)
    bytes:             bytes.length,
    generatedBackends,
    oci,
    // Bundle -> resolved image, as the PRODUCER declares it. Empty for a
    // single-image input. Not derivable from the addresses — notme's bundle
    // `notme-identity` runs image `.../notme` — so it is carried, not inferred.
    ociBundles,
  };
}

// ── github:// scheme ────────────────────────────────────────────────────

/**
 * Parse a github:// ref into its components. Shape:
 *
 *   github://<owner>/<repo>[/<path>]@<git-ref>
 *
 * Examples:
 *   github://anthropic/skills@main
 *     → { owner: "anthropic", repo: "skills", path: "",                gitRef: "main" }
 *     (no path: the repository's root server.json, `githubRefToHttpsUrl`)
 *   github://anthropic/skills/mcp/server.json@v1.2.0
 *     → { owner: "anthropic", repo: "skills", path: "mcp/server.json", gitRef: "v1.2.0" }
 *
 * @<git-ref> is REQUIRED. Default-branch sniffing would need a GitHub
 * API call + auth handling, and the resolved digest would drift each
 * time the default branch moves — defeating content-addressed pinning.
 *
 * Exported for unit tests.
 */
export function parseGithubRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("github://")) {
    throw new Error(`not a github:// ref: ${ref}`);
  }
  const rest = ref.slice("github://".length);
  // Use lastIndexOf so a literal '@' in a path (rare but possible) is
  // tolerated — only the trailing @<ref> is special.
  const atIdx = rest.lastIndexOf("@");
  if (atIdx === -1) {
    throw new Error(
      `github:// ref must pin a git ref with @<sha|tag|branch>; got ${ref}`,
    );
  }
  const ownerRepoPath = rest.slice(0, atIdx);
  const gitRef = rest.slice(atIdx + 1);
  if (gitRef.length === 0) {
    throw new Error(`empty git ref after @ in ${ref}`);
  }
  const parts = ownerRepoPath.split("/");
  if (parts.length < 2 || parts[0].length === 0 || parts[1].length === 0) {
    throw new Error(
      `github:// ref must be github://owner/repo[/path]@<ref>; got ${ref}`,
    );
  }
  const [owner, repo, ...pathParts] = parts;
  const path = pathParts.join("/");
  return { owner, repo, path, gitRef };
}

/**
 * Map a parsed github ref to the https URL the fetch goes to: the file `path`
 * names at the git ref, from raw.githubusercontent.com. A ref that names no
 * file names the repository's root `server.json`, where a tool keeps it
 * (ADR-0026, amended 2026-12-23). An input's bytes are read as its
 * server.json, so the repository's tarball, which this fetched for such a
 * ref, resolved to no tool.
 *
 * A branch or tag moves; that's why the operator pins sha256 in
 * `cluster.lock.toml`.
 *
 * Exported for unit tests.
 */
export function githubRefToHttpsUrl({ owner, repo, path, gitRef }) {
  return `https://raw.githubusercontent.com/${owner}/${repo}/${gitRef}/${path === "" ? "server.json" : path}`;
}

// ── An input's ref, read by its grammar (ADR-0026, amended 2026-12-23) ──

const RETIRED_FORM = "io.github.org/";

/**
 * An input's ref, read by its grammar before anything is fetched. Every
 * reader of a ref reads it here: the resolver, a `from` too, `cloister add`,
 * and what holds a lock to its cluster.toml (./cluster-lock.mjs).
 *
 *   file://<absolute path>                     → { scheme: "file", url, path }
 *   https://<url>                              → { scheme: "https", url }
 *   github://<owner>/<repo>[/<path>]@<git-ref> → { scheme: "github", url, owner, repo, path, gitRef }
 *
 * `url` is what the resolver reads, and the lock records it as `fetchedFrom`:
 * the ref itself, or for a github ref the raw.githubusercontent.com URL of the
 * file it names (`githubRefToHttpsUrl`). A ref is read as a URL by the WHATWG
 * URL parser, the reader `fetch` reads one by, and is refused where the
 * parser would read another resource than the one recorded:
 *
 *   - a ref is written as the parser writes it (`href`), as an upstream
 *     base is (`upstreamBaseRefusal`, vault/src/inject.ts), so a `.` or `..`
 *     segment, a space, an escape the parser writes another way, or a scheme
 *     or host in capitals is refused, naming the parser's form;
 *   - it names no username or password: cluster.toml would hold one in the
 *     clear, and `fetch` refuses a URL that includes credentials. The ref is
 *     not repeated;
 *   - a file ref is read as a path by Node's reader (`fileURLToPath`), which
 *     refuses a host and an escaped `/` and decodes every other escape, and
 *     it has no query or fragment, which name nothing in a file and which the
 *     path leaves out;
 *   - an https ref has no fragment, which `fetch` does not send;
 *   - a github ref is read by its own grammar (`parseGithubRef`), in which
 *     the last `@` begins the git ref, where a URL parser reads it the same
 *     way: its owner is the URL's host, with no username or password, which
 *     the parser reads before an `@` there, and no port. The URL it names is
 *     one the parser reads as written, with no
 *     query or fragment, so a git ref or a path the parser would resolve to
 *     another file, one outside the repository included, is refused;
 *   - `http:` is refused, since nothing secures what it fetches, and so is
 *     every other scheme.
 *
 * `io.github.org/<owner>/<repo>[/<path>]@<ref>` was another spelling of the
 * github form, described as the MCP registry's naming. A registry name is
 * `<namespace>/<name>`, as a server.json's `name` writes it
 * (`io.github.agentic-research/mache`), and is resolved by asking a registry
 * (ADR-0026 Phase 2), which the resolver does not do. A ref in the form is
 * refused, naming the github ref it stood for.
 *
 * Throws an Error that says why; the caller names the input.
 *
 * @param {string} ref
 */
export function readRef(ref) {
  if (ref.startsWith(RETIRED_FORM)) {
    const stoodFor = `github://${ref.slice(RETIRED_FORM.length)}`;
    const read = URL.canParse(stoodFor) ? new URL(stoodFor) : null;
    if (read !== null) refuseCredentials(read);
    throw new Error(
      `the io.github.org/ form is retired: write ${stoodFor}, the ref it stood for. ` +
      "A registry name (<namespace>/<name>, as a server.json's name writes it) is resolved by asking a registry, " +
      "which the resolver does not do yet (ADR-0026, amended 2026-12-23)",
    );
  }
  if (!URL.canParse(ref)) {
    throw new Error(
      "it is not a URL: a ref is a file://, https:// or github:// URL, and a registry name is not resolved yet " +
      "(ADR-0026 Phase 2)",
    );
  }
  const url = new URL(ref);
  refuseCredentials(url);
  if (url.href !== ref) {
    throw new Error(`${ref} is not written as a URL parser writes it: write ${url.href}`);
  }
  switch (url.protocol) {
    case "file:": {
      if (url.search !== "" || url.hash !== "") {
        throw new Error(`${ref} has a query or a fragment, which name nothing in a file`);
      }
      let path;
      try {
        path = fileURLToPath(url);
      } catch (error) {
        throw new Error(`${ref} names no file on this machine: ${error.message}`);
      }
      return { scheme: "file", url: ref, path };
    }
    case "https:":
      if (url.hash !== "") {
        throw new Error(`${ref} has a fragment, which fetch does not send`);
      }
      return { scheme: "https", url: ref };
    case "github:":
      return readGithubRef(ref, url);
    case "http:":
      throw new Error(`http:// is not allowed (man-in-the-middle hazard); use https:// — got ${ref}`);
    default:
      throw new Error(
        `unsupported ref scheme ${JSON.stringify(url.protocol.slice(0, -1))}: a ref is a file://, https:// or github:// URL`,
      );
  }
}

const GITHUB_FORM = "github://<owner>/<repo>[/<path>]@<git-ref>";

/**
 * A ref that names a username or password is refused, and the ref is not
 * repeated. A URL parser reads one before an `@` in the authority, the text
 * after `//` up to the next `/`: in a github ref, the owner's place, where
 * the github grammar would read the `@` as part of the owner.
 */
function refuseCredentials(url) {
  if (url.username === "" && url.password === "") return;
  throw new Error(
    "it names a username or password, which a ref does not hold: cluster.toml would hold it in the clear, " +
    "and fetch refuses a URL that includes credentials" +
    (url.protocol === "github:"
      ? `. A URL parser reads one before an @ in the text after github:// up to the first /, and a github ref is ${GITHUB_FORM}`
      : ""),
  );
}

/**
 * A github ref, read by its grammar (`parseGithubRef`) where a URL parser
 * reads it the same way: its owner is the URL's host, with no port. The URL
 * of the file it names is one the parser reads as written, with no query or
 * fragment, no segment the parser resolves and no character it writes another
 * way, so a git ref or a path that would read another file is refused.
 */
function readGithubRef(ref, read) {
  if (read.port !== "") {
    throw new Error(`${ref} names a port after its owner, as a URL parser reads it: a github ref is ${GITHUB_FORM}`);
  }
  const parsed = parseGithubRef(ref);
  const url = githubRefToHttpsUrl(parsed);
  const fetched = new URL(url);
  if (fetched.href !== url || fetched.search !== "" || fetched.hash !== "") {
    throw new Error(`${ref} names ${url}, which a URL parser reads as another file: ${fetched.origin}${fetched.pathname}`);
  }
  return { scheme: "github", url, ...parsed };
}

// ── The server.json a ref names (ADR-0026, amended 2026-12-23) ──────────

/**
 * The input's server.json, read from the bytes its ref names. Every reading
 * of the tool's declaration reads the object this returns, so the bytes are
 * read once.
 *
 * A server.json is a JSON object written as UTF-8 (RFC 8259 §8.1), so bytes
 * that are not UTF-8, text that is not JSON, and a JSON value that is not an
 * object are refused, each by what it is. Such bytes were read as a
 * server.json with no block and no transport: one backend claiming every
 * tool, read as sessionless, wired to nothing. A byte order mark before the
 * text is read past, as RFC 8259 §8.1 lets a parser.
 *
 * The parser's message is not repeated: it quotes the text, and a `file://`
 * ref may name a file that holds anything.
 *
 * Exported for unit tests.
 *
 * @param {Uint8Array} bytes
 * @returns {Record<string, unknown>}
 */
export function readServerJson(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("its bytes are not UTF-8 text, as JSON's are (RFC 8259 §8.1)");
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("its text is not JSON (RFC 8259)");
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    const value = doc === null ? "null" : Array.isArray(doc) ? "an array" : `a ${typeof doc}`;
    throw new Error(`its JSON value is ${value}, and a server.json is an object`);
  }
  return doc;
}

// ── `_meta.art.cloister/v1` parsing (cloister-cb7263, P3 of LLO arc) ────
//
// Spec: leyline-schema-spec/mcp-tool/v1 (LLO rs/ll-core/schema-spec/mcp-tool/v1)/README.md + wire/meta-groups.md.
// Canonical fixture: leyline-schema-spec/mcp-tool/v1 (LLO rs/ll-core/schema-spec/mcp-tool/v1)/vectors/example-multi-group.json.
//
// The resolver consumes the `_meta.art.cloister/v1.groups[]` block out
// of an MCP `server.json` document. Each group becomes one backend
// declaration:
//
//   group.name             → backend.name
//   group.advertisedPrefix → backend.handlesPrefix (default "")
//   group.upstreamNames    → backend.claims (P1 schema slot)
//   (always)               → backend.dynamicTools = true
//
// When _meta is absent, the resolver falls back to a single backend with
// `claims=[]`, `handlesPrefix=""`, `dynamicTools=true` (legacy
// claim-everything shape) and warns the operator, as mcp-tool/v1 has it for
// a server.json whose block is absent. Bytes that are no server.json are
// refused before anything reads them (`readServerJson`).

/**
 * Parse the `_meta.art.cloister/v1` block out of an MCP `server.json`, as
 * `readServerJson` reads it. Returns:
 *
 *   - `null` if it carries no `_meta.art.cloister/v1` block, or carries an
 *     empty `groups: []` (per wire/meta-groups.md: empty groups[] is
 *     semantically equivalent to omitting the block).
 *   - the parsed `{ groups: [...] }` object on success, with each
 *     group validated against the spec constraint matrix.
 *
 * Throws on a malformed _meta block (missing required field, empty
 * upstreamNames, duplicate group name, etc.) — the server author
 * opted in, they need to opt in correctly. Per
 * `leyline-schema-spec/mcp-tool/v1 (LLO rs/ll-core/schema-spec/mcp-tool/v1)/wire/meta-groups.md` §"Constraint matrix".
 *
 * Exported for unit tests.
 */
export function parseServerJsonMeta(doc) {
  if (!doc._meta || typeof doc._meta !== "object") {
    return null;
  }
  const block = doc._meta["art.cloister/v1"];
  if (!block || typeof block !== "object") {
    return null;
  }

  // Validate `groups` field shape.
  const groups = block.groups;
  if (groups === undefined || groups === null) {
    return null; // _meta block present but no groups[] — treat as no opt-in.
  }
  if (!Array.isArray(groups)) {
    throw new Error(
      `_meta.art.cloister/v1.groups must be an array; got ${typeof groups}`,
    );
  }
  if (groups.length === 0) {
    // Per wire/meta-groups.md: "An empty groups: [] means 'this server
    // author opted in but declared no groups.' It is semantically
    // equivalent to omitting _meta.art.cloister/v1 entirely."
    return null;
  }

  // Validate each group.
  const seenNames = new Set();
  const validatedGroups = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!g || typeof g !== "object") {
      throw new Error(`_meta.art.cloister/v1.groups[${i}] is not an object`);
    }
    // `name`: REQUIRED, non-empty string, unique within groups[].
    if (typeof g.name !== "string" || g.name.length === 0) {
      throw new Error(
        `_meta.art.cloister/v1.groups[${i}].name is required and must be a non-empty string`,
      );
    }
    if (seenNames.has(g.name)) {
      throw new Error(
        `_meta.art.cloister/v1.groups[${i}]: duplicate group name "${g.name}" ` +
        `— group names must be unique within groups[]`,
      );
    }
    seenNames.add(g.name);

    // `upstreamNames`: REQUIRED, non-empty array of strings.
    if (!Array.isArray(g.upstreamNames)) {
      throw new Error(
        `_meta.art.cloister/v1.groups[${i}] (name="${g.name}"): ` +
        `upstreamNames is required and must be an array`,
      );
    }
    if (g.upstreamNames.length === 0) {
      throw new Error(
        `_meta.art.cloister/v1.groups[${i}] (name="${g.name}"): ` +
        `upstreamNames must not be empty — a group with no claims is a no-op backend`,
      );
    }
    for (let j = 0; j < g.upstreamNames.length; j++) {
      if (typeof g.upstreamNames[j] !== "string" || g.upstreamNames[j].length === 0) {
        throw new Error(
          `_meta.art.cloister/v1.groups[${i}] (name="${g.name}"): ` +
          `upstreamNames[${j}] must be a non-empty string`,
        );
      }
    }

    // `advertisedPrefix`: OPTIONAL, defaults to "".
    let advertisedPrefix = "";
    if (g.advertisedPrefix !== undefined) {
      if (typeof g.advertisedPrefix !== "string") {
        throw new Error(
          `_meta.art.cloister/v1.groups[${i}] (name="${g.name}"): ` +
          `advertisedPrefix must be a string when present`,
        );
      }
      advertisedPrefix = g.advertisedPrefix;
    }

    validatedGroups.push({
      name:             g.name,
      advertisedPrefix,
      upstreamNames:    g.upstreamNames.slice(),
    });
  }
  return { groups: validatedGroups };
}

/**
 * Is this descriptor an ARTIFACT PUBLISHER rather than an MCP server?
 *
 * Derived, never declared — the same discipline as requiresSession itself. A
 * descriptor that carries `_meta` artifacts and declares no tool groups is
 * publishing image identity and nothing else: notme ships two hypervisor-tier
 * bundle images and serves no MCP surface at all.
 *
 * This exists because two correct changes collided. #226 taught the resolver to
 * read the artifacts extension so artifact-only producers could be consumed;
 * cloister-553c39 then made an input that declares no transport a hard refusal,
 * on the grounds that guessing requiresSession is indefensible. Both hold for an
 * MCP server. For an artifact publisher the refusal asks a question that does
 * not apply — there is no session to require because there is no protocol —
 * and `[inputs.notme]` became undeclarable.
 *
 * Note declaredTransportTypes already refuses to read the artifacts array,
 * documented as "reading them here would treat an image publisher as an MCP
 * server". That instinct was right and is now load-bearing in both directions:
 * artifacts do not make you a server, and not being a server exempts you from
 * the server's obligations.
 *
 * @param {unknown} doc Parsed server.json.
 * @returns {boolean}
 */
export function isArtifactOnly(doc) {
  if (!doc || typeof doc !== "object") return false;
  const pp = doc._meta?.["io.modelcontextprotocol.registry/publisher-provided"];
  const hasArtifacts = Array.isArray(pp?.artifacts) && pp.artifacts.length > 0;
  if (!hasArtifacts) return false;
  const groups = doc._meta?.["art.cloister/v1"]?.groups;
  return !Array.isArray(groups) || groups.length === 0;
}

// ── `_meta.art.cloister/v1.bundles`: the producer's topology ────────────
//
// A producer that publishes more than one image says which bundle runs which,
// and what it states of each bundle, in a `bundles` list beside `groups`
// (ADR-0041, amended 2026-12-23, which specifies the list). Which bundle runs
// which image is not derivable from the addresses: notme's bundle
// `notme-identity` runs image `.../notme`, so basename matching would bind it
// to nothing, or to the wrong image without saying so. mcp-tool/v1 defines the
// block's `groups` and `tenancy`, and gives a field it does not define no
// meaning, so the list is read as the ADR specifies it until that spec
// defines it.

const BUNDLES = "_meta.art.cloister/v1.bundles";

// What a row states of its bundle is a value of the Bundle field it states, as
// the capnp schema has it: `tier` a Tier, `kind` the name of a member of
// Bundle's kind union, `ipcSocket` ExternalBundle's text, "" for none, and
// `httpPort` its UInt16, 0 for none. The generated schema states a port's
// minimum and not its maximum, so the UInt16 bound is written here.
const CLUSTER_SCHEMA = capnpSchema();
const TIERS = resolveDefinition(CLUSTER_SCHEMA.$defs.Bundle.properties.tier, CLUSTER_SCHEMA).enum;
const KINDS = taggedUnion(CLUSTER_SCHEMA.$defs.Bundle.properties.kind).map((member) => member.tag);
const UINT16_MAX = 0xffff;

/** A JSON value, said: a scalar as written, a list or an object by what it is. */
const said = (value) =>
  Array.isArray(value) ? "an array" : value !== null && typeof value === "object" ? "an object" : JSON.stringify(value);

/** Each of `values`, quoted, in order. */
const oneOf = (values) => `one of ${values.map((v) => JSON.stringify(v)).join(", ")}`;

/**
 * The producer's per-bundle declaration, by bundle name: the image the bundle
 * runs (`package`, an artifact's identifier as the document writes it, which
 * `resolveInput` matches as written) and the facts cluster.toml restates by
 * hand (tier, kind, httpPort, ipcSocket). The lock carries them, so Inv 14 can
 * compare the two statements (cloister-d8e8fb); the lock is generated, so a
 * copy there cannot rot the way a hand-written one does.
 *
 * Each row is read as written or refused by name, as `parseServerJsonMeta`
 * refuses a group: the producer opted in, so it opts in correctly. A list that
 * is not a list, a row that is no object, one that names no bundle or no
 * image, one that names a bundle an earlier row names, and a fact that is no
 * value of its field are refused. An absent or null `bundles` is no list, as
 * for `groups`. A fact a row does not state is read as not stated: "" for tier
 * and kind, null for httpPort and ipcSocket.
 *
 * `rationale` is prose for a reader and is not read: exact prose comparison
 * would flap on any rewording, while tier, port and socket have crisp equality
 * and are the facts whose disagreement changes behaviour. A field the list
 * does not define is not read, as mcp-tool/v1 has it for a group's: a later
 * version may give it a meaning.
 *
 * @returns {Map<string, {package: string, tier: string, kind: string, httpPort: number|null, ipcSocket: string|null}>}
 */
export function parseBundleDeclarations(doc) {
  const out = new Map();
  const bundles = doc?._meta?.["art.cloister/v1"]?.bundles;
  if (bundles === undefined || bundles === null) return out;
  if (!Array.isArray(bundles)) throw new Error(`${BUNDLES} must be an array; got ${said(bundles)}`);
  for (const [i, row] of bundles.entries()) {
    const at = `${BUNDLES}[${i}]`;
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`${at} is not an object; got ${said(row)}`);
    }
    if (typeof row.name !== "string" || row.name === "") {
      throw new Error(`${at}.name is required and must be a non-empty string`);
    }
    if (out.has(row.name)) {
      throw new Error(
        `${at}: duplicate bundle name ${JSON.stringify(row.name)} — bundle names must be unique within bundles[]`,
      );
    }
    const named = `${at} (name=${JSON.stringify(row.name)})`;
    if (typeof row.package !== "string" || row.package === "") {
      throw new Error(`${named}: package is required and must be a non-empty string`);
    }
    // A fact the row states, refused unless it is a value of its field.
    const stated = (field, admits, values) => {
      const value = row[field];
      if (value === undefined) return undefined;
      if (!admits(value)) throw new Error(`${named}: ${field} must be ${values} when present; got ${said(value)}`);
      return value;
    };
    out.set(row.name, {
      package: row.package,
      tier: stated("tier", (v) => TIERS.includes(v), oneOf(TIERS)) ?? "",
      kind: stated("kind", (v) => KINDS.includes(v), oneOf(KINDS)) ?? "",
      httpPort: stated("httpPort", (v) => Number.isInteger(v) && v >= 0 && v <= UINT16_MAX,
        `an integer from 0 to ${UINT16_MAX} (0 for none)`) ?? null,
      ipcSocket: stated("ipcSocket", (v) => typeof v === "string", `a string ("" for none)`) ?? null,
    });
  }
  return out;
}

/**
 * Parse the tool's self-declared container image from a resolved server.json.
 *
 * Two sources, in precedence order (ADR-0038; artifact-only mode per
 * cloister-02dd65 / notme-6e5330):
 *
 *   1. `packages[]` — the MCP-native field. Authoritative when present.
 *   2. `_meta['io.modelcontextprotocol.registry/publisher-provided'].artifacts`
 *      — for a producer that publishes IMAGES and serves no MCP.
 *
 * Why (2) exists: the 2025-12-11 schema's `Package.required` includes
 * `transport`, so an artifact-only producer cannot use `packages[]` without
 * failing the schema its own `$schema` key names. The tempting fix — a
 * placeholder `{"type":"stdio"}` — would be schema-valid and semantically
 * FALSE, and cloister derives session behaviour from
 * `packages[].transport.type`, so it would generate backends for tools that do
 * not exist. The schema makes `packages[]` optional and this `_meta` slot is
 * its designed extension point, so the artifact-only shape validates AND
 * implies no MCP surface.
 *
 * An `artifacts` entry is PACKAGE IDENTITY ONLY — never a transport, a
 * session, or a backend. See `declaredTransportTypes` / `deriveRequiresSession`,
 * which deliberately do not read this slot.
 *
 * Returns the FIRST `registryType == "oci"` entry's `{ identifier, version,
 * digest }`, with `all` holding every oci entry in order, each read by
 * `ociArtifact`. Returns `null` when neither source carries one (→ emit
 * falls back to the operator's `ext.image`). Throws when
 * an oci entry is present but malformed — an opt-in must be correct,
 * mirroring `parseServerJsonMeta`'s constraint handling.
 */
export function parsePackagesOci(doc) {
  // Where to look, in precedence order.
  //
  // `packages[]` is the MCP-native field and stays authoritative: a producer
  // mid-migration may carry BOTH, and behaviour must not change under one who
  // adds the extension before dropping packages[] (tolerant-parallel reading,
  // notme-6e5330).
  //
  // `_meta['io.modelcontextprotocol.registry/publisher-provided'].artifacts`
  // is the fallback for an ARTIFACT-ONLY producer — one that publishes images
  // and serves no MCP. Such a producer cannot use `packages[]` at all: the
  // 2025-12-11 schema's `Package.required` includes `transport`, so a
  // transport-less package fails the schema its own `$schema` names. The wrong
  // fix is a placeholder `{"type":"stdio"}` — schema-valid and semantically
  // false, which would make cloister generate backends for tools that do not
  // exist. The schema makes `packages[]` optional and this `_meta` slot is its
  // designed extension point, so an artifact-only file validates AND implies
  // no MCP surface.
  //
  // CRITICAL SEMANTIC: an `artifacts` entry is PACKAGE IDENTITY ONLY. It never
  // implies a transport, a session, or a backend. `declaredTransportTypes` and
  // `deriveRequiresSession` deliberately do not read this slot — pinned by
  // tests, because leaking it there is exactly the failure notme avoided by
  // refusing a placeholder transport.
  const publisherProvided = doc._meta?.["io.modelcontextprotocol.registry/publisher-provided"];
  const candidates = Array.isArray(doc.packages)
    ? doc.packages
    : Array.isArray(publisherProvided?.artifacts)
      ? publisherProvided.artifacts
      : null;
  if (!candidates) return null;

  const source = Array.isArray(doc.packages) ? "packages[]" : "_meta publisher-provided artifacts[]";

  // Tolerate both the camelCase (`registryType`) and snake_case
  // (`registry_type`) spellings the MCP registry schema has used.
  // ALL oci entries, not the first. A single-image producer is the common case
  // and still yields a one-element list; a multi-image producer is why this is a
  // list at all.
  //
  // This was `.find(...)` returning one entry, which meant notme — one manifest
  // declaring TWO images for TWO separately-declared bundles — could only ever
  // pin its first. notme called it before it bit: "Whatever 02dd65 implements
  // shouldn't inherit that." It did (cloister-370eac).
  const ociEntries = candidates.filter(
    (p) => p && typeof p === "object" && (p.registryType ?? p.registry_type) === "oci",
  );
  if (ociEntries.length === 0) return null;

  const parsed = ociEntries.map((oci) => ociArtifact(oci, source));

  // The first entry stays the primary for every single-image consumer; `all`
  // carries the rest so a multi-image producer is not silently truncated.
  // Additive rather than a shape change, because four inputs already depend on
  // the single-object form. `written` stays on `all`, where the topology block
  // is joined.
  const { written: _written, ...primary } = parsed[0];
  return { ...primary, all: parsed };
}

/**
 * One oci entry as the lock records it: the image's name, its tag and its
 * digest, each in its own field, whichever form the document writes (ADR-0041
 * §2, amended 2026-12-09). The MCP server.json format has written an oci
 * entry two ways:
 *
 *   - since schema 2025-10-11, `identifier` is the full reference with its tag
 *     (`ghcr.io/acme/db:1.0.0`), and `version` is not used for oci;
 *   - before it, `identifier` names the image and `version` is its tag.
 *
 * Docker's rules read the reference (`parseImageRef`, ADR-0083 §2), as
 * written: one Docker refuses is refused here, before any registry is asked,
 * and so is the reference its fields name with it, `version` read as its tag
 * and `digest` as its digest. A digest is written in the identifier or in a
 * `digest` field. An entry that states its tag or its digest twice, two ways,
 * says nothing about which it means, and is refused.
 *
 * `written` is the identifier as the document writes it: the topology block
 * names an artifact by it (`parseBundleDeclarations`).
 *
 * @returns {{written: string, identifier: string, version: string, digest: string}}
 */
function ociArtifact(oci, source) {
  const written = typeof oci.identifier === "string" ? oci.identifier : "";
  if (written === "") {
    throw new Error(
      `${source} declares a registryType="oci" entry with no "identifier" — ` +
      `an oci entry must name a pullable image reference`,
    );
  }
  const entry = `${source} declares oci ${JSON.stringify(written)}`;
  const problem = imageRefProblem(written);
  if (problem !== null) throw new Error(`${entry}, which ${problem} (ADR-0083 §2)`);
  const { tag, digest } = parseImageRef(written);
  const version = typeof oci.version === "string" ? oci.version : "";
  const digestField = typeof oci.digest === "string" ? oci.digest : "";
  if (tag !== null && version !== "" && tag !== version) {
    throw new Error(
      `${entry} with version ${JSON.stringify(version)}: the identifier's tag is "${tag}", and an entry ` +
      `states one tag. Since schema 2025-10-11 the tag is written in the identifier and \`version\` is not ` +
      `used for oci; drop it, or make it the identifier's tag (ADR-0041 §2)`,
    );
  }
  if (digest !== null && digestField !== "" && digest !== digestField) {
    throw new Error(
      `${entry} with digest ${JSON.stringify(digestField)}: the identifier's digest is ${digest}, and an ` +
      `entry states one digest`,
    );
  }
  const artifact = { written, identifier: imageName(written), version: tag ?? version, digest: digest ?? digestField };
  const named = `${artifact.identifier}${artifact.version === "" ? "" : `:${artifact.version}`}` +
    `${artifact.digest === "" ? "" : `@${artifact.digest}`}`;
  const namedProblem = imageRefProblem(named);
  if (namedProblem !== null) {
    const fields = [
      ...(version === "" ? [] : [`version ${JSON.stringify(version)}`]),
      ...(digestField === "" ? [] : [`digest ${JSON.stringify(digestField)}`]),
    ];
    throw new Error(`${entry} with ${fields.join(" and ")}: the reference they name, ${JSON.stringify(named)}, ${namedProblem} (ADR-0083 §2)`);
  }
  return artifact;
}

/**
 * Pin one artifact the lock records by its registry digest (ADR-0041), asking
 * only a registry its reference names (ADR-0083 §2). One the document writes
 * by digest is pinned as written, and no registry is asked. One with no tag is
 * asked for `latest`, as Docker reads it.
 *
 * One that names no registry and writes no digest is refused, whatever the
 * input states: no registry is asked for its tag, and cloister runs a bare
 * name as a local build, which no registry is asked for either (§4), so
 * nothing would say which image runs. A `mutableTagReason` accepts a tag that
 * moves; it does not say where the image is.
 *
 * Otherwise an artifact the registry does not resolve is refused: a lockfile
 * that looked pinned while an upstream re-push flowed through would be worse
 * than a refusal. An operator who accepts the downgrade states a
 * `mutableTagReason` on the input, where review sees it. The artifact is then
 * pinned by its tag, loudly, and the lock records why it has no digest.
 *
 * @returns {Promise<{digest: string, unresolved?: string, unresolvedDetail?: string}>}
 */
async function pinArtifact(spec, artifact, fetchImpl) {
  if (artifact.digest) return { digest: artifact.digest };
  const tag = artifact.version || "latest";
  const ref = `${artifact.identifier}:${tag}`;
  if (parseImageRef(artifact.identifier).registry === null) {
    throw new ResolveError(
      spec.name,
      `oci ${JSON.stringify(artifact.written)} names no registry and writes no digest, so nothing says which ` +
      `image it is: a tag is resolved only by a registry the reference names (ADR-0083 §2), and a bare name ` +
      `is a local build, which no registry is asked for (§4). A mutableTagReason does not change this. Name ` +
      `the registry in the identifier, as the MCP server.json format writes it (ghcr.io/<owner>/<image>:<tag>), ` +
      `or write its digest`,
    );
  }
  const probe = await probeOciDigest(artifact.identifier, tag, fetchImpl);
  if (probe.state === "present") return { digest: probe.digest };
  if (typeof spec.mutableTagReason === "string" && spec.mutableTagReason !== "") {
    // Explicitly acknowledged by the operator. Still loud — a mutable-tag pin
    // is a real supply-chain downgrade, and the acknowledgement records WHO
    // accepted it, not that it stopped being one.
    process.stderr.write(
      `resolve-inputs: ${spec.name}: pinning by MUTABLE TAG ${ref} (${probe.state}` +
      `${probe.detail ? `: ${probe.detail}` : ""}) — reason: ${spec.mutableTagReason}. ` +
      `An upstream re-push can flow through until that condition lifts.\n`,
    );
    // Record WHY there is no digest, rather than omitting the field and leaving
    // a reader to infer it. lectio's rule: an unresolved reference is surfaced,
    // not hidden, and "outside coverage" is never reported as "does not exist".
    return { digest: "", unresolved: probe.state, unresolvedDetail: probe.detail ?? "" };
  }
  throw new ResolveError(
    spec.name,
    `could not resolve an OCI digest for ${ref} — registry probe returned "${probe.state}"` +
    `${probe.detail ? ` (${probe.detail})` : ""}: ${PROBE_SAYS[probe.state]}. ` +
    `Refusing to pin by mutable tag: the lockfile would look pinned while an upstream re-push ` +
    `flowed through. ${INPUT_IMAGE_REMEDY[probe.state]}, or set \`mutableTagReason = "…"\` on ` +
    `[inputs.${spec.name}] stating why and what lifts it (ADR-0041).`,
  );
}

/**
 * What each state `probeOciDigest` reports of an image it did not resolve
 * says, as a refusal tells it. The probe asks anonymously, and a registry may
 * answer an image it keeps private as it answers one it does not have (ghcr
 * does), so `unauthorized` says nothing of whether the image exists, and
 * `unreachable` is no answer that names a digest: none at all, a status no
 * state reads, or a 200 that names none the lock records. No refusal reads
 * `notApplicable`: an image that names no registry is refused, or is a local
 * build, before any registry is asked.
 */
const PROBE_SAYS = {
  absent: "the registry has no such tag",
  unauthorized:
    "the registry would not show it to an anonymous request, which a registry may answer alike for an " +
    "image it keeps private and one it does not have",
  unreachable: "the registry gave no answer that names a digest, so nothing says which image the tag names",
};

/** What an operator does about an input's image, by what the probe said of it. */
const INPUT_IMAGE_REMEDY = {
  absent: "Publish the image",
  unauthorized:
    "Have the image published where an anonymous request can read it, or its digest written in its server.json",
  unreachable: "Resolve again once the registry answers",
};

/** What an operator does about an image cluster.toml names, by what the probe said of it. */
const OPERATOR_IMAGE_REMEDY = {
  absent: "publish the image, or write it by digest in cluster.toml",
  unauthorized: "write it by digest in cluster.toml",
  unreachable: "resolve again once the registry answers, or write it by digest in cluster.toml",
};

/**
 * A registry gave no answer: each request the probe made of it failed before
 * a response arrived. Its message says what failed each time.
 */
class RegistryUnreachable extends Error {}

/** RFC 6750 §2.1's `b64token`, the text a bearer token is sent as. */
const B64TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

/** RFC 9110 §5.6.2's `tchar`, one character of a token. */
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;

/**
 * A challenge a `WWW-Authenticate` field writes: its scheme in lowercase, and
 * the token68 or the parameters written after it, each name in lowercase.
 *
 * @typedef {{ scheme: string, token68: string|null, params: Map<string, string> }} Challenge
 */

/**
 * Read a `WWW-Authenticate` field by RFC 9110's grammar (§11.6.1): a list of
 * challenges, each a scheme and then, after one or more spaces, a token68 or
 * a list of parameters (§11.3). A parameter is `name=value`, its value a
 * token or a quoted-string (§11.2, §5.6.4), so a comma or a quote escaped
 * inside a quoted-string is the value's. A list may hold empty elements
 * (§5.6.1). A scheme and a parameter's name are case-insensitive (§11.1,
 * §11.2), and a name written twice in one challenge is refused (§11.2), as is
 * any text the grammar does not write: nothing is read from such a field.
 *
 * @param {string} text
 * @returns {{ challenges: Challenge[] } | { problem: string }}
 */
export function readChallenges(text) {
  const n = text.length;
  let i = 0;
  const ows = () => {
    while (i < n && (text[i] === " " || text[i] === "\t")) i += 1;
  };
  const token = () => {
    const start = i;
    while (i < n && TCHAR.test(text[i])) i += 1;
    return text.slice(start, i);
  };
  // A quoted-string at i, its quoted-pairs read, or null where none is
  // written. qdtext and quoted-pair as §5.6.4 writes them.
  const quoted = () => {
    let value = "";
    for (let j = i + 1; j < n; j += 1) {
      const c = text.charCodeAt(j);
      if (c === 0x22) {
        i = j + 1;
        return value;
      }
      const escaped = c === 0x5c;
      const at = escaped ? j + 1 : j;
      const d = text.charCodeAt(at);
      const allowed = d === 0x09 || d === 0x20 || (d >= 0x21 && d <= 0x7e && (escaped || (d !== 0x22 && d !== 0x5c))) ||
        (d >= 0x80 && d <= 0xff);
      if (at >= n || !allowed) return null;
      value += text[at];
      j = at;
    }
    return null;
  };
  // An auth-param at i as [name, value], or null, with i where it was.
  const authParam = () => {
    const start = i;
    const name = token();
    ows();
    if (name === "" || text[i] !== "=") {
      i = start;
      return null;
    }
    i += 1;
    ows();
    const value = text[i] === "\"" ? quoted() : token() || null;
    if (value === null) {
      i = start;
      return null;
    }
    return [name.toLowerCase(), value];
  };
  // Whether an element ends at i: OWS, then a comma or the end.
  const ends = () => {
    const start = i;
    ows();
    if (i === n || text[i] === ",") return true;
    i = start;
    return false;
  };
  const unread = () => ({
    problem: `is not written as RFC 9110 writes a list of challenges (§11.6.1): character ${i + 1} is not read`,
  });

  /** @type {Challenge[]} */
  const challenges = [];
  // The challenge a parameter after a comma belongs to: one whose scheme is
  // followed by spaces and no token68.
  /** @type {Challenge|null} */
  let listing = null;
  /**
   * @param {Challenge} challenge
   * @param {[string, string]} param
   */
  const add = (challenge, [name, value]) => {
    if (challenge.params.has(name)) {
      return { problem: `names the parameter ${JSON.stringify(name)} twice in one challenge (RFC 9110 §11.2)` };
    }
    challenge.params.set(name, value);
    return null;
  };
  for (;;) {
    ows();
    if (i === n) return { challenges };
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    if (listing !== null) {
      const param = authParam();
      if (param !== null) {
        if (!ends()) return unread();
        const refused = add(listing, param);
        if (refused !== null) return refused;
        continue;
      }
    }
    const scheme = token();
    if (scheme === "") return unread();
    /** @type {Challenge} */
    const challenge = { scheme: scheme.toLowerCase(), token68: null, params: new Map() };
    challenges.push(challenge);
    listing = null;
    if (text[i] !== " ") {
      if (!ends()) return unread();
      continue;
    }
    while (text[i] === " ") i += 1;
    listing = challenge;
    if (ends()) continue;
    const first = authParam();
    if (first !== null) {
      if (!ends()) return unread();
      const refused = add(challenge, first);
      if (refused !== null) return refused;
      continue;
    }
    // A token68, which is RFC 6750's b64token, up to where the element ends.
    const start = i;
    while (i < n && text[i] !== "," && text[i] !== " " && text[i] !== "\t") i += 1;
    const written = text.slice(start, i);
    if (!B64TOKEN.test(written) || !ends()) {
      i = start;
      return unread();
    }
    challenge.token68 = written;
    listing = null;
  }
}

/**
 * Ask `url`, and ask once more when the request fails before any response
 * arrives. Every request the probe makes is a HEAD or a GET, which HTTP lets a
 * client repeat after such a failure, and a client does not repeat a repeat
 * that failed (RFC 9110 §9.2.2). A response is the registry's answer, whatever
 * its status, and is never asked again.
 *
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function askRepeatingOnce(fetchImpl, url, init) {
  let first;
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    first = error;
  }
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    throw new RegistryUnreachable(`${rejectionDetail(first)}; asked once more: ${rejectionDetail(error)}`);
  }
}

/**
 * Probe a registry for a tag's digest, reporting WHICH outcome occurred
 * (ADR-0041 / cloister-091106). This is the "pin by digest, not tag" step: the
 * mutable tag is resolved to an immutable `sha256:` at resolve time, and
 * consumers pull by digest, so an upstream re-push after resolve can't flow
 * through until a deliberate re-resolve surfaces the changed digest as a diff.
 *
 * Standard registry auth: HEAD the manifest; on 401, parse the
 * `WWW-Authenticate: Bearer` challenge, fetch an anonymous token, and ask
 * again. `fetchImpl` is injectable for tests.
 *
 * A request that fails before any response arrives is asked once more, and a
 * repeat that fails is not repeated (`askRepeatingOnce`, RFC 9110 §9.2.2). A
 * response is the registry's answer, whatever its status.
 *
 * The predecessor this replaced collapsed six distinct conditions into `""` — no registry
 * host, an unparseable auth challenge, no realm, no bearer, any non-ok status,
 * and a thrown fetch. A caller then cannot tell "the image is not published"
 * from "I could not look", and the refusal message has to hedge with a
 * disjunction ("unpublished, private without creds, or unreachable").
 *
 * That collapse is what lectio's model forbids: absence is not nonexistence,
 * and "outside coverage" must not be reported as "does not exist"
 * (lectio ARCHITECTURE.md; `read.rs` — "predating first_observed_at is
 * 'outside coverage', not absent"). lectio surfaces an unresolvable reference
 * explicitly — `dangling: true`, "surfaced not hidden" — rather than omitting
 * the field.
 *
 * Outcomes, and what each tells an operator to DO:
 *
 *   { state: "present",     digest }  pinned; nothing to do
 *   { state: "absent"    }            the registry answered 404 — publish it
 *   { state: "unauthorized", detail } 401/403, or no anonymous token — it may
 *                                     or may not exist: the probe asks
 *                                     anonymously, so a private image is
 *                                     written by digest
 *   { state: "unreachable", detail }  no answer: a request failed twice before
 *                                     any response, or a status none of these
 *                                     reads (5xx) — resolve again; says nothing
 *                                     about whether the image exists
 *   { state: "notApplicable" }        the ref names no registry (Docker's rule,
 *                                     `parseImageRef`) — nothing was ever asked
 *
 * The name and its tag are read as one reference, by Docker's rules
 * (`parseImageRef`), so a URL is made only from one Docker reads, and one it
 * refuses is thrown before anything is asked. A digest the registry answers is
 * present only when it is a sha256 digest, the one the lock records.
 *
 * @param {string} ref the image's name with its registry, e.g. `ghcr.io/acme/db`
 * @param {string} version the tag to resolve
 * @returns {Promise<{state: string, digest?: string, detail?: string}>}
 */
export async function probeOciDigest(ref, version, fetchImpl = fetch) {
  const { registry, repository, tag } = parseImageRef(`${ref}:${version}`);
  if (registry === null) return { state: "notApplicable" };
  const { host, repository: repo } = registryApi(registry, repository);
  const accept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");
  const manifestUrl = `https://${host}/v2/${repo}/manifests/${tag}`;
  try {
    let res = await askRepeatingOnce(fetchImpl, manifestUrl, { method: "HEAD", headers: { Accept: accept } });
    if (res.status === 401) {
      // The challenge is read by RFC 9110's grammar: a scope is a quoted
      // string, and the one Docker's token service writes holds commas
      // (`repository:acme/db:pull,push`).
      const read = readChallenges(res.headers.get("www-authenticate") ?? "");
      if ("problem" in read) return { state: "unauthorized", detail: `401 whose WWW-Authenticate ${read.problem}` };
      const offered = read.challenges.filter((challenge) => challenge.scheme === "bearer");
      if (offered.length === 0) return { state: "unauthorized", detail: "401 with no Bearer challenge" };
      if (offered.length > 1) {
        return { state: "unauthorized", detail: "401 with two Bearer challenges, and nothing says which one to answer" };
      }
      const params = offered[0].params;
      const realm = params.get("realm") ?? "";
      if (realm === "") return { state: "unauthorized", detail: "401 challenge names no realm" };
      const tokenUrl = URL.canParse(realm) ? new URL(realm) : null;
      if (tokenUrl === null || (tokenUrl.protocol !== "https:" && tokenUrl.protocol !== "http:")) {
        return { state: "unauthorized", detail: "401 challenge's realm is not an http(s) URL" };
      }
      // fetch refuses a URL that names a username or password, and says so
      // with the URL in its message.
      if (tokenUrl.username !== "" || tokenUrl.password !== "") {
        return { state: "unauthorized", detail: "401 challenge's realm names a username or password" };
      }
      const service = params.get("service") ?? "";
      if (service !== "") tokenUrl.searchParams.set("service", service);
      // A scope lists its entries with a space between each, and the token
      // service reads each as a scope parameter of its own (distribution's
      // token authentication specification).
      const scope = params.get("scope") ?? "";
      if (scope !== "") {
        for (const entry of scope.split(" ")) tokenUrl.searchParams.append("scope", entry);
      }
      const tokenRes = await askRepeatingOnce(fetchImpl, tokenUrl.toString());
      if (tokenRes.status >= 500) {
        return { state: "unreachable", detail: `the token endpoint returned ${tokenRes.status}` };
      }
      if (!tokenRes.ok) return { state: "unauthorized", detail: `anonymous token exchange refused (${tokenRes.status})` };
      let tok;
      try {
        tok = await tokenRes.json();
      } catch (error) {
        // A body that is not JSON is the endpoint's answer, and holds no
        // token. Any other failure is its bytes not arriving.
        if (error instanceof SyntaxError) return { state: "unauthorized", detail: "the anonymous token answer is not JSON" };
        throw new RegistryUnreachable(`reading the token answer: ${rejectionDetail(error)}`);
      }
      // The token service names it `token`, and `access_token` as OAuth 2.0
      // does, and a client takes `token` first.
      const bearer = [tok?.token, tok?.access_token].find((value) => typeof value === "string" && value !== "");
      if (bearer === undefined) return { state: "unauthorized", detail: "the anonymous token answer holds no token" };
      // A token is sent as RFC 6750 writes one. One written otherwise is not
      // sent, and not repeated here: fetch would refuse the header and say so
      // with the token in its message.
      if (!B64TOKEN.test(bearer)) {
        return { state: "unauthorized", detail: "the anonymous token is not written as a bearer token (RFC 6750 §2.1)" };
      }
      // Ask the host that challenged. A registry such as registry.k8s.io
      // redirects to another host, and fetch drops Authorization on a
      // cross-origin redirect, so asking the first URL again would arrive
      // without the token. `res.url` is where the redirects ended.
      res = await askRepeatingOnce(fetchImpl, res.url || manifestUrl, {
        method: "HEAD",
        headers: { Accept: accept, Authorization: `Bearer ${bearer}` },
      });
    }
    // 404 is the one status that means the image genuinely is not there.
    // Everything else non-ok is "could not determine" and must not be reported
    // as absence.
    if (res.status === 404) return { state: "absent" };
    if (res.status === 401 || res.status === 403) {
      return { state: "unauthorized", detail: `registry returned ${res.status}` };
    }
    if (!res.ok) return { state: "unreachable", detail: `registry returned ${res.status}` };
    const digest = res.headers.get("docker-content-digest") || "";
    if (!digest) return { state: "unreachable", detail: "200 with no docker-content-digest header" };
    if (!isSha256Digest(digest)) {
      return { state: "unreachable", detail: "200 whose docker-content-digest is not a sha256 digest (64 lowercase hexadecimal characters)" };
    }
    return { state: "present", digest };
  } catch (error) {
    // Only a registry that gave no answer is reported as one. Anything else
    // thrown here is a fault in this reading, which says nothing of the
    // registry.
    if (error instanceof RegistryUnreachable) return { state: "unreachable", detail: error.message };
    throw error;
  }
}

/**
 * Shape an input's resolved oci package into the cluster.lock.toml row.
 * Omits empty version/digest so the emitted TOML stays minimal.
 */
function ociLockfileRow(oci) {
  const row = { identifier: oci.identifier };
  if (oci.version) row.version = oci.version;
  if (oci.digest) row.digest = oci.digest;
  // When there is no digest, say WHY. Omitting the field made "unpinned"
  // indistinguishable from "digest not applicable" — a reader of the lockfile
  // alone could not tell a deliberate downgrade from a shape that never had an
  // image. Per lectio's rule, an unresolved reference is surfaced rather than
  // hidden, and "outside coverage" is never rendered as "does not exist":
  // ghcr answers identically for an unpublished and a private image, so this
  // records `unauthorized`, never `absent`, unless the registry actually 404s.
  if (!oci.digest && oci.unresolved) {
    row.unresolved = oci.unresolved;
    if (oci.unresolvedDetail) row.unresolvedDetail = oci.unresolvedDetail;
  }
  return row;
}

/**
 * Derive the `stripPrefix` a generated backend needs, given one group's
 * `advertisedPrefix` + `upstreamNames` (cloister-2d987e, Bug 3 of the
 * mache resolver migration).
 *
 * A backend lists each tool its `claims` names under its `stripPrefix`
 * followed by the upstream's name, and sends a call of that name upstream
 * with `stripPrefix` removed (`ProxyToolNames`, src/manifest/spec.ts;
 * ADR-0006, amended 2026-12-23). The gateway's check refuses a claim the
 * backend would list outside its prefix. A group is listed under its
 * `advertisedPrefix`, as wire/meta-groups.md has it, with no name prefixed
 * twice. So:
 *
 *   - already-prefixed upstreamNames (llo's shape: advertisedPrefix
 *     "lsp_", upstreamNames ["lsp_hover", ...]) — each is listed and sent
 *     as it is. stripPrefix stays "".
 *   - bare upstreamNames under a non-empty advertisedPrefix (mache's
 *     shape: advertisedPrefix "mache_", upstreamNames ["find_callers",
 *     ...]) — stripPrefix = advertisedPrefix, so "find_callers" is
 *     listed as "mache_find_callers" and a call of that is sent back as
 *     "find_callers".
 *
 * A group whose upstreamNames MIX both shapes (some already start with
 * advertisedPrefix, some don't) can't be given one correct stripPrefix —
 * stripping would break the already-prefixed subset (double-strip) or
 * leaving it unset would break the bare subset (Bug 3). That's a
 * malformed group; this throws rather than silently guessing.
 *
 * Returns "" when advertisedPrefix is empty (no prefix to strip) or all
 * upstreamNames are already prefixed.
 *
 * Exported for unit tests.
 */
export function deriveStripPrefix(group) {
  const prefix = typeof group.advertisedPrefix === "string" ? group.advertisedPrefix : "";
  if (prefix === "") return "";

  const names = Array.isArray(group.upstreamNames) ? group.upstreamNames : [];
  const bareCount     = names.filter((n) => !n.startsWith(prefix)).length;
  const prefixedCount = names.length - bareCount;

  if (bareCount > 0 && prefixedCount > 0) {
    throw new Error(
      `_meta.art.cloister/v1.groups (name="${group.name}"): upstreamNames mixes names ` +
      `already prefixed with "${prefix}" and bare names that aren't — cloister can't ` +
      `derive a single correct stripPrefix for this group. Either prefix every ` +
      `upstreamNames entry with "${prefix}" or none of them.`,
    );
  }

  // All-bare → list each under the advertised prefix, and remove it from
  // a call's name. All-already-prefixed → each is listed and sent as it is.
  return bareCount > 0 ? prefix : "";
}

/**
 * Derive whether generated backends must run the MCP session lifecycle, from
 * the transport the SERVER declares (cloister-4ae222, ADR-0057 property A).
 *
 * The tool already publishes this, in one of two places — see
 * `declaredTransportTypes()` for both shapes and why both are read. Requiring
 * an operator to ALSO set `requiresSession` in cluster.toml made it a second
 * statement of one fact — and mache's row omitted it, so every `mache_*` tool
 * silently vanished from tools/list with a 404 "Invalid session ID"
 * (cloister-af794d). A boolean per input is also unrepresentable for a server
 * offering both stdio and streamable-http.
 *
 * What is derived, and why it is safe:
 *   stdio            -> false. A pipe has no session; there is nothing to
 *                       establish.
 *   streamable-http  -> true. NOTE the MCP spec makes `Mcp-Session-Id`
 *                       OPTIONAL for the server to assign, so this is not
 *                       "the spec guarantees a session". It is: perform the
 *                       `initialize` handshake (which MCP requires anyway) and
 *                       carry the session id back IF one is returned. That is
 *                       correct against both session-requiring servers
 *                       (mark3labs/mcp-go — mache, rosary) and sessionless
 *                       ones, so deriving true costs nothing when false.
 *   sse              -> true. Legacy transport with its own session model.
 *
 * Returns null when no transport is declared, so the caller can fall back to
 * the operator's explicit value rather than guessing.
 *
 * @param {unknown} doc Parsed server.json.
 * @returns {boolean|null}
 */
export function deriveRequiresSession(doc) {
  const types = declaredTransportTypes(doc);
  if (types.length === 0) return null;
  // Any HTTP-shaped transport means run the lifecycle. A server offering both
  // stdio and streamable-http still needs it on the HTTP leg, which is the leg
  // cloister uses — a single boolean cannot express "depends", so bias to the
  // transport cloister actually speaks.
  return types.some((t) => t === "streamable-http" || t === "sse");
}

/**
 * Transport type strings a server.json declares, from EITHER location.
 *
 * Two shapes coexist in the ecosystem as of 2026-07-28 and both are live:
 *
 *   remotes[].type              mache, rosary, canonical-hours
 *   packages[].transport.type   ley-line-open (11.2 dropped `remotes` entirely)
 *
 * Reading only `remotes[]` silently returns null for ley-line-open, which falls
 * back to the operator's explicit flag — unset for [inputs.llo] — and would have
 * treated a streamable-http server as sessionless. That is the same failure that
 * hid every mache_* tool behind a 404, arriving from the other direction.
 *
 * This is deliberately tolerant rather than picking a winner: cloister does not
 * own the registry schema and cannot make upstreams converge. When one shape
 * wins, delete the other branch — do not add a third.
 *
 * @param {unknown} doc Parsed server.json.
 * @returns {string[]}
 */
export function declaredTransportTypes(doc) {
  if (!doc || typeof doc !== "object") return [];
  // Deliberately does NOT read
  // `_meta['io.modelcontextprotocol.registry/publisher-provided'].artifacts`.
  // Those entries are package identity for an artifact-only producer and imply
  // no MCP surface (cloister-02dd65 / notme-6e5330). Reading them here would
  // treat an image publisher as an MCP server — the exact failure notme avoided
  // by refusing a placeholder transport. Pinned by test.
  const out = [];
  const push = (t) => { if (typeof t === "string" && t) out.push(t); };

  if (Array.isArray(doc.remotes)) {
    for (const r of doc.remotes) if (r && typeof r === "object") push(r.type);
  }
  if (Array.isArray(doc.packages)) {
    for (const pkg of doc.packages) {
      if (pkg && typeof pkg === "object" && pkg.transport && typeof pkg.transport === "object") {
        push(pkg.transport.type);
      }
    }
  }
  return out;
}

/**
 * Derive `[[generatedBackends]]` rows from a resolved input spec, its
 * (already-validated) `_meta.art.cloister/v1` block and its server.json, as
 * `readServerJson` reads it. When `meta` is `null` (the server.json carries
 * no block), emits the heuristic-fallback single-backend row with
 * `claims=[]`, `handlesPrefix=""`, `dynamicTools=true`.
 *
 * Each row carries `input` so operators can trace back to the source
 * [inputs.<name>] block, plus `urlBinding`/`serviceBinding` inherited
 * from the spec when set (downstream manifest emitter wires those to
 * env bindings).
 *
 * Exported for unit tests.
 */
export function deriveGeneratedBackends(spec, meta, doc) {
  // ADR-0051 §3: a UDS input emits `udsForward` rows carrying socketPath;
  // everything else keeps emitting `mcpProxy` exactly as before. The companion
  // dial and capnp ToolCall/ToolResult codec downstream are reused unchanged —
  // this only selects which backend kind the lockfile row names.
  //
  // requiresSession is deliberately NOT threaded onto a udsForward row: the MCP
  // session lifecycle is a Streamable-HTTP concern, and a capnp-over-UDS call
  // has no HTTP request to carry `Mcp-Session-Id` on. Emitting it would be a
  // field the transport cannot honour.
  const transport = declaredTransport(spec);
  const uds = transport.kind === "udsForward";

  // requiresSession is DERIVED from the transport the server declares, and there
  // is no fallback (cloister-553c39).
  //
  // The operator used to be able to state it in cluster.toml, and an undeclared
  // transport fell back to that flag — defaulting to false when unset. Both
  // halves were wrong:
  //
  //   As a declaration, it restated a fact the server already publishes. mache's
  //   row omitted it once and every mache_* tool vanished from tools/list behind
  //   a 404 "Invalid session ID" (cloister-af794d), because a boolean nobody
  //   maintained disagreed with the transport.
  //
  //   As a fallback, it GUESSED. An undeclared transport is an unresolvable
  //   fact, and neither guess is defensible: false skips the handshake and
  //   404s a session-requiring server (mache + rosary are mark3labs/mcp-go,
  //   which enforces Mcp-Session-Id); true sends a handshake to a stdio server
  //   that has no session to establish.
  //
  // So it fails closed instead, naming the input — the same posture as the OCI
  // digest refusal above, and for the same reason: a lockfile that LOOKS
  // resolved is worse than a build that stops. This is measurably load-bearing,
  // not theoretical: rosary's server.json on main ships packages[0].transport
  // MISSING (rosary-5d9d56), so bumping that input reaches exactly this branch.
  //
  // Not applicable to a UDS row: the MCP session lifecycle is a Streamable-HTTP
  // concern and a capnp-over-UDS call has no HTTP request to carry
  // `Mcp-Session-Id` on, so the field is never emitted there and an undeclared
  // transport is not a problem for it.
  // Every server.json is read so. Bytes that are not one are refused before
  // this reads them (`readServerJson`, ADR-0026, amended 2026-12-23): they
  // were read as a server.json that declares no transport, and so as
  // sessionless, which is the guess this refuses.
  let requiresSession = false;
  // An artifact publisher is exempt: it declares no protocol, so "does it need a
  // session" is not an unanswered question, it is an inapplicable one.
  if (!uds && !isArtifactOnly(doc)) {
    const derived = deriveRequiresSession(doc);
    if (derived === null) {
      // Plain Error, not ResolveError: deriveGeneratedBackends' caller already
      // wraps thrown messages as `ResolveError(spec.name, e.message)`, so
      // constructing one here produced `input "llo": input "llo": …`. Same
      // convention as deriveStripPrefix.
      throw new Error(
        `declares no transport, so requiresSession cannot be derived. Cloister ` +
        `reads either \`remotes[].type\` or \`packages[].transport.type\`; this ` +
        `server.json has neither. Refusing to guess: false would skip the MCP ` +
        `session handshake and 404 every tool on a session-requiring server, ` +
        `true would send a handshake to a stdio server. Ask the producer to ` +
        `publish its transport (ADR-0057 property A).`,
      );
    }
    requiresSession = derived;
  }

  const transportFields = { ...transport, ...(requiresSession ? { requiresSession: true } : {}) };

  if (meta === null) {
    // Heuristic fallback: one backend, claims=[] (legacy claim-all),
    // handlesPrefix="", dynamicTools=true. Per the README §"Heuristic
    // fallback": the resolver falls back to a documented single-backend
    // default + warning when _meta.art.cloister/v1 is absent.
    return [{
      input:          spec.name,
      name:           spec.name,
      handlesPrefix:  "",
      claims:         [],
      dynamicTools:   true,
      ...transportFields,
    }];
  }

  return meta.groups.map((g) => ({
    input:          spec.name,
    name:           g.name,
    // Default advertisedPrefix to "" when callers feed pre-validated
    // meta (parseServerJsonMeta fills the field) or when callers pass
    // a raw group object — wire/meta-groups.md treats absence as "".
    handlesPrefix:  typeof g.advertisedPrefix === "string" ? g.advertisedPrefix : "",
    // stripPrefix (cloister-2d987e, Bug 3): only needed when
    // upstreamNames are bare under a non-empty advertisedPrefix — see
    // deriveStripPrefix's doc comment. "" for llo's already-prefixed
    // shape preserves today's behavior exactly.
    stripPrefix:    deriveStripPrefix(g),
    claims:         g.upstreamNames.slice(),
    dynamicTools:   true,
    ...transportFields,
  }));
}

// ── Lockfile shape ──────────────────────────────────────────────────────

/**
 * Build the cluster.lock.toml document body, in the lock's format
 * (`LOCK_SCHEMA`, the rows `struct ClusterLock` declares): the source
 * cluster.toml's name and version, then each input in its own
 * `[inputs.<name>]` table mirroring the source cluster.toml structure.
 *
 * Phase 3 (cloister-cb7263): when at least one resolved input carries
 * a `generatedBackends` array (one backend declaration per
 * `_meta.art.cloister/v1.groups[]` entry, or one heuristic-fallback
 * backend when _meta is absent), the lockfile gains a
 * `[[generatedBackends]]` array-of-tables section. Operators commit
 * this; `cloister cluster generate` reads it and adds the rows to the
 * gateway's declaration (gateway/gateway.json, ADR-0090) as backends.
 */
export function buildLockfile(clusterMetadata, resolvedInputs, images = []) {
  const doc = {
    "schema": LOCK_SCHEMA,
    "cluster": clusterMetadata.name,
    "version": clusterMetadata.version,
    "inputs": Object.fromEntries(
      resolvedInputs.map((row) => [
        row.name,
        {
          ref:          row.ref,
          resolved:     row.resolved,
          sha256:       row.sha256,
          fetchedFrom:  row.fetchedFrom,
          signer:       row.signer,
          bytes:        row.bytes,
          // ADR-0038: the tool's self-declared OCI image (packages[].oci),
          // when present. Omitted for inputs whose server.json carries no
          // oci package — back-compat with pre-ADR-0038 lockfiles.
          ...(row.oci ? { oci: ociLockfileRow(row.oci) } : {}),
          // Per-bundle images for a multi-image producer, each digest-pinned.
          // Absent for the single-image case, so four existing inputs are
          // byte-unchanged.
          ...(row.ociBundles?.length ? { ociBundles: row.ociBundles.map((b) => ({
            bundle: b.bundle,
            ...ociLockfileRow(b),
            // The producer's own per-bundle facts, carried so Inv 14 can compare
            // them against what cluster.toml restates by hand (cloister-d8e8fb).
            // Empty values are dropped so the lockfile stays byte-stable for a
            // producer that declares only the image.
            ...(b.declared?.tier ? { declaredTier: b.declared.tier } : {}),
            ...(b.declared?.kind ? { declaredKind: b.declared.kind } : {}),
            ...(b.declared?.httpPort ? { declaredHttpPort: b.declared.httpPort } : {}),
            ...(b.declared?.ipcSocket ? { declaredIpcSocket: b.declared.ipcSocket } : {}),
          })) } : {}),
        },
      ]),
    ),
  };

  // Flatten every input's generatedBackends[] into a single
  // [[generatedBackends]] array-of-tables. Each row carries its
  // `input` field so the operator can trace which [inputs.<name>]
  // block emitted it. Only emit the section when at least one row
  // exists, so a lock with none stays byte-stable.
  const generatedRows = [];
  for (const row of resolvedInputs) {
    if (Array.isArray(row.generatedBackends)) {
      for (const backend of row.generatedBackends) {
        generatedRows.push(backend);
      }
    }
  }
  if (generatedRows.length > 0) {
    doc.generatedBackends = generatedRows;
  }

  // ADR-0083 §2: the digest of each operator image that names a registry by
  // tag, and of each written by digest. Only emitted when there is one, so a
  // cluster without any stays byte-unchanged.
  if (images.length > 0) {
    doc.images = images.map(({ ref, digest }) => ({ ref, digest }));
  }

  return doc;
}

/**
 * The operator images `cluster resolve` pins (ADR-0083 §2): each one the
 * cluster declares (`operatorImages`) that names a registry and is not written
 * by digest. One with no tag means `latest`, as it does to Docker. A bare name
 * is a local build, and is never looked up in any registry (see
 * `parseImageRef`).
 *
 * @param {object} cluster the parsed cluster.toml (`parseTomlToCluster`)
 * @returns {Map<string, string[]>} reference → the bundles naming it
 */
export function operatorImagesToPin(cluster) {
  const refs = new Map();
  for (const [ref, bundles] of operatorImages(cluster)) {
    const { registry, digest } = parseImageRef(ref);
    if (registry && !digest) refs.set(ref, bundles);
  }
  return refs;
}

/**
 * The operator images written by digest (ADR-0083 §2, amended 2026-12-09):
 * each is recorded in `[[images]]` at the digest written, and no registry is
 * asked. A compose file or manifest runs the reference as written; the row is
 * where the microVM placement records the rootfs it imports from the image.
 * One that names no registry is recorded too: its digest says which bytes it
 * is, and compose fetches them where Docker reads the name (§4).
 *
 * @param {object} cluster the parsed cluster.toml (`parseTomlToCluster`)
 * @returns {Array<{ref: string, digest: string}>} in reference order
 */
export function operatorImagesWritten(cluster) {
  const rows = [];
  for (const ref of operatorImages(cluster).keys()) {
    const { digest } = parseImageRef(ref);
    if (isSha256Digest(digest)) rows.push({ ref, digest });
  }
  return rows.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/**
 * Pin each image by its registry digest, through the probe inputs use. An
 * image the registry does not resolve is refused by name, as an input's is
 * (ADR-0041): a lock that looked pinned while the tag ran would be worse than
 * a refusal. The probe asks anonymously, so a private image is written by
 * digest.
 *
 * @param {Map<string, string[]>} refs from `operatorImagesToPin`
 * @returns {Promise<{pins: Array<{ref: string, digest: string}>, failures: string[]}>}
 */
export async function pinOperatorImages(refs, fetchImpl = fetch) {
  const pins = [];
  const failures = [];
  const sorted = [...refs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [ref, bundles] of sorted) {
    const { registry, repository, tag } = parseImageRef(ref);
    const probe = await probeOciDigest(`${registry}/${repository}`, tag ?? "latest", fetchImpl);
    if (probe.state === "present" && probe.digest) {
      pins.push({ ref, digest: probe.digest });
    } else {
      failures.push(
        `image ${ref} (bundle ${bundles.join(", ")}) has no digest: the registry probe returned ` +
        `"${probe.state}"${probe.detail ? ` (${probe.detail})` : ""}: ${PROBE_SAYS[probe.state]}; ` +
        `${OPERATOR_IMAGE_REMEDY[probe.state]} (ADR-0083 §2)`,
      );
    }
  }
  return { pins, failures };
}

// The carry-forward lives with the one lock writer (./lockfile.mjs);
// re-exported for existing importers.
export { carryRootfsFromPreviousLock } from "./lockfile.mjs";

// ── CLI ─────────────────────────────────────────────────────────────────

export class ResolutionFailedError extends Error {}

/**
 * Resolve each input a cluster declares (ADR-0026): fetch it by its ref,
 * record its digest, and derive the backends its server.json declares. The
 * one resolution `cloister cluster resolve` and `cloister add` run, over the
 * inputs as the parser reads them (`parseTomlToCluster`), each with every
 * field the schema declares. Each input is reported as it resolves, a
 * failure by its name, and the failures are returned, so a caller reports
 * them beside whatever else it resolves.
 *
 * @param {object} cluster the parsed cluster.toml
 * @returns {Promise<{resolved: object[], failures: Error[]}>}
 */
export async function resolveDeclaredInputs(cluster, { fetchImpl = fetch, log = console.log, errLog = console.error } = {}) {
  const resolved = [];
  const failures = [];
  for (const spec of cluster.inputs) {
    try {
      const row = await resolveInput(spec, { fetchImpl });
      resolved.push(row);
      log(`  ✓ ${spec.name} → ${row.sha256.slice(0, 19)}... (${row.bytes} bytes)`);
    } catch (e) {
      failures.push(e);
      errLog(`  ✗ ${spec.name}: ${e.detail ?? e.message}`);
    }
  }
  return { resolved, failures };
}

export async function resolveClusterInputs({
  root = REPO_ROOT,
  fetchImpl = fetch,
  log = console.log,
  errLog = console.error,
  env = process.env,
} = {}) {
  const clusterTomlPath = env.CLOISTER_CLUSTER_TOML
    ? resolvePath(env.CLOISTER_CLUSTER_TOML)
    : resolvePath(root, "cluster.toml");
  const lockfilePath = env.CLOISTER_LOCKFILE
    ? resolvePath(env.CLOISTER_LOCKFILE)
    : resolvePath(root, "cluster.lock.toml");

  if (!existsSync(clusterTomlPath)) {
    throw new ToolchainError(`cluster.toml not found at ${clusterTomlPath}`);
  }
  // The one reading of cluster.toml (toml-to-cluster.mjs): every key held to
  // the published schema, each input read with every field the schema
  // declares, and what the file declares checked. So a file `cluster
  // generate` refuses is refused here, before anything is fetched.
  let cluster;
  try {
    cluster = await parseTomlToCluster(readFileSync(clusterTomlPath, "utf8"));
  } catch (e) {
    throw new ToolchainError(`failed to parse ${clusterTomlPath}: ${e.message}`);
  }

  const imageRefs = operatorImagesToPin(cluster);
  const written = operatorImagesWritten(cluster);
  // With nothing to resolve no lock is needed, and one that is there is written
  // again: the rows of an input cluster.toml no longer declares are not its
  // lock's (`clusterLock`, ./cluster-lock.mjs).
  if (cluster.inputs.length === 0 && imageRefs.size === 0 && written.length === 0 && !existsSync(lockfilePath)) {
    log(`resolve-inputs: no [inputs.*] declared in ${clusterTomlPath} — nothing to resolve`);
    return { lockfilePath, resolvedCount: 0 };
  }

  log(`resolve-inputs: resolving ${cluster.inputs.length} input(s) from ${clusterTomlPath}`);
  const { resolved, failures } = await resolveDeclaredInputs(cluster, { fetchImpl, log, errLog });

  // ADR-0083 §2: pin each operator image that names a registry by tag; one
  // written by digest is recorded at that digest.
  const { pins, failures: imageFailures } = await pinOperatorImages(imageRefs, fetchImpl);
  for (const { ref, digest } of pins) log(`  ✓ image ${ref} → ${digest.slice(0, 19)}...`);
  const images = [...pins, ...written].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  for (const failure of imageFailures) errLog(`  ✗ ${failure}`);

  if (failures.length > 0 || imageFailures.length > 0) {
    const parts = [
      ...(failures.length > 0 ? [`${failures.length} input(s) failed to resolve`] : []),
      ...(imageFailures.length > 0 ? [`${imageFailures.length} image(s) could not be pinned`] : []),
    ];
    throw new ResolutionFailedError(parts.join("; "));
  }

  const doc = buildLockfile(cluster.metadata, resolved, images);
  // Through the one lock writer: it carries every recorded rootfs row forward
  // while the pin is unchanged (cloister-991e65, cloister-1c4ef5), keeps the
  // row of each local build the declaration still names (no registry can
  // re-derive one), and writes atomically.
  writeLockfile(lockfilePath, doc, cluster);
  log(`\nresolve-inputs: wrote ${lockfilePath}`);
  return { lockfilePath, resolvedCount: resolved.length };
}

export async function main(_argv = process.argv.slice(2), deps = {}) {
  try {
    await resolveClusterInputs({
      root: deps.root ?? REPO_ROOT,
      fetchImpl: deps.fetchImpl ?? fetch,
      log: deps.log ?? console.log,
      errLog: deps.errLog ?? console.error,
      env: deps.env ?? process.env,
    });
    return 0;
  } catch (e) {
    const errLog = deps.errLog ?? console.error;
    if (e instanceof ResolutionFailedError) {
      errLog(`\nresolve-inputs: ${e.message}`);
      return 1;
    }
    if (e instanceof ToolchainError) {
      errLog(`resolve-inputs: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

// Run when invoked as a script (not when imported by tests).
const invokedAsScript = startedAsScript(import.meta);
if (invokedAsScript) {
  process.exitCode = await main();
}
