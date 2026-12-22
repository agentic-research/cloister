// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A repository's bead store answers MCP's `tools/call` for the tools it
// serves (src/beads.ts; ADR-0015, amended 2026-12-22). A request that is not
// one, a method other than tools/call, a tool it does not serve and
// arguments the tool's schema refuses are JSON-RPC errors, with the codes
// JSON-RPC and MCP give them. A tool that runs answers MCP's CallToolResult,
// and its own failure, a bead the store does not hold, is in it, with
// `isError` set and nothing written. A bead it creates has an id of its own
// making, a version 4 UUID. A store started on a table made before the table
// gained `content_hash` adds the column, read from the table's columns as
// SQLite lists them.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { INVALID_PARAMS } from "../src/backends.ts";
import { BeadStore, beadStoreStub } from "../src/beads.ts";
import { servedToolSchemas } from "../src/tool-schemas/arguments.ts";
import { asDigest } from "../src/storage/types.ts";
import type { Bead, Env } from "../src/types.ts";
import { UUID_V4, storeRequest, storeToolCall, storeToolValue, storedBead, storedBeads, type StoreToolResult } from "./helpers/bead-store.ts";

const gatewayEnv = env as unknown as Env;

let counter = 0;
const repo = () => `/repos/bead-store-${counter++}-${crypto.randomUUID()}`;

/** The problems a refusal of `tool`'s arguments names, each by where it is. */
function refusedAt(message: string, tool: string): string[] {
  const prefix = `${tool}: invalid arguments: `;
  expect(message.startsWith(prefix), message).toBe(true);
  return message.slice(prefix.length).split("; ").map((problem) => problem.slice(0, problem.indexOf(":")));
}

/** How many comments the store holds. */
function commentCount(repoPath: string): Promise<number> {
  return runInDurableObject(beadStoreStub(gatewayEnv, repoPath), (_store: BeadStore, state) =>
    Number(state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM comments").one().n));
}

describe("the bead store's requests", () => {
  it("answers a body that is not JSON with JSON-RPC's parse error", async () => {
    const answer = await storeRequest(gatewayEnv, repo(), "{not json");
    expect(answer.id).toBeNull();
    expect(answer.error?.code).toBe(-32700);
  });

  it("answers a body that is no JSON-RPC request with JSON-RPC's invalid request", async () => {
    const bodies: unknown[] = [
      [],
      "tools/call",
      null,
      {},
      { jsonrpc: "1.0", method: "tools/call", id: 1 },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "2.0", method: 5, id: 1 },
      { jsonrpc: "2.0", method: "tools/call", id: {} },
      { jsonrpc: "2.0", method: "tools/call", id: true },
      { jsonrpc: "2.0", method: "tools/call", id: [1] },
    ];
    for (const body of bodies) {
      const answer = await storeRequest(gatewayEnv, repo(), JSON.stringify(body));
      expect(answer.id, JSON.stringify(body)).toBeNull();
      expect(answer.error?.code, JSON.stringify(body)).toBe(-32600);
    }
  });

  it("answers a method other than tools/call with JSON-RPC's method not found, naming it", async () => {
    for (const method of ["bead_list", "tools/list", "initialize"]) {
      const answer = await storeRequest(gatewayEnv, repo(), { jsonrpc: "2.0", method, params: {}, id: 7 });
      expect(answer).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: `method not found: ${method}` } });
    }
  });

  it("refuses a call that names no tool", async () => {
    for (const params of [undefined, {}, [], { name: 5 }, { arguments: {} }]) {
      const answer = await storeRequest(gatewayEnv, repo(), { jsonrpc: "2.0", method: "tools/call", params, id: "call" });
      expect(answer, JSON.stringify(params)).toEqual({
        jsonrpc: "2.0", id: "call", error: { code: INVALID_PARAMS, message: "tools/call: params name the tool to call" },
      });
    }
  });

  it("refuses a tool it does not serve, by name, an object's own property names included", async () => {
    for (const name of ["bead_get", "rsry_bead_create", "toString", "__proto__", "constructor"]) {
      const answer = await storeToolCall(gatewayEnv, repo(), name, { repo: "/repos/x" });
      expect(answer.error, name).toEqual({ code: INVALID_PARAMS, message: `unknown tool: ${name}` });
    }
  });

  it("serves the bead tools, and no other", () => {
    expect(Object.keys(servedToolSchemas).sort()).toEqual(
      ["bead_close", "bead_comment", "bead_create", "bead_list", "bead_search", "bead_update"],
    );
  });
});

describe("a bead tool's arguments", () => {
  it("are read by the tool's schema, which names each problem, and a refused call writes nothing", async () => {
    const repoPath = repo();
    const cases: [string, unknown, string[]][] = [
      ["bead_create", { repo: repoPath }, ["title"]],
      ["bead_create", { repo: repoPath, title: "t", priority: 9, labels: "one" }, ["priority", "labels"]],
      ["bead_update", { repo: repoPath, id: 7 }, ["id"]],
      ["bead_search", { repo: repoPath }, ["query"]],
      ["bead_list", { repo: repoPath, state: "closed" }, ["state"]],
      ["bead_close", { repo: repoPath }, ["id"]],
      ["bead_comment", { repo: repoPath, id: "x" }, ["body"]],
      ["bead_list", null, ["arguments"]],
      ["bead_list", [repoPath], ["arguments"]],
    ];
    for (const [tool, args, where] of cases) {
      const answer = await storeToolCall(gatewayEnv, repoPath, tool, args);
      expect(answer.result, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
      expect(answer.error?.code, `${tool} ${JSON.stringify(args)}`).toBe(INVALID_PARAMS);
      expect(refusedAt(answer.error!.message, tool), `${tool} ${JSON.stringify(args)}`).toEqual(where);
    }
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("refuse an argument the tool does not take, by name", async () => {
    const repoPath = repo();
    const answer = await storeToolCall(gatewayEnv, repoPath, "bead_list", { repo: repoPath, limit: 5 });
    expect(answer.error).toEqual({ code: INVALID_PARAMS, message: 'bead_list: invalid arguments: arguments: unknown argument "limit"' });
  });

  it("are none when a call sends none, which a tool that needs one refuses", async () => {
    const repoPath = repo();
    const answer = await storeRequest(gatewayEnv, repoPath, { jsonrpc: "2.0", method: "tools/call", params: { name: "bead_list" }, id: 1 });
    expect(refusedAt(answer.error!.message, "bead_list")).toEqual(["repo"]);
  });
});

describe("bead_create, called with no lease", () => {
  it("gives each bead an id of its own making, a version 4 UUID", async () => {
    const repoPath = repo();
    const first  = await storeToolValue<{ id: string }>(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title: "one" });
    const second = await storeToolValue<{ id: string }>(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title: "two" });
    expect(first.id).toMatch(UUID_V4);
    expect(second.id).toMatch(UUID_V4);
    expect(second.id).not.toBe(first.id);
    expect((await storedBead(gatewayEnv, repoPath, first.id))?.title).toBe("one");
  });
});

describe("a bead tool that names a bead the store does not hold", () => {
  it("fails in its result, naming the repository and the bead, and writes nothing", async () => {
    const repoPath = repo();
    const kept = await storeToolValue<{ id: string }>(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title: "kept" });
    const before = await storedBead(gatewayEnv, repoPath, kept.id);
    const calls: [string, Record<string, unknown>][] = [
      ["bead_update", { repo: repoPath, id: "absent", title: "changed", state: "done" }],
      ["bead_close", { repo: repoPath, id: "absent" }],
      ["bead_comment", { repo: repoPath, id: "absent", body: "a comment" }],
    ];
    for (const [tool, args] of calls) {
      const answer = await storeToolCall(gatewayEnv, repoPath, tool, args);
      expect(answer.error, tool).toBeUndefined();
      expect(answer.result as StoreToolResult, tool).toEqual({
        content: [{ type: "text", text: `${tool}: ${repoPath} holds no bead absent` }],
        isError: true,
      });
    }
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([before]);
    expect(await commentCount(repoPath)).toBe(0);
  });
});

describe("bead_comment", () => {
  it("writes the comment and the bead's updated_at together", async () => {
    const repoPath = repo();
    const bead: Bead = {
      id: "0000c0de", title: "commented", description: "", state: "open", priority: 0, labels: [],
      created_at: "2020-09-13 12:26:40", updated_at: "2020-09-13 12:26:40", repo: repoPath,
    };
    expect(await beadStoreStub(gatewayEnv, repoPath).writeBead(bead, asDigest("a".repeat(64)))).toEqual({ ok: true });
    expect(await storeToolValue(gatewayEnv, repoPath, "bead_comment", { repo: repoPath, id: bead.id, body: "looks good" }))
      .toEqual({ commented: true });
    expect((await storedBead(gatewayEnv, repoPath, bead.id))?.updated_at).not.toBe(bead.updated_at);
    expect(await commentCount(repoPath)).toBe(1);
  });
});

describe("bead_search", () => {
  async function titlesFound(repoPath: string, query: string): Promise<string[]> {
    const found = await storeToolValue<{ beads: Bead[] }>(gatewayEnv, repoPath, "bead_search", { repo: repoPath, query });
    return found.beads.map((bead) => bead.title).sort();
  }

  async function holding(...titles: string[]): Promise<string> {
    const repoPath = repo();
    for (const title of titles) await storeToolValue(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title });
    return repoPath;
  }

  it("reads its query as text: % and _ are themselves", async () => {
    const repoPath = await holding("50% done", "500 done", "a_b", "axb");
    expect(await titlesFound(repoPath, "50%")).toEqual(["50% done"]);
    expect(await titlesFound(repoPath, "%")).toEqual(["50% done"]);
    expect(await titlesFound(repoPath, "_")).toEqual(["a_b"]);
    expect(await titlesFound(repoPath, "a_b")).toEqual(["a_b"]);
  });

  it("finds a bead by its description as by its title", async () => {
    const repoPath = repo();
    await storeToolValue(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title: "plain", description: "a needle in it" });
    expect(await titlesFound(repoPath, "needle")).toEqual(["plain"]);
  });

  it("folds the case of ASCII letters alone, as SQLite's lower() does", async () => {
    const repoPath = await holding("Done Right", "café");
    expect(await titlesFound(repoPath, "dONE")).toEqual(["Done Right"]);
    expect(await titlesFound(repoPath, "CAF")).toEqual(["café"]);
    expect(await titlesFound(repoPath, "CAFÉ")).toEqual([]);
  });
});

describe("the bead store's table", () => {
  /** The columns of the store's `beads` table, as SQLite lists them. */
  const columns = (sql: SqlStorage): string[] =>
    sql.exec<{ name: string }>("PRAGMA table_info(beads)").toArray().map((column) => column.name);
  const held = (sql: SqlStorage): number => columns(sql).filter((name) => name === "content_hash").length;

  it("gains content_hash where a table made before it lacks it, and keeps one where it has it", async () => {
    const repoPath = repo();
    const created = await storeToolValue<{ id: string }>(gatewayEnv, repoPath, "bead_create", { repo: repoPath, title: "kept" });
    await runInDurableObject(beadStoreStub(gatewayEnv, repoPath), (_store: BeadStore, state) => {
      const sql = state.storage.sql;
      expect(held(sql)).toBe(1);
      // The table as a store made it before cloister-492c08 added the column.
      sql.exec("ALTER TABLE beads DROP COLUMN content_hash");
      expect(held(sql)).toBe(0);
      // A store started on it adds the column; one started again adds none.
      new BeadStore(state, gatewayEnv);
      expect(held(sql)).toBe(1);
      new BeadStore(state, gatewayEnv);
      expect(held(sql)).toBe(1);
    });
    expect((await storedBead(gatewayEnv, repoPath, created.id))?.title).toBe("kept");
  });
});
