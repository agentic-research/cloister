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

test("a text that reads in more than one way is its bundle's where one of them gives each connection its own address", () => {
  const hosts = `${token("HOST", "db")}-${token("HOST", "api")}`;
  const dials = { db: { host: "db-1.data", number: 5432, scheme: "http" }, api: { host: "api-eu-1", number: 80, scheme: "http", implied: true } };
  for (const [value, text, expected] of [
    [hosts, "db-1.data-api-eu-1", ["evidenced", "the same text, and the HOST of db, and the HOST of api"]],
    [`${token("HOST", "db")}${token("PORT", "db")}`, "db-1.data5432", ["evidenced", "the same text, and the HOST of db, and the PORT of db"]],
    [`${token("PORT", "api")}${token("PORT", "db")}`, "805432", ["evidenced", "the same text, and the PORT of api, and the PORT of db"]],
    [`${token("URL", "api")}${token("PORT", "db")}${token("ADDR", "db")}`, "http://api-eu-15432db-1.data:5432", ["evidenced", "the same text, and the URL of api, and the PORT of db, and the ADDR of db"]],
    // Where none does, what is said is of the one with the fewest that are another's.
    [hosts, "db-1.data-api-us-1", ["contradicted", '"api-us-1" is not the HOST of api']],
    [hosts, "db-2.data-api-eu-1", ["contradicted", '"db-2.data" is not the HOST of db']],
    [hosts, "db-api", ["contradicted", '"db" is not the HOST of db']],
    [hosts, "db-1-api", ["contradicted", '"db" is not the HOST of db']],
    [hosts, "db", ["contradicted", "its text differs"]],
  ]) {
    assert.deepEqual(variable(value, text, dials), expected, `${value} ${text}`);
  }

  // "a-b-c" is "a" and "b-c", or "a-b" and "c". Where one of them may be right, it is not known to be wrong.
  const [no, notKnown, yes] = ["contradicted", "unknown", "evidenced"];
  for (const [says, expected] of [
    [{ a: no, "b-c": yes, "a-b": notKnown, c: notKnown }, [notKnown, "a-b"]],
    [{ a: notKnown, "b-c": notKnown, "a-b": no, c: yes }, [notKnown, "a"]],
    [{ a: notKnown, "b-c": notKnown, "a-b": yes, c: notKnown }, [notKnown, "c"]],
    [{ a: notKnown, "b-c": yes, "a-b": notKnown, c: notKnown }, [notKnown, "a"]],
    [{ a: no, "b-c": no, "a-b": yes, c: yes }, [yes, "the same text, and a-b, and c"]],
  ]) {
    const judge = ({ text }) => ({ kind: says[text], matched: text, reason: text });
    const found = [];
    compareVariable({ name: "X", value: hosts }, { text: "a-b-c" }, { bundle: web({}), env: ENV, judge }, (kind, { matched, reason }) => found.push([kind, matched ?? reason]));
    assert.deepEqual(found, [expected], JSON.stringify(says));
  }
});

/** A text of literal pieces with up to three addresses among them, as cluster.toml writes it. */
const PIECE = fc.string({ unit: fc.constantFrom(..."ab1.-_:/@,()[]{}$\\ |*+?^\n&'\"=%"), maxLength: 4 });
const PLACE = fc.record({ form: fc.constantFrom("URL", "ADDR", "HOST", "PORT"), name: fc.constantFrom("db", "api") });
const TEXT = fc.tuple(PIECE, fc.array(fc.tuple(PLACE, PIECE), { maxLength: 3 }))
  .map(([first, rest]) => first + rest.map(([{ form, name }, after]) => token(form, name) + after).join(""));
const DIALS = (() => {
  const one = fc.record({
    host: fc.constantFrom("db", "db.data.svc.cluster.local", "a-b.c_1", "10.0.0.7", "[::1]", "x"), number: fc.integer({ min: 1, max: 65535 }),
    scheme: fc.constantFrom("http", "https"), implied: fc.boolean(),
  });
  return fc.record({ db: one, api: one });
})();

test("a text is its bundle's exactly where it is what a placement writes for it, whatever stands between its addresses", () => {
  fc.assert(fc.property(TEXT, DIALS, DIALS, (declared, dials, others) => {
    const [written, theirs] = [dials, others].map((d) => rowValue({ name: "X", value: declared }, addressesOf(d)));
    assert.equal(variable(declared, written, dials)[0], "evidenced");
    assert.equal(variable(declared, theirs, dials)[0], theirs === written ? "evidenced" : "contradicted");
  }), { numRuns: 500 });
});

test("a start is its bundle's exactly where it is what a placement gives, wherever the workload's command ends and its arguments begin", () => {
  fc.assert(fc.property(fc.array(TEXT, { minLength: 1, maxLength: 3 }), DIALS, DIALS, fc.nat(2), (args, dials, others, first) => {
    const external = { entryPoint: "/web", args };
    const [written, theirs] = [dials, others].map((d) => startOf(external, addressesOf(d)));
    const at = Math.min(first, args.length - 1);
    const foundOf = ({ command: entry, args: given }) => command(external, { command: [...entry, ...given.slice(0, at)], args: given.slice(at) }, dials)[0];
    assert.equal(foundOf(written), "evidenced");
    assert.equal(foundOf(theirs), JSON.stringify(theirs) === JSON.stringify(written) ? "evidenced" : "contradicted");
  }), { numRuns: 300 });
});
