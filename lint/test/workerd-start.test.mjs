// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the workerd this repository pins does with a config as it starts.
//
// lint:bundle-isolation and the emitter rest on five things workerd does
// before a Worker handles a request, and ADR-0013's two 2026-12-06 amendments
// quote what it says of each. These tests run workerd on them, so a workerd
// that changes one fails here:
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
//     cluster-tier Worker's code is not Python.
//
// They need no network: each config is refused, or serves on a unix socket.
//
// Run with:
//   node --test lint/test/workerd-start.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { EARLY_DATE, compatibilityDate, get, runToExit, sandbox, startWorkerd, stopWorkerd } from "../lib/workerd-run.mjs";

// Answers every request with whether the Worker has a `navigator` global,
// which workerd gives a Worker under the flag `global_navigator`.
const MODULE = `( name = "w.js", esModule = "export default { fetch() { return new Response(typeof navigator); } };" )`;

// A Python Worker's module. It is never run: workerd refuses it first.
const PYTHON_MODULE = `( name = "w.py", pythonModule = "def on_fetch(request):\\n    return None\\n" )`;

/**
 * A Worker service, as an entry of `services`.
 *
 * @param {{name?: string, date?: string | null, modules?: string[], fields?: string}} [worker]
 *   its name, its compatibility date (null for none), its modules, each as
 *   Cap'n Proto text, and fields after those
 */
function worker({ name = "w", date = compatibilityDate, modules = [MODULE], fields = "" } = {}) {
  const dated = date === null ? "" : ` compatibilityDate = "${date}",`;
  return `( name = "${name}", worker = ( modules = [ ${modules.join(", ")} ],${dated}${fields} ) )`;
}

const socketOf = (dir, name) => join(dir, `${name}.sock`);

/** A config of `services`, with one socket for each service in `served`. */
function configFor(dir, services, served) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${services.map((service) => `    ${service},`).join("\n")}
  ],
  sockets = [
${served.map((name) => `    ( name = "${name}", address = "unix:${socketOf(dir, name)}", http = (), service = "${name}" ),`).join("\n")}
  ],
);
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
 * Run workerd on a config of `services` that it is expected to serve, and ask
 * each service in `served` for "/".
 *
 * @param {string[]} services each an entry of `services`, as Cap'n Proto text
 * @param {{served?: string[], options?: string[]}} [run] the services asked,
 *   and workerd's options, before the config
 * @returns {Promise<Record<string, {status: number, body: string}>>} by service name
 */
async function answersOf(services, { served = ["w"], options = [] } = {}) {
  const dir = sandbox("workerd-start-");
  let workerd;
  try {
    const config = join(dir, "config.capnp");
    writeFileSync(config, configFor(dir, services, served));
    workerd = await startWorkerd(["serve", ...options, config], served.map((name) => socketOf(dir, name)));
    const answers = {};
    for (const name of served) answers[name] = await get(socketOf(dir, name), "/");
    return answers;
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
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
    /^service w: This Worker requires compatibility date "2099-01-01", but the newest date supported by this server binary is "\d{4}-\d{2}-\d{2}"\.$/,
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
  for (const date of [EARLY_DATE, compatibilityDate]) {
    for (const modules of [[PYTHON_MODULE], [MODULE, PYTHON_MODULE]]) {
      const refusal = await refusalOf([worker({ date, modules })]);
      assert.equal(refusal.code, 1, `a Worker dated ${date}: ${refusal.said}`);
      assert.ok(refusal.said.includes(said), `a Worker dated ${date}: ${refusal.said}`);
    }
  }
});
