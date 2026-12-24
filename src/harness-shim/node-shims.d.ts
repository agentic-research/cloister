// Minimal ambient declarations for the Node built-ins the harness shim uses.
//
// The shim is a host-side Node program that lives outside the workers tsconfig
// (which types globals via @cloudflare/workers-types, not @types/node). Rather
// than add @types/node — which fights this repo's pinned-pnpm store — we declare
// exactly the surface the shim (`index.ts`, `main.ts`, `certificate-source.ts`) touches. Web APIs (fetch, Headers, Response,
// crypto, ReadableStream, TextEncoder, atob/btoa) come from `lib: ["DOM"]` in
// this directory's tsconfig. Runtime correctness is proven by the smoke run in
// README.md, not just tsc. Per cloister-caab2d.

declare module "node:http" {
  export interface IncomingMessage {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    // A chunk is a Buffer, which is a Uint8Array: Node's Buffer subclasses it.
    on(event: "data", cb: (chunk: Uint8Array) => void): void;
    on(event: "end", cb: () => void): void;
    on(event: "error", cb: (err: unknown) => void): void;
  }
  export interface ServerResponse {
    statusCode: number;
    setHeader(name: string, value: string): void;
    end(chunk?: string | Uint8Array): void;
  }
  export interface Server {
    listen(port: number, host: string, cb: () => void): Server;
  }
  export function createServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;
}

// The certificate command a shim may be given (certificate-source.ts): run
// with no arguments, its standard output read, its standard error the shim's.
declare module "node:child_process" {
  export interface ChildProcess {
    stdout: { on(event: "data", cb: (chunk: Uint8Array) => void): void };
    once(event: "error", cb: (error: Error) => void): void;
    once(event: "close", cb: (code: number | null, signal: string | null) => void): void;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options: { stdio: readonly ["ignore", "pipe", "inherit"] },
  ): ChildProcess;
}

// A certificate the shim is given, read for the key it names and its window
// (certificate-source.ts).
declare module "node:crypto" {
  // The actor fingerprint a receipt names unless one is pinned: SHA-256 of
  // the key that signs it (index.ts).
  export interface Hash {
    update(data: Uint8Array): Hash;
    digest(): Uint8Array;
  }
  export function createHash(algorithm: "sha256"): Hash;
  export interface KeyObject {
    asymmetricKeyType?: string;
    export(options: { format: "jwk" }): { x?: string };
  }
  export class X509Certificate {
    constructor(der: Uint8Array);
    readonly publicKey: KeyObject;
    readonly validFromDate: Date;
    readonly validToDate: Date;
  }
}

// The certificate command is named by its absolute path (index.ts).
declare module "node:path" {
  export function isAbsolute(path: string): boolean;
}

declare module "node:stream" {
  export class Readable {
    static fromWeb(stream: unknown): Readable;
    pipe(dest: unknown): unknown;
  }
}

// Node's Buffer, as the shim uses it: `concat` copies the chunks it is given
// into one new Buffer, a Uint8Array over an ArrayBuffer.
declare const Buffer: {
  concat(list: readonly Uint8Array[]): Uint8Array<ArrayBuffer>;
};

// A run starts the shim with a Node IPC channel, which Node gives the process
// as `send` and its "message" and "disconnect" events (main.ts).
declare const process: {
  env: Record<string, string | undefined>;
  send: ((message: unknown, callback: (error: Error | null) => void) => boolean) | undefined;
  on(event: "message", listener: (message: unknown) => void): void;
  on(event: "disconnect", listener: () => void): void;
  exit(code: number): never;
};
