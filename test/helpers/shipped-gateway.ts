// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This repository's gateway declaration as the gateway reads it when it
// starts (`gatewayHandler`, src/gateway.ts): gateway/gateway.json, which
// `cloister cluster generate` renders from cluster.toml and
// cluster.lock.toml, through `readGatewayDeclaration` (ADR-0090). A test that
// pins what the shipped gateway serves reads it here, so it cannot pass
// against an invented one.

import declaration from "../../gateway/gateway.json";
import { readGatewayDeclaration } from "../../src/manifest/declaration.js";
import { toolSchemas } from "../../src/generated/tool-schemas.js";
import type { Gateway } from "../../src/manifest/types.js";

export const shippedGateway: Gateway = readGatewayDeclaration(declaration, toolSchemas);
