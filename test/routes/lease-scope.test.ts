/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import vectors from "../../interlace-spec/0.2.0-draft/test-vectors/scopes.json";
import { ERR_SCOPE_DENIED } from "../../src/routes/lease-middleware.ts";
import { covers, needText, readScope, scopeOf, valueText, type Scope } from "../../src/routes/lease-scope.ts";
import { McpEdgeRoute, requestNeed } from "../../src/routes/mcp.ts";
import type { Env } from "../../src/types.ts";
import { testAuthority, type TestAuthority } from "../helpers/lease-cert.ts";
import { signedRequest, GOLDEN_GATEWAY } from "../helpers/signed-request.ts";

// interlace-spec 0.2.0-draft SCOPES.md §7: the scope grammar's vectors. Each
// list runs whole, so a vector added to the file is a test: `read`, `covers`
// and `values` through the grammar (src/routes/lease-scope.ts), and `needs`
// through the edge, both what it computes a request needs and what it admits.

interface ReadVector   { readonly text: string; readonly kind?: string; readonly components?: readonly string[]; readonly refused?: string }
interface CoversVector { readonly granted: string; readonly needed: string; readonly covers: boolean }
interface ValueVector  { readonly value: string; readonly text: string | null }
interface NeedVector   { readonly message: { readonly jsonrpc: string; readonly id?: number; readonly method: string; readonly params?: unknown }; readonly need: string | null }

const READ:   readonly ReadVector[]   = vectors.read;
const COVERS: readonly CoversVector[] = vectors.covers;
const VALUES: readonly ValueVector[]  = vectors.values;
const NEEDS:  readonly NeedVector[]   = vectors.needs;

/** Rows for `it.each`: a title JSON writes, so a vector's lone surrogate is named by its escape, and the vector. */
function rows<T>(list: readonly T[], title: (vector: T) => string): [string, T][] {
  return list.map((vector) => [title(vector), vector]);
}

function scope(text: string): Scope {
  const reading = readScope(text);
  if (!reading.ok) throw new Error(`the vector names ${JSON.stringify(text)}, which is no scope: ${reading.refusal}`);
  return reading.scope;
}

function needTitle(vector: NeedVector): string {
  const kind = vector.message.id === undefined ? "notification" : "request";
  return `${JSON.stringify(vector.message)} (a ${kind}) needs ${vector.need ?? "a valid lease alone"}`;
}

describe("the scope grammar's vectors (SCOPES.md §7)", () => {
  it.each(rows(READ, (v) => `reads ${JSON.stringify(v.text)}`))("%s", (_title, vector) => {
    const reading = readScope(vector.text);
    if (vector.refused !== undefined) {
      expect(reading).toMatchObject({ ok: false, rule: vector.refused });
    } else {
      if (!reading.ok) throw new Error(`refused: ${reading.refusal}`);
      expect({ text: reading.scope.text, kind: reading.scope.kind, components: reading.scope.components })
        .toEqual({ text: vector.text, kind: vector.kind, components: vector.components });
    }
  });

  it.each(rows(COVERS, (v) => `${v.granted} ${v.covers ? "covers" : "does not cover"} ${v.needed}`))("%s", (_title, vector) => {
    expect(covers(scope(vector.granted), scope(vector.needed))).toBe(vector.covers);
  });

  it.each(rows(VALUES, (v) => `spells ${JSON.stringify(v.value)} as ${JSON.stringify(v.text)}`))("%s", (_title, vector) => {
    expect(valueText(vector.value)).toBe(vector.text);
    // A scope names the value by its spelling, and a value with none names
    // every value at its place.
    expect(scopeOf("tool", [vector.value, undefined]).text).toBe(`tool:${vector.text ?? "*"}:*`);
  });

  it.each(rows(NEEDS.filter((v) => v.message.id !== undefined), needTitle))("%s", (_title, vector) => {
    expect(needText(requestNeed(vector.message.method, vector.message.params))).toBe(vector.need);
  });
});

describe("a value's spelling (SCOPES.md §2)", () => {
  // A value of each ASCII character, and values UTF-8 writes in two, three
  // and four octets, and ones the grammar's delimiters are in.
  const SAMPLES = [
    ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
    "\u00e9", "\u20ac", "\u{1F600}", "a/b", "caf\u00e9:%2A", "*", "tool:*:*",
  ];

  it("is read back as the value it spells, by RFC 3986's percent-decoding, and as one component", () => {
    for (const value of SAMPLES) {
      const text = valueText(value);
      if (text === null) throw new Error(`no spelling for ${JSON.stringify(value)}`);
      expect(decodeURIComponent(text)).toBe(value);
      const reading = readScope(`tool:${text}:*`);
      if (!reading.ok) throw new Error(`the spelling of ${JSON.stringify(value)} is refused: ${reading.refusal}`);
      expect(reading.scope.components).toEqual([text, "*"]);
    }
  });

  it("writes an ASCII character as itself exactly when it is unreserved (RFC 3986 §2.3) or \"/\"", () => {
    const ITSELF = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~/";
    for (let code = 0; code < 128; code++) {
      const character = String.fromCharCode(code);
      const escaped = `%${"0123456789ABCDEF"[code >> 4]}${"0123456789ABCDEF"[code & 0xF]}`;
      expect(valueText(character)).toBe(ITSELF.includes(character) ? character : escaped);
    }
  });

  it("names a scope the grammar reads, of the kind's arity, and refuses a call with another", () => {
    expect(scopeOf("disclosure", ["sha256:abc"]).text).toBe("disclosure:sha256%3Aabc");
    expect(scopeOf("vault", ["proxy", 7]).text).toBe("vault:proxy:*");
    expect(() => scopeOf("oci", ["write"] as unknown as [unknown, unknown])).toThrow(/2 components/);
  });
});

describe("what the edge admits (SCOPES.md §4)", () => {
  // An authority made for the test. The edge reads its master as the dev CA
  // bundle's (ADR-0042), at the epoch its certificates carry, and runs the
  // whole lease pipeline against it.
  let authority: TestAuthority;
  let gated: Env;

  beforeAll(async () => {
    authority = await testAuthority();
    gated = { ...env, CLOISTER_MODE: "dev", DEV_CA_MASTER: authority.masterPubkeyB64Std, DEV_CA_EPOCH: "7" } as Env;
  });

  beforeEach(async () => {
    const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("DELETE FROM seen_nonces");
      state.storage.sql.exec("DELETE FROM peer_lease_counters");
    });
  });

  // A scope no message to /mcp needs: a disclosure scope covers no tool.
  const NO_TOOL = "disclosure:nobody";

  /** `message`, signed under a certificate whose scope is `scope`, as the edge answers it. */
  async function send(message: NeedVector["message"], scopeText: string): Promise<Response> {
    const { request } = await signedRequest({
      body: new TextEncoder().encode(JSON.stringify(message)),
      tsMs: Date.now(),
      certB64: await authority.mint({ scope: scopeText }),
    });
    return new McpEdgeRoute([], GOLDEN_GATEWAY).handle(request, gated, createExecutionContext());
  }

  /** The lease refusal an answer is, or null for one the gate let through. */
  async function refusalOf(answer: Response): Promise<{ status: number; id: unknown; code: unknown; message: unknown } | null> {
    if (answer.status !== 401 && answer.status !== 403 && answer.status !== 503) return null;
    const body = await answer.json() as { id?: unknown; error?: { code?: unknown; message?: unknown } };
    return { status: answer.status, id: body.id, code: body.error?.code, message: body.error?.message };
  }

  it.each(rows(NEEDS, needTitle))("%s", async (_title, vector) => {
    // A lease whose scope is the need is admitted; one whose scope covers no
    // tool is admitted only where the need is a valid lease alone.
    expect(await refusalOf(await send(vector.message, vector.need ?? NO_TOOL))).toBeNull();
    if (vector.need !== null) {
      // The need is its message's, so the refusal answers that message.
      expect(await refusalOf(await send(vector.message, NO_TOOL)))
        .toMatchObject({ status: 403, id: vector.message.id, code: ERR_SCOPE_DENIED });
    }
  });

  it("refuses a certificate whose scope the grammar does not read as unauthenticated, naming the rule it breaks", async () => {
    const answer = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "bead_create:/repos/foo");
    expect(await refusalOf(answer)).toEqual({
      status:  401,
      id:      null,
      code:    -32001,
      message: "cert scope is not a scope: its kind is none of tool, disclosure, oci, vault",
    });
  });
});
