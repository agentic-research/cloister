// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tools whose calls the shipped gateways attest (`[[routes.mcp.attests]]`)
// are the ones a client asks to write a bead: the gateway's own store's, and
// rosary's (ADR-0012 and ADR-0033, amended 2026-12-27). MCP gives a server no
// way to say which those are that a gateway may act on, since `readOnlyHint` is
// a hint. So the tools that write none are listed here, as each server's code
// has them, rosary's at the commit cluster.lock.toml pins. A tool in neither
// list, as one a server gains is, fails until a person has read what it does.

import { describe, expect, it } from "vitest";
import type { AttestedTool, Backend, Gateway } from "../../src/manifest/types.ts";
import { clusterGateways, shippedGateway } from "../helpers/shipped-gateway.ts";

/** The gateway's own bead tools that the route does not attest, and why. */
const OWN: ReadonlyMap<string, string> = new Map([
  ["bead_create", "attested with the bead it writes (bead-create-orchestrator.ts)"],
  ["bead_list",   "reads"],
  ["bead_search", "reads"],
]);

/**
 * Rosary's tools that write no bead for their caller. Some write other state
 * of rosary's: a thread, a decade, a pipeline, a worktree, a run's events.
 * `rsry_status` returns to the queue each bead whose worker has died, which
 * its caller has not asked for.
 */
const WRITE_NO_BEAD: readonly string[] = [
  "rsry_active",
  "rsry_agent_run_event_record",
  "rsry_agent_run_events",
  "rsry_agent_session_addresses",
  "rsry_agent_session_message_record",
  "rsry_bead_comment_list",
  "rsry_bead_history",
  "rsry_bead_search",
  "rsry_decade_create",
  "rsry_decade_list",
  "rsry_dispatch_history",
  "rsry_dispatch_record",
  "rsry_expand_ref",
  "rsry_list_beads",
  "rsry_pipeline_query",
  "rsry_pipeline_upsert",
  "rsry_repo_list",
  "rsry_repo_register",
  "rsry_review",
  "rsry_scan",
  "rsry_status",
  "rsry_thread_assign",
  "rsry_thread_create",
  "rsry_thread_list",
  "rsry_thread_reparent",
  "rsry_ticket_load",
  "rsry_workspace_checkpoint",
  "rsry_workspace_cleanup",
  "rsry_workspace_create",
  "rsry_workspace_merge",
];

/** A gateway's `/mcp` route, as its declaration has it. */
function mcpOf(gateway: Gateway): { attests: readonly AttestedTool[]; backends: readonly Backend[] } | undefined {
  for (const { kind } of gateway.routes) {
    if ("mcp" in kind) return { attests: kind.mcp.attests ?? [], backends: kind.mcp.backends };
  }
  return undefined;
}

/** The names a backend declares: its tools, or the ones it claims of its upstream's. */
function declaredBy(backend: Backend): readonly string[] {
  if ("durableObject" in backend.kind) return backend.kind.durableObject.tools.map((tool) => tool.name);
  if ("mcpProxy" in backend.kind) return backend.kind.mcpProxy.claims ?? [];
  return [];
}

/** The rows of `attests` whose tool's name begins with `prefix`. */
const under = (attests: readonly AttestedTool[], prefix: string): readonly AttestedTool[] =>
  attests.filter(({ tool }) => tool.startsWith(prefix));

const sorted = (names: Iterable<string>): string[] => [...names].sort();

const MCP_ROUTES = [...clusterGateways].flatMap(([path, gateway]) => {
  const mcp = mcpOf(gateway);
  return mcp === undefined ? [] : [{ path, ...mcp }];
});

describe("the tools the shipped gateways attest", () => {
  it("are each tool of the gateway's own store that writes a bead, wherever the store is served", () => {
    const serving = MCP_ROUTES.flatMap(({ path, attests, backends }) =>
      backends.filter(({ handlesPrefix }) => handlesPrefix === "bead_").map((store) => ({ path, attests, store })));
    expect(serving.length).toBeGreaterThan(1);
    for (const { path, attests, store } of serving) {
      const attested = under(attests, "bead_").map(({ tool }) => tool);
      expect(sorted([...attested, ...OWN.keys()]), path).toEqual(sorted(declaredBy(store)));
    }
  });

  it("are each tool of rosary's whose caller asks it to write a bead, and no other of its tools", () => {
    const shipped = mcpOf(shippedGateway);
    const rosary = shipped?.backends.find(({ handlesPrefix }) => handlesPrefix === "rsry_");
    expect(shipped && rosary).toBeDefined();
    const attested = under(shipped!.attests, "rsry_").map(({ tool }) => tool);
    expect(sorted([...attested, ...WRITE_NO_BEAD])).toEqual(sorted(declaredBy(rosary!)));
  });

  it("are the same of rosary's tools in every recipe that reaches it, each naming its bead by the same pointer", () => {
    const shipped = under(mcpOf(shippedGateway)!.attests, "rsry_");
    const reaching = MCP_ROUTES.filter(({ backends }) => backends.some(({ handlesPrefix }) => handlesPrefix === "rsry_"));
    expect(reaching.length).toBeGreaterThan(1);
    for (const { path, attests } of reaching) expect(under(attests, "rsry_"), path).toEqual(shipped);
  });
});
