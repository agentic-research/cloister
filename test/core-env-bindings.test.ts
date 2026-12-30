// A binding the gateway reads by a name it does not know, which its declaration
// or a configuration value gives (`bindingNamed`, src/core-env.ts).

import { describe, expect, it } from "vitest";
import { bindingEndpoint, bindingNamed, bindingText, type CoreEnv } from "../src/core-env.ts";

const PEER = { fetch: async () => new Response("answered") };

/** An environment that binds a value at each of these names. A Worker's config may leave a binding's name out, and workerd binds it at the empty one. */
const env = { TEXT: "a text", BLANK: "", PEER, "": "a text with no name" } as unknown as CoreEnv;

describe("a binding read by the name a declaration gives", () => {
  it("is what the environment binds at the name, of whatever kind", () => {
    expect(bindingNamed(env, "TEXT")).toBe("a text");
    expect(bindingNamed(env, "PEER")).toBe(PEER);
    expect(bindingNamed(env, "NOTHING")).toBeUndefined();
  });

  it("is none where the declaration gives no name, whatever the environment binds", () => {
    expect(bindingNamed(env, "")).toBeUndefined();
    expect(bindingText(env, "")).toBeUndefined();
  });

  it("is of the kind it is read as, or none", () => {
    expect(bindingText(env, "TEXT")).toBe("a text");
    expect(bindingText(env, "BLANK")).toBeUndefined();
    expect(bindingText(env, "PEER")).toBeUndefined();
    expect(bindingEndpoint(env, "PEER")).toBe(PEER);
    expect(bindingEndpoint(env, "TEXT")).toBeUndefined();
  });
});
