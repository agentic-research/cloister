// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the gateway's way out does with an https:// URL, on the workerd this
// repository pins.
//
// The gateway's Worker asks for a URL with no binding when it sends a
// credential to the upstream it was stored for (ADR-0082), and that URL is
// https://. What it asks for goes to the service "internet", which
// gateway/config.capnp declares as workerd's schema writes the one it defines
// itself: public addresses, and `tlsOptions = (trustBrowserCas = true)`
// (lint:bundle-isolation Inv 22). Until 2026-12-20 the config declared the
// addresses and no `tlsOptions`. These tests run workerd to show what each
// does, which is why Inv 22 holds the config to the first:
//
//   - a network service that sets no `tlsOptions` has no TLS. A Worker's
//     request for an https:// URL fails and nothing is dialled, while its
//     request for an http:// URL is answered;
//   - with the options the config declares, the request is answered when an
//     authority the place holds signed the server's certificate, and refused,
//     after it is dialled and before any request is sent, when none did;
//   - the authorities are the place's own files. workerd reads them where
//     its TLS library looks: one file, and one directory it asks for a file
//     named by a hash of the subject it is looking for. The two are built
//     into it, and each is replaced by the one its variable names,
//     SSL_CERT_FILE and SSL_CERT_DIR (TRUSTED_CERTIFICATES,
//     cli/lib/cluster/trusted-certificates.mjs). A test cannot write the built-in ones, so
//     the authority is named here by a variable, and the same server is
//     refused by a workerd that is given neither.
//
// The schema says where the authorities come from in four words, "that
// browsers normally trust", so the last three tests watch: workerd runs
// under strace, which writes down each system call that takes a file's name,
// and they read which files it asked for. With neither variable it asks for
// the built-in file and looks in the built-in directory. With one, it asks
// for what the variable names and not for what that replaces, and the other
// of the two is still the built-in one.
//
// They need no network beyond loopback. The services under test allow local
// addresses where the gateway's allows public ones, and take their
// `tlsOptions` from the text Inv 22 compares the config with (IMPLICIT_TLS,
// lint/lib/workerd-config.mjs). The servers' certificates are made for the
// run (lint/lib/x509.mjs).
//
// The image names its file by the variable: apko.yaml sets SSL_CERT_FILE in
// the image's environment and lists the package that holds a bundle of
// certificates, and the package's own test asks for that file
// (melange.yaml). One test here holds the three to each other. That the
// package puts a file there is what `melange test` checks, in an image
// someone builds: nothing in this repository's CI builds the image or runs
// it (ADR-0013, amended 2026-12-20).
//
// strace is Linux's, and a container may forbid it. Where workerd's system
// calls cannot be watched, the tests that watch are skipped with the reason.
// CI sets CLOISTER_STRACE_REQUIRED=1, and there they fail instead.
//
// Run with:
//   node --test lint/test/workerd-outbound-tls.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get as httpsGet } from "node:https";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { GATEWAY_CONFIG_FILE } from "../../cli/lib/cluster/gateway-config.mjs";
import { TRUSTED_CERTIFICATES } from "../../cli/lib/cluster/trusted-certificates.mjs";
import { IMPLICIT_SERVICE, IMPLICIT_SERVICE_TEXT, IMPLICIT_TLS, evalGatewayConfig, evalWorkerdValue } from "../lib/workerd-config.mjs";
import { FILE_CALLS, TARGET_BODY, compatibilityDate, getJson, sandbox, startWorkerd, stopWorkerd, target, watchGate } from "../lib/workerd-run.mjs";
import { testAuthority } from "../lib/x509.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Skipped only where the watch is not required. Where it is, each watched
// test runs and fails on its first line.
const { skip, assertWatched } = watchGate();

// GET /?url=<u> answers with what became of this Worker's request for <u>,
// made with no binding: the status and body it was answered with, or that it
// threw. workerd tells a Worker no more of a failed request than that.
const PROBE = `export default {
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/ready") return new Response("ready");
    try {
      const response = await fetch(searchParams.get("url"));
      return Response.json({ status: response.status, body: await response.text() });
    } catch (e) {
      return Response.json({ threw: true });
    }
  },
};
`;

const ANSWER = "answered over TLS";

/**
 * An HTTPS listener on a loopback port whose certificate `authority` signed,
 * for the name `localhost`. It says what reached it: `connections()` counts
 * those accepted, and `requests()` is each request's path, in order.
 *
 * `own(path)` asks it for `path` from this process, as a client that holds
 * the authority, and resolves with the body. A connection is accepted in the
 * order it was made, so once that answer is back, whatever dialled before it
 * has been counted.
 */
async function tlsServer(authority) {
  const issued = authority.issue(["localhost"]);
  let connections = 0;
  const requests = [];
  const server = createServer({ key: issued.key, cert: issued.certificate }, (req, res) => {
    requests.push(req.url);
    res.end(ANSWER);
  });
  server.on("connection", () => (connections += 1));
  // A client that refuses the certificate ends the handshake: that is what
  // one test expects, and no error of the server's.
  server.on("tlsClientError", () => {});
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  return {
    url: (path) => `https://localhost:${port}${path}`,
    connections: () => connections,
    requests: () => [...requests],
    own: (path) =>
      new Promise((done, fail) => {
        httpsGet({ host: "127.0.0.1", port, path, servername: "localhost", ca: authority.certificate, agent: false }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => done(body));
        }).on("error", fail);
      }),
    close: () => new Promise((done) => server.close(done)),
  };
}

/**
 * workerd on two Workers that each ask for a URL with no binding: "plain",
 * whose global outbound is a network service with no `tlsOptions`, as the
 * gateway's was, and "tls", whose global outbound has the options the
 * gateway's config declares. `env` is workerd's whole environment.
 *
 * With `watch`, workerd runs under strace from its first instruction, and
 * what strace wrote of the system calls that take a file's name is returned
 * once workerd has exited.
 *
 * @param {Record<string, string>} env
 * @param {(ask: (worker: "plain" | "tls", url: string) => Promise<{status?: number, body?: string, threw?: true}>, output: () => string) => Promise<void>} body
 * @param {{watch?: boolean}} [options]
 * @returns {Promise<string | undefined>} what strace wrote, with `watch`
 */
async function withWorkerd(env, body, { watch = false } = {}) {
  const dir = sandbox("workerd-tls-");
  const trace = watch ? join(dir, "trace") : undefined;
  let workerd;
  try {
    writeFileSync(join(dir, "probe.js"), PROBE);
    const worker = (outbound) => `worker = ( compatibilityDate = "${compatibilityDate}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ], globalOutbound = "${outbound}" )`;
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "plain", ${worker("without-tls")} ),
    ( name = "tls", ${worker("with-tls")} ),
    ( name = "without-tls", network = ( allow = ["local"] ) ),
    ( name = "with-tls", network = ( allow = ["local"], tlsOptions = ${IMPLICIT_TLS} ) ),
  ],
  sockets = [
    ( name = "plain", address = "unix:${join(dir, "plain.sock")}", http = (), service = "plain" ),
    ( name = "tls", address = "unix:${join(dir, "tls.sock")}", http = (), service = "tls" ),
  ],
);
`,
    );
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], [join(dir, "plain.sock"), join(dir, "tls.sock")], { path: "/ready", env, trace, calls: FILE_CALLS });
    await body((name, url) => getJson(join(dir, `${name}.sock`), `/?url=${encodeURIComponent(url)}`), workerd.output);
    if (!trace) return undefined;
    // strace's file is whole once workerd has exited.
    await stopWorkerd(workerd);
    workerd = undefined;
    return readFileSync(trace, "utf8");
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A file holding `authority`'s certificate, for SSL_CERT_FILE, in a directory of its own. */
function authorityFile(authority) {
  const dir = sandbox("workerd-tls-ca-");
  const file = join(dir, "authority.pem");
  writeFileSync(file, authority.certificate);
  return { file, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Each file name beginning with `prefix` that workerd gave a system call, by
 * what strace wrote, once each. strace writes a file's name whole and in
 * double quotes, whether the call found the file or not.
 *
 * @param {string} trace what strace wrote
 * @param {string} prefix
 * @returns {string[]}
 */
function asked(trace, prefix) {
  const names = new Set();
  for (const line of trace.split("\n")) {
    const from = line.indexOf(`"${prefix}`);
    if (from === -1) continue;
    names.add(line.slice(from + 1, line.indexOf('"', from + 1)));
  }
  return [...names];
}

const { file: BUILT_IN_FILE, directory: BUILT_IN_DIRECTORY, fileVariable: FILE_VARIABLE, directoryVariable: DIRECTORY_VARIABLE } = TRUSTED_CERTIFICATES;

test(`gateway/config.capnp declares "${IMPLICIT_SERVICE}" as workerd's schema writes its own, with the tlsOptions these tests run`, () => {
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  const declared = (config.services ?? []).filter((s) => s.name === IMPLICIT_SERVICE);
  assert.equal(declared.length, 1, `${GATEWAY_CONFIG_FILE} declares one service called "${IMPLICIT_SERVICE}"`);
  const own = evalWorkerdValue(ROOT, "Service", IMPLICIT_SERVICE_TEXT);
  assert.deepEqual(declared[0], own);
  assert.deepEqual(declared[0].network.tlsOptions, evalWorkerdValue(ROOT, "TlsOptions", IMPLICIT_TLS));
});

test("a network service that sets no tlsOptions has no TLS: an https:// URL fails with nothing dialled, and an http:// URL is answered", { timeout: 60_000 }, async () => {
  const authority = testAuthority("held authority");
  const held = authorityFile(authority);
  const server = await tlsServer(authority);
  const plain = await target();
  try {
    // The place holds the server's authority, so trust is not what fails.
    await withWorkerd({ [FILE_VARIABLE]: held.file }, async (ask, output) => {
      assert.deepEqual(await ask("plain", server.url("/from-plain")), { threw: true }, `workerd wrote:\n${output()}`);
      assert.equal(await server.own("/own"), ANSWER);
      assert.equal(server.connections(), 1, "the one connection the server accepted is this test's own, made after the Worker's request failed");
      assert.deepEqual(server.requests(), ["/own"]);
      assert.deepEqual(await ask("plain", `http://127.0.0.1:${plain.port}/from-plain`), { status: 200, body: TARGET_BODY }, "the same service reaches an http:// URL");
    });
  } finally {
    plain.close();
    await server.close();
    held.remove();
  }
});

test("with the tlsOptions the gateway declares, an https:// URL is answered when an authority the place holds signed the certificate, and refused when none did", { timeout: 60_000 }, async () => {
  const heldAuthority = testAuthority("held authority");
  const otherAuthority = testAuthority("another authority");
  const held = authorityFile(heldAuthority);
  const trusted = await tlsServer(heldAuthority);
  const untrusted = await tlsServer(otherAuthority);
  try {
    await withWorkerd({ [FILE_VARIABLE]: held.file }, async (ask, output) => {
      assert.deepEqual(await ask("tls", trusted.url("/from-tls")), { status: 200, body: ANSWER }, `workerd wrote:\n${output()}`);
      assert.deepEqual(trusted.requests(), ["/from-tls"]);

      assert.deepEqual(await ask("tls", untrusted.url("/from-tls")), { threw: true });
      assert.equal(await untrusted.own("/own"), ANSWER, "the server answers a client that holds its authority");
      assert.equal(untrusted.connections(), 2, "workerd dialled the server, and this test did after it");
      assert.deepEqual(untrusted.requests(), ["/own"], "no request of the Worker's was sent to a server whose certificate was not verified");
    });
  } finally {
    await trusted.close();
    await untrusted.close();
    held.remove();
  }
});

test(`the authorities are the place's own files: a workerd not given ${FILE_VARIABLE} refuses the server the one given it was answered by`, { timeout: 60_000 }, async () => {
  const authority = testAuthority("held authority");
  const held = authorityFile(authority);
  const server = await tlsServer(authority);
  try {
    await withWorkerd({ [FILE_VARIABLE]: held.file }, async (ask, output) => {
      assert.deepEqual(await ask("tls", server.url("/given")), { status: 200, body: ANSWER }, `workerd wrote:\n${output()}`);
    });
    // The host's own store does not hold an authority made a moment ago.
    await withWorkerd({}, async (ask) => {
      assert.deepEqual(await ask("tls", server.url("/not-given")), { threw: true });
    });
    assert.equal(await server.own("/own"), ANSWER);
    assert.deepEqual(server.requests(), ["/given", "/own"]);
  } finally {
    await server.close();
    held.remove();
  }
});

// ── Where workerd reads the authorities, watched ────────────────────────────

test("given neither variable, workerd reads the certificates it trusts from the file and the directory built into it", { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const server = await tlsServer(testAuthority("an authority no place holds"));
  try {
    const trace = await withWorkerd(
      {},
      async (ask) => {
        assert.deepEqual(await ask("tls", server.url("/built-in")), { threw: true });
      },
      { watch: true },
    );
    assert.ok(asked(trace, BUILT_IN_FILE).includes(BUILT_IN_FILE), `workerd asked for ${BUILT_IN_FILE}. Of /etc/ssl it asked for ${JSON.stringify(asked(trace, "/etc/ssl"))}`);
    // The server's authority is in neither, so workerd looks for it in the
    // directory, by the name a hash of its subject gives.
    const looked = asked(trace, `${BUILT_IN_DIRECTORY}/`);
    assert.ok(looked.length > 0, `workerd looked for the server's authority in ${BUILT_IN_DIRECTORY}. Of /etc/ssl it asked for ${JSON.stringify(asked(trace, "/etc/ssl"))}`);
  } finally {
    await server.close();
  }
});

test(`the file ${FILE_VARIABLE} names is read in the built-in file's place, and the directory is still the built-in one`, { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const heldAuthority = testAuthority("held authority");
  const held = authorityFile(heldAuthority);
  const trusted = await tlsServer(heldAuthority);
  const untrusted = await tlsServer(testAuthority("another authority"));
  try {
    const trace = await withWorkerd(
      { [FILE_VARIABLE]: held.file },
      async (ask, output) => {
        assert.deepEqual(await ask("tls", trusted.url("/named-file")), { status: 200, body: ANSWER }, `workerd wrote:\n${output()}`);
        assert.deepEqual(await ask("tls", untrusted.url("/named-file")), { threw: true });
      },
      { watch: true },
    );
    assert.ok(asked(trace, held.file).includes(held.file), `workerd asked for the file ${FILE_VARIABLE} names`);
    assert.ok(!asked(trace, BUILT_IN_FILE).includes(BUILT_IN_FILE), `workerd did not ask for ${BUILT_IN_FILE}, whose place the variable's file takes`);
    assert.ok(asked(trace, `${BUILT_IN_DIRECTORY}/`).length > 0, `an authority the file does not hold is still looked for in ${BUILT_IN_DIRECTORY}`);
  } finally {
    await trusted.close();
    await untrusted.close();
    held.remove();
  }
});

test(`the directory ${DIRECTORY_VARIABLE} names is searched in the built-in directory's place, and the file is still the built-in one`, { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const authority = testAuthority("held authority");
  const server = await tlsServer(authority);
  const directory = sandbox("workerd-tls-dir-");
  const env = { [DIRECTORY_VARIABLE]: directory };
  try {
    // Empty, the directory holds no authority: the server is refused, and
    // the watch says which names workerd asked it for.
    const trace = await withWorkerd(
      env,
      async (ask) => {
        assert.deepEqual(await ask("tls", server.url("/empty-directory")), { threw: true });
      },
      { watch: true },
    );
    const names = asked(trace, `${directory}/`);
    assert.ok(names.length > 0, `workerd looked for the server's authority in the directory ${DIRECTORY_VARIABLE} names`);
    assert.deepEqual(asked(trace, `${BUILT_IN_DIRECTORY}/`), [], `workerd looked for nothing in ${BUILT_IN_DIRECTORY}, whose place the variable's directory takes`);
    assert.ok(asked(trace, BUILT_IN_FILE).includes(BUILT_IN_FILE), `the file is still ${BUILT_IN_FILE}`);

    // The names are workerd's: a hash of a subject it looked for, which this
    // test does not compute. With the authority's certificate at each, the
    // same server is answered.
    for (const name of names) {
      assert.equal(dirname(name), directory, `${name} lies in the directory itself`);
      writeFileSync(name, authority.certificate);
    }
    await withWorkerd(env, async (ask, output) => {
      assert.deepEqual(await ask("tls", server.url("/filled-directory")), { status: 200, body: ANSWER }, `workerd wrote:\n${output()}`);
    });
  } finally {
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ── The image ───────────────────────────────────────────────────────────────

// The package that holds the certificates a browser trusts, as one file.
const BUNDLE_PACKAGE = "ca-certificates-bundle";

test(`the image names the file its certificates are in by ${FILE_VARIABLE}, lists the package that holds them, and the package's own test asks for that file`, () => {
  const apko = parse(readFileSync(join(ROOT, "apko.yaml"), "utf8"));
  const melange = parse(readFileSync(join(ROOT, "melange.yaml"), "utf8"));

  const named = apko.environment?.[FILE_VARIABLE];
  assert.equal(typeof named, "string", `apko.yaml's environment sets ${FILE_VARIABLE}`);
  assert.ok(isAbsolute(named), `${FILE_VARIABLE} names a file by its whole path: ${named}`);
  // Only the file is named: workerd's directory in the image is the built-in one.
  assert.equal(apko.environment[DIRECTORY_VARIABLE], undefined, `apko.yaml's environment sets no ${DIRECTORY_VARIABLE}`);

  assert.ok(apko.contents.packages.includes(BUNDLE_PACKAGE), `apko.yaml lists ${BUNDLE_PACKAGE}`);
  assert.ok(melange.package.dependencies.runtime.includes(BUNDLE_PACKAGE), `the cloister package needs ${BUNDLE_PACKAGE} where it runs`);

  // `melange test` runs these lines where the package and what it needs are
  // installed, so this one says whether the package put a file there.
  const lines = melange.test.pipeline.flatMap((step) => String(step.runs ?? "").split("\n")).map((line) => line.trim());
  assert.ok(lines.includes(`test -s ${named}`), `melange.yaml's test has the line \`test -s ${named}\`. It has:\n${lines.filter((line) => line !== "").join("\n")}`);
});
