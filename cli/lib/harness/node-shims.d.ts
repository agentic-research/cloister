// Minimal ambient declarations for the Node built-ins the launch pipeline uses.
//
// Same approach and same reason as src/harness-shim/node-shims.d.ts: rather
// than add @types/node — which fights this repo's pinned-pnpm store — declare
// exactly the surface these files touch. Web APIs (fetch) come from
// `lib: ["DOM"]` in this directory's tsconfig.
//
// Narrower than @types/node is the point, not a compromise: the pipeline is
// supposed to touch a small, named set of Node capabilities, and a surface that
// has to be declared here is one somebody has to justify adding.

declare module "node:child_process" {
  export interface ChildProcess {
    kill(signal?: string): boolean;
    on(event: "exit" | "close" | "error", cb: (...args: any[]) => void): void;
    // A run hears each child's end from the moment it starts it, and waits for
    // a stopped one to end (../child-processes.mjs).
    once(event: "exit" | "close" | "error", cb: (...args: any[]) => void): void;
    off(event: "exit", cb: (...args: any[]) => void): void;
    exitCode: number | null;
    signalCode: string | null;
    pid?: number;
    // The mint's output, which a run reads (`runInGroup`).
    stdout: { setEncoding(encoding: string): void; on(event: "data", cb: (text: string) => void): void } | null;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: Record<string, unknown>,
  ): ChildProcess;
  // ensureWorkerArtifacts (cli/lib/dev/worker-artifacts.mjs) builds the
  // Worker's wasm with cargo before the router starts (cloister-1b92fa).
  export function spawnSync(
    command: string,
    args: readonly string[],
    options?: Record<string, unknown>,
  ): { status: number | null; error?: Error };
}

// The pinned-release fetch (cli/lib/runtime/llo-release.mjs), which
// ensureWorkerArtifacts reaches for the Worker's wasm, writes a verified asset
// to a private file of this process, sets its mode, and renames it into the
// cache: `writeFileSync` with bytes and options, `chmodSync`, `renameSync`,
// `randomBytes`, `arch` and `process.pid` below are its.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string;
  export function readFileSync(path: string): Uint8Array<ArrayBuffer>;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: { mode?: number; flag?: string }): void;
  export function chmodSync(path: string, mode: number): void;
  export function renameSync(from: string, to: string): void;
  export function rmSync(path: string, options?: { force?: boolean; recursive?: boolean }): void;
  export function existsSync(path: string): boolean;
  export function readdirSync(path: string): string[];
  // ./run-filesystem.mjs tells two names of one directory apart by the file
  // each names, its device and inode, read whole as bigints.
  export function statSync(path: string, options: { bigint: true }): { dev: bigint; ino: bigint; isDirectory(): boolean };
  // ./launch.mjs reads the size of a run's receipt log once its shim stops,
  // and ../executable.mjs whether a name is a file's.
  export function statSync(path: string): { isDirectory(): boolean; isFile(): boolean; size: number };
  // ../dev/wrangler-config.mjs reads whether a name is a file, and nothing
  // where it names none (ENOENT, ENOTDIR), as wrangler reads a config's name.
  export function statSync(path: string, options: { throwIfNoEntry: false }): { isFile(): boolean } | undefined;
  export function realpathSync(path: string): string;
  // The platform's realpath(3), which also writes each name in the case the
  // volume stores it.
  export namespace realpathSync {
    function native(path: string): string;
  }
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function lstatSync(path: string): { isSymbolicLink(): boolean };
  export function accessSync(path: string, mode?: number): void;
  export const constants: { X_OK: number };
  // ../dev/wrangler-env-files.mjs gives wrangler's reader a file under no
  // name: made in a directory of its own, written at positions, and closed.
  export function mkdtempSync(prefix: string): string;
  export function openSync(path: string, flags: string, mode?: number): number;
  export function writeSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  export function closeSync(fd: number): void;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex"): string;
    digest(): Uint8Array;
  }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
  export function randomUUID(): string;
  // The run's receipt signer compares the credential it is sent with the
  // run's in constant time (./receipt-signer.mjs).
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

// The run's receipt signer listens on the host's loopback address, for the
// run's gateway alone (./receipt-signer.mjs).
declare module "node:http" {
  export interface IncomingMessage {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    // A chunk is a Buffer, which is a Uint8Array: Node's Buffer subclasses it.
    on(event: "data", cb: (chunk: Uint8Array) => void): void;
    off(event: "data", cb: (chunk: Uint8Array) => void): void;
    once(event: "end", cb: () => void): void;
    off(event: "end", cb: () => void): void;
    once(event: "error", cb: (error: unknown) => void): void;
    pause(): void;
  }
  export interface ServerResponse {
    readonly headersSent: boolean;
    writeHead(status: number, headers: Record<string, string>): void;
    end(body: Uint8Array): void;
    destroy(): void;
  }
  export interface Server {
    listen(options: { host: string; port: number }, cb: () => void): void;
    address(): { port: number } | string | null;
    once(event: "error", cb: (error: unknown) => void): void;
    off(event: "error", cb: (error: unknown) => void): void;
    close(cb?: (error?: Error) => void): void;
    closeAllConnections(): void;
    unref(): void;
  }
  export function createServer(
    options: { requestTimeout: number; headersTimeout: number; connectionsCheckingInterval: number },
    handler: (request: IncomingMessage, response: ServerResponse) => void,
  ): Server;
}

// The port check (cli/lib/ports.mjs) binds a port and lets it go.
declare module "node:net" {
  export interface Server {
    once(event: "error", cb: (error: Error & { code?: string }) => void): void;
    listen(address: { host: string; port: number }, cb: () => void): void;
    close(cb: () => void): void;
  }
  export function createServer(onConnection: (client: { destroy(): void }) => void): Server;
}

// A media type is read by the MIME grammar (./receipt-signer.mjs, and
// src/wire/media-type.ts, which comes with the signer's paths).
declare module "node:util" {
  export class MIMEType {
    constructor(input: string);
    readonly essence: string;
  }
}

// The run's authority tells a commitment's bytes from others
// (./dev-authority.mjs), and the reader of a receipt log bounds a line by the
// longest a string can be (src/harness-shim/kept-receipt.ts).
declare module "node:buffer" {
  export const Buffer: { compare(a: Uint8Array, b: Uint8Array): number };
  export const constants: { MAX_STRING_LENGTH: number };
}

declare module "node:os" {
  export const devNull: string;
  // A signal's number, which the status a signal ends a command with is 128 plus.
  export const constants: { signals: Record<string, number> };
  export function homedir(): string;
  export function platform(): string;
  export function arch(): string;
  export function tmpdir(): string;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function basename(path: string): string;
  export const delimiter: string;
}

// A run's waits end when the run does (`launchSession`).
declare module "node:timers/promises" {
  export function setTimeout<T>(ms: number, value?: T, options?: { signal?: AbortSignal }): Promise<T>;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

// A command hears a request to stop: a signal, or a standard stream it can no
// longer write (../child-processes.mjs).
interface ShimStream {
  write(s: string, done?: () => void): void;
  on(event: "error", cb: (error: { code?: string }) => void): void;
  off(event: "error", cb: (error: { code?: string }) => void): void;
  listenerCount(event: "error"): number;
}

declare const process: {
  getuid?(): number;
  pid: number;
  kill(pid: number, signal?: string | number): void;
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  cwd(): string;
  exit(code?: number): never;
  stderr: ShimStream;
  stdout: ShimStream;
  on(event: string, cb: (...args: any[]) => void): void;
  off(event: string, cb: (...args: any[]) => void): void;
  // A command a signal stopped ends by it, as it exits (../child-processes.mjs).
  exitCode: number | string | null | undefined;
  once(event: string, cb: (...args: any[]) => void): void;
  removeAllListeners(event?: string): void;
};
