// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ambient type declaration for the part of `node:util` the gateway imports.
//
// workerd ships `node:util` under `nodejs_compat`, which wrangler.toml and
// the gateway's workerd config both set, and the bundle leaves the import to
// the runtime. The gateway's types come from @cloudflare/workers-types, which
// declares no Node module, and @types/node is not installed (see
// src/harness-shim/node-shims.d.ts), so this declares the surface used, as
// Node documents it.
//
// Used by `src/wire/media-type.ts`, which reads a Content-Type with
// `MIMEType`, WHATWG MIME Sniffing's "parse a MIME type".

declare module "node:util" {
  /** A MIME type, parsed: the constructor throws on a text that is not one. */
  export class MIMEType {
    constructor(input: string);
    /** The type and subtype, `type/subtype`, each lowercased. */
    readonly essence: string;
  }
}
