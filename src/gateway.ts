// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's Worker, built from a declaration (ADR-0090).
//
// The route table is not written in code. `cloister cluster generate` renders
// it from a cluster directory's cluster.toml and cluster.lock.toml into
// gateway/gateway.json, and each entry hands it to `gatewayHandler`, which
// reads it through the one function every declaration goes through
// (`readGatewayDeclaration`): a declaration it refuses stops the Worker before
// it serves. The two entries differ only in where the declaration comes from:
//
//   - on workerd (src/index.ts), from the config the cluster directory's
//     gateway/ gives it: the rendered config embeds gateway.json as a binding
//     (`renderedDeclaration`, §2);
//   - on Cloudflare (src/cloudflare.ts), from the repository's
//     gateway/gateway.json, built into the Worker with its code.

import type { Env } from "./types.ts";
import { dialledAuthorities } from "./core-env.ts";
import { Router } from "./router.ts";
import { instantiate } from "./manifest/runtime.ts";
import { readGatewayDeclaration } from "./manifest/declaration.ts";
import { toolSchemas } from "./generated/tool-schemas.ts";

/** The Worker's handler for `declaration`, read and instantiated once. */
export function gatewayHandler(declaration: unknown): ExportedHandler<Env> {
  const router = new Router(instantiate(readGatewayDeclaration(declaration, toolSchemas)));
  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      return router.handle(request, env, ctx);
    },
  };
}

/** The bindings a rendered config gives the gateway's Worker (cli/lib/cluster/gateway-config.mjs). */
export type RenderedBindings = Pick<Env, "CLOISTER_GATEWAY" | "CLOISTER_TEMPLATE_RENDERED" | "CLOISTER_TEMPLATE_BUILT" | "CLOISTER_AUTHORITIES">;

/**
 * The declaration a rendered config gives the gateway's Worker on workerd,
 * once the config is shown to fit the image's code (ADR-0090 §6).
 *
 * A config is rendered from config.capnp, the template, and the code it runs
 * was built from one too. The template is where the Worker's bindings and
 * Durable Object namespaces are written, so code built from one template may
 * read a binding a config rendered from another does not give it. Each says
 * which template it came from, as the digest of its bytes, and the Worker
 * refuses to start when the two differ, naming both. It refuses too when a
 * binding is missing: the config was not rendered by `cloister cluster
 * generate`.
 *
 * It reads one value the placement gives, too: CLOISTER_AUTHORITIES, the
 * authority the host dials each of the Worker's bindings at (ADR-0075 §18).
 * Without it every request through a connection would name a host the peer
 * was not dialled by, so the Worker refuses to start when the variable is
 * unset or is not what a placement writes. The other value a placement gives,
 * CLOISTER_NAMES, is read with each request (./routes/gateway-names.ts):
 * unset, it names nothing.
 *
 * Throws; workerd stops at start, before it serves.
 */
export function renderedDeclaration(env: RenderedBindings): unknown {
  const rendered = env.CLOISTER_TEMPLATE_RENDERED;
  const built = env.CLOISTER_TEMPLATE_BUILT;
  if (env.CLOISTER_GATEWAY === undefined || typeof rendered !== "string" || typeof built !== "string") {
    throw new Error(
      "the gateway's workerd config gives its Worker no CLOISTER_GATEWAY, CLOISTER_TEMPLATE_RENDERED or " +
        "CLOISTER_TEMPLATE_BUILT binding, so it is not one `cloister cluster generate` rendered: serve the " +
        "cluster directory's gateway/config.capnp, which it writes from cluster.toml (ADR-0090 §2)",
    );
  }
  if (rendered !== built) {
    throw new Error(
      `the gateway's workerd config was rendered from template ${rendered}, and this image's code was built from ` +
        `template ${built}. The template says which bindings and Durable Objects the code is given, so the two ` +
        "must be one: run `cloister cluster generate` with the cloister this image was built from (ADR-0090 §6)",
    );
  }
  const authorities = env.CLOISTER_AUTHORITIES;
  if (authorities === undefined) {
    throw new Error(
      "the gateway's workerd config gives its Worker no CLOISTER_AUTHORITIES binding, so it was rendered before the " +
        "placement gave the authority of each address: run `cloister cluster generate` (ADR-0075 §18)",
    );
  }
  if (authorities === null) {
    throw new Error(
      "CLOISTER_AUTHORITIES is not set in the environment of the gateway's host. The placement that starts the host " +
        "sets it: a JSON object from the name of each binding that leaves the host to the authority its address gives, " +
        "`{}` when none does. A host started by hand sets it too (ADR-0075 §18)",
    );
  }
  dialledAuthorities(authorities);
  return env.CLOISTER_GATEWAY;
}
