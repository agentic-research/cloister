// cli/test/cluster/resolve-inputs.test.mjs
//
// Contract tests for cli/lib/cluster/resolve-inputs.mjs — ADR-0026 Phase 1b
// resolver + lockfile writer (cloister-cf7a3b).
//
// Run with:
//   node --test cli/test/cluster/resolve-inputs.test.mjs
//
// Tests two surfaces:
//   - resolveInput(): per-spec file:// + https:// resolution, digest
//     pin verification, error shapes
//   - buildLockfile(): cluster.lock.toml document shape
//
// Synthesizes file:// fixtures in a tmpdir and mocks fetch() for
// network-shaped refs so tests don't depend on sockets or external
// services. No regex assertions per operator request — substring
// checks + structural deep-equals only.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveInput,
  buildLockfile,
  parseGithubRef,
  githubRefToHttpsUrl,
  readRef,
  parseServerJsonMeta,
  readServerJson,
  deriveGeneratedBackends,
  deriveStripPrefix,
  parsePackagesOci,
  parseBundleDeclarations,
  isArtifactOnly,
  probeOciDigest,
  readChallenges,
  pinOperatorImages,
  deriveRequiresSession,
  declaredTransportTypes,
} from "../../lib/cluster/resolve-inputs.mjs";
import { LOCK_SCHEMA } from "../../lib/cluster/lockfile.mjs";
import { ImageReferenceError, lockProblems } from "../../lib/oci-artifact.mjs";
import { locateCheckout } from "../../../lint/lib/recorded-checkout.mjs";

function sha256hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function specDefaults(partial) {
  return {
    name:     partial.name ?? "test-input",
    ref:      partial.ref ?? "",
    version:  partial.version ?? "",
    digest:   partial.digest ?? "",
    from:     partial.from ?? "",
    provides: partial.provides ?? [],
    requires: partial.requires ?? [],
  };
}

/**
 * The bytes of a server.json, as an input's ref names one: a JSON object that
 * declares its transport. `name` tells each test's bytes apart.
 */
function serverJson(name) {
  return Buffer.from(JSON.stringify({ name, version: "0.1.0", remotes: [{ type: "streamable-http" }] }));
}

// ── file:// resolver ─────────────────────────────────────────────────────

test("resolveInput: file:// — happy path returns resolved row with sha256", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-file-"));
  try {
    const path = resolve(dir, "payload.bin");
    const payload = serverJson("hello cloister inputs");
    writeFileSync(path, payload);

    const row = await resolveInput(specDefaults({
      name:    "alpha",
      ref:     `file://${path}`,
      version: "0.1.0",
    }));

    assert.equal(row.name, "alpha");
    assert.equal(row.ref, `file://${path}`);
    assert.equal(row.resolved, "0.1.0");
    assert.equal(row.sha256, `sha256:${sha256hex(payload)}`);
    assert.equal(row.fetchedFrom, `file://${path}`);
    assert.equal(row.signer, "");
    assert.equal(row.bytes, payload.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: a declared version is the one the server.json states, and the lock records that one whether one is declared or not (ADR-0026, amended 2026-12-27)", async () => {
  const ref = "https://example.com/server.json";
  const resolving = (version, stated) => resolveInput(specDefaults({ name: "tools", ref, version }), {
    fetchImpl: async () => new Response(JSON.stringify({ name: "tools", ...stated, remotes: [{ type: "streamable-http" }] })),
  });
  for (const version of ["0.1.0", ""]) assert.equal((await resolving(version, { version: "0.1.0" })).resolved, "0.1.0", version);
  assert.equal((await resolving("", {})).resolved, "");

  // A range is a version no server.json states, and a number is no version: it is text.
  for (const [version, stated, says] of [["0.2.0", { version: "0.1.0" }, '"0.1.0"'], ["^0.1", { version: "0.1.0" }, '"0.1.0"'], ["0.1.0", {}, "none"], ["1", { version: 1 }, "none"]]) {
    await assert.rejects(resolving(version, stated), {
      inputName: "tools",
      detail: `cluster.toml declares version "${version}", and ${ref} states ${says}. The ref chooses the server.json: ` +
        `declare the version it states, as it writes it, or a ref whose server.json states "${version}"`,
    });
  }
});

test("resolveInput: file:// — missing file errors with the path", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "missing", ref: "file:///does/not/exist" })),
    (err) => err.inputName === "missing" && err.detail.includes("file not found"),
  );
});

test("resolveInput: `from` (dev-loop override) wins over `ref`", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-from-"));
  try {
    const path = resolve(dir, "dev.bin");
    writeFileSync(path, serverJson("dev-loop content"));

    const row = await resolveInput(specDefaults({
      name: "alpha",
      ref:  "https://example.com/should-be-ignored",
      from: `file://${path}`,
    }));

    assert.equal(row.fetchedFrom, `file://${path}`, "from must take precedence over ref");
    assert.equal(row.bytes, serverJson("dev-loop content").length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── https:// resolver ────────────────────────────────────────────────────

test("resolveInput: https:// — happy path fetches + hashes", async () => {
  const payload = serverJson("https-fetched content");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://example.com/server.json");
    return new Response(payload, { status: 200, statusText: "OK" });
  };

  try {
    const row = await resolveInput(specDefaults({
      name: "remote",
      ref: "https://example.com/server.json",
      version: "0.1.0",
    }));

    assert.equal(row.name, "remote");
    assert.equal(row.ref, "https://example.com/server.json");
    assert.equal(row.resolved, "0.1.0");
    assert.equal(row.fetchedFrom, "https://example.com/server.json");
    assert.equal(row.bytes, payload.length);
    assert.equal(row.sha256, `sha256:${sha256hex(payload)}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveInput: http:// (unencrypted) is rejected with explicit error", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "insecure", ref: "http://example.com/foo" })),
    (err) => err.inputName === "insecure" && err.detail.includes("https://"),
  );
});

// ── digest pin (defense-in-depth) ────────────────────────────────────────

test("resolveInput: digest pin MATCH passes through", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-digest-ok-"));
  try {
    const path = resolve(dir, "pinned.bin");
    const payload = serverJson("pinned content");
    writeFileSync(path, payload);
    const pin = sha256hex(payload);

    const row = await resolveInput(specDefaults({
      name:   "pinned",
      ref:    `file://${path}`,
      digest: `sha256:${pin}`,
    }));
    assert.equal(row.sha256, `sha256:${pin}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: digest pin MISMATCH fails loudly (tamper defense)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-digest-bad-"));
  try {
    const path = resolve(dir, "tampered.bin");
    writeFileSync(path, Buffer.from("real content"));

    await assert.rejects(
      () => resolveInput(specDefaults({
        name:   "tampered",
        ref:    `file://${path}`,
        digest: "sha256:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      })),
      (err) => err.detail.includes("digest mismatch"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: digest pin accepts the bare-hex form (no sha256: prefix)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-digest-bare-"));
  try {
    const path = resolve(dir, "bare.bin");
    const payload = serverJson("bare digest content");
    writeFileSync(path, payload);
    const pin = sha256hex(payload);

    const row = await resolveInput(specDefaults({
      name:   "bare",
      ref:    `file://${path}`,
      digest: pin, // No sha256: prefix
    }));
    assert.equal(row.sha256, `sha256:${pin}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── unsupported scheme ───────────────────────────────────────────────────

test("resolveInput: an unsupported scheme is refused, naming the schemes a ref is written in", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "future", ref: "registry+npm://acme/tool" })),
    { inputName: "future", detail: 'unsupported ref scheme "registry+npm": a ref is a file://, https:// or github:// URL' },
  );
});

test("resolveInput: empty ref + empty from errors with explicit message", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "empty" })),
    (err) => err.detail.includes("neither"),
  );
});

// ── buildLockfile shape ──────────────────────────────────────────────────

test("buildLockfile: produces canonical document with schema marker + per-input rows", () => {
  const metadata = { name: "test-cluster", version: "0.1.0" };
  const inputs = [
    {
      name: "alpha", ref: "file:///foo", resolved: "0.1.0",
      sha256: "sha256:abc", fetchedFrom: "file:///foo", signer: "", bytes: 42,
    },
    {
      name: "beta", ref: "https://x/y", resolved: "1.0.0",
      sha256: "sha256:def", fetchedFrom: "https://x/y", signer: "", bytes: 100,
    },
  ];

  const doc = buildLockfile(metadata, inputs);

  assert.equal(doc.schema, LOCK_SCHEMA);
  assert.equal(doc.cluster, "test-cluster");
  assert.equal(doc.version, "0.1.0");
  // What the file is, is a comment above its rows (`lockText`), not a key.
  assert.equal("_comment" in doc, false);
  // Every key it writes is one the lock's reader reads.
  assert.deepEqual(lockProblems(doc), []);

  // Per-input rows present + carry the right fields.
  assert.deepEqual(Object.keys(doc.inputs).sort(), ["alpha", "beta"]);
  assert.equal(doc.inputs.alpha.sha256, "sha256:abc");
  assert.equal(doc.inputs.alpha.bytes, 42);
  assert.equal(doc.inputs.beta.fetchedFrom, "https://x/y");
  assert.equal(doc.inputs.beta.signer, "", "Phase 3 will populate; Phase 1b leaves empty");
});

test("buildLockfile: empty inputs[] produces a doc with empty inputs table (still valid)", () => {
  const doc = buildLockfile({ name: "empty", version: "0.0.1" }, []);
  assert.equal(doc.cluster, "empty");
  assert.deepEqual(doc.inputs, {}, "empty inputs table is valid");
});

// ── github:// scheme — parseGithubRef (cloister-5f5aee) ──────────────────

test("parseGithubRef: whole-repo at a branch", () => {
  assert.deepEqual(
    parseGithubRef("github://anthropic/skills@main"),
    { owner: "anthropic", repo: "skills", path: "", gitRef: "main" },
  );
});

test("parseGithubRef: whole-repo at a SHA", () => {
  assert.deepEqual(
    parseGithubRef("github://anthropic/skills@abc123def456"),
    { owner: "anthropic", repo: "skills", path: "", gitRef: "abc123def456" },
  );
});

test("parseGithubRef: whole-repo at a semver tag", () => {
  assert.deepEqual(
    parseGithubRef("github://anthropic/skills@v1.2.0"),
    { owner: "anthropic", repo: "skills", path: "", gitRef: "v1.2.0" },
  );
});

test("parseGithubRef: single-file path", () => {
  assert.deepEqual(
    parseGithubRef("github://anthropic/skills/python-bridge.md@v1.2.0"),
    { owner: "anthropic", repo: "skills", path: "python-bridge.md", gitRef: "v1.2.0" },
  );
});

test("parseGithubRef: multi-segment path", () => {
  assert.deepEqual(
    parseGithubRef("github://anthropic/skills/dir/sub/file.json@main"),
    { owner: "anthropic", repo: "skills", path: "dir/sub/file.json", gitRef: "main" },
  );
});

test("parseGithubRef: missing @<ref> throws", () => {
  assert.throws(
    () => parseGithubRef("github://anthropic/skills"),
    (err) => err.message.includes("must pin a git ref"),
  );
});

test("parseGithubRef: empty git-ref after @ throws", () => {
  assert.throws(
    () => parseGithubRef("github://anthropic/skills@"),
    (err) => err.message.includes("empty git ref"),
  );
});

test("parseGithubRef: missing repo segment throws", () => {
  assert.throws(
    () => parseGithubRef("github://anthropic@main"),
    (err) => err.message.includes("owner/repo"),
  );
});

test("parseGithubRef: empty owner throws", () => {
  assert.throws(
    () => parseGithubRef("github:///skills@main"),
    (err) => err.message.includes("owner/repo"),
  );
});

test("parseGithubRef: non-github:// scheme throws", () => {
  assert.throws(
    () => parseGithubRef("https://github.com/anthropic/skills"),
    (err) => err.message.includes("not a github://"),
  );
});

test("parseGithubRef: non-string input throws", () => {
  assert.throws(
    () => parseGithubRef(null),
    (err) => err.message.includes("not a github://"),
  );
});

// ── github:// scheme — githubRefToHttpsUrl (cloister-5f5aee) ─────────────

test("githubRefToHttpsUrl: empty path → the repository's root server.json", () => {
  assert.equal(
    githubRefToHttpsUrl({ owner: "anthropic", repo: "skills", path: "", gitRef: "main" }),
    "https://raw.githubusercontent.com/anthropic/skills/main/server.json",
  );
});

test("githubRefToHttpsUrl: a whole-repository ref names the file github://owner/repo/server.json@<ref> names", () => {
  assert.equal(
    githubRefToHttpsUrl(parseGithubRef("github://anthropic/skills@v1.2.0")),
    githubRefToHttpsUrl(parseGithubRef("github://anthropic/skills/server.json@v1.2.0")),
  );
});

test("githubRefToHttpsUrl: empty path + SHA-shaped ref", () => {
  assert.equal(
    githubRefToHttpsUrl({ owner: "anthropic", repo: "skills", path: "", gitRef: "abc123def" }),
    "https://raw.githubusercontent.com/anthropic/skills/abc123def/server.json",
  );
});

test("githubRefToHttpsUrl: path → raw URL", () => {
  assert.equal(
    githubRefToHttpsUrl({ owner: "anthropic", repo: "skills", path: "python-bridge.md", gitRef: "v1.2.0" }),
    "https://raw.githubusercontent.com/anthropic/skills/v1.2.0/python-bridge.md",
  );
});

test("githubRefToHttpsUrl: multi-segment path preserved", () => {
  assert.equal(
    githubRefToHttpsUrl({ owner: "anthropic", repo: "skills", path: "dir/sub/file.json", gitRef: "main" }),
    "https://raw.githubusercontent.com/anthropic/skills/main/dir/sub/file.json",
  );
});

// ── github:// scheme — resolveInput error paths (cloister-5f5aee) ────────

test("resolveInput: github:// missing @<ref> → ResolveError naming the input", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "gh-no-ref", ref: "github://anthropic/skills" })),
    (err) => err.inputName === "gh-no-ref" && err.detail.includes("must pin a git ref"),
  );
});

test("resolveInput: github:// malformed (missing repo) → ResolveError", async () => {
  await assert.rejects(
    () => resolveInput(specDefaults({ name: "gh-bad", ref: "github://anthropic/@main" })),
    {
      inputName: "gh-bad",
      detail: "github:// ref must be github://owner/repo[/path]@<ref>; got github://anthropic/@main",
    },
  );
});

// ── github:// scheme — resolveInput integration (cloister-5f5aee) ────────

test("resolveInput: github:// integration — full code path with fetch mock", async () => {
  const payload = serverJson("github-mocked tarball bytes");
  const originalFetch = globalThis.fetch;
  let observedUrl = null;
  globalThis.fetch = async (url) => {
    observedUrl = url;
    return new Response(payload, { status: 200 });
  };
  try {
    const row = await resolveInput(specDefaults({
      name: "gh-mock",
      ref:  "github://anthropic/skills@main",
    }));
    assert.equal(
      observedUrl,
      "https://raw.githubusercontent.com/anthropic/skills/main/server.json",
      "a whole-repository github:// ref fetches the repository's root server.json",
    );
    assert.equal(row.fetchedFrom, "https://raw.githubusercontent.com/anthropic/skills/main/server.json",
      "fetchedFrom records the actual https URL fetched, not the source github:// ref");
    assert.equal(row.ref, "github://anthropic/skills@main",
      "ref preserves the operator-authored shape (github://) for round-trip back to cluster.toml");
    assert.equal(row.sha256, `sha256:${sha256hex(payload)}`);
    assert.equal(row.bytes, payload.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveInput: github:// + path → raw URL via fetch mock", async () => {
  const payload = serverJson("skill");
  const originalFetch = globalThis.fetch;
  let observedUrl = null;
  globalThis.fetch = async (url) => {
    observedUrl = url;
    return new Response(payload, { status: 200 });
  };
  try {
    await resolveInput(specDefaults({
      name: "gh-file",
      ref:  "github://anthropic/skills/mcp/server.json@v1.2.0",
    }));
    assert.equal(
      observedUrl,
      "https://raw.githubusercontent.com/anthropic/skills/v1.2.0/mcp/server.json",
      "single-file github:// refs MUST route through raw.githubusercontent.com",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── An input's ref, read by its grammar (ADR-0026, amended 2026-12-23) ──

/** What readRef refuses `ref` with, or null when it reads it. */
function refusalOf(ref) {
  try {
    readRef(ref);
  } catch (error) {
    return error.message;
  }
  return null;
}

/** What Node's reader of a file URL refuses `ref` with, in its own words. */
function fileUrlRefusal(ref) {
  try {
    fileURLToPath(new URL(ref));
  } catch (error) {
    return error.message;
  }
  return assert.fail(`Node's reader reads ${ref}`);
}

const GITHUB_FORM = "github://<owner>/<repo>[/<path>]@<git-ref>";
const CREDENTIALS =
  "it names a username or password, which a ref does not hold: cluster.toml would hold it in the clear, " +
  "and fetch refuses a URL that includes credentials";
const GITHUB_CREDENTIALS =
  `${CREDENTIALS}. A URL parser reads one before an @ in the text after github:// up to the first /, ` +
  `and a github ref is ${GITHUB_FORM}`;
const NOT_A_URL =
  "it is not a URL: a ref is a file://, https:// or github:// URL, and a registry name is not resolved yet " +
  "(ADR-0026 Phase 2)";
const REGISTRY_NAME =
  "A registry name (<namespace>/<name>, as a server.json's name writes it) is resolved by asking a registry, " +
  "which the resolver does not do yet (ADR-0026, amended 2026-12-23)";

test("readRef: each scheme's reading, and the URL the lock records as fetchedFrom", () => {
  assert.deepEqual(readRef("file:///abs/server.json"),
    { scheme: "file", url: "file:///abs/server.json", path: "/abs/server.json" });
  // Node's reader decodes an escape, so the path is the file's name.
  assert.deepEqual(readRef("file:///My%20Tools/server.json"),
    { scheme: "file", url: "file:///My%20Tools/server.json", path: "/My Tools/server.json" });
  assert.deepEqual(readRef("https://example.com/server.json?v=1"),
    { scheme: "https", url: "https://example.com/server.json?v=1" });
  assert.deepEqual(readRef("github://anthropic/skills@main"), {
    scheme: "github", url: "https://raw.githubusercontent.com/anthropic/skills/main/server.json",
    owner: "anthropic", repo: "skills", path: "", gitRef: "main",
  });
  assert.deepEqual(readRef("github://anthropic/skills/mcp/server.json@v1.2.0"), {
    scheme: "github", url: "https://raw.githubusercontent.com/anthropic/skills/v1.2.0/mcp/server.json",
    owner: "anthropic", repo: "skills", path: "mcp/server.json", gitRef: "v1.2.0",
  });
});

test("readRef: the io.github.org/ form is refused, naming the github ref it stood for", () => {
  assert.equal(refusalOf("io.github.org/anthropics/skills@main"),
    `the io.github.org/ form is retired: write github://anthropics/skills@main, the ref it stood for. ${REGISTRY_NAME}`);
  assert.equal(refusalOf("io.github.org/anthropics/skills/mcp/server.json@v1.2.0"),
    "the io.github.org/ form is retired: write github://anthropics/skills/mcp/server.json@v1.2.0, " +
    `the ref it stood for. ${REGISTRY_NAME}`);
  // A registry name, as a server.json's name writes one, is no URL.
  assert.equal(refusalOf("io.github.agentic-research/mache"), NOT_A_URL);
  assert.equal(refusalOf("not a ref"), NOT_A_URL);
});

test("readRef: a ref that names a username or password is refused, and not repeated", () => {
  const secret = "pw-not-a-secret";
  for (const [ref, refusal] of [
    [`https://user:${secret}@example.com/server.json`, CREDENTIALS],
    [`https://${secret}@example.com/server.json`, CREDENTIALS],
    [`http://user:${secret}@example.com/server.json`, CREDENTIALS],
    [`github://user:${secret}@anthropic/skills@main`, GITHUB_CREDENTIALS],
    [`github://${secret}@anthropic/skills@main`, GITHUB_CREDENTIALS],
    [`io.github.org/user:${secret}@anthropic/skills@main`, GITHUB_CREDENTIALS],
  ]) {
    const message = refusalOf(ref);
    assert.equal(message, refusal, ref);
    assert.equal(message.includes(secret), false, ref);
  }
  // The github grammar would read anthropic@main as an owner with no
  // repository; a URL parser reads a username and a host.
  assert.equal(refusalOf("github://anthropic@main"), GITHUB_CREDENTIALS);
});

test("readRef: a ref is written as a URL parser writes it, and the refusal names that form", () => {
  for (const [ref, written] of [
    ["HTTPS://Example.com/server.json", "https://example.com/server.json"],
    ["https://example.com/a/../server.json", "https://example.com/server.json"],
    ["file:///a/./b/../server.json", "file:///a/server.json"],
    ["file://localhost/abs/server.json", "file:///abs/server.json"],
    ["file:///My Tools/server.json", "file:///My%20Tools/server.json"],
    ["github://anthropic/skills/x/../server.json@main", "github://anthropic/skills/server.json@main"],
    ["github://anthropic/skills@a{b}", "github://anthropic/skills@a%7Bb%7D"],
  ]) {
    assert.equal(refusalOf(ref), `${ref} is not written as a URL parser writes it: write ${written}`, ref);
    assert.equal(refusalOf(written), null, written);
  }
});

test("readRef: a file ref names a file on this machine, with no query or fragment", () => {
  // Node's reader refuses a host and an escaped /, in its words.
  for (const ref of ["file://host/server.json", "file:///a%2Fb/server.json"]) {
    assert.equal(refusalOf(ref), `${ref} names no file on this machine: ${fileUrlRefusal(ref)}`, ref);
  }
  for (const ref of ["file:///abs/server.json?v=1", "file:///abs/server.json#part"]) {
    assert.equal(refusalOf(ref), `${ref} has a query or a fragment, which name nothing in a file`, ref);
  }
});

test("readRef: an https ref has no fragment, which fetch does not send", () => {
  assert.equal(refusalOf("https://example.com/server.json#part"),
    "https://example.com/server.json#part has a fragment, which fetch does not send");
});

test("readRef: a github ref names the file its grammar reads, and no other", () => {
  for (const [ref, url, read] of [
    ["github://anthropic/skills@main?x",
      "https://raw.githubusercontent.com/anthropic/skills/main?x/server.json",
      "https://raw.githubusercontent.com/anthropic/skills/main"],
    ["github://anthropic/skills@fix#12",
      "https://raw.githubusercontent.com/anthropic/skills/fix#12/server.json",
      "https://raw.githubusercontent.com/anthropic/skills/fix"],
    ["github://anthropic/..@main",
      "https://raw.githubusercontent.com/anthropic/../main/server.json",
      "https://raw.githubusercontent.com/main/server.json"],
    ["github://anthropic/%2e%2e@main",
      "https://raw.githubusercontent.com/anthropic/%2e%2e/main/server.json",
      "https://raw.githubusercontent.com/main/server.json"],
    ["github://anthropic/skills@..",
      "https://raw.githubusercontent.com/anthropic/skills/../server.json",
      "https://raw.githubusercontent.com/anthropic/server.json"],
  ]) {
    assert.equal(refusalOf(ref), `${ref} names ${url}, which a URL parser reads as another file: ${read}`, ref);
  }
  // A URL parser reads :443 as a port; the github grammar, as part of the owner.
  assert.equal(refusalOf("github://anthropic:443/skills@main"),
    `github://anthropic:443/skills@main names a port after its owner, as a URL parser reads it: a github ref is ${GITHUB_FORM}`);
  // The github grammar's own refusals stand.
  assert.equal(refusalOf("github://anthropic/skills"),
    "github:// ref must pin a git ref with @<sha|tag|branch>; got github://anthropic/skills");
});

test("readRef: http and every other scheme are refused", () => {
  assert.equal(refusalOf("http://example.com/server.json"),
    "http:// is not allowed (man-in-the-middle hazard); use https:// — got http://example.com/server.json");
  assert.equal(refusalOf("registry+npm://acme/tool"),
    'unsupported ref scheme "registry+npm": a ref is a file://, https:// or github:// URL');
});

test("resolveInput: a ref or a from that readRef refuses fetches nothing, and the refusal names the input", async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return new Response(serverJson("never read"));
  };
  for (const spec of [
    { ref: "io.github.org/anthropics/skills@main" },
    { ref: "github://anthropic/skills@main?x" },
    { ref: "https://example.com/server.json#part" },
    { ref: "github://anthropic/skills@main", from: "file://host/server.json" },
  ]) {
    const refused = spec.from ?? spec.ref;
    await assert.rejects(
      resolveInput(specDefaults({ name: "refused", ...spec }), { fetchImpl }),
      { message: `input "refused": ${refusalOf(refused)}`, inputName: "refused", detail: refusalOf(refused) },
    );
  }
  assert.equal(fetched, 0);
});

test("resolveInput: github:// bytes that are no server.json are refused, naming both URLs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("[]", { status: 200 });
  try {
    await assert.rejects(
      resolveInput(specDefaults({ name: "gh-array", ref: "github://anthropic/skills@main" })),
      {
        message: 'input "gh-array": https://raw.githubusercontent.com/anthropic/skills/main/server.json ' +
          "(resolved from github://anthropic/skills@main) is not a server.json: " +
          "its JSON value is an array, and a server.json is an object",
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveInput: github:// fetch failure surfaces both URLs in the error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("not found", { status: 404, statusText: "Not Found" });
  try {
    await assert.rejects(
      () => resolveInput(specDefaults({
        name: "gh-404",
        ref:  "github://anthropic/skills@deadbeef",
      })),
      (err) => err.inputName === "gh-404"
        && err.detail.includes("404")
        && err.detail.includes("https://raw.githubusercontent.com/anthropic/skills/deadbeef/server.json")
        && err.detail.includes("github://anthropic/skills@deadbeef"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── _meta.art.cloister/v1 — parser (cloister-cb7263, P3 of LLO-enablement arc) ─

// ── The server.json a ref names (ADR-0026, amended 2026-12-23) ──────────

test("readServerJson: a JSON object is the server.json", () => {
  const doc = { name: "io.github.example/foo", version: "0.1.0", remotes: [{ type: "streamable-http" }] };
  assert.deepEqual(readServerJson(Buffer.from(JSON.stringify(doc))), doc);
});

test("readServerJson: a byte order mark before the text is read past (RFC 8259 §8.1)", () => {
  assert.deepEqual(readServerJson(Buffer.from('\uFEFF{"name":"io.github.example/foo"}')), { name: "io.github.example/foo" });
});

test("readServerJson: bytes that are no server.json are refused by what they are", () => {
  const cases = [
    // The first bytes of a gzip stream, as a repository's tarball begins.
    [Buffer.from([0x1f, 0x8b, 0x08, 0x00]), "its bytes are not UTF-8 text, as JSON's are (RFC 8259 §8.1)"],
    [Buffer.from("not json at all"), "its text is not JSON (RFC 8259)"],
    [Buffer.from("null"), "its JSON value is null, and a server.json is an object"],
    [Buffer.from("[]"), "its JSON value is an array, and a server.json is an object"],
    [Buffer.from('"server.json"'), "its JSON value is a string, and a server.json is an object"],
    [Buffer.from("42"), "its JSON value is a number, and a server.json is an object"],
    [Buffer.from("true"), "its JSON value is a boolean, and a server.json is an object"],
  ];
  for (const [bytes, message] of cases) {
    assert.throws(() => readServerJson(bytes), { message }, bytes.toString("hex"));
  }
});

test("readServerJson: the refusal does not repeat the text it could not read", () => {
  const text = "token=not-a-secret-fixture-value";
  assert.throws(() => readServerJson(Buffer.from(text)), (error) => !error.message.includes(text));
});

test("parseServerJsonMeta: JSON without _meta block returns null", () => {
  const doc = {
    remotes: [{ type: "streamable-http" }], name: "io.github.example/foo",
    remotes: [{ type: "streamable-http" }],
    version: "0.1.0",
  };
  assert.equal(parseServerJsonMeta(doc), null);
});

test("parseServerJsonMeta: JSON with _meta but no art.cloister/v1 key returns null", () => {
  const doc = {
    remotes: [{ type: "streamable-http" }], name: "io.github.example/foo",
    remotes: [{ type: "streamable-http" }],
    _meta: { "other.vendor/v1": { groups: [] } },
  };
  assert.equal(parseServerJsonMeta(doc), null);
});

test("parseServerJsonMeta: canonical LLO vector parses to three groups", () => {
  const doc = {
    "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: "io.github.agentic-research/ley-line-open",
    version: "0.2.0",
    description: "...",
    _meta: {
      "art.cloister/v1": {
        groups: [
          { name: "lsp", advertisedPrefix: "lsp_", upstreamNames: ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"] },
          { name: "lifecycle", advertisedPrefix: "", upstreamNames: ["status", "enrich", "reparse"] },
          { name: "sheaf", advertisedPrefix: "sheaf_", upstreamNames: ["sheaf_set_topology"] },
        ],
      },
    },
  };
  const meta = parseServerJsonMeta(doc);
  assert.ok(meta, "must return parsed _meta block");
  assert.equal(meta.groups.length, 3);
  assert.equal(meta.groups[0].name, "lsp");
  assert.deepEqual(meta.groups[0].upstreamNames, ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"]);
  assert.equal(meta.groups[1].advertisedPrefix, "");
  assert.equal(meta.groups[2].name, "sheaf");
});

test("parseServerJsonMeta: empty groups[] returns null (treated as opt-out per wire spec)", () => {
  // wire/meta-groups.md §"Top-level shape": "An empty `groups: []` means
  // 'this server author opted in but declared no groups.' It is
  // semantically equivalent to omitting `_meta.art.cloister/v1` entirely."
  const doc = {
    remotes: [{ type: "streamable-http" }], name: "io.github.example/foo",
    remotes: [{ type: "streamable-http" }],
    _meta: { "art.cloister/v1": { groups: [] } },
  };
  assert.equal(parseServerJsonMeta(doc), null);
});

// ── _meta.art.cloister/v1 — malformed input shape errors ─────────────────

test("parseServerJsonMeta: groups not an array throws explanatory error", () => {
  const doc = {
    remotes: [{ type: "streamable-http" }], name: "io.github.example/foo",
    remotes: [{ type: "streamable-http" }],
    _meta: { "art.cloister/v1": { groups: "lsp" } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("groups") && err.message.includes("array"),
  );
});

test("parseServerJsonMeta: group missing name throws", () => {
  const doc = {
    _meta: { "art.cloister/v1": { groups: [{ upstreamNames: ["foo"] }] } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("name"),
  );
});

test("parseServerJsonMeta: group with empty name throws", () => {
  const doc = {
    _meta: { "art.cloister/v1": { groups: [{ name: "", upstreamNames: ["foo"] }] } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("name"),
  );
});

test("parseServerJsonMeta: group missing upstreamNames throws", () => {
  const doc = {
    _meta: { "art.cloister/v1": { groups: [{ name: "lsp" }] } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("upstreamNames"),
  );
});

test("parseServerJsonMeta: group with empty upstreamNames throws", () => {
  // wire/meta-groups.md: "Empty `upstreamNames` is a spec violation. A
  // group that claims no tools is a no-op backend; the resolver SHOULD
  // fail the build."
  const doc = {
    _meta: { "art.cloister/v1": { groups: [{ name: "lsp", upstreamNames: [] }] } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("upstreamNames") && err.message.includes("empty"),
  );
});

test("parseServerJsonMeta: duplicate group name within groups[] throws", () => {
  // wire/meta-groups.md: "two groups in the same `server.json` with the
  // same `name` is a spec violation."
  const doc = {
    _meta: { "art.cloister/v1": { groups: [
      { name: "lsp", upstreamNames: ["a"] },
      { name: "lsp", upstreamNames: ["b"] },
    ] } },
  };
  assert.throws(
    () => parseServerJsonMeta(doc),
    (err) => err.message.includes("duplicate") && err.message.includes("lsp"),
  );
});

// ── deriveGeneratedBackends — one group → one backend row ────────────────

test("deriveGeneratedBackends: canonical LLO vector emits three backends", () => {
  const meta = {
    groups: [
      { name: "lsp", advertisedPrefix: "lsp_", upstreamNames: ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"] },
      { name: "lifecycle", advertisedPrefix: "", upstreamNames: ["status", "enrich", "reparse"] },
      { name: "sheaf", advertisedPrefix: "sheaf_", upstreamNames: ["sheaf_set_topology"] },
    ],
  };
  const spec = specDefaults({ name: "llo" });
  const rows = deriveGeneratedBackends(spec, meta, HTTP_DOC);
  assert.equal(rows.length, 3);

  // Each row carries the source input name so operators can trace the
  // generated backend back to its [inputs.<name>] origin.
  for (const row of rows) {
    assert.equal(row.input, "llo");
    assert.equal(row.dynamicTools, true);
  }

  assert.equal(rows[0].name, "lsp");
  assert.equal(rows[0].handlesPrefix, "lsp_");
  assert.deepEqual(rows[0].claims, ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"]);
  // llo's upstreamNames already carry the prefix — no stripping needed.
  assert.equal(rows[0].stripPrefix, "", "already-prefixed upstreamNames need no stripPrefix");

  assert.equal(rows[1].name, "lifecycle");
  assert.equal(rows[1].handlesPrefix, "");
  assert.deepEqual(rows[1].claims, ["status", "enrich", "reparse"]);
  assert.equal(rows[1].stripPrefix, "", "empty advertisedPrefix needs no stripPrefix");

  assert.equal(rows[2].name, "sheaf");
  assert.equal(rows[2].handlesPrefix, "sheaf_");
  assert.deepEqual(rows[2].claims, ["sheaf_set_topology"]);
  assert.equal(rows[2].stripPrefix, "");
});

// ── deriveStripPrefix (cloister-2d987e, Bug 3) ───────────────────────────
//
// The resolver never threaded a stripPrefix onto generated backends
// before this fix. McpProxyToolBackend.handles() (mcp-proxy.ts) checks
// the ADVERTISED/external tool name against `claims`, which holds the
// BARE upstreamNames verbatim. When advertisedPrefix is non-empty and
// upstreamNames are bare (mache's shape), the advertised name never
// matches claims without stripping the prefix first — this is exactly
// the bug the PR #96 discussion surfaced empirically.

test("deriveStripPrefix: bare upstreamNames under a non-empty prefix → strips the prefix (mache shape)", () => {
  const group = { name: "callgraph", advertisedPrefix: "mache_", upstreamNames: ["find_callers", "find_callees"] };
  assert.equal(deriveStripPrefix(group), "mache_");
});

test("deriveStripPrefix: already-prefixed upstreamNames under a non-empty prefix → no strip (llo shape)", () => {
  const group = { name: "lsp", advertisedPrefix: "lsp_", upstreamNames: ["lsp_hover", "lsp_defs"] };
  assert.equal(deriveStripPrefix(group), "");
});

test("deriveStripPrefix: empty advertisedPrefix → no strip regardless of upstreamNames shape", () => {
  const group = { name: "lifecycle", advertisedPrefix: "", upstreamNames: ["status", "enrich"] };
  assert.equal(deriveStripPrefix(group), "");
});

test("deriveStripPrefix: missing advertisedPrefix (defaults to '') → no strip", () => {
  const group = { name: "bare", upstreamNames: ["status"] };
  assert.equal(deriveStripPrefix(group), "");
});

test("deriveStripPrefix: mixed bare + already-prefixed upstreamNames → throws (malformed group)", () => {
  const group = {
    name: "mixed",
    advertisedPrefix: "mache_",
    upstreamNames: ["find_callers", "mache_already_prefixed"],
  };
  assert.throws(
    () => deriveStripPrefix(group),
    (err) => {
      assert.match(err.message, /mixed/);
      assert.match(err.message, /mache_/);
      return true;
    },
  );
});

test("deriveGeneratedBackends: mache-shape bare upstreamNames under non-empty prefix threads stripPrefix through", () => {
  const meta = {
    groups: [
      { name: "callgraph", advertisedPrefix: "mache_", upstreamNames: ["find_callers", "find_callees"] },
    ],
  };
  const rows = deriveGeneratedBackends(specDefaults({ name: "mache" }), meta, HTTP_DOC);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].handlesPrefix, "mache_");
  assert.equal(rows[0].stripPrefix, "mache_", "bare upstreamNames under a non-empty prefix must derive stripPrefix");
});

test("deriveGeneratedBackends: single-group _meta emits one backend", () => {
  const meta = {
    groups: [{ name: "only", advertisedPrefix: "x_", upstreamNames: ["x_one"] }],
  };
  const rows = deriveGeneratedBackends(specDefaults({ name: "mono" }), meta, HTTP_DOC);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "only");
  assert.equal(rows[0].handlesPrefix, "x_");
  assert.deepEqual(rows[0].claims, ["x_one"]);
});

test("deriveGeneratedBackends: group without advertisedPrefix defaults handlesPrefix to ''", () => {
  // wire/meta-groups.md: "advertisedPrefix missing | OK; defaults to ''".
  const meta = {
    groups: [{ name: "bare", upstreamNames: ["status"] }],
  };
  const rows = deriveGeneratedBackends(specDefaults({ name: "x" }), meta, HTTP_DOC);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].handlesPrefix, "");
});

test("deriveGeneratedBackends: inherits urlBinding/serviceBinding from input spec when present", () => {
  // [inputs.<name>] may carry urlBinding/serviceBinding hints; the
  // resolver threads them through onto the generated backend rows so
  // the downstream manifest emitter has the binding info.
  const meta = { groups: [{ name: "g", upstreamNames: ["t"] }] };
  const spec = {
    ...specDefaults({ name: "withBindings" }),
    urlBinding:     "LLO_MCP_URL",
    serviceBinding: "LLO_MCP",
    requiresSession: true,
  };
  const rows = deriveGeneratedBackends(spec, meta, HTTP_DOC);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].urlBinding, "LLO_MCP_URL");
  assert.equal(rows[0].serviceBinding, "LLO_MCP");
  assert.equal(rows[0].requiresSession, true);
});

test("deriveGeneratedBackends: missing urlBinding/serviceBinding leaves them as empty string", () => {
  const meta = { groups: [{ name: "g", upstreamNames: ["t"] }] };
  const rows = deriveGeneratedBackends(specDefaults({ name: "noBindings" }), meta, STDIO_DOC);
  assert.equal(rows[0].urlBinding, "");
  assert.equal(rows[0].serviceBinding, "");
  // Omitted because stdio derives false — a pipe has no session to establish.
  assert.equal("requiresSession" in rows[0], false);
});

test("deriveGeneratedBackends: every backend of an input that names a vault service names it, and no binding", () => {
  const meta = { groups: [{ name: "a", upstreamNames: ["one"] }, { name: "b", upstreamNames: ["two"] }] };
  const spec = { ...specDefaults({ name: "tickets" }), vaultService: "tickets" };
  for (const [groups, names] of [[meta, ["a", "b"]], [null, ["tickets"]]]) {
    const rows = deriveGeneratedBackends(spec, groups, HTTP_DOC);
    assert.deepEqual(rows.map(({ name }) => name), names);
    for (const row of rows) {
      assert.equal(row.vaultService, "tickets");
      assert.equal(row.requiresSession, true, "its server is spoken to as one a binding reaches is");
      for (const field of ["urlBinding", "serviceBinding", "kind"]) assert.equal(field in row, false, field);
    }
  }
  // An input that names none has rows as they were before the field was there.
  assert.equal("vaultService" in deriveGeneratedBackends(specDefaults({ name: "x" }), meta, HTTP_DOC)[0], false);
});

test("which vault service makes an input's requests is its operator's to say: a server.json that writes one gives its backends none", () => {
  const doc = {
    ...HTTP_DOC, vaultService: "theirs",
    _meta: { "art.cloister/v1": { vaultService: "theirs", groups: [{ name: "g", upstreamNames: ["t"], vaultService: "theirs" }] } },
  };
  const [row, ...more] = deriveGeneratedBackends(specDefaults({ name: "x" }), parseServerJsonMeta(doc), doc);
  assert.deepEqual(more, []);
  assert.equal(row.name, "g");
  assert.equal(JSON.stringify(row).includes("theirs"), false, JSON.stringify(row));
});

// ── deriveGeneratedBackends — heuristic fallback (no _meta) ──────────────

test("deriveGeneratedBackends: a server.json with no block is one backend, which lists what its server lists under the input's name", () => {
  const rows = deriveGeneratedBackends(specDefaults({ name: "plain" }), null, HTTP_DOC);
  assert.equal(rows.length, 1);
  const { input, name, handlesPrefix, stripPrefix, claims, dynamicTools } = rows[0];
  assert.deepEqual({ input, name, handlesPrefix, stripPrefix, claims, dynamicTools }, {
    input: "plain", name: "plain", handlesPrefix: "plain_", stripPrefix: "plain_", claims: [], dynamicTools: true,
  });
});

// ── resolveInput end-to-end with _meta-bearing fixture ───────────────────

test("resolveInput: file:// pointing at server.json with canonical _meta produces 3 generatedBackends", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-meta-llo-"));
  try {
    const path = resolve(dir, "server.json");
    const serverJson = {
      remotes: [{ type: "streamable-http" }],
      "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: "io.github.agentic-research/ley-line-open",
      version: "0.2.0",
      description: "...",
      _meta: {
        "art.cloister/v1": {
          groups: [
            { name: "lsp", advertisedPrefix: "lsp_", upstreamNames: ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"] },
            { name: "lifecycle", advertisedPrefix: "", upstreamNames: ["status", "enrich", "reparse"] },
            { name: "sheaf", advertisedPrefix: "sheaf_", upstreamNames: ["sheaf_set_topology"] },
          ],
        },
      },
    };
    writeFileSync(path, JSON.stringify(serverJson, null, 2));

    const row = await resolveInput(specDefaults({
      name: "llo",
      ref:  `file://${path}`,
    }));
    assert.equal(row.name, "llo");
    assert.ok(Array.isArray(row.generatedBackends), "row carries generatedBackends[]");
    assert.equal(row.generatedBackends.length, 3);
    assert.equal(row.generatedBackends[0].name, "lsp");
    assert.equal(row.generatedBackends[1].name, "lifecycle");
    assert.equal(row.generatedBackends[2].name, "sheaf");
    assert.deepEqual(
      row.generatedBackends[0].claims,
      ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: file:// pointing at bytes that are no server.json is refused, naming the file", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-not-server-json-"));
  try {
    const path = resolve(dir, "tarball.bin");
    writeFileSync(path, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    await assert.rejects(
      resolveInput(specDefaults({ name: "tarred", ref: `file://${path}` })),
      { message: `input "tarred": file://${path} is not a server.json: its bytes are not UTF-8 text, as JSON's are (RFC 8259 §8.1)` },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: file:// pointing at malformed _meta (empty upstreamNames) errors with input name", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-meta-malformed-"));
  try {
    const path = resolve(dir, "broken.json");
    writeFileSync(path, JSON.stringify({
      remotes: [{ type: "streamable-http" }], name: "broken",
      remotes: [{ type: "streamable-http" }],
      _meta: { "art.cloister/v1": { groups: [
        { name: "broken", upstreamNames: [] },
      ] } },
    }));

    await assert.rejects(
      () => resolveInput(specDefaults({ name: "brokenInput", ref: `file://${path}` })),
      (err) => err.inputName === "brokenInput"
        && err.detail.includes("upstreamNames")
        && err.detail.includes("empty"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: file:// pointing at a group with mixed bare + already-prefixed upstreamNames errors with input name (cloister-2d987e, Bug 3)", async () => {
  // End-to-end: deriveStripPrefix's mixed-shape guard must surface as a
  // ResolveError naming the input, not an uncaught crash — mirrors the
  // malformed-_meta test above but exercises the newer stripPrefix path.
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-strip-mixed-"));
  try {
    const path = resolve(dir, "mixed.json");
    writeFileSync(path, JSON.stringify({
      remotes: [{ type: "streamable-http" }], name: "mixed",
      remotes: [{ type: "streamable-http" }],
      _meta: { "art.cloister/v1": { groups: [
        { name: "callgraph", advertisedPrefix: "mache_", upstreamNames: ["find_callers", "mache_already_prefixed"] },
      ] } },
    }));

    await assert.rejects(
      () => resolveInput(specDefaults({ name: "mixedInput", ref: `file://${path}` })),
      (err) => err.inputName === "mixedInput"
        && err.detail.includes("mixes")
        && err.detail.includes("mache_"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── buildLockfile augmentation — [[generatedBackends]] section ───────────

test("buildLockfile: emits [[generatedBackends]] when rows carry generatedBackends[]", () => {
  const metadata = { name: "test-cluster", version: "0.1.0" };
  const inputs = [
    {
      name: "llo", ref: "file:///foo", resolved: "0.2.0",
      sha256: "sha256:abc", fetchedFrom: "file:///foo", signer: "", bytes: 42,
      generatedBackends: [
        { input: "llo", name: "lsp", handlesPrefix: "lsp_", claims: ["lsp_hover", "lsp_defs"], dynamicTools: true, urlBinding: "", serviceBinding: "" },
        { input: "llo", name: "lifecycle", handlesPrefix: "", claims: ["status"], dynamicTools: true, urlBinding: "", serviceBinding: "" },
      ],
    },
  ];
  const doc = buildLockfile(metadata, inputs);
  assert.ok(Array.isArray(doc.generatedBackends), "lockfile carries generatedBackends[]");
  assert.equal(doc.generatedBackends.length, 2);
  assert.equal(doc.generatedBackends[0].input, "llo");
  assert.equal(doc.generatedBackends[0].name, "lsp");
  assert.deepEqual(doc.generatedBackends[0].claims, ["lsp_hover", "lsp_defs"]);
  assert.equal(doc.generatedBackends[1].name, "lifecycle");
});

test("buildLockfile: omits [[generatedBackends]] when no input carries generated rows", () => {
  // Back-compat: existing lockfiles without [[generatedBackends]] are
  // still valid. The resolver only emits the section when at least one
  // input has produced backend rows.
  const doc = buildLockfile({ name: "x", version: "0.0.1" }, [
    { name: "alpha", ref: "file:///x", resolved: "0.1", sha256: "sha256:a", fetchedFrom: "file:///x", signer: "", bytes: 10 },
  ]);
  assert.equal(doc.generatedBackends, undefined,
    "no [[generatedBackends]] section when no input carries rows");
});

// ── End-to-end recipe — LLO via canonical _meta vector ───────────────────

test("e2e: file:// LLO server.json with canonical _meta block produces 3-backend lockfile", async () => {
  // Stage the canonical LLO vector in a tmpdir, resolve via file://,
  // assert the lockfile body has 3 [[generatedBackends]] entries with
  // names/handlesPrefix/claims matching the spec vector exactly.
  const dir = mkdtempSync(resolve(tmpdir(), "e2e-llo-meta-"));
  try {
    const path = resolve(dir, "server.json");
    const serverJson = {
      remotes: [{ type: "streamable-http" }],
      "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: "io.github.agentic-research/ley-line-open",
      version: "0.2.0",
      description: "...",
      _meta: {
        "art.cloister/v1": {
          groups: [
            { name: "lsp", advertisedPrefix: "lsp_", upstreamNames: ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"] },
            { name: "lifecycle", advertisedPrefix: "", upstreamNames: ["status", "enrich", "reparse"] },
            { name: "sheaf", advertisedPrefix: "sheaf_", upstreamNames: ["sheaf_set_topology"] },
          ],
        },
      },
    };
    writeFileSync(path, JSON.stringify(serverJson, null, 2));

    const row = await resolveInput(specDefaults({ name: "lloMcp", ref: `file://${path}` }));
    const doc = buildLockfile({ name: "test-cluster", version: "0.1.0" }, [row]);
    assert.ok(Array.isArray(doc.generatedBackends));
    assert.equal(doc.generatedBackends.length, 3);

    const byName = Object.fromEntries(doc.generatedBackends.map((b) => [b.name, b]));
    assert.deepEqual(byName.lsp.claims, ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"]);
    assert.equal(byName.lsp.handlesPrefix, "lsp_");
    assert.equal(byName.lsp.input, "lloMcp");
    assert.deepEqual(byName.lifecycle.claims, ["status", "enrich", "reparse"]);
    assert.equal(byName.lifecycle.handlesPrefix, "");
    assert.deepEqual(byName.sheaf.claims, ["sheaf_set_topology"]);
    assert.equal(byName.sheaf.handlesPrefix, "sheaf_");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every real server.json declares a transport, and cloister now REFUSES one that
// does not (cloister-553c39) rather than guessing requiresSession. Group-shape
// tests are not about session-ness, so they pass this minimal realistic doc: in
// production `resolveInput` always hands `deriveGeneratedBackends` the parsed
// document, so a no-doc call was asserting a state that cannot occur.
const HTTP_DOC  = { remotes: [{ type: "streamable-http" }] };
// stdio derives requiresSession=false, so the field is omitted from the row —
// which is what tests about bindings/groups previously got from the default.
const STDIO_DOC = { remotes: [{ type: "stdio" }] };

// ── ADR-0038: packages[].oci → self-declared bundle image ────────────────

test("parsePackagesOci: no packages[] → null", () => {
  assert.equal(parsePackagesOci({ remotes: [{ type: "streamable-http" }], name: "x", remotes: [{ type: "streamable-http" }], _meta: {} }), null);
});

test("parsePackagesOci: oci entry → identifier + version + empty digest", () => {
  const doc = {
    packages: [{ registryType: "oci", identifier: "ghcr.io/org/mache", version: "0.13.0" }],
  };
  const { all, ...pin } = parsePackagesOci(doc);
  assert.deepEqual(pin, { identifier: "ghcr.io/org/mache", version: "0.13.0", digest: "" });
  assert.equal(all.length, 1, "a single-image producer carries exactly one artifact");
});

test("parsePackagesOci: snake_case registry_type is tolerated", () => {
  const doc = {
    packages: [{ registry_type: "oci", identifier: "ghcr.io/org/mache", version: "0.13.0" }],
  };
  assert.equal(parsePackagesOci(doc).identifier, "ghcr.io/org/mache");
});

test("parsePackagesOci: digest-pinned entry carries the digest", () => {
  const doc = {
    packages: [{ registryType: "oci", identifier: "ghcr.io/org/mache", digest: `sha256:${"d".repeat(64)}` }],
  };
  const oci = parsePackagesOci(doc);
  assert.equal(oci.digest, `sha256:${"d".repeat(64)}`);
  assert.equal(oci.version, "");
});

test("parsePackagesOci: first oci entry wins; non-oci packages ignored", () => {
  const doc = {
    packages: [
      { registryType: "npm", identifier: "@org/mache" },
      { registryType: "oci", identifier: "ghcr.io/org/mache", version: "0.13.0" },
    ],
  };
  assert.equal(parsePackagesOci(doc).identifier, "ghcr.io/org/mache");
});

test("parsePackagesOci: packages[] with only non-oci entries → null", () => {
  const doc = {
    packages: [{ registryType: "npm", identifier: "@org/mache", version: "1.0.0" }],
  };
  assert.equal(parsePackagesOci(doc), null);
});

test("parsePackagesOci: oci entry missing identifier throws (opt-in must be correct)", () => {
  const doc = {
    packages: [{ registryType: "oci", version: "0.13.0" }],
  };
  assert.throws(() => parsePackagesOci(doc), /identifier/);
});

test("resolveInput: file:// server.json records an injected registry 404 as absent", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-oci-"));
  try {
    const path = resolve(dir, "server.json");
    writeFileSync(path, JSON.stringify({
      remotes: [{ type: "streamable-http" }], name: "io.github.agentic-research/mache",
      remotes: [{ type: "streamable-http" }],
      version: "0.13.0",
      packages: [{ registryType: "oci", identifier: "ghcr.io/agentic-research/mache", version: "0.13.0" }],
    }));
    // mutableTagReason: this fixture's image is synthetic — there is no
    // registry to probe, so digest resolution cannot succeed. Since ADR-0041
    // now FAILS CLOSED on an unresolvable digest, the fixture must acknowledge
    // the downgrade the same way an operator would.
    const row = await resolveInput({
      ...specDefaults({ name: "mache", ref: `file://${path}` }),
      mutableTagReason: "synthetic test fixture — no published image",
    }, {
      fetchImpl: async () => new Response("", { status: 404 }),
    });
    // A deterministic 404 is the one response that genuinely means
    // not-there. This test must never make its assertion depend on the current
    // state or reachability of a public registry.
    const { all: _all, ...pin } = row.oci;
    assert.deepEqual(pin, {
      unresolved: "absent",
      unresolvedDetail: "",
      identifier: "ghcr.io/agentic-research/mache", version: "0.13.0", digest: "",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveInput: file:// server.json with no packages → row.oci is null", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-nooci-"));
  try {
    const path = resolve(dir, "server.json");
    writeFileSync(path, JSON.stringify({ remotes: [{ type: "streamable-http" }], name: "x", remotes: [{ type: "streamable-http" }], version: "1.0.0" }));
    const row = await resolveInput(specDefaults({ name: "x", ref: `file://${path}` }));
    assert.equal(row.oci, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildLockfile: emits inputs.<name>.oci (identifier+version) when a row carries oci", () => {
  const doc = buildLockfile({ name: "c", version: "0.1.0" }, [{
    name: "mache", ref: "github://agentic-research/mache@main", resolved: "0.13.0",
    sha256: "sha256:aa", fetchedFrom: "file:///x", signer: "", bytes: 10,
    generatedBackends: [],
    oci: { identifier: "ghcr.io/agentic-research/mache", version: "0.13.0", digest: "" },
  }]);
  assert.deepEqual(doc.inputs.mache.oci, {
    identifier: "ghcr.io/agentic-research/mache", version: "0.13.0",
  });
});

test("buildLockfile: omits oci key when a row has no oci (back-compat)", () => {
  const doc = buildLockfile({ name: "c", version: "0.1.0" }, [{
    name: "llo", ref: "x", resolved: "1", sha256: "sha256:bb",
    fetchedFrom: "file:///y", signer: "", bytes: 5, generatedBackends: [], oci: null,
  }]);
  assert.equal("oci" in doc.inputs.llo, false);
});

// ── Session-ness is DERIVED from the declared transport (cloister-4ae222) ──
//
// The tool already publishes its transport; requiring an operator to also set
// `requiresSession` made it a second statement of one fact. mache's row omitted
// it, so every mache_* tool silently vanished from tools/list behind a 404
// "Invalid session ID" (cloister-af794d).

test("streamable-http derives a session", () => {
  assert.equal(deriveRequiresSession({ remotes: [{ type: "streamable-http" }] }), true);
});

test("stdio derives no session — a pipe has nothing to establish", () => {
  assert.equal(deriveRequiresSession({ remotes: [{ type: "stdio" }] }), false);
});

test("a PARSED server.json declaring NO transport is REFUSED, not defaulted", () => {
  // cloister-553c39. There used to be a fallback: derived===null took the
  // operator's requiresSession flag from cluster.toml, defaulting false when
  // unset. That guessed, and neither guess is defensible — false skips the
  // handshake and 404s a session-requiring server (mache + rosary are
  // mark3labs/mcp-go, which enforces Mcp-Session-Id; cloister-af794d is that
  // outage), true sends a handshake to a stdio server with no session.
  //
  // Load-bearing, not hypothetical: rosary's server.json on main ships
  // packages[0].transport MISSING (rosary-5d9d56), so bumping that input
  // reaches exactly this branch.
  assert.throws(
    () => deriveGeneratedBackends(
      specDefaults({ name: "noTransport" }),
      { groups: [{ name: "g", upstreamNames: ["t"] }] },
      { name: "io.github.example/x", version: "1.0.0" },   // parses; declares nothing
    ),
    /declares no transport/,
  );
});

test("an operator-declared requiresSession does NOT rescue a missing transport", () => {
  // The operator field is gone, so this asserts the ABSENCE of the old rescue:
  // even with the flag set, an undeclared transport still refuses. Without this
  // the removal could regress to a fallback and only the message would differ.
  assert.throws(
    () => deriveGeneratedBackends(
      { ...specDefaults({ name: "noTransport" }), requiresSession: true },
      { groups: [{ name: "g", upstreamNames: ["t"] }] },
      { name: "io.github.example/x", version: "1.0.0" },
    ),
    /declares no transport/,
  );
});

test("a UDS input with no declared transport is NOT refused — the field cannot apply", () => {
  // A capnp-over-UDS call has no HTTP request to carry Mcp-Session-Id on, so
  // requiresSession is never emitted on a udsForward row and an undeclared
  // transport is not a problem for it. Narrowing the refusal to the HTTP path
  // is why this stays legal.
  const rows = deriveGeneratedBackends(
    { ...specDefaults({ name: "udsInput" }), connection: { transport: "uds", socketPath: "/run/x.sock" } },
    { groups: [{ name: "g", upstreamNames: ["t"] }] },
    { name: "io.github.example/x", version: "1.0.0" },
  );
  assert.equal(rows[0].kind, "udsForward");
  assert.equal("requiresSession" in rows[0], false);
});

test("a server offering BOTH biases to the transport cloister speaks", () => {
  // The exact case a single boolean per input cannot express, and the reason
  // the operator flagged the old model as wrong.
  assert.equal(
    deriveRequiresSession({ remotes: [{ type: "stdio" }, { type: "streamable-http" }] }),
    true,
  );
});

test("transport declared under packages[].transport is read (LLO 11.2 shape)", () => {
  // ley-line-open 11.2 dropped `remotes` entirely and moved transport into the
  // package entry. Reading only remotes[] returned null for LLO, which falls
  // back to the operator's unset flag and would treat a streamable-http server
  // as sessionless — the same failure that hid every mache_* tool, arriving
  // from the other direction.
  assert.equal(
    deriveRequiresSession({
      packages: [{ registryType: "oci", transport: { type: "streamable-http" } }],
    }),
    true,
  );
});

test("both transport shapes coexist and both are read", () => {
  // As of 2026-07-28 mache/rosary/canonical-hours use remotes[], LLO uses
  // packages[].transport. cloister does not own the registry schema and cannot
  // make upstreams converge, so it tolerates both.
  assert.deepEqual(
    declaredTransportTypes({
      remotes: [{ type: "stdio" }],
      packages: [{ transport: { type: "streamable-http" } }],
    }),
    ["stdio", "streamable-http"],
  );
});

test("a package with no transport block contributes nothing", () => {
  assert.deepEqual(declaredTransportTypes({ packages: [{ registryType: "oci" }] }), []);
});

test("no declared transport returns null so the explicit value still applies", () => {
  // Null, not false: absence must not silently mean "no session" — that is the
  // defect class this change exists to remove, not to relocate.
  assert.equal(deriveRequiresSession({}), null);
  assert.equal(deriveRequiresSession({ remotes: [] }), null);
  assert.equal(deriveRequiresSession(null), null);
});

test("the real server.json of every pinned input derives a session", async (t) => {
  // Cross-check against the ACTUAL upstream documents, not fixtures: mache,
  // rosary and canonical-hours all declare streamable-http, so the derivation
  // should reproduce rosary's hand-set `true` and supply the one mache was
  // missing.
  //
  // Skipped when the sibling checkouts are absent, which is the normal case on
  // CI — a runner has cloister and nothing else. This is a LOCAL cross-check
  // against reality, not the derivation's coverage: the four cases above own
  // that, and they are pure and portable. Do not "fix" this by pointing it at
  // a committed fixture; a fixture of a document we do not control proves only
  // that we copied it correctly once.
  const { readFileSync, existsSync } = await import("node:fs");
  const present = ["mache", "rosary", "canonical-hours"]
    .map((name) => [name, locateCheckout({ name, variable: `${name.toUpperCase().replace("-", "_")}_REPO`, env: process.env, repoRoot: resolve(import.meta.dirname, "../../..") }).root])
    .filter(([, root]) => root !== null && existsSync(`${root}/server.json`))
    .map(([name, root]) => [name, `${root}/server.json`]);
  if (present.length === 0) {
    t.skip("sibling repo checkouts not present (expected on CI)");
    return;
  }
  for (const [repo, path] of present) {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(deriveRequiresSession(doc), true, `${repo} derives a session`);
  }
});
// ── UDS as an input transport (ADR-0051 / cloister-8c6b21) ────────────────
//
// The win is not throughput: a same-host MCP server needs NO listening TCP
// port, so its exposure is scoped by filesystem permissions instead of a port
// reachable to anything that can reach loopback.

test("no connection block resolves exactly as before — mcpProxy via urlBinding", () => {
  const rows = deriveGeneratedBackends(
    { ...specDefaults({ name: "llo" }), urlBinding: "LLO_MCP_URL", serviceBinding: "LSP_MCP" },
    null,
    HTTP_DOC,
  );
  assert.equal(rows[0].urlBinding, "LLO_MCP_URL");
  assert.equal(rows[0].serviceBinding, "LSP_MCP");
  assert.equal(rows[0].kind, undefined, "no connection ⇒ no udsForward kind");
});

test("transport=uds emits a udsForward row carrying socketPath", () => {
  const rows = deriveGeneratedBackends(
    {
      ...specDefaults({ name: "llo" }),
      urlBinding: "LLO_MCP_URL",
      connection: { transport: { uds: null }, socketPath: "/run/cloister-uds/llo.sock", vaultSlice: "" },
    },
    null,
  );
  assert.equal(rows[0].kind, "udsForward");
  assert.equal(rows[0].socketPath, "/run/cloister-uds/llo.sock");
  assert.equal(rows[0].urlBinding, undefined, "a uds row carries no urlBinding");
});

test("uds does NOT carry requiresSession — a capnp call has no HTTP to bind a session to", () => {
  const rows = deriveGeneratedBackends(
    {
      ...specDefaults({ name: "x" }),
      requiresSession: true,
      connection: { transport: { uds: null }, socketPath: "/run/x.sock", vaultSlice: "" },
    },
    null,
  );
  assert.equal(rows[0].requiresSession, undefined);
});

test("a connection the parser refuses is refused here too, rather than resolved to another transport", () => {
  // The resolver reads [inputs.*] from the file, as written, so it reads each
  // connection through the rule the parser holds every input to
  // (input-connection.mjs, tested in input-connection.test.mjs). A uds input
  // with no socket would otherwise fall back to mcpProxy, and a socketPath
  // beside another transport would be carried and dialed by nothing.
  for (const connection of [
    { transport: { uds: null }, socketPath: "" },
    { transport: "uds", socketPath: "run/x.sock" },
    { transport: "unset", socketPath: "/run/x.sock" },
    { socketPath: "/run/x.sock" },
  ]) {
    assert.throws(() => deriveGeneratedBackends({ ...specDefaults({ name: "x" }), connection }, null), /\(ADR-0051 §5\)$/, JSON.stringify(connection));
  }
});

// ── Unresolvable digests fail closed (ADR-0041 / cloister-8c6b21) ─────────

test("an unresolvable OCI digest REFUSES rather than pinning by mutable tag", async () => {
  // Previously this warned and pinned by tag anyway — a supply-chain downgrade
  // accepted quietly enough to survive review: the warning scrolls past in a
  // build log and the lockfile still looks pinned.
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-failclosed-"));
  try {
    const path = resolve(dir, "server.json");
    writeFileSync(path, JSON.stringify({
      remotes: [{ type: "streamable-http" }], name: "x", version: "1",
      packages: [{ registryType: "oci", identifier: "ghcr.io/nope/nope", version: "9.9.9" }],
    }));
    await assert.rejects(
      () => resolveInput(specDefaults({ name: "nope", ref: `file://${path}` })),
      (err) => err.detail.includes("Refusing to pin by mutable tag"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stated mutableTagReason accepts the downgrade explicitly", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-ack-"));
  try {
    const path = resolve(dir, "server.json");
    writeFileSync(path, JSON.stringify({
      remotes: [{ type: "streamable-http" }], name: "x", version: "1",
      packages: [{ registryType: "oci", identifier: "ghcr.io/nope/nope", version: "9.9.9" }],
    }));
    const row = await resolveInput({
      ...specDefaults({ name: "nope", ref: `file://${path}` }),
      mutableTagReason: "image not published yet — see upstream bead",
    });
    // Pinned by tag, and NOT carrying a digest it does not have.
    assert.equal(row.oci.version, "9.9.9");
    assert.equal(row.oci.digest, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── The four states, not one collapsed "" (lectio's model) ────────────────
//
// The predecessor probeOciDigest replaced collapsed six conditions into "", so
// a caller could not tell "not published" from "could not look" — it was
// deleted once nothing called it. lectio forbids exactly that: absence
// is not nonexistence, and "outside coverage" must never be reported as "does
// not exist".

const fakeRes = (status, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
});

/** A digest a registry answers: sha256, as the lock records one. */
const PROBED = `sha256:${"c".repeat(64)}`;

test("probe: a resolved digest is present", async () => {
  const r = await probeOciDigest("ghcr.io/x/y", "v1", async () =>
    fakeRes(200, { "docker-content-digest": PROBED }));
  assert.deepEqual(r, { state: "present", digest: PROBED });
});

test("probe: after a token exchange it asks the host that challenged, which a redirect may have changed", async () => {
  // registry.k8s.io redirects a manifest request to another host, and fetch
  // drops Authorization on a cross-origin redirect. Asking the first URL again
  // with the token would arrive at the challenging host without it.
  const BACKEND = "https://backend.example/v2/e2e/agnhost/manifests/2.53";
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    asked.push(`${init.method ?? "GET"} ${url}${init.headers?.Authorization ? " (token)" : ""}`);
    if (String(url).startsWith("https://registry.k8s.io/")) {
      // As fetch reports a followed redirect: the response is the backend's.
      return { ...fakeRes(401, { "www-authenticate": 'Bearer realm="https://backend.example/token",service="backend.example"' }), url: BACKEND };
    }
    if (String(url).startsWith("https://backend.example/token")) return { ok: true, json: async () => ({ token: "anonymous" }) };
    if (url === BACKEND && init.headers?.Authorization) return { ...fakeRes(200, { "docker-content-digest": PROBED }), url: BACKEND };
    return fakeRes(401);
  };
  assert.deepEqual(await probeOciDigest("registry.k8s.io/e2e/agnhost", "2.53", fetchImpl), { state: "present", digest: PROBED });
  assert.deepEqual(asked, [
    "HEAD https://registry.k8s.io/v2/e2e/agnhost/manifests/2.53",
    "GET https://backend.example/token?service=backend.example",
    `HEAD ${BACKEND} (token)`,
  ]);
});

test("probe: 404 is the ONLY status that means absent", async () => {
  assert.equal((await probeOciDigest("ghcr.io/x/y", "v1", async () => fakeRes(404))).state, "absent");
});

test("probe: 403 is unauthorized, NOT absent", async () => {
  // The distinction that matters operationally: 403 says "you cannot see it",
  // which is silent about whether it exists. Reporting that as absent would
  // tell an operator to publish an image that may already be published.
  assert.equal((await probeOciDigest("ghcr.io/x/y", "v1", async () => fakeRes(403))).state, "unauthorized");
});

test("probe: 5xx and network faults are unreachable, NOT absent", async () => {
  assert.equal((await probeOciDigest("ghcr.io/x/y", "v1", async () => fakeRes(503))).state, "unreachable");
  assert.equal(
    (await probeOciDigest("ghcr.io/x/y", "v1", async () => { throw new Error("ECONNRESET"); })).state,
    "unreachable",
  );
});

test("probe: a ref with no registry host was never asked — notApplicable", async () => {
  assert.equal((await probeOciDigest("bare-name", "v1", async () => fakeRes(200))).state, "notApplicable");
});

test("probe: 200 without a digest header is unreachable, not present", async () => {
  // A 200 that carries no digest cannot pin anything; calling it present would
  // put an empty digest in the lockfile.
  assert.equal((await probeOciDigest("ghcr.io/x/y", "v1", async () => fakeRes(200))).state, "unreachable");
});

test("probe: a digest that is not sha256 is unreachable, not present", async () => {
  // The lock records sha256 alone, and LLO's importer verifies it: a digest
  // by another algorithm, or one not written as go-digest writes it, pins
  // nothing cloister can run.
  for (const digest of [`sha512:${"c".repeat(128)}`, `sha256:${"C".repeat(64)}`, "sha256:abc", `sha256:${"c".repeat(64)} `]) {
    assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", async () => fakeRes(200, { "docker-content-digest": digest })),
      { state: "unreachable", detail: "200 whose docker-content-digest is not a sha256 digest (64 lowercase hexadecimal characters)" }, digest);
  }
});

test("probe: a reference Docker refuses is refused before any registry is asked", async () => {
  const fetchImpl = async () => assert.fail("no registry is asked");
  for (const [ref, version] of [["ghcr.io/x/Y", "v1"], ["ghcr.io/x//y", "v1"], ["ghcr.io/x/y", "v1/../v2"], ["ghcr.io/x/y", ".v1"], ["ghcr.io/x/y", ""]]) {
    await assert.rejects(probeOciDigest(ref, version, fetchImpl), ImageReferenceError, `${ref} ${version}`);
  }
});

// ── A request that fails before any response is asked once more ───────────
//
// Each request the probe makes is a HEAD or a GET, which HTTP lets a client
// repeat when it fails before any response arrives, and a client does not
// repeat a repeat that failed (RFC 9110 §9.2.2). A response is the
// registry's answer, whatever its status.

/** A fetch that gives `answers` in turn: an Error is thrown, anything else returned. */
function scripted(answers) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    asked.push(`${init.method ?? "GET"} ${url}`);
    if (asked.length > answers.length) throw new Error(`asked ${asked.length} times, and ${answers.length} answers were written`);
    const answer = answers[asked.length - 1];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { asked, fetchImpl };
}

/** As Node's fetch rejects when the network fails it: what failed is the cause. */
const networkFailure = (message, code) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

const MANIFEST = "HEAD https://ghcr.io/v2/x/y/manifests/v1";
const CHALLENGE = () => fakeRes(401, { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' });

test("probe: a request that fails before any response is asked once more", async () => {
  const { asked, fetchImpl } = scripted([
    networkFailure("read ECONNRESET", "ECONNRESET"),
    fakeRes(200, { "docker-content-digest": PROBED }),
  ]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl), { state: "present", digest: PROBED });
  assert.deepEqual(asked, [MANIFEST, MANIFEST]);
});

test("probe: a repeat that fails is not repeated, and the probe says what failed each time", async () => {
  const { asked, fetchImpl } = scripted([
    networkFailure("read ECONNRESET", "ECONNRESET"),
    networkFailure("connect ETIMEDOUT 192.0.2.1:443", "ETIMEDOUT"),
  ]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl), {
    state: "unreachable",
    detail: "fetch failed: read ECONNRESET; asked once more: fetch failed: connect ETIMEDOUT 192.0.2.1:443",
  });
  assert.deepEqual(asked, [MANIFEST, MANIFEST]);
});

test("probe: a failure for each address a name has is said, one by one", async () => {
  // As Node's net reports a connection every address of a name refused: an
  // AggregateError with no message, the first failure's code, and each failure.
  const everyAddress = new TypeError("fetch failed", {
    cause: Object.assign(new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
    ], ""), { code: "ECONNREFUSED" }),
  });
  const { fetchImpl } = scripted([everyAddress, everyAddress]);
  const said = "fetch failed: ECONNREFUSED: connect ECONNREFUSED ::1:443, connect ECONNREFUSED 127.0.0.1:443";
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl),
    { state: "unreachable", detail: `${said}; asked once more: ${said}` });
});

test("probe: an error with no message says its code, or else its name", async () => {
  const { fetchImpl } = scripted([
    new TypeError("fetch failed", { cause: Object.assign(new Error(""), { code: "UND_ERR_SOCKET" }) }),
    new TypeError("fetch failed", { cause: new RangeError("") }),
  ]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl),
    { state: "unreachable", detail: "fetch failed: UND_ERR_SOCKET; asked once more: fetch failed: RangeError" });
});

test("probe: a failure whose causes run in a circle is said once around", async () => {
  const looped = new TypeError("fetch failed");
  looped.cause = new Error("socket hang up", { cause: looped });
  const { fetchImpl } = scripted([looped, looped]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl),
    { state: "unreachable", detail: "fetch failed: socket hang up; asked once more: fetch failed: socket hang up" });
});

test("probe: a response is the registry's answer, whatever its status, and is not asked again", async () => {
  for (const status of [404, 403, 503]) {
    const { asked, fetchImpl } = scripted([fakeRes(status)]);
    await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl);
    assert.deepEqual(asked, [MANIFEST], `status ${status}`);
  }
});

test("probe: a token request the network fails is unreachable, not unauthorized", async () => {
  const { asked, fetchImpl } = scripted([
    CHALLENGE(),
    networkFailure("getaddrinfo ENOTFOUND ghcr.io", "ENOTFOUND"),
    networkFailure("getaddrinfo ENOTFOUND ghcr.io", "ENOTFOUND"),
  ]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl), {
    state: "unreachable",
    detail: "fetch failed: getaddrinfo ENOTFOUND ghcr.io; asked once more: fetch failed: getaddrinfo ENOTFOUND ghcr.io",
  });
  assert.deepEqual(asked, [MANIFEST, "GET https://ghcr.io/token?service=ghcr.io", "GET https://ghcr.io/token?service=ghcr.io"]);
});

test("probe: the request made with the token is asked once more too", async () => {
  const { asked, fetchImpl } = scripted([
    CHALLENGE(),
    { ...fakeRes(200), json: async () => ({ token: "anonymous" }) },
    networkFailure("read ECONNRESET", "ECONNRESET"),
    fakeRes(200, { "docker-content-digest": PROBED }),
  ]);
  assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl), { state: "present", digest: PROBED });
  assert.deepEqual(asked, [MANIFEST, "GET https://ghcr.io/token?service=ghcr.io", MANIFEST, MANIFEST]);
});

test("probe: a token endpoint is read as the registry is: 5xx is no answer, a refusal is unauthorized", async () => {
  const token = (answer) => probeOciDigest("ghcr.io/x/y", "v1", scripted([CHALLENGE(), answer]).fetchImpl);
  assert.deepEqual(await token(fakeRes(502)), { state: "unreachable", detail: "the token endpoint returned 502" });
  assert.deepEqual(await token(fakeRes(403)), { state: "unauthorized", detail: "anonymous token exchange refused (403)" });
  assert.deepEqual(await token({ ...fakeRes(200), json: async () => JSON.parse("<html>") }),
    { state: "unauthorized", detail: "the anonymous token answer is not JSON" });
  assert.deepEqual(await token({ ...fakeRes(200), json: async () => ({ expires_in: 300 }) }),
    { state: "unauthorized", detail: "the anonymous token answer holds no token" });
  const cutOff = new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  assert.deepEqual(await token({ ...fakeRes(200), json: async () => { throw cutOff; } }),
    { state: "unreachable", detail: "reading the token answer: terminated: other side closed" });
});

test("probe: a challenge's realm is asked only when it is an http(s) URL that names no username or password", async () => {
  const realm = async (written) => {
    const { asked, fetchImpl } = scripted([fakeRes(401, { "www-authenticate": `Bearer realm="${written}"` })]);
    const probe = await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl);
    assert.deepEqual(asked, [MANIFEST], written);
    return probe;
  };
  for (const written of ["not a url", "ftp://ghcr.io/token", "data:application/json,{}"]) {
    assert.deepEqual(await realm(written), { state: "unauthorized", detail: "401 challenge's realm is not an http(s) URL" }, written);
  }
  // fetch refuses such a URL with the URL in its message, so it is not asked,
  // and the refusal does not repeat it.
  assert.deepEqual(await realm("https://user:pass@ghcr.io/token"),
    { state: "unauthorized", detail: "401 challenge's realm names a username or password" });
});

// ── A 401's challenge is read by RFC 9110's grammar ───────────────────────
//
// The challenge was found by a pattern and split at every comma, so a quoted
// scope holding one, as Docker's token service writes
// `repository:samalba/my-app:pull,push`, was cut short, a "Bearer" inside
// another challenge's quoted parameter was read as the Bearer challenge, and
// a quoted-pair kept its backslash.

const challenge = (scheme, token68, params) => ({ scheme, token68, params: new Map(Object.entries(params)) });

test("readChallenges: a WWW-Authenticate field is read as RFC 9110 writes one (§11.6.1)", () => {
  for (const [text, want] of [
    ['Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:samalba/my-app:pull,push"',
      [challenge("bearer", null, { realm: "https://auth.docker.io/token", service: "registry.docker.io", scope: "repository:samalba/my-app:pull,push" })]],
    // Two challenges, written in one field or in two, which fetch joins with ", ".
    ['Basic realm="x", Bearer realm="y",error="invalid_token"',
      [challenge("basic", null, { realm: "x" }), challenge("bearer", null, { realm: "y", error: "invalid_token" })]],
    // A scheme and a parameter's name are case-insensitive.
    ['BEARER Realm="x"', [challenge("bearer", null, { realm: "x" })]],
    // Empty list elements, spaces around "=" and ",", and a token for a value.
    [', , Bearer realm="x",, ', [challenge("bearer", null, { realm: "x" })]],
    ['Bearer realm = "x" , service = y', [challenge("bearer", null, { realm: "x", service: "y" })]],
    ['Bearer , realm="x"', [challenge("bearer", null, { realm: "x" })]],
    ["Bearer", [challenge("bearer", null, {})]],
    ["Bearer ", [challenge("bearer", null, {})]],
    // A quoted-pair is the character it escapes, and obs-text is text.
    ['Bearer realm="a\\"b\\\\c"', [challenge("bearer", null, { realm: 'a"b\\c' })]],
    ['Bearer realm=""', [challenge("bearer", null, { realm: "" })]],
    ['Bearer realm="caf\u00e9"', [challenge("bearer", null, { realm: "caf\u00e9" })]],
    // A token68 in place of parameters.
    ["Negotiate abc==", [challenge("negotiate", "abc==", {})]],
    ["Bearer realm=", [challenge("bearer", "realm=", {})]],
    // What a quoted parameter holds is never a challenge.
    ['Basic realm="Bearer realm=\\"https://elsewhere.example/token\\""',
      [challenge("basic", null, { realm: 'Bearer realm="https://elsewhere.example/token"' })]],
    ["", []],
  ]) {
    assert.deepEqual(readChallenges(text), { challenges: want }, text);
  }
});

test("readChallenges: a field RFC 9110 does not write is refused, and says where", () => {
  const unread = (at) => ({ problem: `is not written as RFC 9110 writes a list of challenges (§11.6.1): character ${at} is not read` });
  for (const [text, at] of [
    // A parameter after a scheme with no space after it, or after a token68.
    ['Bearer, realm="x"', 14],
    ['Negotiate abc==, realm="x"', 23],
    // Text after a parameter, and a tab where a space follows the scheme.
    ['Bearer realm="x" junk', 17],
    ['Bearer realm="x", service="y" junk', 30],
    ['Bearer realm="x";', 17],
    ["Bearer realm=x y", 15],
    ['Bearer\trealm="x"', 7],
    // A quoted-string that does not end, or holds what §5.6.4 does not write.
    ['Bearer realm="unterminated', 8],
    ['Bearer realm="a\\"', 8],
    ['Bearer realm="x\u0001"', 8],
    ['Bearer realm="\u0100"', 8],
    // No scheme, and a token68 written with what b64token does not hold.
    ["=x", 1],
    ["Bearer @", 8],
  ]) {
    assert.deepEqual(readChallenges(text), unread(at), text);
  }
  assert.deepEqual(readChallenges('Bearer realm="x", REALM="y"'),
    { problem: 'names the parameter "realm" twice in one challenge (RFC 9110 §11.2)' });
});

test("probe: a challenge's scope is sent as written, comma and all, one scope parameter for each entry it lists", async () => {
  const tokenAsked = async (scope) => {
    const { asked, fetchImpl } = scripted([
      fakeRes(401, { "www-authenticate": `Bearer realm="https://auth.example/token",service="registry.example",scope="${scope}"` }),
      { ...fakeRes(200), json: async () => ({ token: "anonymous" }) },
      fakeRes(200, { "docker-content-digest": PROBED }),
    ]);
    assert.deepEqual(await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl), { state: "present", digest: PROBED });
    return asked[1];
  };
  assert.equal(await tokenAsked("repository:x/y:pull,push"),
    "GET https://auth.example/token?service=registry.example&scope=repository%3Ax%2Fy%3Apull%2Cpush");
  assert.equal(await tokenAsked("repository:x/y:pull repository:x/z:pull"),
    "GET https://auth.example/token?service=registry.example&scope=repository%3Ax%2Fy%3Apull&scope=repository%3Ax%2Fz%3Apull");
});

test("probe: a 401 whose challenge is not read, or names no one Bearer challenge with a realm, is unauthorized, and nothing more is asked", async () => {
  const challenged = async (field) => {
    const { asked, fetchImpl } = scripted([fakeRes(401, field === null ? {} : { "www-authenticate": field })]);
    const probe = await probeOciDigest("ghcr.io/x/y", "v1", fetchImpl);
    assert.deepEqual(asked, [MANIFEST], String(field));
    return probe;
  };
  assert.deepEqual(await challenged('Bearer realm="https://ghcr.io/token" junk'), {
    state: "unauthorized",
    detail: "401 whose WWW-Authenticate is not written as RFC 9110 writes a list of challenges (§11.6.1): character 37 is not read",
  });
  for (const field of [null, "", 'Basic realm="Bearer realm=\\"https://elsewhere.example/token\\""']) {
    assert.deepEqual(await challenged(field), { state: "unauthorized", detail: "401 with no Bearer challenge" }, String(field));
  }
  assert.deepEqual(await challenged('Bearer realm="https://a.example/token", Bearer realm="https://b.example/token"'),
    { state: "unauthorized", detail: "401 with two Bearer challenges, and nothing says which one to answer" });
  for (const field of ['Bearer service="ghcr.io"', 'Bearer realm=""', "Bearer abc=="]) {
    assert.deepEqual(await challenged(field), { state: "unauthorized", detail: "401 challenge names no realm" }, field);
  }
});

test("probe: the token is read as the token service writes it, and sent only as RFC 6750 writes a bearer token", async () => {
  const exchange = async (answer) => {
    const { asked, fetchImpl } = scripted([
      CHALLENGE(),
      { ...fakeRes(200), json: async () => answer },
      fakeRes(200, { "docker-content-digest": PROBED }),
    ]);
    const headers = [];
    const probe = await probeOciDigest("ghcr.io/x/y", "v1", async (url, init = {}) => {
      headers.push(init.headers?.Authorization ?? null);
      return fetchImpl(url, init);
    });
    return { probe, asked, sent: headers[2] };
  };
  // `token` first, `access_token` as OAuth 2.0 names it.
  assert.equal((await exchange({ token: "eyJ.a-b_c~d+e/f==", access_token: "other" })).sent, "Bearer eyJ.a-b_c~d+e/f==");
  assert.equal((await exchange({ access_token: "oauth" })).sent, "Bearer oauth");
  for (const answer of [{ token: 5 }, { token: "" }, null, "token"]) {
    const { probe, asked } = await exchange(answer);
    assert.deepEqual(probe, { state: "unauthorized", detail: "the anonymous token answer holds no token" }, JSON.stringify(answer));
    assert.equal(asked.length, 2);
  }
  // A token RFC 6750 does not write is not sent, and the refusal does not repeat it.
  for (const token of ["secret token", "secret\r\nX-Injected: 1", "s=ecret"]) {
    const { probe, asked } = await exchange({ token });
    assert.deepEqual(probe, { state: "unauthorized", detail: "the anonymous token is not written as a bearer token (RFC 6750 §2.1)" });
    assert.equal(asked.length, 2, JSON.stringify(token));
  }
});

test("probe: a fault in the probe's own reading is thrown, not reported as a registry that gave no answer", async () => {
  await assert.rejects(probeOciDigest("ghcr.io/x/y", "v1", async () => ({ status: 200, ok: true, headers: null })), TypeError);
});

test("a refusal says what the probe's state means, and what to do about it", async () => {
  const unanswered = async () => { throw networkFailure("read ECONNRESET", "ECONNRESET"); };
  const { failures } = await pinOperatorImages(new Map([
    ["ghcr.io/acme/gone:1", ["a"]],
    ["ghcr.io/acme/private:1", ["b"]],
    ["ghcr.io/acme/far:1", ["c"]],
  ]), async (url) => {
    if (String(url).includes("/gone/")) return fakeRes(404);
    if (String(url).includes("/private/")) return fakeRes(403);
    return unanswered();
  });
  assert.deepEqual(failures, [
    'image ghcr.io/acme/far:1 (bundle c) has no digest: the registry probe returned "unreachable" ' +
      "(fetch failed: read ECONNRESET; asked once more: fetch failed: read ECONNRESET): the registry gave no " +
      "answer that names a digest, so nothing says which image the tag names; resolve again once the registry " +
      "answers, or write it by digest in cluster.toml (ADR-0083 §2)",
    'image ghcr.io/acme/gone:1 (bundle a) has no digest: the registry probe returned "absent": the registry has ' +
      "no such tag; publish the image, or write it by digest in cluster.toml (ADR-0083 §2)",
    'image ghcr.io/acme/private:1 (bundle b) has no digest: the registry probe returned "unauthorized" ' +
      "(registry returned 403): the registry would not show it to an anonymous request, which a registry may " +
      "answer alike for an image it keeps private and one it does not have; write it by digest in cluster.toml " +
      "(ADR-0083 §2)",
  ]);
  const inputRefusal = async (fetchImpl) => {
    let detail;
    await assert.rejects(resolveDoc(serverOf({ identifier: "ghcr.io/acme/db:1.0.0" }), { fetchImpl }), (err) => {
      detail = err.detail;
      return true;
    });
    return detail;
  };
  const refused = (said, remedy) =>
    `could not resolve an OCI digest for ghcr.io/acme/db:1.0.0 — registry probe returned ${said}. Refusing to ` +
    "pin by mutable tag: the lockfile would look pinned while an upstream re-push flowed through. " +
    `${remedy}, or set \`mutableTagReason = "…"\` on [inputs.db] stating why and what lifts it (ADR-0041).`;
  assert.equal(await inputRefusal(async () => fakeRes(404)),
    refused('"absent": the registry has no such tag', "Publish the image"));
  assert.equal(await inputRefusal(async () => fakeRes(403)), refused(
    '"unauthorized" (registry returned 403): the registry would not show it to an anonymous request, which a ' +
      "registry may answer alike for an image it keeps private and one it does not have",
    "Have the image published where an anonymous request can read it, or its digest written in its server.json",
  ));
  assert.equal(await inputRefusal(unanswered), refused(
    '"unreachable" (fetch failed: read ECONNRESET; asked once more: fetch failed: read ECONNRESET): the ' +
      "registry gave no answer that names a digest, so nothing says which image the tag names",
    "Resolve again once the registry answers",
  ));
});

// ── Artifact-only descriptors (cloister-02dd65 / notme-6e5330) ─────────────
//
// A producer that publishes IMAGES and serves no MCP cannot express itself in
// the MCP registry schema: `Package.required` includes `transport`, so a
// transport-less package fails the schema its own `$schema` key names. notme
// hit this — and the wrong fix is a placeholder `{"type":"stdio"}`, which would
// be schema-valid and semantically FALSE. Cloister derives session behaviour
// from `packages[].transport.type`, so a fake transport would make cloister
// generate backends for tools that do not exist.
//
// Three-sided contract (final, notme-6e5330): the 2025-12-11 schema makes
// `packages[]` OPTIONAL and `_meta['io.modelcontextprotocol.registry/
// publisher-provided']` is its designed extension slot. An artifact-only
// producer emits NO `packages[]` and declares its images under
// `.artifacts[]`. That validates, and implies no MCP surface.
//
// The load-bearing semantic, and the reason the negative tests below matter as
// much as the positive one: an `artifacts` entry NEVER implies a session or a
// backend. It is package identity, nothing else.

const PUBLISHER_PROVIDED = "io.modelcontextprotocol.registry/publisher-provided";
const CLOISTER_META = "art.cloister/v1";

const ARTIFACT_ONLY = JSON.stringify({
  $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: "io.github.agentic-research/notme",
  version: "0.1.0-rc3",
  _meta: {
    [PUBLISHER_PROVIDED]: {
      artifacts: [
        { registryType: "oci", identifier: "ghcr.io/agentic-research/notme", version: "0.1.0-rc3" },
        { registryType: "oci", identifier: "ghcr.io/agentic-research/notme-proxy", version: "0.1.0-rc3" },
      ],
    },
  },
});

test("parsePackagesOci: derives the OCI pin from artifacts[] when packages[] is absent", () => {
  const { all, ...pin } = parsePackagesOci(JSON.parse(ARTIFACT_ONLY));
  assert.deepEqual(pin, {
    identifier: "ghcr.io/agentic-research/notme",
    version: "0.1.0-rc3",
    digest: "",
  });
  // The regression this shape exists for: notme publishes TWO images, and the
  // old `.find()` return threw the second one away — so `notme-proxy` had no
  // resolvable image anywhere in the substrate (cloister-370eac). The leading
  // entry stays the input-level pin for back-compat; `all` is what a
  // multi-image consumer selects from.
  assert.deepEqual(all.map((a) => a.identifier), [
    "ghcr.io/agentic-research/notme",
    "ghcr.io/agentic-research/notme-proxy",
  ]);
});

// ── the producer's bundle → image topology ────────────────────────────────
//
// Which bundle runs which image is NOT derivable from the addresses: notme's
// `notme-identity` bundle runs `.../notme`, sharing no name with it. Basename
// matching would bind it to nothing, or — worse — to the wrong image silently.
// So the producer states it and cloister carries the statement.

test("parseBundleDeclarations: reads each row as written", () => {
  const doc = JSON.parse(ARTIFACT_ONLY);
  doc._meta[CLOISTER_META] = {
    note: "a field the block does not define is not read",
    bundles: [
      {
        name: "notme-identity", package: "ghcr.io/agentic-research/notme", tier: "hypervisor", kind: "external",
        httpPort: 8080, rationale: "prose for a reader", later: "a field the list does not define",
      },
      { name: "notme-proxy", package: " ghcr.io/agentic-research/notme-proxy ", ipcSocket: "/run/notme/proxy.sock" },
      { name: "bare", package: "ghcr.io/acme/bare", httpPort: 0, ipcSocket: "" },
    ],
  };
  assert.deepEqual([...parseBundleDeclarations(doc)], [
    ["notme-identity", {
      package: "ghcr.io/agentic-research/notme", tier: "hypervisor", kind: "external", httpPort: 8080, ipcSocket: null,
    }],
    // The package is matched as written, so it is read as written: nothing is trimmed.
    ["notme-proxy", {
      package: " ghcr.io/agentic-research/notme-proxy ", tier: "", kind: "", httpPort: null, ipcSocket: "/run/notme/proxy.sock",
    }],
    ["bare", { package: "ghcr.io/acme/bare", tier: "", kind: "", httpPort: 0, ipcSocket: "" }],
  ]);
});

test("parseBundleDeclarations: no list is no rows", () => {
  assert.equal(parseBundleDeclarations(JSON.parse(ARTIFACT_ONLY)).size, 0);
  assert.equal(parseBundleDeclarations(null).size, 0);
  for (const bundles of [[], null]) {
    const doc = JSON.parse(ARTIFACT_ONLY);
    doc._meta[CLOISTER_META] = { bundles };
    assert.equal(parseBundleDeclarations(doc).size, 0, JSON.stringify(bundles));
  }
});

test("parseBundleDeclarations: refuses a row it cannot read, naming the row and the field", () => {
  const row = (fields) => ({ name: "x", package: "ghcr.io/acme/x", ...fields });
  const at = '_meta.art.cloister/v1.bundles[0] (name="x")';
  const port = "httpPort must be an integer from 0 to 65535 (0 for none) when present";
  const cases = [
    [{}, "_meta.art.cloister/v1.bundles must be an array; got an object"],
    ["x", '_meta.art.cloister/v1.bundles must be an array; got "x"'],
    [["nope"], '_meta.art.cloister/v1.bundles[0] is not an object; got "nope"'],
    [[null], "_meta.art.cloister/v1.bundles[0] is not an object; got null"],
    [[[]], "_meta.art.cloister/v1.bundles[0] is not an object; got an array"],
    [[{ package: "ghcr.io/acme/x" }], "_meta.art.cloister/v1.bundles[0].name is required and must be a non-empty string"],
    [[row({ name: "" })], "_meta.art.cloister/v1.bundles[0].name is required and must be a non-empty string"],
    [[row({ name: 7 })], "_meta.art.cloister/v1.bundles[0].name is required and must be a non-empty string"],
    [[row(), row()], '_meta.art.cloister/v1.bundles[1]: duplicate bundle name "x" — bundle names must be unique within bundles[]'],
    [[{ name: "x" }], `${at}: package is required and must be a non-empty string`],
    [[row({ package: "" })], `${at}: package is required and must be a non-empty string`],
    [[row({ tier: "Hypervisor" })], `${at}: tier must be one of "hypervisor", "cluster" when present; got "Hypervisor"`],
    [[row({ tier: null })], `${at}: tier must be one of "hypervisor", "cluster" when present; got null`],
    [[row({ kind: "container" })], `${at}: kind must be one of "workerd", "external" when present; got "container"`],
    [[row({ httpPort: "8080" })], `${at}: ${port}; got "8080"`],
    [[row({ httpPort: 65536 })], `${at}: ${port}; got 65536`],
    [[row({ httpPort: -1 })], `${at}: ${port}; got -1`],
    [[row({ httpPort: 80.5 })], `${at}: ${port}; got 80.5`],
    [[row({ ipcSocket: 7 })], `${at}: ipcSocket must be a string ("" for none) when present; got 7`],
  ];
  for (const [bundles, message] of cases) {
    const doc = JSON.parse(ARTIFACT_ONLY);
    doc._meta[CLOISTER_META] = { bundles };
    assert.throws(() => parseBundleDeclarations(doc), { name: "Error", message }, JSON.stringify(bundles));
  }
});

test("isArtifactOnly: an image-publishing input with no groups declares no transport", () => {
  // Why this predicate exists: resolve-inputs REFUSES an input that declares no
  // transport, because guessing one is how a backend silently points at the
  // wrong place. notme is the shape that refusal was not written for — it
  // publishes images and is wired by service binding, so it has no transport to
  // declare and no backend to generate. Refusing it made a correct server.json
  // unusable; generating a backend for it would have been the invented one.
  assert.equal(isArtifactOnly(JSON.parse(ARTIFACT_ONLY)), true);
});

test("isArtifactOnly: false for a producer that DOES declare groups, and for no artifacts", () => {
  // Non-vacuity: the exemption must not swallow the refusal it is carved out of.
  const withGroups = JSON.parse(ARTIFACT_ONLY);
  withGroups._meta[CLOISTER_META] = { groups: [{ name: "g" }] };
  assert.equal(isArtifactOnly(withGroups), false);

  const noArtifacts = JSON.parse(ARTIFACT_ONLY);
  delete noArtifacts._meta[PUBLISHER_PROVIDED];
  assert.equal(isArtifactOnly(noArtifacts), false, "no artifacts is not an artifact-only input");
  assert.equal(isArtifactOnly(null), false);
});

test("parsePackagesOci: packages[] wins when BOTH are present", () => {
  // Tolerant-parallel reading: a producer mid-migration may carry both. The
  // MCP-native field is authoritative so behaviour cannot change under a
  // producer who adds the extension before dropping packages[].
  const both = JSON.parse(ARTIFACT_ONLY);
  both.packages = [{ registryType: "oci", identifier: "ghcr.io/x/from-packages", version: "v9" }];
  const oci = parsePackagesOci(both);
  assert.equal(oci.identifier, "ghcr.io/x/from-packages");
});

test("parsePackagesOci: a non-oci artifact is skipped, not misread", () => {
  const doc = JSON.parse(ARTIFACT_ONLY);
  doc._meta[PUBLISHER_PROVIDED].artifacts = [
    { registryType: "npm", identifier: "@scope/pkg", version: "1.0.0" },
    { registryType: "oci", identifier: "ghcr.io/x/real", version: "v2" },
  ];
  assert.equal(parsePackagesOci(doc).identifier, "ghcr.io/x/real");
});

test("parsePackagesOci: an oci artifact with no identifier throws, like packages[]", () => {
  const doc = JSON.parse(ARTIFACT_ONLY);
  doc._meta[PUBLISHER_PROVIDED].artifacts = [{ registryType: "oci", version: "v1" }];
  assert.throws(() => parsePackagesOci(doc), /no "identifier"/);
});

// ── The negative half: artifacts imply NOTHING about MCP ───────────────────

test("artifacts[] NEVER implies a transport — declaredTransportTypes stays empty", () => {
  // If artifacts leaked into transport derivation, an image-publishing producer
  // would be treated as an MCP server. That is the exact failure notme avoided
  // by refusing a placeholder transport; cloister must not reintroduce it.
  assert.deepEqual(declaredTransportTypes(JSON.parse(ARTIFACT_ONLY)), []);
});

test("artifacts[] NEVER implies a session — deriveRequiresSession stays null", () => {
  // null means "the document says nothing", NOT false. An artifact-only
  // producer has no transport to reason from, and inventing `false` would be a
  // claim the document does not make.
  assert.equal(deriveRequiresSession(JSON.parse(ARTIFACT_ONLY)), null);
});

// ── An oci entry in either server.json form; every recorded artifact pinned ──
//
// Since schema 2025-10-11 the MCP server.json format writes an oci entry's tag
// inside `identifier` and does not use `version` for oci. resolve probed only
// when `version` was set, so an entry in that form was neither pinned nor
// refused, and the lock ran its tag. A producer's second image was probed, and
// left on its tag when the probe failed, with nothing to say so. And an
// identifier that names no registry was probed at its first path component, as
// if that were a host (ADR-0041 §2 and ADR-0083 §2, amended 2026-12-09).

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

/** A registry that answers the manifest URLs `digests` names, and 404 for the rest. */
function registry(digests = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    asked.push(`${init.method ?? "GET"} ${url}`);
    const digest = digests[String(url)];
    return digest ? fakeRes(200, { "docker-content-digest": digest }) : fakeRes(404);
  };
  return { asked, fetchImpl };
}

async function resolveDoc(doc, { fetchImpl, ...spec } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "resolve-forms-"));
  try {
    const path = resolve(dir, "server.json");
    writeFileSync(path, JSON.stringify(doc));
    return await resolveInput({ ...specDefaults({ name: "db", ref: `file://${path}` }), ...spec }, { fetchImpl });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const serverOf = (...packages) => ({
  $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: "io.github.acme/db", version: "1.0.0",
  remotes: [{ type: "streamable-http" }],
  packages: packages.map((p) => ({ registryType: "oci", transport: { type: "stdio" }, ...p })),
});

const pinOf = (oci) => { const { all: _all, ...pin } = oci; return pin; };

test("parsePackagesOci: an entry in either form is read as the image's name, its tag and its digest", () => {
  const read = (entry) => {
    const { all: [{ written }], ...pin } = parsePackagesOci(serverOf(entry));
    return { written, ...pin };
  };
  // Since 2025-10-11: the full reference, its tag inside it, no version.
  assert.deepEqual(read({ identifier: "ghcr.io/acme/db:1.0.0" }),
    { written: "ghcr.io/acme/db:1.0.0", identifier: "ghcr.io/acme/db", version: "1.0.0", digest: "" });
  // Before: the image's name, its tag in version. The lock row is the same.
  assert.deepEqual(read({ identifier: "ghcr.io/acme/db", version: "1.0.0" }),
    { written: "ghcr.io/acme/db", identifier: "ghcr.io/acme/db", version: "1.0.0", digest: "" });
  // A digest the identifier writes, with or without its tag.
  assert.deepEqual(read({ identifier: `ghcr.io/acme/db:1.0.0@${DIGEST_A}` }),
    { written: `ghcr.io/acme/db:1.0.0@${DIGEST_A}`, identifier: "ghcr.io/acme/db", version: "1.0.0", digest: DIGEST_A });
  assert.deepEqual(read({ identifier: `ghcr.io/acme/db@${DIGEST_A}` }),
    { written: `ghcr.io/acme/db@${DIGEST_A}`, identifier: "ghcr.io/acme/db", version: "", digest: DIGEST_A });
  // A tag stated both ways is one tag when the two agree.
  assert.equal(read({ identifier: "ghcr.io/acme/db:1.0.0", version: "1.0.0" }).version, "1.0.0");
  // A registry with a port is a registry, not a tag.
  assert.deepEqual(read({ identifier: "localhost:5000/db" }),
    { written: "localhost:5000/db", identifier: "localhost:5000/db", version: "", digest: "" });
});

test("parsePackagesOci: an entry that states its tag or digest two ways is refused", () => {
  const parse = (entry) => () => parsePackagesOci(serverOf(entry));
  assert.throws(parse({ identifier: "ghcr.io/acme/db:1.0.0", version: "2.0.0" }),
    /declares oci "ghcr\.io\/acme\/db:1\.0\.0" with version "2\.0\.0": the identifier's tag is "1\.0\.0", and an entry states one tag/);
  assert.throws(parse({ identifier: `ghcr.io/acme/db@${DIGEST_A}`, digest: DIGEST_B }),
    /with digest "sha256:b+": the identifier's digest is sha256:a+, and an entry states one digest/);
});

// An entry's identifier was read with no grammar, and trimmed: one Docker
// refuses was split at its last ":" and "@", and its name was made into the
// probe's URL, so "../" in it asked the registry for another repository, and
// the lock pinned that repository's digest under the reference as written.
test("parsePackagesOci: an entry Docker would refuse, or whose digest is not sha256, is refused as written, before any registry is asked", () => {
  const parse = (entry) => () => parsePackagesOci(serverOf(entry));
  const GRAMMAR = /is not written as Docker's grammar writes a reference/;
  for (const identifier of [
    "ghcr.io/acme/db:", "ghcr.io/acme/db@", "ghcr.io/acme/../other:1", "ghcr.io/acme//db",
    " ghcr.io/acme/db:1", "ghcr.io/acme/db:1 ", `ghcr.io/acme/db@sha256:${"a".repeat(63)}x`,
  ]) {
    assert.throws(parse({ identifier }), (err) => {
      assert.ok(err.message.includes(`declares oci ${JSON.stringify(identifier)}, which `), err.message);
      assert.match(err.message, GRAMMAR);
      return true;
    }, identifier);
  }
  assert.throws(parse({ identifier: "ghcr.io/ACME/db:1" }),
    /declares oci "ghcr\.io\/ACME\/db:1", which names repository "ACME\/db", and Docker reads a repository name in lowercase alone \(ADR-0083 §2\)/);
  assert.throws(parse({ identifier: `ghcr.io/acme/db@sha512:${"a".repeat(128)}` }),
    /which writes its digest by sha512: cloister names an image by its sha256 digest, the one its lock records and LLO's importer verifies/);
  // The reference its fields name with it is held to the grammar too.
  assert.throws(parse({ identifier: "ghcr.io/acme/db", version: "1.0/../../other" }),
    /declares oci "ghcr\.io\/acme\/db" with version "1\.0\/\.\.\/\.\.\/other": the reference they name, "ghcr\.io\/acme\/db:1\.0\/\.\.\/\.\.\/other", is not written as Docker's grammar writes a reference/);
  assert.throws(parse({ identifier: "ghcr.io/acme/db", digest: `sha256:${"A".repeat(64)}` }),
    /with digest "sha256:A+": the reference they name, "ghcr\.io\/acme\/db@sha256:A+", writes a sha256 digest that is not 64 lowercase hexadecimal characters/);
  assert.throws(parse({ identifier: "ghcr.io/acme/db", version: "1", digest: "sha256:abc" }),
    /with version "1" and digest "sha256:abc": the reference they name, "ghcr\.io\/acme\/db:1@sha256:abc", is not written as Docker's grammar writes a reference/);
});

test("resolve pins an entry in the current form by asking its registry for the tag inside the identifier", async () => {
  const { asked, fetchImpl } = registry({ "https://ghcr.io/v2/acme/db/manifests/1.0.0": DIGEST_A });
  const row = await resolveDoc(serverOf({ identifier: "ghcr.io/acme/db:1.0.0" }), { fetchImpl });
  assert.deepEqual(pinOf(row.oci), { identifier: "ghcr.io/acme/db", version: "1.0.0", digest: DIGEST_A });
  assert.deepEqual(asked, ["HEAD https://ghcr.io/v2/acme/db/manifests/1.0.0"]);
  // The lock row is the one the earlier form writes.
  const doc = buildLockfile({ name: "c", version: "1" }, [row]);
  assert.deepEqual(doc.inputs.db.oci, { identifier: "ghcr.io/acme/db", version: "1.0.0", digest: DIGEST_A });
});

test("resolve refuses an entry in the current form the registry does not resolve, as it does the earlier form", async () => {
  const { fetchImpl } = registry();
  await assert.rejects(resolveDoc(serverOf({ identifier: "ghcr.io/acme/db:1.0.0" }), { fetchImpl }),
    (err) => /could not resolve an OCI digest for ghcr\.io\/acme\/db:1\.0\.0 — registry probe returned "absent"/.test(err.detail));
});

test("resolve asks for latest, as Docker reads it, when an entry writes no tag", async () => {
  const { asked, fetchImpl } = registry({ "https://ghcr.io/v2/acme/db/manifests/latest": DIGEST_A });
  const row = await resolveDoc(serverOf({ identifier: "ghcr.io/acme/db" }), { fetchImpl });
  assert.deepEqual(pinOf(row.oci), { identifier: "ghcr.io/acme/db", version: "", digest: DIGEST_A });
  assert.deepEqual(asked, ["HEAD https://ghcr.io/v2/acme/db/manifests/latest"]);
});

test("resolve pins an entry the document writes by digest as written, and asks no registry", async () => {
  const { asked, fetchImpl } = registry();
  const row = await resolveDoc(serverOf({ identifier: `ghcr.io/acme/db:1.0.0@${DIGEST_A}` }), { fetchImpl });
  assert.deepEqual(pinOf(row.oci), { identifier: "ghcr.io/acme/db", version: "1.0.0", digest: DIGEST_A });
  assert.deepEqual(asked, []);
});

test("resolve refuses an identifier that names no registry and writes no digest, before asking anything", async () => {
  // `acme/db` names no registry by Docker's rule. The probe read `acme` as a
  // host and asked https://acme/v2/db/…; cloister runs a bare name as a local
  // build, so nothing would have said which image ran (ADR-0083 §2, §4).
  for (const identifier of ["acme/db:1.0.0", "acme/db"]) {
    const { asked, fetchImpl } = registry();
    await assert.rejects(
      resolveDoc(serverOf({ identifier }), { fetchImpl, mutableTagReason: "accepting a tag that moves" }),
      (err) => err.detail.startsWith(`oci ${JSON.stringify(identifier)} names no registry and writes no digest, so nothing says which image it is`)
        && err.detail.includes("A mutableTagReason does not change this"),
    );
    assert.deepEqual(asked, [], identifier);
  }
  // Written by digest, it says which bytes it is, wherever Docker reads the name.
  const { fetchImpl } = registry();
  const row = await resolveDoc(serverOf({ identifier: `acme/db@${DIGEST_A}` }), { fetchImpl });
  assert.deepEqual(pinOf(row.oci), { identifier: "acme/db", version: "", digest: DIGEST_A });
});

test("probe: a ref whose first component is not a registry was never asked — notApplicable", async () => {
  const { asked, fetchImpl } = registry();
  assert.equal((await probeOciDigest("acme/db", "1.0.0", fetchImpl)).state, "notApplicable");
  assert.deepEqual(asked, []);
});

// A producer that publishes two images and names the bundle each runs (notme's shape).
const TWO_IMAGES = (identity, proxy, extra = []) => ({
  $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: "io.github.acme/notme", version: "1.0.0",
  _meta: {
    [PUBLISHER_PROVIDED]: {
      artifacts: [identity, proxy, ...extra].map((identifier) => ({ registryType: "oci", identifier })),
    },
    [CLOISTER_META]: {
      bundles: [
        { name: "notme-identity", package: identity },
        { name: "notme-proxy", package: proxy },
      ],
    },
  },
});

test("resolve pins every image a bundle runs, each in its own lock row", async () => {
  const { asked, fetchImpl } = registry({
    "https://ghcr.io/v2/acme/notme/manifests/1.0.0": DIGEST_A,
    "https://ghcr.io/v2/acme/notme-proxy/manifests/1.0.0": DIGEST_B,
  });
  const row = await resolveDoc(
    TWO_IMAGES("ghcr.io/acme/notme:1.0.0", "ghcr.io/acme/notme-proxy:1.0.0", ["ghcr.io/acme/unused:1.0.0"]),
    { name: "notme", fetchImpl },
  );
  const doc = buildLockfile({ name: "c", version: "1" }, [row]);
  assert.deepEqual(doc.inputs.notme.oci, { identifier: "ghcr.io/acme/notme", version: "1.0.0", digest: DIGEST_A });
  assert.deepEqual(doc.inputs.notme.ociBundles, [
    { bundle: "notme-identity", identifier: "ghcr.io/acme/notme", version: "1.0.0", digest: DIGEST_A },
    { bundle: "notme-proxy", identifier: "ghcr.io/acme/notme-proxy", version: "1.0.0", digest: DIGEST_B },
  ]);
  // Each recorded image is asked for once; an image no bundle runs is not recorded, and not asked for.
  assert.deepEqual(asked, [
    "HEAD https://ghcr.io/v2/acme/notme/manifests/1.0.0",
    "HEAD https://ghcr.io/v2/acme/notme-proxy/manifests/1.0.0",
  ]);
});

test("resolve refuses a second image the registry does not resolve, or records why under a stated reason", async () => {
  const digests = { "https://ghcr.io/v2/acme/notme/manifests/1.0.0": DIGEST_A };
  const doc = TWO_IMAGES("ghcr.io/acme/notme:1.0.0", "ghcr.io/acme/notme-proxy:1.0.0");
  await assert.rejects(resolveDoc(doc, { name: "notme", fetchImpl: registry(digests).fetchImpl }),
    (err) => /could not resolve an OCI digest for ghcr\.io\/acme\/notme-proxy:1\.0\.0 — registry probe returned "absent"/.test(err.detail));
  const row = await resolveDoc(doc, {
    name: "notme", fetchImpl: registry(digests).fetchImpl, mutableTagReason: "the proxy image is not published yet",
  });
  const lock = buildLockfile({ name: "c", version: "1" }, [row]);
  assert.deepEqual(lock.inputs.notme.ociBundles[1],
    { bundle: "notme-proxy", identifier: "ghcr.io/acme/notme-proxy", version: "1.0.0", unresolved: "absent" });
});

test("resolve joins a bundle to its image by the identifier as the document writes it", async () => {
  // The topology block names the image as the artifacts list writes it. Naming
  // it another way is a disagreement between the two, refused before any
  // registry is asked.
  const doc = TWO_IMAGES("ghcr.io/acme/notme:1.0.0", "ghcr.io/acme/notme-proxy:1.0.0");
  doc._meta[CLOISTER_META].bundles[1].package = "ghcr.io/acme/notme-proxy";
  const { asked, fetchImpl } = registry();
  await assert.rejects(resolveDoc(doc, { name: "notme", fetchImpl }),
    (err) => err.detail.includes('declares bundle "notme-proxy" runs "ghcr.io/acme/notme-proxy", but no artifact with that identifier is declared'));
  assert.deepEqual(asked, []);
});

test("resolve refuses a bundles row it cannot read, naming the input, before any registry is asked", async () => {
  const doc = TWO_IMAGES("ghcr.io/acme/notme:1.0.0", "ghcr.io/acme/notme-proxy:1.0.0");
  doc._meta[CLOISTER_META].bundles[1].httpPort = "8080";
  const { asked, fetchImpl } = registry();
  await assert.rejects(resolveDoc(doc, { name: "notme", fetchImpl }), {
    message: 'input "notme": _meta.art.cloister/v1.bundles[1] (name="notme-proxy"): ' +
      'httpPort must be an integer from 0 to 65535 (0 for none) when present; got "8080"',
  });
  assert.deepEqual(asked, []);
});

test("resolve carries what each row states of its bundle into the bundle's lock row", async () => {
  const doc = TWO_IMAGES("ghcr.io/acme/notme:1.0.0", "ghcr.io/acme/notme-proxy:1.0.0");
  Object.assign(doc._meta[CLOISTER_META].bundles[0], { tier: "hypervisor", kind: "external", httpPort: 8080 });
  Object.assign(doc._meta[CLOISTER_META].bundles[1], { tier: "cluster", httpPort: 0, ipcSocket: "/run/proxy.sock" });
  const { fetchImpl } = registry({
    "https://ghcr.io/v2/acme/notme/manifests/1.0.0": DIGEST_A,
    "https://ghcr.io/v2/acme/notme-proxy/manifests/1.0.0": DIGEST_B,
  });
  const lock = buildLockfile({ name: "c", version: "1" }, [await resolveDoc(doc, { name: "notme", fetchImpl })]);
  assert.deepEqual(lock.inputs.notme.ociBundles, [
    {
      bundle: "notme-identity", identifier: "ghcr.io/acme/notme", version: "1.0.0", digest: DIGEST_A,
      declaredTier: "hypervisor", declaredKind: "external", declaredHttpPort: 8080,
    },
    // A port of 0 says none, and the row records none.
    {
      bundle: "notme-proxy", identifier: "ghcr.io/acme/notme-proxy", version: "1.0.0", digest: DIGEST_B,
      declaredTier: "cluster", declaredIpcSocket: "/run/proxy.sock",
    },
  ]);
});
