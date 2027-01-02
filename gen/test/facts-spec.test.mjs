// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What gen/facts-spec.mjs projects of a provider's schema (ADR-0073), from
// schemas made here. CI's facts-checked job holds the shipped projections to
// the providers' own (gen/facts-sources.mjs --check).

import assert from "node:assert/strict";
import { test } from "node:test";

import { projectSpec } from "../facts-spec.mjs";

test("a mapping's data source is projected from the provider's data sources, and its resource from its resources", () => {
  const described = (type, sensitive) => ({ block: { attributes: { number: { type, sensitive }, unread: { type: "string" } } } });
  const providers = (data) => ({
    provider_schemas: {
      "registry.opentofu.org/hashicorp/google": { resource_schemas: { google_project: described("string", false) }, data_source_schemas: data },
    },
  });
  const entry = { name: "number" };
  const mapping = { provider: "hashicorp/google", types: { google_project: entry, "data.google_project": entry } };
  const unread = { sensitive: false, type: "string" };
  assert.deepEqual(projectSpec(providers({ google_project: described("number", true) }), "1.2.3", mapping), {
    provider: "hashicorp/google",
    version: "1.2.3",
    resources: {
      google_project: { attributes: { number: { sensitive: false, type: "string" }, unread } },
      "data.google_project": { attributes: { number: { sensitive: true, type: "number" }, unread } },
    },
  });
  for (const none of [{}, undefined]) {
    assert.throws(() => projectSpec(providers(none), "1.2.3", mapping), new Error('the provider\'s schema has no "data.google_project"'));
  }
});

test("of what a provider fills in, which it types as an object, what a mapping reads is projected and no other object", () => {
  const list = (attributes) => ["list", ["object", attributes]];
  const attributes = {
    name: { type: "string" },
    urls: { type: ["list", "string"] },
    status: { type: list({ url: "string", tags: ["map", "string"], conditions: list({ reason: "string" }), traffic: list({ percent: "number", parts: ["set", ["object", { part: "string" }]] }) }) },
    only: { type: ["object", { one: "string", two: "string" }] },
    template: { type: list({ env: list({ value: "string" }) }) },
    labelled: { type: ["map", ["object", { text: "string" }]] },
    nested: { nested_type: { nesting_mode: "single", attributes: { text: { type: "string" }, unread: { type: list({ value: "string" }) } } } },
  };
  const providers = { provider_schemas: { "registry.opentofu.org/hashicorp/google": { data_source_schemas: { google_service: { block: { attributes } } } } } };
  const mapping = { provider: "hashicorp/google", types: { "data.google_service": { name: "name", read: ["status.url", "status.traffic.percent", "only.one"] } } };
  const kept = (type) => ({ sensitive: false, type });
  assert.deepEqual(projectSpec(providers, "1.2.3", mapping).resources["data.google_service"], {
    attributes: {
      name: kept("string"),
      urls: kept(["list", "string"]),
      status: kept(list({ url: "string", tags: ["map", "string"], traffic: list({ percent: "number" }) })),
      only: kept(["object", { one: "string", two: "string" }]),
      nested: { sensitive: false, nesting_mode: "single", attributes: { text: kept("string") } },
    },
  });
});

test("a block that a mapping asks of each row only whether it is there is projected, and one that it does not name is not", () => {
  const text = { type: "string", sensitive: false };
  const nested = (attributes, block_types) => ({ nesting_mode: "list", block: { attributes, block_types } });
  const described = { block: { attributes: { name: text }, block_types: { network: nested({ egress: text }, { interfaces: nested({ subnetwork: text }), other: nested({ unread: text }) }) } } };
  const providers = { provider_schemas: { "registry.opentofu.org/hashicorp/google": { resource_schemas: { google_service: described } } } };
  const mapping = { provider: "hashicorp/google", types: { google_service: { name: "name", lists: [{ path: "network", read: ["egress"], present: ["interfaces"] }] } } };
  const block = (attributes) => ({ sensitive: false, nesting_mode: "list", attributes });
  assert.deepEqual(projectSpec(providers, "1.2.3", mapping).resources.google_service, {
    attributes: { name: { sensitive: false, type: "string" }, network: block({ egress: { sensitive: false, type: "string" }, interfaces: block({ subnetwork: { sensitive: false, type: "string" } }) }) },
  });
});
