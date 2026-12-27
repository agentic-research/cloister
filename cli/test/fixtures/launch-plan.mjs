// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The launch plan of a bundle, from the text of its cluster.toml: read by the
// parser every command reads one with, and lowered as `cloister runtime plan`
// and `cloister cluster up` lower it.

import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

export async function planFromToml(text, lock, options) {
  return buildLaunchPlan(await parseTomlToCluster(text), lock, options);
}
