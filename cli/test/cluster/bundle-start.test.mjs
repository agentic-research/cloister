// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A text in which a bundle names the address of a connection (ADR-0078 §5) is
// read back from what a workload is started with: the text around each address
// exactly, and what stands in its place, which the reader is asked about
// (cli/lib/cluster/bundle-start.mjs). What `inspect` says of an address there is
// held in cli/test/facts/values.test.mjs and service-targets.test.mjs.
//
// Run with:
//   node --test cli/test/cluster/bundle-start.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { compareCommand, compareVariable } from "../../lib/cluster/bundle-start.mjs";
import { rowValue, startOf } from "../../lib/cluster/connections.mjs";

const ENV = "prod";
const token = (form, name) => `\${CLOISTER_CONNECTION_${form}_${name}}`;
/** A bundle "web" with one variable, or arguments, and nothing else. */
const web = (external) => ({ name: "web", ports: [], placements: [], kind: { external } });

/** What a placement gives for each connection in `dials`, `{host, number, scheme}` by name, where the URL leaves the number out if `implied`. */
const addressesOf = (dials) => ({
  where: "here", ports: new Map(),
  dialled: (name) => {
    const { host, number, scheme, implied } = dials[name];
    return { host, number, bound: `${scheme}://${host}${implied ? "" : `:${number}`}` };
  },
});
/** One address as the token of `form` gives it: what a placement writes for a row that is the token alone. */
const given = (dials, connection, form) => rowValue({ name: "X", value: token(form, connection) }, addressesOf(dials));

/** What is said of a comparison whose judge takes for a connection's address what `dials` gives, and nothing else. */
function said(dials, compare) {
  const found = [];
  const judge = ({ connection, form, text }) => (text === given(dials, connection, form)
    ? { kind: "evidenced", matched: `the ${form} of ${connection}` }
    : { kind: "contradicted", reason: `${JSON.stringify(text)} is not the ${form} of ${connection}` });
  compare(judge, (kind, basis) => found.push([kind, basis.matched ?? basis.reason]));
  assert.equal(found.length, 1);
  return found[0];
}
const variable = (value, text, dials) => said(dials, (judge, say) => {
  assert.equal(compareVariable({ name: "X", value }, { text }, { bundle: web({}), env: ENV, judge }, say), true);
});
const command = (external, run, dials) => said(dials, (judge, say) => {
  compareCommand({ bundle: web(external), env: ENV, judge }, { reads: { command: true, args: true }, command: [], args: [], ...run }, say);
});

const DB = { db: { host: "db.data.svc", number: 5432, scheme: "http" }, api: { host: "api", number: 80, scheme: "http", implied: true } };

test("a variable is its bundle's where the text around each address is the same, and what stands in each address's place is asked about", () => {
  const dsn = `app@tcp(${token("ADDR", "db")})/shop?x=$HOME`;
  for (const [value, text, expected] of [
    [dsn, "app@tcp(db.data.svc:5432)/shop?x=$HOME", ["evidenced", "the same text, and the ADDR of db"]],
    [dsn, "app@tcp(other:5432)/shop?x=$HOME", ["contradicted", '"other:5432" is not the ADDR of db']],
    [dsn, "app@tcp(db.data.svc:5432)/other?x=$HOME", ["contradicted", "its text differs"]],
    // The text around an address is read as written, whatever a pattern would make of it.
    [dsn, "app@tcp(db.data.svc:5432)/shopXx=$HOME", ["contradicted", "its text differs"]],
    // What stands there is no host and port.
    [dsn, "app@tcp(db.data.svc)/shop?x=$HOME", ["contradicted", "its text differs"]],
    [dsn, "app@tcp()/shop?x=$HOME", ["contradicted", "its text differs"]],
    [token("HOST", "db"), "db.data.svc/shop", ["contradicted", "its text differs"]],
    [token("PORT", "db"), "postgresql", ["contradicted", "its text differs"]],
    [`${token("HOST", "db")}:${token("PORT", "db")}`, "db.data.svc:5432", ["evidenced", "the same text, and the HOST of db, and the PORT of db"]],
    [`${token("HOST", "db")}:${token("PORT", "db")}`, "[2001:db8::1]:5432", ["contradicted", '"[2001:db8::1]" is not the HOST of db']],
    [`${token("URL", "api")}/v1`, "http://api/v1", ["evidenced", "the same text, and the URL of api"]],
    [`${token("URL", "api")}/v1`, "https://api:8443/v1", ["contradicted", '"https://api:8443" is not the URL of api']],
    [`${token("URL", "api")}/v1`, "api/v1", ["contradicted", "its text differs"]],
    // Each address once, though the text names it twice.
    [`${token("ADDR", "db")},${token("ADDR", "db")}`, "db.data.svc:5432,db.data.svc:5432", ["evidenced", "the same text, and the ADDR of db"]],
    ["plain", "plain", ["evidenced", "the same text"]],
    ["plain", "plainer", ["contradicted", "its text differs"]],
  ]) {
    assert.deepEqual(variable(value, text, DB), expected, `${value} ${text}`);
  }
});

test("two addresses with nothing between them that tells where one ends are not told apart, so whose they are is not known", () => {
  const unknown = ["unknown", "it holds two addresses with nothing between them that says where one ends, so which they are is not known"];
  assert.deepEqual(variable(`${token("HOST", "db")}-${token("HOST", "api")}`, "a-b-c", DB), unknown);
  assert.deepEqual(variable(`${token("HOST", "db")}${token("PORT", "db")}`, "db.data.svc5432", DB), unknown);
  // There is one way to read these.
  assert.deepEqual(variable(`${token("HOST", "db")}-${token("HOST", "api")}`, "db.data.svc-api", DB), ["evidenced", "the same text, and the HOST of db, and the HOST of api"]);
});

/** A text of literal pieces with up to three addresses among them, as cluster.toml writes it, and what stands between two of those. */
const PIECE = fc.string({ unit: fc.constantFrom(..."ab1.-_:/@,()[]{}$\\ |*+?^\n&'\"=%"), maxLength: 4 });
const PLACE = fc.record({ form: fc.constantFrom("URL", "ADDR", "HOST", "PORT"), name: fc.constantFrom("db", "api") });
const TEXT = fc.tuple(PIECE, fc.array(fc.tuple(PLACE, PIECE), { maxLength: 3 })).map(([first, rest]) => ({
  text: first + rest.map(([{ form, name }, after]) => token(form, name) + after).join(""),
  between: rest.slice(0, -1).map(([, after]) => after),
}));
const DIALS = (() => {
  const one = fc.record({
    host: fc.constantFrom("db", "db.data.svc.cluster.local", "a-b.c_1", "10.0.0.7", "[::1]", "x"), number: fc.integer({ min: 1, max: 65535 }),
    scheme: fc.constantFrom("http", "https"), implied: fc.boolean(),
  });
  return fc.record({ db: one, api: one });
})();
/** Whether what stands between two addresses always says where the first one ends: it holds a character that no name, number or scheme does. */
const tellsApart = ({ between }) => between.every((text) => /[^A-Za-z0-9+._-]/.test(text));

test("what a placement writes for a text is read back as that text, each address in its place", () => {
  fc.assert(fc.property(TEXT, DIALS, (declared, dials) => {
    const written = rowValue({ name: "X", value: declared.text }, addressesOf(dials));
    const [kind, what] = variable(declared.text, written, dials);
    if (tellsApart(declared)) assert.equal(kind, "evidenced", what);
    else assert.notEqual(kind, "contradicted", what);
  }), { numRuns: 500 });
});

test("what a placement starts a program with is read back as its start, wherever the workload's command ends and its arguments begin", () => {
  fc.assert(fc.property(fc.array(TEXT, { minLength: 1, maxLength: 3 }), DIALS, fc.nat(2), (args, dials, first) => {
    const external = { entryPoint: "/web", args: args.map(({ text }) => text) };
    const { command: entry, args: written } = startOf(external, addressesOf(dials));
    const at = Math.min(first, written.length - 1);
    const [kind, what] = command(external, { command: [...entry, ...written.slice(0, at)], args: written.slice(at) }, dials);
    if (args.every(tellsApart)) assert.equal(kind, "evidenced", what);
    else assert.notEqual(kind, "contradicted", what);
  }), { numRuns: 300 });
});
