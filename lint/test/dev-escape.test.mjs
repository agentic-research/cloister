// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint-dev-escape.mjs — the ADR-0026 committed-`from` rail. No regex
// assertions per operator standing rule.
//
// Run with: node --test lint/test/dev-escape.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { clusterTomls, collectDevEscapes, findDevEscapes } from "../dev-escape.mjs";
import { repository } from "./fixtures/repository.mjs";

test("flags a non-empty from inside an [inputs.*] section", () => {
  const toml = [
    "[inputs.llo]",
    'ref = "io.github.org/agentic-research/ley-line-open@main"',
    'from = "file:///Users/someone/remotes/art/ley-line-open/server.json"',
  ].join("\n");
  const v = findDevEscapes("recipes/x/cluster.toml", toml);
  assert.equal(v.length, 1);
  assert.equal(v[0].input, "llo");
  assert.ok(v[0].value.startsWith("file:///"));
});

test("flags the same from written as a dotted key or in an inline table", () => {
  // A line scan of `[inputs.*]` sections read neither: both are the input's
  // `from` to every TOML reader.
  const dotted = ["[inputs]", 'llo.ref = "x"', 'llo.from = "file:///abs/server.json"'].join("\n");
  assert.deepEqual(findDevEscapes("cluster.toml", dotted), [
    { rel: "cluster.toml", input: "llo", value: "file:///abs/server.json" },
  ]);
  const inline = ["[inputs]", 'llo = { ref = "x", from = "file:///abs/server.json" }'].join("\n");
  assert.deepEqual(findDevEscapes("cluster.toml", inline), [
    { rel: "cluster.toml", input: "llo", value: "file:///abs/server.json" },
  ]);
});

test("does NOT flag [[connections]] from — that is a bundle name, not a dev escape", () => {
  // The overload that makes a naive rail wrong: every connection has one.
  const toml = ['[[connections]]', 'from = "cloister-router"', 'name = "rosary-bundle"'].join("\n");
  assert.equal(findDevEscapes("cluster.toml", toml).length, 0);
});

test("does not flag other sections that happen to have a from key", () => {
  const toml = ['[gateway]', 'from = "somewhere"'].join("\n");
  assert.equal(findDevEscapes("cluster.toml", toml).length, 0);
});

test("an empty from is allowed (schema default, means use ref)", () => {
  const toml = ['[inputs.llo]', 'from = ""'].join("\n");
  assert.equal(findDevEscapes("cluster.toml", toml).length, 0);
});

test("section scoping resets — a connection's from AFTER an inputs section is not flagged", () => {
  const toml = [
    "[inputs.llo]",
    'ref = "x"',
    "",
    "[[connections]]",
    'from = "cloister-router"',
  ].join("\n");
  assert.equal(findDevEscapes("cluster.toml", toml).length, 0);
});

test("ignores comments and strips a trailing inline comment", () => {
  const toml = ["[inputs.llo]", '# from = "file:///nope"', 'from = ""  # cleared'].join("\n");
  assert.equal(findDevEscapes("cluster.toml", toml).length, 0);
});

test("the shipped cluster.toml surface has no committed dev-escape", () => {
  // The live guard: recipes/rosary-dev/cluster.toml carried an absolute
  // file:/// override for one machine until this rail landed.
  assert.deepEqual(collectDevEscapes(), []);
  const read = clusterTomls();
  for (const file of ["cluster.toml", "recipes/rosary-dev/cluster.toml"]) assert.ok(read.includes(file), file);
});

test("each cluster.toml git tracks is read, wherever it is, and one it does not track is not", (t) => {
  const escape = '[inputs.llo]\nfrom = "file:///abs/server.json"\n';
  const dir = repository(t, {
    "cluster.toml": escape,
    "recipes/a/cluster.toml": escape,
    // Beneath directories the walk this replaced skipped by name.
    "workspace/cluster.toml": escape,
    "dist/deep/er/cluster.toml": escape,
    // An operator's own, which nobody who checks the tree out reads.
    "mine/cluster.toml": escape,
    // Not a cluster.toml.
    "my-cluster.toml": escape,
    "recipes/a/cluster.toml.example": escape,
  }, { untracked: ["mine/cluster.toml"] });
  const read = ["cluster.toml", "dist/deep/er/cluster.toml", "recipes/a/cluster.toml", "workspace/cluster.toml"];
  assert.deepEqual(clusterTomls(dir).sort(), read);
  assert.deepEqual(collectDevEscapes(dir).map((v) => v.rel).sort(), read);
});
