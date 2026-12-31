// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The way an `mcpProxy` backend that names a vault service reaches its
// upstream: the vault makes each of its requests, with the credential the
// service names, at the URL the service declares (ADR-0092). It is asked as its
// own route asks it (src/routes/vault-proxy-route.ts), by the one path a
// credential takes (`CredentialStore.forward`, ADR-0082), so the backend, its
// caller and the gateway's log never hold the credential.
//
// By the route, a peer writes the request and the service's
// `defaultAllowedSubs` admits it. Here the gateway writes it, one MCP message
// to a POST, and the declaration that names the service admits the backend, so
// naming a service opens the route to no peer.

import { INTERNAL_ERROR, JsonRpcInvocationError } from "../../backends.ts";
import { ANONYMOUS_PEER } from "../../routes/roots-state.ts";
import { vaultStore } from "../../routes/vault-do-credential-store.ts";
import type { CredentialStore, DeclaredService } from "../../routes/vault-proxy-credential-store.ts";
import { recordedCall, type MetricEmitter, type ReceiptEmitter } from "../../routes/vault-proxy.ts";
import type { Env } from "../../types.ts";
import { upstreamBase } from "../../../vault/src/inject.ts";
import { upstreamOrigins } from "../../wire/origin.ts";
import type { ServiceRegistry } from "../vault-proxy-services.ts";
import type { MadeFor, Upstream, UpstreamWay } from "./upstream.ts";

/** The vault a gateway asks: the services it declares, which vault holds their credentials, and what records each call. */
export interface GatewayVault {
  readonly services: ServiceRegistry;
  /** The name of the vault (`vaultName`, src/routes/vault-proxy-route.ts), an instance of its own per name (ADR-0021). */
  readonly bundleIdName: string;
  readonly receipts: ReceiptEmitter;
  readonly metrics: MetricEmitter;
}

/** The gateway's vault, as one backend asks it: by the backend's name. */
export interface BackendVault extends GatewayVault {
  readonly backend: string;
}

/**
 * The refusal of a request the vault sent nothing for. It says nothing of the
 * upstream, which was not asked, so the proxy takes it for no answer of the
 * upstream's and does not ask again. Its message is the client's, where the
 * request was a call of a tool.
 */
export class NotSent extends JsonRpcInvocationError {
  constructor(message: string) {
    super(INTERNAL_ERROR, message);
  }
}

/** What is said of a request that got no answer, by what it came to (`VaultOutcome`). */
const NO_ANSWER = {
  unreached: "the vault's request failed before an answer came",
  stopped:   "the vault's request was stopped before an answer came",
  unknown:   "the vault failed, so whether it sent the request is not known",
} as const;

/**
 * The way through the vault service `name`, which the gateway declares and
 * gives a credential (`checkGateway`, ../check.ts). A backend made with no
 * vault, or with one that has no such service, is a defect of what made it.
 */
export function vaultedWay(name: string, vault: BackendVault | undefined): UpstreamWay {
  const service = vault?.services.get(name);
  if (vault === undefined || service === undefined) {
    const made = vault === undefined ? "no vault" : "a vault that has none of that name";
    throw new TypeError(`manifest: a backend names the vault service "${name}", and was made with ${made}`);
  }
  const { upstreamBaseUrl } = service;
  const { bundleIdName } = vault;

  // Who asks, whoever a request is made for: the row the vault is handed admits
  // this caller alone. No peer has the name, since a peer's is its fingerprint.
  const asker = `backend:${vault.backend}`;
  const declared: DeclaredService = {
    ...service,
    defaultAllowedSubs: [asker],
    // The vault appends a path to the base, whose trailing slashes it leaves
    // off. These are they, so a request is made at the base as it is declared.
    upstreamPath: upstreamBaseUrl.slice(upstreamBase(upstreamBaseUrl).length),
  };

  const ask = async (store: CredentialStore, init: RequestInit, madeFor: MadeFor): Promise<Response> => {
    const own = madeFor === "backend";
    if (!own && madeFor.peerFp === ANONYMOUS_PEER) {
      throw new NotSent(
        `a call through the vault is made for the peer its lease names, and this one has no lease, since the gateway's ` +
          `lease gate is open: nothing was sent to the vault service "${name}" (ADR-0092)`,
      );
    }
    // The vault holds this subject to its budget and to the service's rate, so
    // what one peer spends refuses no other, nor what the backend asks for all.
    const subject = own ? asker : madeFor.peerFp;
    const request = new Request(upstreamBaseUrl, init);
    const body = new Uint8Array(await request.arrayBuffer());
    const outcome = await recordedCall({
      // A receipt names the peer a call was made for, and a backend is no peer.
      ...(own ? {} : { receipts: vault.receipts }),
      metrics:          vault.metrics,
      peerFp:           subject,
      cfg:              service,
      upstreamPath:     declared.upstreamPath,
      requestSizeBytes: body.byteLength,
      request: () => store.forward(subject, name, asker, new Request(request, { body }), declared),
    });
    if (outcome.kind === "answered") return outcome.response;
    if (outcome.kind === "refused") throw await notSent(name, outcome.response, own ? `backend "${vault.backend}"` : "this caller");
    throw new Error(NO_ANSWER[outcome.kind]);
  };

  return {
    upstream(env: Env): Upstream | null {
      const store = vaultStore(env, bundleIdName);
      return store === null ? null : { fetch: (init, madeFor) => ask(store, init, madeFor) };
    },
    missing: `no vault is bound (VAULT_STORE) to ask its service "${name}" through`,
    named:   { vaultService: name },
    origins: (env) => (vaultStore(env, bundleIdName) === null ? [] : upstreamOrigins(upstreamBaseUrl)),
  };
}

/**
 * The refusal of what the vault refused with `response`, sending nothing. A
 * caller that has spent its budget, or the service's rate, is told when to try
 * again. Any other reason, such as a secret that was not given, is the
 * operator's to mend, and the vault logs it.
 */
async function notSent(name: string, response: Response, caller: string): Promise<NotSent> {
  await response.body?.cancel();
  const after = response.headers.get("retry-after");
  return new NotSent(
    response.status === 429 && after !== null
      ? `vault service "${name}" takes no more calls from ${caller} for now: try again in ${after} ${after === "1" ? "second" : "seconds"}`
      : `the vault sent nothing to its service "${name}": it refused the request (HTTP ${response.status}), and the gateway's log says why`,
  );
}
