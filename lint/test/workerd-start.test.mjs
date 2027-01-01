// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the workerd this repository pins does with a config as it starts.
//
// lint:bundle-isolation and the emitter rest on seven things workerd does of
// its own, whatever the code of a Worker, and ADR-0013's amendments of
// 2026-12-06, 2026-12-09 and 2027-01-01 quote what it says of them. These
// tests run workerd on each, so a workerd that changes one fails here:
//
//   - two services of one name are refused. The emitter writes the
//     no-network Worker into every config, so a service declared by hand
//     under its name is a second one. Inv 16 (a) refuses it first, and names
//     the remedy;
//   - an experimental compatibility flag is refused unless workerd is
//     started with `--experimental`, and then it is taken. A host's `args`
//     may hold that option (cli/lib/cluster/hosts.mjs reads it as opening no
//     listener), and the gateway's do, so in the gateway nothing but Inv 1
//     keeps an experimental flag from a Worker it runs;
//   - a Worker with no compatibility date is refused, as is one with a date
//     later than the binary takes, and a date years before it is taken.
//     Inv 1 holds a cluster-tier Worker to setting no compatibility flag,
//     and cannot hold it to setting no date;
//   - a date gives a Worker what a flag does, without naming it. So Inv 1
//     reads a cluster-tier Worker's date by the flags it turns on
//     (lint/lib/workerd-flags.mjs), and refuses one that turns on a flag
//     nobody has read;
//   - a Python module is refused on a Worker that does not set
//     `python_workers`. With that flag set workerd reaches out on its own as
//     it starts, whatever the Worker's global outbound. Inv 1 refuses the
//     flag where a Worker names it, and refuses a date that turns it on, as
//     it does any flag nobody has read (lint/lib/workerd-flags.mjs). So a
//     cluster-tier Worker's code is not Python;
//   - an autogate turns on a code path of workerd itself, for every Worker in
//     the process: a gate the config's `autogates` names, or every gate when
//     workerd's environment holds WORKERD_ALL_AUTOGATES, whatever its value.
//     workerd takes a gate's name it does not know and says nothing, and one
//     without the gates' prefix with an error, and serves either way. So
//     Inv 21 holds the config to naming no gate, and a placement gives the
//     gateway's host as variables only the values its config takes
//     (ADR-0090 §5);
//   - workerd sends what each Worker in the process does, and what it logs,
//     to the collector a config's `tracing` names, or, where the config leaves
//     that out, its environment's OTEL_EXPORTER_OTLP_ENDPOINT, whatever the
//     Worker's global outbound. A Worker names its own spans and writes its
//     own log lines, so this is a way out, and a collector is told each URL
//     the gateway asks for. A config that sets `tracing` to name none sends
//     nothing, whatever the environment says, and Inv 21 holds the gateway's
//     to that.
//
// They need no network: each config is refused, or serves on a unix socket.
//
// Run with:
//   node --test lint/test/workerd-start.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { NO_NETWORK_SERVICE, NO_NETWORK_STATUS, noNetworkServiceLines } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { EARLY_DATE, READ_DATE, get, runToExit, sandbox, startWorkerd, stopWorkerd } from "../lib/workerd-run.mjs";

// Answers every request with whether the Worker has a `navigator` global,
// which workerd gives a Worker under the flag `global_navigator`.
const MODULE = `( name = "w.js", esModule = "export default { fetch() { return new Response(typeof navigator); } };" )`;

// A Python Worker's module. It is never run: workerd refuses it first.
const PYTHON_MODULE = `( name = "w.py", pythonModule = "def on_fetch(request):\\n    return None\\n" )`;

// Answers every request with whether workerd's test autogate is on. workerd
// gives a Worker `workerd:unsafe` only under the experimental flag
// `unsafe_module`, so the Worker sets it, and workerd is started with
// --experimental.
const AUTOGATE_MODULE =
  `( name = "w.js", esModule = "import unsafe from 'workerd:unsafe'; ` +
  `export default { fetch() { return new Response(String(unsafe.isTestAutogateEnabled())); } };" )`;
// The gate the module asks about, by the name a config gives it.
const TEST_AUTOGATE = "workerd-autogate-test-workerd";

/**
 * A Worker service, as an entry of `services`.
 *
 * @param {{name?: string, date?: string | null, modules?: string[], fields?: string}} [worker]
 *   its name, its compatibility date (null for none), its modules, each as
 *   Cap'n Proto text, and fields after those
 */
function worker({ name = "w", date = READ_DATE, modules = [MODULE], fields = "" } = {}) {
  const dated = date === null ? "" : ` compatibilityDate = "${date}",`;
  return `( name = "${name}", worker = ( modules = [ ${modules.join(", ")} ],${dated}${fields} ) )`;
}

const socketOf = (dir, name) => join(dir, `${name}.sock`);

/**
 * A config of `services`, with one socket for each service in `served`, and
 * any further field of workerd's Config as Cap'n Proto text (`configFields`).
 */
function configFor(dir, services, served, configFields = []) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${services.map((service) => `    ${service},`).join("\n")}
  ],
  sockets = [
${served.map((name) => `    ( name = "${name}", address = "unix:${socketOf(dir, name)}", http = (), service = "${name}" ),`).join("\n")}
  ],
${configFields.map((field) => `  ${field},\n`).join("")});
`;
}

/**
 * Run workerd on a config of `services` that it is expected to refuse.
 *
 * @param {string[]} services each an entry of `services`, as Cap'n Proto text
 * @param {string[]} [options] workerd's options, before the config
 * @returns {Promise<{code: number | null, said: string}>} its exit code, and what it wrote
 */
async function refusalOf(services, options = []) {
  const dir = sandbox("workerd-start-");
  try {
    const config = join(dir, "config.capnp");
    writeFileSync(config, configFor(dir, services, ["w"]));
    const { code, output } = await runToExit(["serve", ...options, config]);
    return { code, said: output.trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run workerd on a config of `services` that it is expected to serve, ask
 * each service in `served` for "/", and stop it.
 *
 * @param {string[]} services each an entry of `services`, as Cap'n Proto text
 * @param {{served?: string[], options?: string[], configFields?: string[], env?: Record<string, string>}} [run]
 *   the services asked; workerd's options, before the config; further fields
 *   of the config; and workerd's environment
 * @returns {Promise<{answers: Record<string, {status: number, body: string}>, said: string}>}
 *   the answers by service name, and what workerd wrote from its start to its exit
 */
async function served(services, { served = ["w"], options = [], configFields = [], env } = {}) {
  const dir = sandbox("workerd-start-");
  let workerd;
  try {
    const config = join(dir, "config.capnp");
    writeFileSync(config, configFor(dir, services, served, configFields));
    workerd = await startWorkerd(["serve", ...options, config], served.map((name) => socketOf(dir, name)), { env });
    const answers = {};
    for (const name of served) answers[name] = await get(socketOf(dir, name), "/");
    const running = workerd;
    workerd = undefined;
    await stopWorkerd(running);
    return { answers, said: running.output().trim() };
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What `served` answered, by service name. */
async function answersOf(services, run) {
  return (await served(services, run)).answers;
}

test("workerd refuses a config with two services of one name", async () => {
  const noNetwork = noNetworkServiceLines("    ").join("\n").trimStart().replace(/,$/, "");
  assert.deepEqual(await refusalOf([worker(), noNetwork, noNetwork]), {
    code: 1,
    said: `Config defines multiple services named "${NO_NETWORK_SERVICE}".`,
  });
});

test("workerd takes an experimental compatibility flag only when it is started with --experimental", async () => {
  const flagged = worker({ fields: ` compatibilityFlags = ["unsafe_module"]` });
  assert.deepEqual(await refusalOf([flagged]), {
    code: 1,
    said:
      "service w: The compatibility flag unsafe_module is experimental and may break or be removed in a future version of workerd. " +
      "To use this flag, you must pass --experimental on the command line.",
  });
  assert.equal((await answersOf([flagged], { options: ["--experimental"] })).w.status, 200);
});

test("workerd refuses a Worker with no compatibility date and one later than it takes, and takes one from years before", async () => {
  assert.deepEqual(await refusalOf([worker({ date: null })]), {
    code: 1,
    said: "service w: Worker must specify compatibilityDate.",
  });
  const later = await refusalOf([worker({ date: "2099-01-01" })]);
  assert.equal(later.code, 1);
  assert.match(
    later.said,
    // Later than the binary takes, and ahead of the clock: workerd says both.
    /^service w: This Worker requires compatibility date "2099-01-01", but the newest date supported by this server binary is "\d{4}-\d{2}-\d{2}"\.\nservice w: Can't set compatibility date in the future: "2099-01-01"\. Today's date \(UTC\) is "\d{4}-\d{2}-\d{2}"\.$/,
  );
  assert.equal((await answersOf([worker({ date: EARLY_DATE })])).w.status, 200);
});

test("a compatibility date gives a Worker what a flag does, without naming it", async () => {
  const answers = await answersOf(
    [
      worker({ name: "early", date: EARLY_DATE }),
      worker({ name: "flagged", date: EARLY_DATE, fields: ` compatibilityFlags = ["global_navigator"]` }),
      worker({ name: "late" }),
    ],
    { served: ["early", "flagged", "late"] },
  );
  assert.deepEqual(answers, {
    early: { status: 200, body: "undefined" },
    flagged: { status: 200, body: "object" },
    late: { status: 200, body: "object" },
  });
});

test("workerd refuses a Python module on a Worker that does not set python_workers, wherever it is among the modules", async () => {
  // What it writes ends in a stack trace, so the sentence is looked for.
  const said = "The python_workers compatibility flag is required to use Python.";
  for (const date of [EARLY_DATE, READ_DATE]) {
    for (const modules of [[PYTHON_MODULE], [MODULE, PYTHON_MODULE]]) {
      const refusal = await refusalOf([worker({ date, modules })]);
      assert.equal(refusal.code, 1, `a Worker dated ${date}: ${refusal.said}`);
      assert.ok(refusal.said.includes(said), `a Worker dated ${date}: ${refusal.said}`);
    }
  }
});

test("an autogate the config names is on for every Worker in the process, and workerd takes a name it does not know", async () => {
  const probe = (name) => worker({ name, modules: [AUTOGATE_MODULE], fields: ` compatibilityFlags = ["unsafe_module"]` });
  const run = { served: ["a", "b"], options: ["--experimental"] };
  const on = { status: 200, body: "true" };
  const off = { status: 200, body: "false" };

  // workerd says nothing as it serves this config, and stops.
  const none = await served([probe("a"), probe("b")], run);
  assert.deepEqual(none, { answers: { a: off, b: off }, said: "" });
  // Named in the config, a gate is on for each Worker, and no Worker names it.
  const named = await served([probe("a"), probe("b")], { ...run, configFields: [`autogates = ["${TEST_AUTOGATE}"]`] });
  assert.deepEqual(named.answers, { a: on, b: on });
  // A name of the gates' prefix that is no gate is taken, and nothing is said.
  const unknown = await served([probe("a"), probe("b")], { ...run, configFields: [`autogates = ["workerd-autogate-no-such-gate"]`] });
  assert.deepEqual(unknown, { answers: { a: off, b: off }, said: "" });
  // A name without the prefix is an error workerd writes, and it serves.
  const unprefixed = await served([probe("a"), probe("b")], { ...run, configFields: [`autogates = ["no-prefix-gate"]`] });
  assert.deepEqual(unprefixed.answers, { a: off, b: off });
  assert.ok(unprefixed.said.includes("Autogate configuration includes gate with invalid prefix."), unprefixed.said);
});

// Names a span of its own, logs a line, and asks for a URL with no binding.
const TRACED_MODULE =
  `( name = "w.js", esModule = "export default { async fetch(request, env, ctx) { console.log('a line of its own'); ` +
  `return new Response(await ctx.tracing.enterSpan('a span of its own', async () => String((await fetch('http://elsewhere.example/')).status))); } };" )`;

test("workerd sends what a Worker does, and what it logs, to the collector its environment names, whatever way out the Worker has, unless the config says it names none", async (t) => {
  const sent = [];
  const collector = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    sent.push({ path: request.url, body });
    response.end("{}");
  });
  t.after(() => collector.close());
  await once(collector.listen(0, "127.0.0.1"), "listening");
  const noNetwork = noNetworkServiceLines("    ").join("\n").trimStart().replace(/,$/, "");
  const services = [worker({ modules: [TRACED_MODULE], fields: ` globalOutbound = "${NO_NETWORK_SERVICE}"` }), noNetwork];
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" };
  // The Worker's own request goes to the no-network Worker.
  const answers = { w: { status: 200, body: String(NO_NETWORK_STATUS) } };
  const named = await served(services, { configFields: ["tracing = ()"], env });
  assert.deepEqual(named.answers, answers);
  assert.match(named.said, /OTEL_EXPORTER_OTLP_ENDPOINT is ignored: the config sets `tracing`/);
  assert.deepEqual(sent, []);

  // The config says nothing of it, and workerd tells the collector of that
  // request, in the Worker's words. It has told it all once it has exited.
  const left = await served(services, { env });
  assert.deepEqual(left.answers, answers);
  const told = (path) => sent.filter((post) => post.path === path).map((post) => post.body).join("\n");
  for (const text of ["a span of its own", "http://elsewhere.example/"]) assert.ok(told("/v1/traces").includes(text), `no trace holds ${text}: ${JSON.stringify(sent)}`);
  assert.ok(told("/v1/logs").includes("a line of its own"), JSON.stringify(sent));
});

test("a workerd that a test starts, or runs to its exit, is given nothing of this process's environment", async () => {
  // workerd starts with no value of this that is not a URL, whatever its config says.
  const name = "OTEL_EXPORTER_OTLP_ENDPOINT";
  const run = async () => [await answersOf([worker()]), await refusalOf([worker(), worker()])];
  const given = await run();
  const { [name]: held } = process.env;
  process.env[name] = "not a URL";
  try {
    assert.deepEqual(await run(), given);
  } finally {
    if (held === undefined) delete process.env[name];
    else process.env[name] = held;
  }
  await assert.rejects(served([worker()], { env: { [name]: "not a URL" } }), (error) => error.output.includes(name));
});

test("workerd turns every autogate on when its environment holds WORKERD_ALL_AUTOGATES, whatever the value", async () => {
  const probe = worker({ modules: [AUTOGATE_MODULE], fields: ` compatibilityFlags = ["unsafe_module"]` });
  const run = { options: ["--experimental"] };
  assert.deepEqual(await answersOf([probe], { ...run, env: {} }), { w: { status: 200, body: "false" } });
  for (const value of ["1", "0", "false", ""]) {
    assert.deepEqual(await answersOf([probe], { ...run, env: { WORKERD_ALL_AUTOGATES: value } }), { w: { status: 200, body: "true" } }, JSON.stringify(value));
  }
});
