// Minimal ambient declarations for the Node built-ins the harness shim uses.
//
// The shim is a host-side Node program that lives outside the workers tsconfig
// (which types globals via @cloudflare/workers-types, not @types/node). Rather
// than add @types/node — which fights this repo's pinned-pnpm store — we declare
// exactly the surface that the shim's files, which this directory's tsconfig
// lists, touch. Web APIs (Headers, URL, AbortController, crypto, TextEncoder,
// atob/btoa) come from `lib: ["DOM"]` there. Runtime correctness is proven by
// the smoke run in README.md, not just tsc. Per cloister-caab2d.

declare module "node:http" {
  // A message a server or a client was sent: a stream of its content, whose
  // parts are Buffers, which are Uint8Arrays.
  export interface IncomingMessage extends AsyncIterable<Uint8Array> {
    method?: string;
    url?: string;
    // The headers whose value is a list of lines are not among those read here.
    headers: Record<string, string | undefined>;
    // Each header line's name, then its value, as they arrived.
    rawHeaders: string[];
    // What ended the stream before the message was whole, once something has.
    errored: Error | null;
    on(event: "error", cb: (error: Error) => void): void;
  }
  // The message that answers a client's request, which alone has a status.
  // (Node's own types declare it as an IncomingMessage.)
  export interface Answer extends IncomingMessage {
    statusCode: number;
  }
  export interface ServerResponse {
    statusCode: number;
    setHeader(name: string, value: string): void;
    writeHead(status: number, headerLines: string[]): void;
    write(chunk: Uint8Array): void;
    end(chunk?: string | Uint8Array): void;
    on(event: "close", cb: () => void): void;
  }
  export interface Server {
    listen(port: number, host: string, cb: () => void): Server;
  }
  export function createServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;
  export interface ClientRequest {
    appendHeader(name: string, value: string): void;
    on(event: "response", cb: (answer: Answer) => void): this;
    on(event: "error", cb: (error: Error) => void): this;
    end(content: Uint8Array): void;
  }
  export interface AgentOptions {
    timeout?: number;
  }
  export class Agent {
    constructor(options: AgentOptions);
    options: AgentOptions;
  }
  export const globalAgent: Agent;
  export function request(
    url: string,
    options: { method: string; agent: Agent; signal: AbortSignal | undefined },
  ): ClientRequest;
}

declare module "node:https" {
  export { Agent, globalAgent, request } from "node:http";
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
  // the key that signs it (index.ts). The gateway's type-check reads this
  // file too, and src/storage/canonical.ts hashes content by its parts with
  // this, under workerd's `nodejs_compat`.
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

// The file the shim keeps the receipts it verifies in (receipt-log.ts): opened
// to append, a line written whole at a time, and synced to the disk after each.
declare module "node:fs" {
  export interface Stats {
    readonly size: number;
    isFile(): boolean;
  }
  export function openSync(path: string, flags: "a+", mode: number): number;
  export function fstatSync(fd: number): Stats;
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  export function writeSync(fd: number, buffer: Uint8Array): number;
  // With a null position, a file opened to append is written at its end.
  export function write(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: null,
    callback: (error: Error | null, written: number) => void,
  ): void;
  export function fdatasync(fd: number, callback: (error: Error | null) => void): void;
  export function closeSync(fd: number): void;
}

// The certificate command and the receipt log are named by their absolute
// paths (index.ts).
declare module "node:path" {
  export function isAbsolute(path: string): boolean;
}

declare module "node:stream" {
  export function pipeline(
    from: import("node:http").IncomingMessage,
    to: import("node:http").ServerResponse,
    ended: (error: Error | null | undefined) => void,
  ): void;
}

// The longest a string can be, which bounds a line of a receipt log
// (kept-receipt.ts).
declare module "node:buffer" {
  export const constants: { MAX_STRING_LENGTH: number };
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
