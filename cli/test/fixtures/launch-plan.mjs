// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The launch plan of a bundle, from the text of its cluster.toml: read by the
// parser every command reads one with, and lowered as `cloister runtime plan`
// and `cloister cluster up` lower it. And the options a command line gives
// `cloister runtime plan`.

import { buildLaunchPlan, planOptions } from "../../commands/runtime-plan.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { parseFlags } from "../../lib/flags.mjs";

export async function planFromToml(text, lock, options) {
  return buildLaunchPlan(await parseTomlToCluster(text), lock, options);
}

/** The options `cloister runtime plan <argv>` runs with, or the refusal it prints: its flags by their declaration, then checked. */
export function planArguments(argv) {
  return planOptions(parseFlags("runtime plan", argv));
}
