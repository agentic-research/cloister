/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// published-actor — what the gateway publishes of itself. `declaredActor`
// reads the actor the declaration names, whose key is the one its fingerprint
// names, and `unpublished` answers for settings that name none and for epochs
// that cannot be read. The routes that publish an actor hold what they publish
// of it
// (test/routes/well-known.test.ts, test/routes/well-known-identity.test.ts,
// test/routes/ca-bundle.test.ts).
import { describe, it, expect, vi } from "vitest";
import { ActorConfigError } from "../../src/routes/actor-fingerprint.ts";
import { EpochsUnavailableError, declaredActor, unpublished } from "../../src/routes/published-actor.ts";
import { ReceiptConfigError } from "../../src/routes/receipt-emitter.ts";
import { CaUnavailableError } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import {
  ACTOR_FINGERPRINT,
  ACTOR_KEY,
  ACTOR_KEY_B64,
  ACTOR_KEY_B64URL,
  MISCONFIGURED_ACTORS,
  OTHER_FINGERPRINT,
  OTHER_KEY,
  OTHER_KEY_B64URL,
} from "../helpers/actor.ts";

/** A gateway whose declaration gives its actor `fingerprint`. */
function declaring(fingerprint: string): Gateway {
  return {
    metadata: { name: "cloister-test", version: "0.0.0" },
    actor: { fingerprint, algorithm: "ed25519", pubkeyBinding: "INTERLACE_MASTER_PUBKEY", attestationRepo: "", tunnelEndpoint: "" },
    policy: { maxCertLifetimeSeconds: 300, requireInterlock: false, minAlgorithm: "ed25519" },
    routes: [],
  };
}

/** An environment that gives `values`. */
const giving = (values: Record<string, unknown>) => values as unknown as Env;

/** What `run` throws, or a failure when it returns. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("it answered");
}

describe("declaredActor", () => {
  it("reads the key its binding writes as its 32 bytes, in either alphabet, padded or not, with the whitespace a file leaves", async () => {
    for (const written of [ACTOR_KEY_B64, ACTOR_KEY_B64URL, ACTOR_KEY_B64.slice(0, -1), `${ACTOR_KEY_B64URL}=`, `${ACTOR_KEY_B64}\n`]) {
      const actor = await declaredActor(declaring(ACTOR_FINGERPRINT), giving({ INTERLACE_MASTER_PUBKEY: written }));
      expect(actor, JSON.stringify(written)).toEqual({ fingerprint: ACTOR_FINGERPRINT, masterPublicKey: ACTOR_KEY, algorithm: "ed25519" });
    }
  });

  it("reads the fingerprint INTERLACE_ACTOR_FP gives where the declaration gives none, and the key that one names", async () => {
    const env = giving({ INTERLACE_ACTOR_FP: OTHER_FINGERPRINT, INTERLACE_MASTER_PUBKEY: OTHER_KEY_B64URL });
    expect(await declaredActor(declaring(""), env)).toEqual({
      fingerprint: OTHER_FINGERPRINT, masterPublicKey: OTHER_KEY, algorithm: "ed25519",
    });
  });

  it.each([
    ["names no text", {}],
    ["is empty", { INTERLACE_MASTER_PUBKEY: "" }],
    ["is null, which workerd binds for a variable its process lacks (ADR-0090 §5)", { INTERLACE_MASTER_PUBKEY: null }],
  ])("gives the fingerprint with no key while its binding %s", async (_what, values) => {
    expect(await declaredActor(declaring(ACTOR_FINGERPRINT), giving(values))).toEqual({
      fingerprint: ACTOR_FINGERPRINT, masterPublicKey: null, algorithm: "ed25519",
    });
  });

  it("gives no actor while nothing gives a fingerprint, and reads no key", async () => {
    expect(await declaredActor(declaring(""), giving({ INTERLACE_MASTER_PUBKEY: "not a key!" }))).toBeNull();
  });

  it.each(MISCONFIGURED_ACTORS)("refuses %s, naming the setting", async (_what, { declared, env, message, unsaid }) => {
    const refused = await declaredActor(declaring(declared), giving(env)).then(
      () => { throw new Error("it gave an actor"); },
      (error: unknown) => error as Error,
    );
    expect(refused).toBeInstanceOf(ActorConfigError);
    expect(refused.message).toBe(message);
    for (const text of unsaid) expect(refused.message.includes(text), text).toBe(false);
  });
});

describe("unpublished", () => {
  it.each([
    ["run_misconfigured", new ReceiptConfigError("a run's setting"), {}],
    ["run_misconfigured", new CaUnavailableError("a run's setting"), {}],
    ["actor_misconfigured", new ActorConfigError("the actor's setting"), {}],
    ["epochs_unavailable", new EpochsUnavailableError("the epochs", { cause: new TypeError("why") }), { cause: { type: "TypeError", message: "why" } }],
  ])("answers a 503 that says %s, not to be cached, and logs the error under the page's name", async (outcome, thrown, more) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = unpublished(thrown, "a_page");
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: outcome });
      expect(error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([
        { target: "a_page", op: "publish_actor", outcome, err: { type: thrown.name, message: thrown.message, ...more } },
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it.each([
    ["a TypeError", () => new TypeError("not a setting")],
    ["an Error of no class of its own", () => new Error("not a setting")],
    ["a value that is no Error", () => "not a setting"],
  ])("throws %s again, as it says nothing of what the gateway publishes, and logs nothing", (_what, make) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const thrown = make();
      expect(thrownBy(() => unpublished(thrown, "well_known"))).toBe(thrown);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
