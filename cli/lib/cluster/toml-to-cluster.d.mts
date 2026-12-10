// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The type of `parseTomlToCluster`, for code type-checked under strict JSDoc
// (cli/lib/harness/tsconfig.json). TypeScript reads this file in place of
// toml-to-cluster.mjs, whose JavaScript that check does not hold. The cluster
// it returns is the generated schema's, so no field is restated here.

import type { Cluster } from "../../../src/generated/cluster.zod.js";

export function parseTomlToCluster(tomlString: string): Promise<Cluster>;
