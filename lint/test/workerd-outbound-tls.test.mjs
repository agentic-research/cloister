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
//     request for an https:// URL fails with nothing sent, while its request
//     for an http:// URL is answered;
//   - with the options the config declares, the request is answered when an
//     authority the place holds signed the server's certificate, and refused,
//     after it is dialled and before any request is sent, when none did;
//   - the authorities are the place's own files. workerd reads them as it
//     starts, where systems keep them, or else from the file SSL_CERT_FILE
//     names and the directory SSL_CERT_DIR does (CERTIFICATE_VARIABLES,
//     cli/lib/cluster/trusted-certificates.mjs), and does not start where
//     there are none. A test cannot write where a system keeps its own, so
//     the authority is named here by a variable, and the same server is
//     refused by a workerd that is given neither.
//
// The schema says where the authorities come from in four words, "that
// browsers normally trust", so some tests watch: workerd runs under strace,
// which writes down each system call that takes a file's name, and they read
// which files it asked for. With neither variable it asks where systems keep
// them. With either, it asks for what that names and nowhere else.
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
import { createServer as createTcpServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { GATEWAY_CONFIG_FILE } from "../../cli/lib/cluster/gateway-config.mjs";
import { CERTIFICATE_VARIABLES } from "../../cli/lib/cluster/trusted-certificates.mjs";
import { wholeAnswer } from "../lib/whole-answer.mjs";
import { IMPLICIT_SERVICE, IMPLICIT_SERVICE_TEXT, IMPLICIT_TLS, evalGatewayConfig, evalWorkerdValue } from "../lib/workerd-config.mjs";
import { FILE_CALLS, TARGET_BODY, READ_DATE, getJson, sandbox, startWorkerd, stopWorkerd, target, watchGate } from "../lib/workerd-run.mjs";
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
    own: async (path) => (await wholeAnswer(httpsGet({ host: "127.0.0.1", port, path, servername: "localhost", ca: authority.certificate, agent: false }))).text,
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
    const worker = (outbound) => `worker = ( compatibilityDate = "${READ_DATE}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ], globalOutbound = "${outbound}" )`;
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

const { file: FILE_VARIABLE, directory: DIRECTORY_VARIABLE } = CERTIFICATE_VARIABLES;

/** The names workerd asked for beneath the directories systems keep certificates in. */
const ofTheSystem = (trace) => [...asked(trace, "/etc/ssl"), ...asked(trace, "/etc/pki")];

test(`gateway/config.capnp declares "${IMPLICIT_SERVICE}" as workerd's schema writes its own, with the tlsOptions these tests run`, () => {
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  const declared = (config.services ?? []).filter((s) => s.name === IMPLICIT_SERVICE);
  assert.equal(declared.length, 1, `${GATEWAY_CONFIG_FILE} declares one service called "${IMPLICIT_SERVICE}"`);
  const own = evalWorkerdValue(ROOT, "Service", IMPLICIT_SERVICE_TEXT);
  assert.deepEqual(declared[0], own);
  assert.deepEqual(declared[0].network.tlsOptions, evalWorkerdValue(ROOT, "TlsOptions", IMPLICIT_TLS));
});

test("a network service that sets no tlsOptions has no TLS: an https:// URL fails with nothing sent, and an http:// URL is answered", { timeout: 60_000 }, async () => {
  const held = authorityFile(testAuthority("held authority"));
  const plain = await target();
  // The first byte of what reaches it on each connection, which it then ends.
  const heard = [];
  const listener = createTcpServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => {
      heard.push(data[0]);
      socket.destroy();
    });
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  const url = `https://localhost:${listener.address().port}/`;
  try {
    // The place holds an authority, so what it trusts is not what fails.
    await withWorkerd({ [FILE_VARIABLE]: held.file }, async (ask, output) => {
      assert.deepEqual(await ask("plain", url), { threw: true }, `workerd wrote:\n${output()}`);
      assert.deepEqual(await ask("plain", `http://127.0.0.1:${plain.port}/from-plain`), { status: 200, body: TARGET_BODY }, "the same service reaches an http:// URL");
      // The control: with TLS, the first byte the listener hears begins a
      // handshake, and it has heard nothing before it.
      assert.deepEqual(await ask("tls", url), { threw: true });
      assert.deepEqual(heard, [22]);
    });
  } finally {
    plain.close();
    await new Promise((done) => listener.close(done));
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

test("given neither variable, workerd reads the certificates it trusts from where systems keep them", { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const trace = await withWorkerd({}, async () => {}, { watch: true });
  assert.ok(ofTheSystem(trace).length > 0, `of /etc it asked for ${JSON.stringify(asked(trace, "/etc"))}`);
});

test(`given the file ${FILE_VARIABLE} names, workerd trusts the authorities in it, and reads none of the system's`, { skip, timeout: 60_000 }, async () => {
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
    assert.deepEqual(asked(trace, held.file), [held.file]);
    assert.deepEqual(ofTheSystem(trace), []);
  } finally {
    await trusted.close();
    await untrusted.close();
    held.remove();
  }
});

test(`given the directory ${DIRECTORY_VARIABLE} names, workerd trusts the authorities in each of its files, whatever they are called, and reads none of the system's`, { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const authorities = [testAuthority("one authority"), testAuthority("another authority")];
  const late = testAuthority("an authority added later");
  const servers = await Promise.all([...authorities, late].map(tlsServer));
  const directory = sandbox("workerd-tls-dir-");
  try {
    authorities.forEach((authority, i) => writeFileSync(join(directory, `authority ${i}.txt`), authority.certificate));
    const env = { [DIRECTORY_VARIABLE]: directory };
    const answersOf = async (ask) => {
      const answers = [];
      for (const server of servers) answers.push((await ask("tls", server.url("/"))).status ?? "refused");
      return answers;
    };
    const trace = await withWorkerd(env, async (ask) => {
      // They are read as workerd starts: one put there later is trusted by the
      // next workerd to start.
      writeFileSync(join(directory, "late.pem"), late.certificate);
      assert.deepEqual(await answersOf(ask), [200, 200, "refused"]);
    }, { watch: true });
    assert.deepEqual(ofTheSystem(trace), []);
    await withWorkerd(env, async (ask) => { assert.deepEqual(await answersOf(ask), [200, 200, 200]); });
    // Given both, it trusts what either holds.
    const other = sandbox("workerd-tls-dir-");
    try {
      writeFileSync(join(other, "one.pem"), authorities[1].certificate);
      const both = { [FILE_VARIABLE]: join(directory, "authority 0.txt"), [DIRECTORY_VARIABLE]: other };
      await withWorkerd(both, async (ask) => { assert.deepEqual(await answersOf(ask), [200, 200, "refused"]); });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    await Promise.all(servers.map((server) => server.close()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("workerd does not start where it finds no certificate to trust, and says so", { timeout: 60_000 }, async () => {
  const directory = sandbox("workerd-tls-dir-");
  try {
    const empty = join(directory, "empty.pem");
    writeFileSync(empty, "");
    for (const env of [{ [FILE_VARIABLE]: join(directory, "absent.pem") }, { [FILE_VARIABLE]: empty }, { [DIRECTORY_VARIABLE]: directory }]) {
      await assert.rejects(withWorkerd(env, async () => assert.fail("it served")), (error) => {
        assert.equal(error.exited?.code, 1, JSON.stringify(env));
        assert.match(error.output, /^service with-tls: TLS configuration: .*No CA certificates were loaded from the system$/m, JSON.stringify(env));
        return true;
      });
    }
  } finally {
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
  // Only the file is named, so it holds all that the image's workerd trusts.
  assert.equal(apko.environment[DIRECTORY_VARIABLE], undefined, `apko.yaml's environment sets no ${DIRECTORY_VARIABLE}`);

  assert.ok(apko.contents.packages.includes(BUNDLE_PACKAGE), `apko.yaml lists ${BUNDLE_PACKAGE}`);
  assert.ok(melange.package.dependencies.runtime.includes(BUNDLE_PACKAGE), `the cloister package needs ${BUNDLE_PACKAGE} where it runs`);

  // `melange test` runs these lines where the package and what it needs are
  // installed, so this one says whether the package put a file there.
  const lines = melange.test.pipeline.flatMap((step) => String(step.runs ?? "").split("\n")).map((line) => line.trim());
  assert.ok(lines.includes(`test -s ${named}`), `melange.yaml's test has the line \`test -s ${named}\`. It has:\n${lines.filter((line) => line !== "").join("\n")}`);
});
