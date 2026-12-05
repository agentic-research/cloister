// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The no-network Worker's service entry (cli/lib/cluster/workerd-no-network.mjs)
// is text written into a workerd config. These tests read it back through
// capnp, against the pinned workerd schema, to hold that the text says what
// the module says. lint/test/workerd-global-outbound.test.mjs runs workerd on
// it.
//
// Run with:
//   node --test cli/test/cluster/workerd-no-network.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NO_NETWORK_MODULE,
  NO_NETWORK_SERVICE,
  noNetworkServiceLines,
  noNetworkServiceValue,
} from "../../lib/cluster/workerd-no-network.mjs";
import { evalWorkerdConfig, evalWorkerdValue } from "../../../lint/lib/workerd-config.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

test("the entry is a Worker of one module, which reads back as the module's text", () => {
  const service = evalWorkerdValue(ROOT, "Service", noNetworkServiceValue());
  assert.equal(service.name, NO_NETWORK_SERVICE);
  assert.deepEqual(Object.keys(service).sort(), ["name", "worker"]);
  assert.equal(service.worker.modules.length, 1);
  assert.equal(service.worker.modules[0].esModule, NO_NETWORK_MODULE);
});

// What keeps this Worker from reaching anything is its config, not its code:
// it has no binding, and what it requests without one goes to itself.
test("the Worker's own global outbound is itself, and it has no binding", () => {
  const { worker } = evalWorkerdValue(ROOT, "Service", noNetworkServiceValue());
  assert.equal(worker.globalOutbound.name, NO_NETWORK_SERVICE);
  assert.equal(worker.bindings, undefined);
  // What the entry sets, and nothing else: every other field is as capnp
  // prints it for a Worker that sets none.
  const unset = evalWorkerdValue(ROOT, "Worker", `( compatibilityDate = "2025-01-01" )`);
  const { compatibilityDate: _date, modules: _modules, ...printedUnset } = unset;
  const { compatibilityDate, modules, globalOutbound, ...rest } = worker;
  assert.equal(typeof compatibilityDate, "string");
  assert.ok(modules && globalOutbound);
  assert.deepEqual(rest, printedUnset, "the entry sets a field beyond its date, its module and its global outbound");
});

test("the lines are the value as an entry of a services list, and evaluate to it inside a config", () => {
  const lines = noNetworkServiceLines("    ");
  for (const line of lines) assert.ok(line.startsWith("    "), `not indented: ${JSON.stringify(line)}`);
  const entry = lines.filter((line) => !line.trimStart().startsWith("#")).join("\n");
  assert.equal(entry, `    ${noNetworkServiceValue("    ")},`);

  const dir = mkdtempSync(join(tmpdir(), "no-network-test-"));
  try {
    const file = join(dir, "config.capnp");
    writeFileSync(file, `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${lines.join("\n")}
  ],
);
`);
    const config = evalWorkerdConfig(file, ROOT);
    assert.deepEqual(config.services, [evalWorkerdValue(ROOT, "Service", noNetworkServiceValue())]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
