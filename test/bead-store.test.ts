// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A repository's bead store answers MCP's `tools/call` for the tools it
// serves (src/beads.ts; ADR-0015, amended 2026-12-22). A request that is not
// one, a method other than tools/call, a tool it does not serve, arguments
// the tool's schema refuses and text no UTF-8 encodes are JSON-RPC errors,
// with the codes JSON-RPC and MCP give them. A tool that runs answers MCP's
// CallToolResult, and its own failure, a bead the store does not hold, is in
// it, with `isError` set and nothing written. A bead it creates has an id of
// its own making, a version 4 UUID. bead_list and bead_search return a page
// at a time, newest first by when each bead was created, and a result that
// stops short gives the cursor the next page starts after. A store started on
// a table made before the table gained `content_hash` adds the column, read
// from the table's columns as SQLite lists them.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { INVALID_PARAMS } from "../src/backends.ts";
import { BeadStore, beadStoreStub } from "../src/beads.ts";
import { toolSchemas } from "../src/generated/tool-schemas.ts";
import { servedToolSchemas } from "../src/tool-schemas/arguments.ts";
import type { Bead, Env } from "../src/types.ts";
import {
  UUID_V4, attestationOf, storeRequest, storeToolCall, storeToolValue, storedBead, storedBeads,
  type BeadPage, type StoreToolResult,
} from "./helpers/bead-store.ts";

const gatewayEnv = env as unknown as Env;

let counter = 0;
const repo = () => `/repos/bead-store-${counter++}-${crypto.randomUUID()}`;
const PEER = `sha256:bead-store-${crypto.randomUUID()}`;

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

/** A property of a tool's arguments, as `tools/list` describes it: text, a list of text, or another value. */
interface ArgumentSchema { type?: string; enum?: unknown[]; items?: { type?: string } }

describe("a bead tool's arguments", () => {
  it("are text the store keeps as it was sent: each tool refuses one that no UTF-8 encodes, whichever argument it is", async () => {
    const repoPath = repo();
    const asked = new Set<string>();
    for (const tool of Object.keys(servedToolSchemas)) {
      const { properties, required } = toolSchemas[tool] as unknown as { properties: Record<string, ArgumentSchema>; required: string[] };
      const whole = Object.fromEntries(required.map((name) => [name, name === "repo" ? repoPath : "x"]));
      for (const [name, schema] of Object.entries(properties)) {
        const text = schema.type === "string" && schema.enum === undefined;
        if (!text && schema.items?.type !== "string") continue;
        const answer = await storeToolCall(gatewayEnv, repoPath, tool, { ...whole, [name]: text ? "a\ud800" : ["a\ud800"] });
        expect(answer.error, `${tool} ${name}`).toEqual({
          code:    INVALID_PARAMS,
          message: `${tool}: invalid arguments: ${text ? name : `${name}.0`}: holds a lone surrogate, which no UTF-8 encodes`,
        });
        asked.add(tool);
      }
    }
    expect([...asked].sort()).toEqual(Object.keys(servedToolSchemas).sort());
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("are read by the tool's schema, which names each problem, and a refused call writes nothing", async () => {
    const repoPath = repo();
    const cases: [string, unknown, string[]][] = [
      ["bead_create", { repo: repoPath }, ["title"]],
      ["bead_create", { repo: repoPath, title: "t", priority: 9, labels: "one" }, ["priority", "labels"]],
      ["bead_update", { repo: repoPath, id: 7 }, ["id"]],
      ["bead_search", { repo: repoPath }, ["query"]],
      ["bead_list", { repo: repoPath, state: "closed" }, ["state"]],
      ["bead_list", { repo: repoPath, cursor: "" }, ["cursor"]],
      ["bead_search", { repo: repoPath, query: "q", cursor: 5 }, ["cursor"]],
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

describe("bead_update and bead_close", () => {
  it("change the bead they name, and answer with its id", async () => {
    const repoPath = repo();
    const bead: Bead = {
      id: "0000cafe", title: "open", description: "", state: "open", priority: 0, labels: [],
      created_at: "2020-09-13 12:26:40", updated_at: "2020-09-13 12:26:40", repo: repoPath,
    };
    await beadStoreStub(gatewayEnv, repoPath).writeBead(bead, await attestationOf(bead, PEER));
    const { id } = bead;
    expect(await storeToolValue(gatewayEnv, repoPath, "bead_update", { repo: repoPath, id, title: "in hand" }))
      .toEqual({ id, updated: true });
    expect(await storedBead(gatewayEnv, repoPath, id)).toMatchObject({ title: "in hand", state: "open" });
    expect(await storeToolValue(gatewayEnv, repoPath, "bead_close", { repo: repoPath, id })).toEqual({ id, closed: true });
    expect(await storedBead(gatewayEnv, repoPath, id)).toMatchObject({ title: "in hand", state: "done" });
  });
});

describe("bead_comment", () => {
  it("writes the comment and the bead's updated_at together", async () => {
    const repoPath = repo();
    const bead: Bead = {
      id: "0000c0de", title: "commented", description: "", state: "open", priority: 0, labels: [],
      created_at: "2020-09-13 12:26:40", updated_at: "2020-09-13 12:26:40", repo: repoPath,
    };
    await beadStoreStub(gatewayEnv, repoPath).writeBead(bead, await attestationOf(bead, PEER));
    expect(await storeToolValue(gatewayEnv, repoPath, "bead_comment", { repo: repoPath, id: bead.id, body: "looks good" }))
      .toEqual({ id: bead.id, commented: true });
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

describe("bead_list and bead_search, a page at a time", () => {
  /** A bead as the orchestrator writes one, created at `created_at`. */
  function bead(repoPath: string, id: string, created_at: string, title = id): Bead {
    return { id, title, description: "", state: "open", priority: 0, labels: [], created_at, updated_at: created_at, repo: repoPath };
  }

  /** The store holding each bead as written, its timestamps included (`writeBead`). */
  async function holding(repoPath: string, beads: readonly Bead[]): Promise<void> {
    const store = beadStoreStub(gatewayEnv, repoPath);
    for (const each of beads) await store.writeBead(each, await attestationOf(each, PEER));
  }

  /** `count` beads with ids of no order, created four to a minute, the first earliest. */
  function created(repoPath: string, count: number, title?: (i: number) => string): Bead[] {
    return Array.from({ length: count }, (_, i) => {
      const id = crypto.randomUUID();
      return bead(repoPath, id, `2020-09-13 12:${String(Math.floor(i / 4)).padStart(2, "0")}:00`, title?.(i) ?? id);
    });
  }

  /** The ids of `beads` newest first: the latest `created_at` first, and in one second the greatest id. */
  function newestFirst(beads: readonly Bead[]): string[] {
    const after = (x: Bead, y: Bead): boolean => x.created_at === y.created_at ? x.id > y.id : x.created_at > y.created_at;
    return [...beads].sort((x, y) => (after(x, y) ? -1 : 1)).map((each) => each.id);
  }

  /** Each page `tool` returns for `args`, following each result's cursor. */
  async function pages(repoPath: string, tool: "bead_list" | "bead_search", args: Record<string, unknown>): Promise<BeadPage[]> {
    const read: BeadPage[] = [];
    let cursor: string | undefined;
    do {
      read.push(await storeToolValue<BeadPage>(gatewayEnv, repoPath, tool, { repo: repoPath, ...args, ...(cursor === undefined ? {} : { cursor }) }));
      cursor = read.at(-1)!.nextCursor;
    } while (cursor !== undefined && read.length < 10);
    return read;
  }

  it("hold every bead once, newest first, and a result that stops short gives the cursor the next page starts after", async () => {
    const repoPath = repo();
    const written = created(repoPath, 100);
    await holding(repoPath, written);
    // One page holds a hundred, so its result gives no cursor.
    const whole = await pages(repoPath, "bead_list", {});
    expect(whole.map((page) => page.beads.length)).toEqual([100]);
    expect(whole[0]!.nextCursor).toBeUndefined();
    expect(whole[0]!.beads.map((each) => each.id)).toEqual(newestFirst(written));

    const oldest = bead(repoPath, crypto.randomUUID(), "2020-09-13 11:59:59");
    await holding(repoPath, [oldest]);
    const read = await pages(repoPath, "bead_list", {});
    expect(read.map((page) => page.beads.length)).toEqual([100, 1]);
    expect(read[0]!.nextCursor).toBe(read[0]!.beads[99]!.id);
    expect(read[1]!.nextCursor).toBeUndefined();
    expect(read.flatMap((page) => page.beads.map((each) => each.id))).toEqual(newestFirst([...written, oldest]));
  });

  it("keep a bead written between two pages on the page it was on", async () => {
    const repoPath = repo();
    const written = created(repoPath, 101);
    await holding(repoPath, written);
    const order = newestFirst(written);
    const first = await storeToolValue<BeadPage>(gatewayEnv, repoPath, "bead_list", { repo: repoPath });
    expect(first.beads.map((each) => each.id)).toEqual(order.slice(0, 100));
    // Written now, each is the newest by updated_at: one on the page read, one on the next.
    for (const id of [order[0]!, order[100]!]) {
      expect(await storeToolValue(gatewayEnv, repoPath, "bead_update", { repo: repoPath, id, title: "written between pages" }))
        .toEqual({ id, updated: true });
    }
    const second = await storeToolValue<BeadPage>(gatewayEnv, repoPath, "bead_list", { repo: repoPath, cursor: first.nextCursor });
    expect(second.beads.map((each) => [each.id, each.title])).toEqual([[order[100]!, "written between pages"]]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("page bead_search's matches by the same order, fifty to a page", async () => {
    const repoPath = repo();
    const matching = created(repoPath, 51, (i) => `needle ${i}`);
    const others = created(repoPath, 3, (i) => `hay ${i}`);
    await holding(repoPath, [...matching, ...others]);
    const read = await pages(repoPath, "bead_search", { query: "needle" });
    expect(read.map((page) => page.beads.length)).toEqual([50, 1]);
    expect(read.flatMap((page) => page.beads.map((each) => each.id))).toEqual(newestFirst(matching));
  });

  it("refuse a cursor that names no bead the store holds, as an argument the tool does not take", async () => {
    const repoPath = repo();
    await holding(repoPath, [bead(repoPath, "held", "2020-09-13 12:00:00")]);
    for (const [tool, args] of [["bead_list", {}], ["bead_search", { query: "held" }]] as const) {
      const answer = await storeToolCall(gatewayEnv, repoPath, tool, { repo: repoPath, ...args, cursor: "absent" });
      expect(answer.error, tool).toEqual({ code: INVALID_PARAMS, message: `${tool}: invalid arguments: cursor: ${repoPath} holds no bead absent` });
    }
    // One that names a bead the store holds is that bead's place in the order.
    expect(await storeToolValue(gatewayEnv, repoPath, "bead_list", { repo: repoPath, cursor: "held" })).toEqual({ beads: [] });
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
