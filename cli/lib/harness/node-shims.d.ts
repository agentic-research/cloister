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
    on(event: "exit" | "close" | "error", cb: (arg?: unknown) => void): void;
    // A run waits for the agent to end before it removes the agent's scratch
    // directory (./run-filesystem.mjs).
    once(event: "exit", cb: () => void): void;
    exitCode: number | null;
    signalCode: string | null;
    pid?: number;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: Record<string, unknown>,
  ): ChildProcess;
  export function execFileSync(
    file: string,
    args?: readonly string[],
    options?: Record<string, unknown>,
  ): string;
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
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: { mode?: number; flag?: string }): void;
  export function chmodSync(path: string, mode: number): void;
  export function renameSync(from: string, to: string): void;
  export function rmSync(path: string, options?: { force?: boolean; recursive?: boolean }): void;
  export function existsSync(path: string): boolean;
  export function readdirSync(path: string): string[];
  // ./run-filesystem.mjs tells two names of one directory apart by the file
  // each names, its device and inode, read whole as bigints.
  export function statSync(path: string, options: { bigint: true }): { dev: bigint; ino: bigint; isDirectory(): boolean };
  export function statSync(path: string): { isDirectory(): boolean };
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
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
  export function randomUUID(): string;
}

declare module "node:os" {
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
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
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
  stderr: { write(s: string): void };
  stdout: { write(s: string): void };
  on(event: string, cb: () => void): void;
};
