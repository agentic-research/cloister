// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What `inspect --draft --with-values` adds to a draft: each env value that a
// document shows and does not show to be the same in every environment, as it is
// there (ADR-0074 §7, amendment of 2027-01-02).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { main } from "../../commands/inspect.mjs";
import { withoutRepositoryVariables } from "../../lib/git-env.mjs";
import { bundleIn, editToml } from "../fixtures/parsed.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TERRAFORM = "test/fixtures/terraform";
const read = (file) => JSON.parse(readFileSync(join(ROOT, file), "utf8"));
const fixture = (name) => read(`${TERRAFORM}/${name}.show.json`);
const DOCUMENTS = execFileSync("git", ["-C", ROOT, "ls-files", "--", "*.show.json"], { env: withoutRepositoryVariables(), encoding: "utf8" }).split("\n").filter(Boolean);

/** A draft of `doc`, with what its file declares as plain data. */
function drafted(doc, options) {
  const draft = draftCluster(importFacts(doc), { env: "prod", ...options });
  return { ...draft, declares: structuredClone(parseToml(draft.toml)) };
}
const withValues = (doc) => drafted(doc, { withValues: true });
/** The env rows that each bundle of a draft has, by the variable's name. */
const envOf = ({ declares }) => Object.fromEntries((declares.bundles ?? []).map(({ name, external }) => [name, Object.fromEntries((external.env ?? []).map(({ name: variable, ...row }) => [variable, row]))]));
/** What a draft's notes say of one bundle's variables. */
const notesOf = ({ notes }, bundle) => notes.filter((note) => note.startsWith(`"${bundle}": env `)).map((note) => note.slice(`"${bundle}": `.length));
const CHECK = "These inputs do not show that it is the same in every environment: check it";
/** The variables of one bundle that a draft has the text of, and says to check. */
const toCheck = (draft, bundle) => notesOf(draft, bundle).flatMap((note) => (note.endsWith(CHECK) ? /^env (.+?) (?:is|are each) drafted with the text it has in "prod"\. /.exec(note)[1].split(/, and |, | and /) : []));
/** What a draft's header says where it left out a value that these inputs show. */
const OFFERED = '# --with-values also drafts each env value that the inputs show, as "prod" has it.';

test("--with-values adds the text of each variable that a recorded document shows, names each in a note, and changes nothing else of its draft", async () => {
  assert.ok(DOCUMENTS.length >= 25, `found ${DOCUMENTS.length}`);
  let added = 0;
  for (const file of DOCUMENTS) {
    const doc = read(file);
    const [plain, kept] = [drafted(doc), withValues(doc)];
    const without = envOf(plain);
    // The rows that only the flag gives are texts, and a note names them.
    for (const bundle of kept.declares.bundles ?? []) {
      const more = (bundle.external.env ?? []).filter(({ name }) => without[bundle.name][name] === undefined);
      added += more.length;
      for (const row of more) assert.deepEqual(Object.keys(row).sort(), ["name", "value"], `${file}: ${bundle.name} ${row.name}`);
      // Without the flag a draft has the text that a module is given, and says the same of that.
      assert.deepEqual(toCheck(kept, bundle.name).sort(), [...toCheck(plain, bundle.name), ...more.map(({ name }) => name)].sort(), file);
      const rest = (bundle.external.env ?? []).filter((row) => !more.includes(row));
      if (rest.length) bundle.external.env = rest;
      else delete bundle.external.env;
    }
    assert.deepEqual(kept.declares, plain.declares, file);
    // The document shows each of them as the draft has it, and what the draft still leaves out it does not show.
    const { findings } = buildReport(importFacts(doc), await parseTomlToCluster(kept.toml), { env: "prod" });
    const ofEnv = findings.filter(({ value }) => value?.field === "env");
    for (const [bundle, env] of Object.entries(envOf(withValues(doc)))) {
      for (const name of Object.keys(env).filter((variable) => without[bundle][variable] === undefined)) {
        assert.deepEqual(ofEnv.filter(({ value }) => value.bundle === bundle && value.name === name).map(({ kind }) => kind), ["evidenced"], `${file}: ${bundle} ${name}`);
      }
    }
    const left = ofEnv.filter(({ kind }) => kind === "undeclared").map(({ value }) => value);
    const declared = editToml(kept.toml, (file) => left.forEach(({ bundle, name }) => (bundleIn(file, bundle).external.env ??= []).push({ name, value: "a text of its own" })));
    const said = buildReport(importFacts(doc), await parseTomlToCluster(declared), { env: "prod" }).findings;
    for (const { bundle, name } of left) assert.deepEqual(said.filter(({ value }) => value?.field === "env" && value.bundle === bundle && value.name === name).map(({ kind }) => kind), ["unknown"], `${file}: ${bundle} ${name}`);
  }
  assert.ok(added >= 20, `${added} values were added`);
});

test("a value is drafted as it is in the plan, and in the state, wherever its configuration takes it from", () => {
  const plan = envOf(withValues(fixture("google-variables/plan")));
  const text = (value) => ({ value });
  const only = (env, ...names) => Object.fromEntries(names.map((name) => [name, env[name]]));
  // One taken from a variable of the configuration, and ones that it writes nothing for.
  assert.deepEqual(only(plan.orders, "MODE", "EMPTY_VAR", "NULL", "ALONE"), { MODE: text("full"), EMPTY_VAR: text(""), NULL: text(""), ALONE: text("") });
  // Ones that a `dynamic` block writes, and ones in a module.
  assert.deepEqual(only(plan.each, "LEVEL", "NONE"), { LEVEL: text("info"), NONE: text("") });
  assert.deepEqual(only(plan.app, "LEVEL", "EMPTY"), { LEVEL: text("info"), EMPTY: text("") });
  const state = envOf(withValues(fixture("google-variables/state")));
  for (const bundle of ["orders", "each", "app"]) {
    for (const [name, row] of Object.entries(plan[bundle])) if (row.value !== undefined) assert.deepEqual(state[bundle][name], row, `${bundle} ${name}`);
  }
});

test("the address in such a value is the connection's, and each environment has its own", () => {
  const { declares, notes } = withValues(fixture("google-looked-up-databases/plan"));
  const books = declares.bundles.find(({ name }) => name === "books");
  assert.deepEqual(books.external.env.map((row) => ({ ...row })), [{ name: "LEDGER_DSN", value: "app@tcp(${CLOISTER_CONNECTION_ADDR_ledger})/books" }]);
  assert.ok(notes.includes(`"books": env LEDGER_DSN is drafted with the text it has in "prod". ${CHECK}`), notes.join("\n"));
});

test("an address that the draft has no connection for is kept as it is, and named, only with the flag", () => {
  const doc = fixture("google-addresses/plan");
  const { root_module: root } = doc.planned_values;
  // Its three services called "server" are drafted as none, and what calls one is given nothing else.
  root.resources = root.resources.filter(({ values }) => ["nightly", "server"].includes(values.name));
  const nightly = root.resources.find(({ values }) => values.name === "nightly");
  const [{ value }] = nightly.values.template[0].template[0].containers[0].env;
  const [plain, kept] = [drafted(doc), withValues(doc)];
  assert.deepEqual([envOf(plain).nightly, notesOf(plain, "nightly")], [{}, ['env SERVER is not drafted: it is the address of "server" (Cloud Run services), which has no drafted connection to bind it to']]);
  assert.deepEqual([envOf(kept).nightly, notesOf(kept, "nightly")], [{ SERVER: { value } }, [`env SERVER is drafted with the text it has in "prod". ${CHECK}`]]);
  assert.ok(kept.notes.includes('"nightly": in env SERVER is the address of "server", which it has no drafted connection to. It stays as "prod" has it, in every environment'), kept.notes.join("\n"));
  assert.ok(plain.toml.includes(OFFERED));
  // One that these inputs do not show is not there to be kept, so the flag is not offered for it.
  const unshown = fixture("google-plan");
  unshown.planned_values.root_module.resources.find(({ values }) => values.name === "sweep").values.name = "reconciler";
  const without = drafted(unshown);
  assert.ok(notesOf(without, "workqueue").includes('env RECONCILER_URL is not drafted: it is the address of "reconciler" (Cloud Run services), which has no drafted connection to bind it to'), without.notes.join("\n"));
  assert.ok(!without.toml.includes("--with-values"));
});

test("a value that the document marks sensitive, or knows only after apply, is in no draft, and its note says so", () => {
  // A provider may mark the whole block. Its configuration still names each row.
  const whole = withValues(fixture("google-plan"));
  assert.ok(!whole.toml.includes("FIXTURE-SENSITIVE-VALUE"));
  assert.deepEqual(notesOf(whole, "workqueue").filter((note) => note.includes("API_TOKEN")), ["env API_TOKEN is not drafted: its value is taken from var.api_token, and these inputs do not show it"]);
  assert.ok(!whole.toml.includes("--with-values"), "nothing that is shown was left out, or drafted as it is here");
  // One row among others that are shown.
  const address = "google_cloud_run_v2_service.orders";
  for (const [marks, why] of [["sensitive_values", "marked sensitive"], ["after_unknown", "known only after apply"]]) {
    const doc = fixture("google-variables/plan");
    const service = doc.planned_values.root_module.resources.find((resource) => resource.address === address);
    const markers = { sensitive_values: service.sensitive_values, after_unknown: doc.resource_changes.find((change) => change.address === address).change.after_unknown }[marks];
    const at = service.values.template[0].containers[0].env.findIndex(({ name }) => name === "MODE");
    markers.template[0].containers[0].env[at].value = true;
    const draft = withValues(doc);
    assert.equal(envOf(draft).orders.MODE, undefined, why);
    assert.deepEqual(notesOf(draft, "orders").filter((note) => note.includes("MODE")), [`env MODE is not drafted: its value is taken from var.mode, and is ${why}`]);
  }
});

test("a draft says what --with-values would add, and one made with it what to read before it is committed", () => {
  const doc = fixture("google-variables/state");
  const comments = (options) => drafted(doc, { local: "dev", ...options }).toml.split("\n").filter((line) => line.includes("--with-values") || line.includes("commit it"));
  const FIRST = "# Read it before you commit it. Committing it is what makes it a declaration:";
  assert.deepEqual(comments(), [FIRST, OFFERED]);
  assert.deepEqual(comments({ withValues: true }), [
    FIRST,
    '# --with-values: where a note says so, an env value is as "prod" has it. It may be',
    "# a secret that the inputs do not mark as one: read each before you commit it.",
  ]);
});

test("the variables that one reason leaves out are in one note", () => {
  const { notes } = drafted(fixture("google-variables/plan"));
  const why = "these inputs show its value and not how it is written, so whether it is the same in every environment is not known";
  assert.ok(notes.includes(`"each": env LEVEL and NONE are not drafted. Of each: ${why}`), notes.join("\n"));
  assert.ok(notes.includes('"orders": env MODE is not drafted: it is taken from var.mode, which may differ by environment'));
  assert.ok(drafted(fixture("google-addresses/plan")).notes.includes('"caller": env BY_DATA, BY_VAR, BY_URI, OTHER_REGION, and OTHER_PROJECT are not drafted. Of each: it is the address of "server" (Cloud Run services), which has no drafted connection to bind it to'));
});

test("the command drafts them with --draft --with-values, and refuses the flag where nothing is drafted", async (t) => {
  const plan = join(testDirectory(t, "inspect-values-"), "plan.json");
  copyFileSync(join(ROOT, TERRAFORM, "google-variables/plan.show.json"), plan);
  const run = async (...args) => {
    const said = [];
    const status = await main(["--terraform", plan, ...args], { log: (line) => said.push(line), errLog: (line) => said.push(line) });
    return { status, said: said.join("\n") };
  };
  const { status, said } = await run("--draft", "--env", "prod", "--with-values");
  assert.equal(status, 0, said);
  assert.equal(said, withValues(fixture("google-variables/plan")).toml);
  const refused = await run("--with-values");
  assert.equal(refused.status, 2);
  assert.match(refused.said, /--with-values is only used with --draft/);
});
