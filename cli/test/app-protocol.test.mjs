// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/app-protocol.mjs: which `appProtocol` labels are in the namespace
// (ADR-0030 §A4, cloister-0fa3d7). That the parser holds each port's and each
// connection's label to it is cli/test/cluster/declared-connections.test.mjs's.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { validateAppProtocol, BLESSED_LABELS, httpVersionsOf } from "../lib/app-protocol.mjs";

// ── accepts the blessed set ──────────────────

test("validateAppProtocol: accepts every substrate-blessed label", () => {
  for (const label of BLESSED_LABELS) {
    assert.equal(
      validateAppProtocol(label),
      null,
      `blessed label rejected: ${label}`,
    );
  }
});

test("validateAppProtocol: the blessed set is ADR-0030 §A4's, and changes only with it", () => {
  // The set is closed: a label is added, or taken away, by an amendment.
  assert.deepEqual(BLESSED_LABELS, [
    "art.mcp-jsonrpc",
    "art.interlace-capnp",
    "art.capnp-uds",
    "art.http",
    "art.http2",
    "art.grpc",
    "art.tcp",
    "art.tls",
    // Added by ADR-0069: §2–3, and §1's amendment of 2027-01-01.
    "art.mysql",
    "art.postgres",
  ]);
});

test("httpVersionsOf: what carries each label where a platform serves HTTP alone, and nothing is said of a vendor's", () => {
  const over = (...versions) => versions.map((version) => `art.${version}`);
  assert.deepEqual(Object.fromEntries(BLESSED_LABELS.map((label) => [label, httpVersionsOf(label)])), {
    "art.mcp-jsonrpc": over("http", "http2"),
    "art.interlace-capnp": [],
    "art.capnp-uds": [],
    "art.http": over("http"),
    "art.http2": over("http2"),
    "art.grpc": over("http2"),
    "art.tcp": [],
    "art.tls": [],
    "art.mysql": [],
    "art.postgres": [],
  });
  for (const label of ["x-myorg-redis", "art.unknown", "", "toString"]) assert.equal(httpVersionsOf(label), null, label);
});

// ── rejects unknown art.* ────────────────────

test("validateAppProtocol: rejects unknown art.* (closed-set property)", () => {
  const r = validateAppProtocol("art.unknown");
  assert.ok(typeof r === "string" && r.includes("not a substrate-blessed"));
});

test("validateAppProtocol: rejects art. with empty tail", () => {
  const r = validateAppProtocol("art.");
  assert.ok(typeof r === "string" && r.includes("not a substrate-blessed"));
});

// ── vendor-extensible namespace ──────────────

test("validateAppProtocol: accepts well-formed x-<vendor>-<protocol>", () => {
  assert.equal(validateAppProtocol("x-myorg-redis"), null);
  assert.equal(validateAppProtocol("x-acme-bespoke-rpc"), null);
  assert.equal(validateAppProtocol("x-a-b"), null);
  // multi-segment protocol after vendor is fine (kebab path)
  assert.equal(validateAppProtocol("x-myorg-redis-v2"), null);
});

test("validateAppProtocol: rejects x- with empty vendor", () => {
  assert.ok(validateAppProtocol("x-").includes("empty"));
});

test("validateAppProtocol: rejects x-vendor without protocol segment", () => {
  const r = validateAppProtocol("x-myorg");
  assert.ok(typeof r === "string" && r.includes("x- namespace requires"));
});

test("validateAppProtocol: rejects x-vendor- with empty trailing protocol", () => {
  const r = validateAppProtocol("x-myorg-");
  assert.ok(typeof r === "string" && r.includes("missing protocol segment"));
});

test("validateAppProtocol: rejects non-kebab vendor", () => {
  const r = validateAppProtocol("x-MyOrg-redis");
  assert.ok(typeof r === "string" && r.includes("non-kebab"));
});

test("validateAppProtocol: rejects non-kebab protocol", () => {
  const r = validateAppProtocol("x-myorg-Redis");
  assert.ok(typeof r === "string" && r.includes("non-kebab"));
});

test("validateAppProtocol: rejects doubled hyphen in protocol path", () => {
  const r = validateAppProtocol("x-myorg-foo--bar");
  assert.ok(typeof r === "string" && r.includes("doubled hyphen"));
});

test("validateAppProtocol: rejects a protocol that starts or ends with a hyphen, and a vendor of no characters", () => {
  assert.equal(validateAppProtocol("x-myorg--redis"), '"x-myorg--redis": protocol segment "-redis": leading hyphen');
  assert.equal(validateAppProtocol("x-myorg-redis-"), '"x-myorg-redis-": protocol segment "redis-": trailing hyphen');
  assert.equal(validateAppProtocol("x--redis"), '"x--redis": empty vendor segment');
});

// ── totally non-conforming shapes ────────────

test("validateAppProtocol: rejects bare protocol name (no namespace)", () => {
  const r = validateAppProtocol("redis");
  assert.ok(typeof r === "string" && r.includes("does not match"));
});

test("validateAppProtocol: rejects ALL-CAPS label", () => {
  const r = validateAppProtocol("ART.HTTP");
  assert.ok(typeof r === "string" && r.includes("does not match"));
});

test("validateAppProtocol: rejects non-string / empty", () => {
  assert.equal(validateAppProtocol(""), "empty string");
  assert.equal(validateAppProtocol(null), "not a string");
  assert.equal(validateAppProtocol(undefined), "not a string");
  assert.equal(validateAppProtocol(42), "not a string");
});
