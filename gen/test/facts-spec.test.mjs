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
